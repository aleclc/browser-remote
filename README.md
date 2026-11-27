# ⚡ BrowserRemote (`brem`)

Ultra-fast, LLM-agnostic automation engine for **Chrome / Chromium** (**Chrome / Edge / Brave / Arc**, MV3).

Designed from the ground up to eliminate multi-round LLM overhead, persistent yellow debugger banners, global browser locks, and mandatory session ceremonies:

- **Sub-10ms Local Execution**: Zero-reflow landmark snapshots (`el.checkVisibility()`) + synchronous L1 DOM action dispatch (no background-tab `requestAnimationFrame` freeze).
- **50% Fewer LLM Turns**: Every `navigate` returns an instant landmark snapshot, every `act` (`click`, `fill`, `select`, `press`) returns an automatic `MutationObserver` **Incremental DOM Diff**, and `flow` pipelines multi-step workflows in 1 round-trip. Zero mandatory `say` lock!
- **Dual-Engine Chrome / Chromium Architecture**:
  - **L1 Fast DOM Engine (Default)**: Pure DOM + `MAIN` world `chrome.scripting.executeScript` + cross-origin `all_frames` `@f2:e8` refs + `DataTransfer` local file upload fallback. Zero debugger banner during normal interactions.
  - **L2 On-Demand CDP Engine (Enabled by default, toggleable)**: Attaches `chrome.debugger` only on demand for file uploads (`engine: "auto"` prefers L2 `DOM.setFileInputFiles` for native `isTrusted: true` events & large files, with automatic L1 fallback when L2 is disabled or unavailable), strict-CSP `eval`, background/full-page screenshots, or explicit `--engine l2` actions, then auto-detaches when idle.
- **Singleton Hub + Per-Tab Parallelism**: One shared local Hub (`127.0.0.1:19820` + Unix Socket `~/.browser-remote/hub.sock`) serves CLI, multiple MCP clients, and HTTP/WS scripts simultaneously with **per-tab Readers/Writer locks**.

---

## 1. Build & Load Chrome Extension

```bash
# Install dependencies (works with either `pnpm` or `corepack pnpm`)
pnpm install

# Typecheck & build all packages + Chrome MV3 extension
pnpm run typecheck
pnpm run build
pnpm run zip:ext

# Run test suite (requires built artifacts from `pnpm run build`)
pnpm test
```

### Load in Chrome / Edge / Brave / Arc
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select:
   `packages/extension/dist/chrome-mv3`
3. Click the **⚡ BrowserRemote** extension icon and click **Approve & Pair Profile** once (trust is persisted across restarts).

---

## 2. Three Open Interfaces (No LLM Lock-In)

### A. Ultra-Fast CLI (`brem`)

Connects to the Singleton Hub over Unix Domain Socket (`~1ms` IPC, auto-starts Hub on first use):

```bash
# One-command setup, diagnostics & connected browsers
node packages/cli/dist/bin.js install
node packages/cli/dist/bin.js doctor
node packages/cli/dist/bin.js browsers

# Open a background auto-muted tab & navigate (returns landmark snapshot immediately)
node packages/cli/dist/bin.js tab new https://news.ycombinator.com -b Profile-a1b2c3
node packages/cli/dist/bin.js snap -b Profile_a1b2c3

# Act with built-in micro-wait & automatic incremental DOM diff
node packages/cli/dist/bin.js click @e3 -b work
node packages/cli/dist/bin.js fill @e5 "browser automation" -b work
node packages/cli/dist/bin.js press Enter -b work

# Chained multi-step conditional pipeline in 1 round-trip
node packages/cli/dist/bin.js flow '[
  {"op":"navigate","url":"https://example.com"},
  {"op":"wait","text":"Example Domain"},
  {"op":"act","kind":"click","locator":{"role":"link","text":"More information"}}
]'

# MAIN-world JS eval & WebP screenshot
node packages/cli/dist/bin.js eval "document.title"
node packages/cli/dist/bin.js inspect screenshot ./page.webp
```

### B. MCP Server (`brem mcp`) for Antigravity / Cursor / Claude / Codex

Generate ready-to-paste MCP configuration:

```bash
node packages/cli/dist/bin.js mcp-config
```

```json
{
  "mcpServers": {
    "browser-remote": {
      "command": "node",
      "args": ["/path/to/browser-remote/packages/cli/dist/bin.js", "mcp"]
    }
  }
}
```

### C. Local HTTP & WebSocket OpenAI Tool RPC (Any LLM / Python / Ollama / DeepSeek / OpenAI)

Retrieve your `0600`-protected local Bearer token:

```bash
node packages/cli/dist/bin.js token
```

Call from any language or framework:

```python
import requests

TOKEN = "YOUR_BEARER_TOKEN"  # from ~/.browser-remote/auth.json
HEADERS = {"Authorization": f"Bearer {TOKEN}"}

# 1. Fetch standard OpenAI function-calling tool schemas
tools = requests.get("http://127.0.0.1:19820/v1/tools", headers=HEADERS).json()["tools"]

# 2. Execute any tool call returned by Ollama / DeepSeek / Qwen / GPT / Claude
resp = requests.post(
    "http://127.0.0.1:19820/v1/call",
    headers=HEADERS,
    json={"tool": "snapshot", "args": {"mode": "landmarks"}},
).json()
print(resp["result"]["tree"])
```

---

## 3. Core 8 Primitives

| Tool | Purpose |
| :--- | :--- |
| `browsers` | List connected Chrome / Chromium profiles, check status, request pairing prompt in browser UI, or revoke pairing |
| `tab` | `list`, `new` (background + auto-muted + automatic load wait & landmark snapshot), `activate`, `close`, `mute`, `group` |
| `navigate` | `goto`, `back`, `forward`, `reload` + automatic landmark snapshot |
| `snapshot` | `<5ms` zero-reflow landmark-partitioned (`Overlay -> Main -> Nav`) `@eN` & `@f2:eN` tree with `[vp]` badges, `scope`, and `query` filtering |
| `act` | `click`, `dblclick`, `rightclick`, `hover`, `drag`, `fill`, `type`, `select`, `check`, `press`, `scroll`, `upload` + automatic incremental DOM diff |
| `flow` | Single-turn multi-step pipeline (`navigate` / `wait` / `act` / `snapshot` / `assert` / `eval`) with failure site snapshot |
| `eval` | Page `MAIN` world JS execution (`window.__brem` stateful store) or L2 CDP `Runtime.evaluate` |
| `inspect` | Compressed WebP/JPEG `screenshot` (L1 or silent L2 background/fullPage), `console`, `network`, `perf` |

---

## 4. Security Architecture

1. **WebSocket Origin Enforcement**: `/ws/extension` strictly accepts `chrome-extension://` origins; arbitrary web pages (`http://`, `https://`, `null`) and non-Chromium extensions are rejected with `403 Forbidden`.
2. **Zero Web CORS + `0600` Bearer Auth**: `/v1/*` and `/ws/rpc` reject browser cross-origin requests and require timing-safe Bearer authentication from `~/.browser-remote/auth.json` (`chmod 0600`).
3. **One-Click Persistent Pairing**: Profiles require explicit approval before any command can execute.
4. **Local Sensitive Domain Blocklist & Emergency Kill Switch**: Configurable wildcard domain blocklist (`*.1password.com`, `vault.bitwarden.com`, etc.) enforced locally in the extension, plus an instant **STOP ALL** kill switch that aborts active commands, detaches L2 CDP, and releases all tab locks.
5. **Local Upload Path Hardening (`act` & `flow` `upload`)**: The Hub strips caller-supplied `uploadedFiles` on ingress and validates both lexical and symlink-resolved canonical paths before hydrating L1 `DataTransfer` bytes or forwarding paths to L2 CDP `DOM.setFileInputFiles`. Dot-prefixed hidden files/directories (e.g. `.env`, `.ssh`, `.git`, `.DS_Store`, `.browser-remote`), macOS `UF_HIDDEN` (`chflags hidden`) files/folders, sensitive OS/system directories (`/etc`, `/private/etc`, `/System`, `/Library`, macOS `~/Library` except CloudStorage/iCloud Drive CloudDocs, Windows `AppData` except Temp), Hub auth/runtime state files, private key/vault formats (`.pem`, `.key`, `.p12`, `.kdbx`, `.keychain-db`, `.opvault`, `.agilekeychain`, `id_rsa`, `id_ed25519_sk`, etc.), and non-regular files (directories/FIFOs) are blocked. Optionally restrict uploads to specific directories via `BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS`.

---

## 5. Monorepo Structure & Architecture

```text
packages/
├── protocol/    # Shared wire frames, Zod schemas, @eN/@fN:eM refs, MCP & OpenAI tool specs
├── hub/         # Singleton local daemon (WS extension gateway, Unix Socket IPC, HTTP/WS RPC, per-tab locks)
├── cli/         # `brem` CLI, `brem mcp` stdio MCP server, `brem install` & `brem doctor`
└── extension/   # Chrome / Chromium MV3 extension (L1 DOM engine, on-demand L2 CDP, popup/sidepanel UI)
docs/
└── DESIGN.md    # Architecture design & performance breakdown
scripts/
├── generate-icons.mjs
└── run-pnpm.mjs # Portable pnpm / corepack wrapper for workspace scripts
tests/           # Unit, security, and end-to-end integration tests
```

For full architecture diagrams and design rationale, see [docs/DESIGN.md](./docs/DESIGN.md).

---

## License

[MIT](./LICENSE)
