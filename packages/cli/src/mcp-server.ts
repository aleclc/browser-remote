import { createInterface } from 'node:readline';
import {
  APP_VERSION,
  MCP_PROTOCOL_VERSION,
  buildMcpInstructions,
  getMcpTools,
} from '@browser-remote/protocol';
import { HubClient, type HubClientOptions } from './client.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function writeJsonRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function replyResult(id: string | number | null, result: unknown): void {
  writeJsonRpc({ jsonrpc: '2.0', id, result });
}

function replyError(id: string | number | null, code: number, message: string): void {
  writeJsonRpc({ jsonrpc: '2.0', id, error: { code, message } });
}

function formatMcpToolResult(result: unknown): {
  content: Array<Record<string, unknown>>;
  isError?: boolean;
} {
  if (
    result &&
    typeof result === 'object' &&
    'base64' in result &&
    'mimeType' in result &&
    typeof (result as { base64: unknown }).base64 === 'string'
  ) {
    const img = result as {
      base64: string;
      mimeType: string;
      width?: number;
      height?: number;
      tabId?: number;
      engineUsed?: string;
      elapsedMs?: number;
    };
    const meta = {
      ok: true,
      tabId: img.tabId,
      mimeType: img.mimeType,
      width: img.width,
      height: img.height,
      engineUsed: img.engineUsed,
      elapsedMs: img.elapsedMs,
    };
    return {
      content: [
        {
          type: 'image',
          data: img.base64,
          mimeType: img.mimeType,
        },
        {
          type: 'text',
          text: JSON.stringify(meta, null, 2),
        },
      ],
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
      },
    ],
  };
}

export async function runMcpServer(options: HubClientOptions = {}): Promise<void> {
  const client = new HubClient(options);

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    void (async () => {
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        replyError(null, -32700, 'Parse error');
        return;
      }

      if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
        if (req?.id !== undefined) {
          replyError(req.id, -32600, 'Invalid JSON-RPC 2.0 request');
        }
        return;
      }

      const hasId = req.id !== undefined;

      try {
        switch (req.method) {
          case 'initialize': {
            // Warm up Singleton Hub daemon connection in background immediately
            await client.status().catch(() => undefined);
            if (hasId) {
              replyResult(req.id!, {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {
                  tools: {},
                },
                serverInfo: {
                  name: 'browser-remote',
                  version: APP_VERSION,
                },
                instructions: buildMcpInstructions(),
              });
            }
            return;
          }

          case 'notifications/initialized':
          case 'initialized':
          case 'notifications/cancelled':
            return;

          case 'ping': {
            if (hasId) replyResult(req.id!, {});
            return;
          }

          case 'tools/list': {
            if (hasId) {
              replyResult(req.id!, { tools: getMcpTools() });
            }
            return;
          }

          case 'resources/list': {
            if (hasId) replyResult(req.id!, { resources: [] });
            return;
          }

          case 'prompts/list': {
            if (hasId) replyResult(req.id!, { prompts: [] });
            return;
          }

          case 'tools/call': {
            const toolName = String(req.params?.name ?? '');
            const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
            if (!toolName) {
              if (hasId) replyError(req.id!, -32602, 'Missing tool name');
              return;
            }
            try {
              const result = await client.callTool(toolName, toolArgs);
              if (hasId) {
                replyResult(req.id!, formatMcpToolResult(result));
              }
            } catch (toolErr) {
              const msg = toolErr instanceof Error ? toolErr.message : String(toolErr);
              if (hasId) {
                replyResult(req.id!, {
                  isError: true,
                  content: [{ type: 'text', text: `Error: ${msg}` }],
                });
              }
            }
            return;
          }

          default: {
            if (hasId) {
              replyError(req.id!, -32601, `Method not found: ${req.method}`);
            }
          }
        }
      } catch (err) {
        if (hasId) {
          replyError(
            req.id!,
            -32603,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    })();
  });

  await new Promise<void>((resolve) => {
    rl.once('close', () => {
      client.close();
      resolve();
    });
  });
}
