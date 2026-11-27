import type { CoreToolName } from './constants.js';

export interface ToolSpecDefinition {
  name: CoreToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS_SPEC: readonly ToolSpecDefinition[] = [
  {
    name: 'browsers',
    description:
      'List connected Chrome / Chromium browser profiles, check live authorization & pairing state, request pairing prompt in the browser UI, or revoke profile trust. No setup calls or mandatory finish calls are ever required.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'status', 'pair', 'request_pair', 'revoke'],
          description:
            'Action to perform (default: "list"). Note: "pair" / "request_pair" highlights the pairing prompt in the browser extension — user must click Approve & Pair once in the browser UI.',
        },
        browser: {
          type: 'string',
          description:
            'Optional target profile ID or alias (e.g. "Profile-a1b2c3", "Profile_a1b2c3", or "work").',
        },
      },
    },
  },
  {
    name: 'tab',
    description:
      'List, open, activate, close, mute/unmute, or group browser tabs. Opening a new tab defaults to background + auto-muted so it never steals focus from the user, and automatically waits for load + returns an initial landmark snapshot when a URL is provided.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: {
          type: 'string',
          description: 'Target browser profile ID or alias (optional when 1 browser is connected).',
        },
        action: {
          type: 'string',
          enum: ['list', 'new', 'activate', 'close', 'mute', 'unmute', 'group', 'ungroup'],
          description: 'Tab operation to execute.',
        },
        tabId: {
          type: 'integer',
          description: 'Target tab ID (required for activate/close/mute/unmute/group/ungroup).',
        },
        url: {
          type: 'string',
          description: 'Initial URL when action is "new" (defaults to "about:blank").',
        },
        active: {
          type: 'boolean',
          description: 'Focus the new tab immediately (default: false — background non-intrusive).',
        },
        muted: {
          type: 'boolean',
          description: 'Mute tab audio on creation (default: true for background tabs).',
        },
        waitUntil: {
          type: 'string',
          enum: ['domcontentloaded', 'load', 'none'],
          description:
            'Navigation readiness condition when action="new" opens a non-blank URL (default: "domcontentloaded").',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Navigation wait timeout in ms when action="new" (default: 15000).',
        },
        includeSnapshot: {
          type: 'boolean',
          description:
            'Include initial compact landmark snapshot when action="new" opens a non-blank URL (default: true).',
        },
        snapshotLimit: {
          type: 'integer',
          description: 'Max interactive elements in initial snapshot when action="new" (default: 80).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'navigate',
    description:
      'Navigate a tab to a URL or go back/forward/reload. Automatically returns a compact zero-reflow landmark snapshot (`@e1` refs) so you can act immediately without an extra snapshot call.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Target browser profile ID or alias.' },
        tabId: { type: 'integer', description: 'Target tab ID (defaults to active/AI tab).' },
        action: {
          type: 'string',
          enum: ['goto', 'back', 'forward', 'reload'],
          description: 'Navigation type (default: "goto").',
        },
        url: { type: 'string', description: 'Destination URL when action is "goto".' },
        waitUntil: {
          type: 'string',
          enum: ['domcontentloaded', 'load', 'none'],
          description: 'Navigation readiness condition (default: "domcontentloaded").',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Navigation wait timeout in ms (default: 15000).',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include compact landmark snapshot in result (default: true).',
        },
        snapshotLimit: {
          type: 'integer',
          description: 'Max interactive elements in returned snapshot (default: 80).',
        },
      },
    },
  },
  {
    name: 'snapshot',
    description:
      'Capture a <5ms zero-reflow semantic snapshot of the page with stable `@eN` (and cross-frame `@f2:eN`) element refs, `[vp]` viewport badges, and priority partitioning: Overlay/Dialog -> Main -> Navigation.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Target browser profile ID or alias.' },
        tabId: { type: 'integer', description: 'Target tab ID.' },
        mode: {
          type: 'string',
          enum: ['landmarks', 'interactive', 'all', 'text'],
          description: 'Snapshot verbosity mode (default: "landmarks").',
        },
        scope: {
          type: 'string',
          enum: ['all', 'viewport', 'main', 'dialog', 'nav'],
          description:
            'Filter snapshot to a specific landmark or viewport region (default: "all").',
        },
        query: {
          type: 'string',
          description:
            'Optional keyword filter matching element accessible name, role, value, or href.',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector to scope the snapshot subtree.',
        },
        limit: {
          type: 'integer',
          description: 'Max interactive elements to emit (default: 120, max: 500).',
        },
        depth: {
          type: 'integer',
          description: 'Max semantic DOM traversal depth (default: 16, max: 30).',
        },
        includeFrames: {
          type: 'boolean',
          description: 'Include cross-origin and same-origin iframes (default: true).',
        },
      },
    },
  },
  {
    name: 'act',
    description:
      'Perform a fast (<5ms L1 DOM or on-demand L2 CDP) interaction (`click`, `drag`, `fill`, `select`, `press`, `hover`, `scroll`, `upload`, etc.) with built-in micro-wait and automatic incremental DOM diff — returns new modals, URL changes, and updated `@eN` refs in the same round-trip.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Target browser profile ID or alias.' },
        tabId: { type: 'integer', description: 'Target tab ID.' },
        kind: {
          type: 'string',
          enum: [
            'click',
            'dblclick',
            'rightclick',
            'hover',
            'drag',
            'fill',
            'type',
            'select',
            'check',
            'uncheck',
            'press',
            'scroll',
            'upload',
          ],
          description: 'Interaction type.',
        },
        ref: {
          type: 'string',
          description: 'Element short ref from snapshot (e.g. "@e4" or cross-frame "@f2:e8").',
        },
        locator: {
          type: 'object',
          description: 'Dynamic element locator when ref is unknown or after DOM re-render.',
          properties: {
            role: { type: 'string' },
            text: { type: 'string' },
            css: { type: 'string' },
            exact: { type: 'boolean' },
            nth: { type: 'integer' },
          },
        },
        toRef: {
          type: 'string',
          description: 'Destination element ref when kind="drag" (e.g. "@e9").',
        },
        toLocator: {
          type: 'object',
          description: 'Dynamic destination element locator when kind="drag".',
          properties: {
            role: { type: 'string' },
            text: { type: 'string' },
            css: { type: 'string' },
            exact: { type: 'boolean' },
            nth: { type: 'integer' },
          },
        },
        deltaX: {
          type: 'number',
          description: 'Horizontal pixel drag offset when kind="drag".',
        },
        deltaY: {
          type: 'number',
          description: 'Vertical pixel drag offset when kind="drag".',
        },
        steps: {
          type: 'integer',
          description: 'Interpolated pointer move steps when kind="drag" (default: 8-10).',
        },
        value: { type: 'string', description: 'Text to fill/type or option value/label to select.' },
        key: { type: 'string', description: 'Keyboard key for `press` (e.g. "Enter", "Escape", "Tab").' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] },
        },
        scrollX: { type: 'number' },
        scrollY: { type: 'number', description: 'Pixels to scroll vertically (positive = down).' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Local file paths to upload when kind="upload" (with engine="auto", prefers L2 CDP DOM.setFileInputFiles when enabled and falls back to L1 DataTransfer).',
        },
        engine: {
          type: 'string',
          enum: ['auto', 'l1', 'l2'],
          description:
            'Execution engine: "auto" (default: fast L1 DOM engine for standard actions, automatically preferring on-demand L2 CDP for kind="upload" when L2 CDP is enabled with L1 fallback), "l1" (strict L1 DOM engine, no debugger banner), or "l2" (require on-demand Chrome CDP for strict isTrusted controls).',
        },
        diff: {
          type: 'boolean',
          description: 'Return automatic incremental DOM diff after action settles (default: true).',
        },
      },
      required: ['kind'],
    },
  },
  {
    name: 'flow',
    description:
      'Execute a multi-step chained pipeline (`navigate` -> `wait` -> `act` -> `snapshot` -> `assert` -> `eval`) in a single LLM round-trip. Supports dynamic `{ role, text, css }` locators across page navigations and returns a live failure snapshot if any step fails.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Target browser profile ID or alias.' },
        tabId: { type: 'integer', description: 'Target tab ID.' },
        steps: {
          type: 'array',
          description:
            'Ordered pipeline steps (`op`: "navigate" | "act" | "wait" | "assert" | "snapshot" | "eval").',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: ['navigate', 'act', 'wait', 'assert', 'snapshot', 'eval'],
              },
              action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'] },
              waitUntil: { type: 'string', enum: ['domcontentloaded', 'load', 'none'] },
              kind: { type: 'string' },
              url: { type: 'string' },
              ref: { type: 'string' },
              locator: {
                type: 'object',
                properties: {
                  role: { type: 'string' },
                  text: { type: 'string' },
                  css: { type: 'string' },
                  exact: { type: 'boolean' },
                  nth: { type: 'integer' },
                },
              },
              toRef: { type: 'string' },
              toLocator: {
                type: 'object',
                properties: {
                  role: { type: 'string' },
                  text: { type: 'string' },
                  css: { type: 'string' },
                  exact: { type: 'boolean' },
                  nth: { type: 'integer' },
                },
              },
              deltaX: { type: 'number' },
              deltaY: { type: 'number' },
              steps: { type: 'integer' },
              value: { type: 'string' },
              key: { type: 'string' },
              modifiers: {
                type: 'array',
                items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] },
              },
              scrollX: { type: 'number' },
              scrollY: { type: 'number' },
              files: { type: 'array', items: { type: 'string' } },
              clearFirst: { type: 'boolean' },
              selector: { type: 'string' },
              text: { type: 'string' },
              role: { type: 'string' },
              state: { type: 'string', enum: ['visible', 'hidden'] },
              urlIncludes: { type: 'string' },
              urlContains: { type: 'string' },
              mode: { type: 'string', enum: ['landmarks', 'interactive', 'all', 'text'] },
              scope: { type: 'string', enum: ['all', 'viewport', 'main', 'dialog', 'nav'] },
              query: { type: 'string' },
              limit: { type: 'integer' },
              depth: { type: 'integer' },
              includeFrames: { type: 'boolean' },
              delayMs: { type: 'integer' },
              timeoutMs: { type: 'integer' },
              expression: { type: 'string' },
              args: { type: 'array', items: {} },
              frameId: { type: 'integer' },
              engine: { type: 'string', enum: ['auto', 'l1', 'l2'] },
            },
            required: ['op'],
          },
        },
        stopOnError: { type: 'boolean', description: 'Abort pipeline on first failed step (default: true).' },
        finalSnapshot: { type: 'boolean', description: 'Attach final landmark snapshot (default: true).' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'eval',
    description:
      'Escape-hatch JavaScript execution in the page MAIN world (`chrome.scripting.executeScript`, or L2 CDP `Runtime.evaluate`). Ideal for bulk data extraction, stateful loops via `window.__brem`, or custom DOM queries in 1 turn.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Target browser profile ID or alias.' },
        tabId: { type: 'integer', description: 'Target tab ID.' },
        frameId: { type: 'integer', description: 'Frame ID (default: 0 top frame).' },
        expression: {
          type: 'string',
          description:
            'JS expression or async function body/IIFE to evaluate in page MAIN world (e.g. `() => document.title` or `document.querySelectorAll("a").length`).',
        },
        args: {
          type: 'array',
          items: {},
          description: 'Serializable arguments passed if expression is a function.',
        },
        engine: { type: 'string', enum: ['auto', 'l1', 'l2'] },
      },
      required: ['expression'],
    },
  },
  {
    name: 'inspect',
    description:
      'Capture compressed WebP/JPEG screenshots (L1 visible tab or silent L2 CDP background/fullPage screenshot), inspect page console logs, or read captured network requests.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Target browser profile ID or alias.' },
        tabId: { type: 'integer', description: 'Target tab ID.' },
        kind: {
          type: 'string',
          enum: ['screenshot', 'console', 'network', 'enable_capture', 'perf'],
          description: 'Inspection target (default: "screenshot").',
        },
        fullPage: {
          type: 'boolean',
          description: 'Capture full scrollable page (uses L2 CDP when enabled).',
        },
        format: { type: 'string', enum: ['webp', 'jpeg', 'png'] },
        quality: { type: 'number', description: 'Image compression quality 0.1 - 1.0 (default: 0.8).' },
        engine: { type: 'string', enum: ['auto', 'l1', 'l2'] },
        clear: { type: 'boolean', description: 'Clear console/network ring buffer after reading.' },
        limit: { type: 'integer', description: 'Max console/network entries to return (default: 50).' },
        urlFilter: { type: 'string', description: 'Substring filter for network request URLs.' },
      },
      required: ['kind'],
    },
  },
] as const;

export interface OpenAiFunctionTool {
  type: 'function';
  function: {
    name: CoreToolName;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function getMcpTools(): ToolSpecDefinition[] {
  return TOOLS_SPEC.map((t) => ({ ...t }));
}

export function getOpenAiTools(): OpenAiFunctionTool[] {
  return TOOLS_SPEC.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

export function buildMcpInstructions(): string {
  return [
    'BrowserRemote controls Chrome / Chromium browsers at sub-10ms local latency via a shared Singleton Hub.',
    '',
    'Fast-path rules:',
    '1. NO session ceremony: You do NOT need mandatory opening `ping`/`tabs_context` calls or closing `say` calls. Jump straight to `navigate`, `snapshot`, `act`, `flow`, or `eval`.',
    '2. Automatic Snapshots & Incremental Diff: `tab` (`action: "new"`, non-blank URL) and `navigate` return an instant landmark snapshot (`[vp]` viewport badges, `scope`, `query`), and `act` (`click`, `drag`, `fill`, `select`, `press`) returns an incremental DOM diff (`modalsAdded`, `addedElements`, `changedElements`, `urlChanged`). Only call `snapshot` when you need a fresh or scoped view.',
    '3. Pipeline predictable sequences: Use `flow` with `{ role, text, css }` locators to execute multi-step forms/logins/searches in a single round-trip.',
    '4. Multi-profile & Parallel Tabs: Pass `browser: "Profile-xxxxxx"` (or `Profile_xxxxxx` / custom alias) to route to a specific Chrome / Chromium profile. Different `tabId`s run concurrently without blocking each other.',
  ].join('\n');
}
