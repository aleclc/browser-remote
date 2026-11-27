# BrowserRemote 架构设计方案（Chrome / Chromium · 极速响应 · 不限 LLM）

基于对 AgentLimb 源码的性能剖析，以及对 `vercel-labs/agent-browser`、`remorses/playwriter`、`eyalzh/browser-control-mcp`、`wxt-dev/wxt` 等开源方案的吸收融合，本文档给出面向 **Chrome / Chromium（Chrome / Edge / Brave / Arc，MV3）** 的新一代极速浏览器自动化底座工程设计。

> **核心目标**：将一次典型 5 步网页自动化任务的端到端耗时从 AgentLimb 的 **18s～30s（6～8 轮 LLM 交互）** 压缩至 **3s～6s（1～3 轮 LLM 交互，单步本地执行 < 10ms）**，专注 **Chrome / Chromium MV3** 原生能力（L1 无横幅极速引擎 + L2 按需 CDP），并对任何外部 LLM / Agent 框架完全开放。

---

## 1. AgentLimb 慢的根因对照与提速账本

| 性能瓶颈维度 | AgentLimb 现状（实测单步 300ms～4s） | 新方案设计（目标单步 5ms～30ms） | 预期收益 |
| :--- | :--- | :--- | :--- |
| **动作后页面感知** | `click` / `form_input` / `navigate` 仅返回 `{ ok: true }`，LLM 被迫额外调一轮 `read_page` | **动作内置微等待 + 自动增量 DOM Diff**（直接返回新弹窗、URL 变化与新增 `@eN`） | **砍掉 ~50% LLM 轮次** |
| **会话固定税** | 开场强制 `ping` + `tabs_context`，收尾强制调 `say` 释放面板锁 | Hub 内存实时维护在线 Profile 与 Tab 表；**彻底废除强制 `say` 锁** | 每次任务**固定立省 2～3 轮调用** |
| **多步连续操作** | `browser_batch` 无法跨步按条件定位，跳页后旧 `ref` 立即失效 | **链式条件流水线 `flow`**（支持动态语义/选择器定位与内联等待）+ `eval` 脚本逃生舱 | 可预测多步流程**压缩至 1 轮** |
| **后台标签页卡顿** | 解析 `ref` 强制等待两帧 `requestAnimationFrame`，后台标签页被浏览器节流至 1s/帧 | 移除后台 `rAF` 依赖，直接同步 `scrollIntoView` + 布局盒模型读取 | 消除后台点击 **1s～2s 假死** |
| **DOM 快照构建** | 最多 5000 节点逐个调 `getComputedStyle` 触发同步重排；`generic` 包装层占满 `limit` | 原生 C++ 级 `el.checkVisibility()` + 折叠无名包装节点 + 弹窗/`<main>` 优先分区 | 快照耗时 **< 5ms**，Token **省 60%+** |
| **本地传输与保活** | 单向 SSE + 每次响应新建 HTTP POST；每 300ms～1s 轮询 16 个端口；SW 30s 休眠断连 | **单实例 Hub + 全双工常驻 WebSocket（20s 心跳原生保活 MV3 SW）** + Unix Socket | 传输延迟 **< 1ms**，零端口扫描风暴 |
| **多任务并发度** | 全局单一 `toolChain` Promise 锁死整个浏览器，多 Agent 互相阻塞 | **按 Tab 级细粒度读写锁**，同一 `Profile-xxx` 内不同 Tab 支持多 Agent 并行操作 | 多子智能体并发吞吐 **N 倍提升** |
| **无干扰双引擎** | 常驻 `chrome.debugger`（CDP），持续弹出黄色调试警告条 | **L1 默认 DOM/MAIN-World 极速引擎（无横幅）** + **L2 按需 CDP 引擎（用完自动断开）** | 日常零警告条，复杂场景按需提权 |

---

## 2. 开源生态精华借鉴清单

- **`hooosberg/AgentLimb`**：保留其最优秀的 **`Profile-xxx` 多浏览器身份路由**、**独立颜色 AI 标签页分组 + 后台自动静音不抢焦点**、以及**一次配对持久化信任**体验。
- **`vercel-labs/agent-browser` & `OpenDevBrowser`**：借鉴 **常驻后台守护进程（Daemon）+ 极薄 CLI 通过本地 Socket 毫秒级通信**，以及极简 `@e1` 交互引用格式，让任何能跑命令行的模型（Claude Code、Codex、本地脚本）无需挂载笨重的 MCP Schema 也能极速操控。
- **`remorses/playwriter`**：吸收 **有状态 `eval` 执行通道** 作为复杂循环抓取、批量处理的单轮逃生舱。
- **`wxt-dev/wxt` & `eyalzh/browser-control-mcp`**：基于 **WXT** 极速构建 Chrome MV3 扩展包（`chrome-mv3`），原生支持 Service Worker、`sidePanel` 与 `tabGroups`。

---

## 3. 整体系统架构与拓扑

```mermaid
flowchart TB
    subgraph Clients["外部调用方 (不限制任何 LLM / 框架)"]
        CLI["极速 CLI (brem)"]
        MCP["MCP 客户端 (Antigravity / Cursor / Claude)"]
        HTTP["任意 LLM Agent / Python / Ollama (HTTP & WS Tool RPC)"]
    end

    subgraph LocalHost["本机共享守护进程 (Singleton Hub Daemon)"]
        UDS["Unix Socket / Named Pipe (CLI & MCP 毫秒级接入)"]
        REST["HTTP/WS 网关 (127.0.0.1 + 0600 密钥鉴权)"]
        Router["多浏览器路由器 (Profile Registry + Tab-Level Lock)"]
        WSServer["全双工 WebSocket 服务 (127.0.0.1:19820 + Origin 强校验)"]
        UDS --> Router
        REST --> Router
        Router --> WSServer
    end

    subgraph Browsers["Chrome / Chromium 扩展层 (WXT MV3 构建)"]
        subgraph ChromeExt["Chrome / Edge / Brave / Arc (MV3，支持多 Profile 并行)"]
            CSW["Service Worker (WS 20s 心跳常驻)"]
            CL1["L1 极速 DOM & MAIN-World 引擎 (默认 <5ms)"]
            CL2["L2 按需 CDP 引擎 (isTrusted / 后台截图)"]
            CSW --> CL1
            CSW -. "按需升级" .-> CL2
        end
    end

    CLI --> UDS
    MCP --> UDS
    HTTP --> REST
    WSServer <--> CSW
```

---

## 4. Chrome / Chromium 分层双擎设计

为了让 Chrome 告别常驻黄色调试警告条，同时在需要真实底层事件或后台静默截图时能无缝提权，执行层严格切分为 **L1 默认标准极速层** 与 **L2 按需原生特权层**：

| 能力模块 | L1 默认极速层（无调试横幅） | L2 按需特权层（Chrome `"debugger"` 权限 + 面板按需开关） |
| :--- | :--- | :--- |
| **点击 / 悬停 / 双击** | Content Script 同步滚动视口（无 `rAF` 阻塞）+ 完整事件序列：`pointerover` → `mouseover` → `pointerdown` → `mousedown` → `focus` → `pointerup` → `mouseup` → `click` | `Input.dispatchMouseEvent`（应对极少数强校验 `event.isTrusted === true` 的风控组件或 WebGL Canvas） |
| **表单与富文本输入** | 原生 `HTMLInputElement` / `HTMLTextAreaElement` 原型链 Setter（兼容 React/Vue 受控组件）+ `beforeinput` / `input` / `change`；`contenteditable`（ProseMirror/Slate/Lexical）优先走 `InputEvent('insertText')` / `execCommand('insertText')` | `Input.insertText` + `Input.dispatchKeyEvent` |
| **本地文件上传** | Hub 读取本地文件字节流发给 Content Script → `new DataTransfer()` 构造 `File` 赋给 `input.files` 并触发 `input`/`change`（`engine: "l1"` 或 L2 关闭/不可用时自动回退） | `DOM.setFileInputFiles`（`engine: "auto"` 且 L2 开启时优先使用，触发原生 `isTrusted: true` 事件并支持超大文件直接挂载） |
| **跨域 iframe 操控** | Manifest `all_frames: true` 注入所有子帧，Background 维护 `frameId` 映射表，生成带帧前缀引用（如 `@f2:e8`），直接向对应 `frameId` 发消息 | `Target.setAutoAttach` / 坐标偏移合成 |
| **页面 JS 执行 (`eval`)** | `chrome.scripting.executeScript({ target: { tabId, frameIds }, world: 'MAIN' })` | `Runtime.evaluate`（支持严格 CSP 自动回退） |
| **控制台与网络抓包** | 按需在 `MAIN` World 注入轻量 `console` / `fetch` / `XMLHttpRequest` 环状缓冲钩子 + Background `webRequest` 监听状态码与请求头 | `Network.enable` / `Runtime.consoleAPICalled` |
| **页面截图** | 活动标签页走 `tabs.captureVisibleTab` + `OffscreenCanvas` 自适应 WebP/JPEG 压缩 | `Page.captureScreenshot`（后台非激活 Tab 完全静默截图 + 长截图） |
| **独立分组与侧边栏** | Chrome 原生 `tabGroups` + Popup / `sidePanel` 控制台 | 无需特权 |

---

## 5. 核心提速设计：零重排快照、自动增量 Diff 与 Flow 流水线

1. **零重排紧凑语义快照（Zero-Reflow Landmark Snapshot）**：
   - 使用原生 C++ 级 `el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })` 替代逐节点 `getComputedStyle`。
   - 自动折叠无名 `generic` 容器，按 `Dialog/Popover` → `Main` → `Nav` 分区分配预算，彻底杜绝顶栏吃光配额。
   - 基于 `WeakMap<Element, string>` 生成跨快照稳定的短引用 `@e1`（子帧 `@f1:e1`）。
2. **动作后自动微等待与增量 DOM Diff**：
   - `click` / `fill` / `select` / `press` 后自动监听 `MutationObserver` 与活跃请求，静默 50ms~60ms（上限 300ms）后直接在同一次响应中返回新增弹窗、URL 变更与变化元素。
3. **链式条件流水线（`flow` 工具）**：
   - 支持单次调用编排多步依赖操作，允许按 `{ role, text, css }` 动态定位与内联等待，中途失败精准返回失败现场快照。

---

## 6. 三层开放接口（8 个核心原语）

统一抽象为 8 个高内聚原语：`browsers`、`tab`、`navigate`、`snapshot`、`act`、`flow`、`eval`、`inspect`，同时对上暴露：
1. **极速 CLI（`brem`）**：通过本地 Unix Socket / Named Pipe 直连常驻 Hub，单次调用 `~5-15ms`。
2. **MCP Server（`brem mcp`）**：无缝接入 Antigravity、Cursor、Claude Desktop 等客户端。
3. **本地 HTTP / WebSocket OpenAI Tool RPC（`/v1/tools` & `/v1/call`）**：供任意 Python/TS Agent、Ollama、DeepSeek、Qwen、OpenAI、Gemini 等模型零适配直接调用。

---

## 7. 安全架构

1. **防外部网页本地劫持**：WebSocket 严格校验 `chrome-extension://` Origin；HTTP 接口禁绝任意网页 CORS 并强制校验 `~/.browser-remote/auth.json`（`0600` 权限）Bearer Token。
2. **首次一键持久化配对**：每个浏览器 Profile 首次在面板点击一次确认即可持久化信任。
3. **敏感域名黑名单与一键急停（Kill Switch）**：扩展端本地拦截敏感站点读取，面板常驻急停开关一键中止任务并释放 Tab 锁。

---

## 8. Monorepo 目录结构与实施路线图

- `packages/protocol`：共享协议帧、Zod Schema、OpenAI / MCP 工具定义。
- `packages/hub`：单实例常驻守护进程（WS 扩展网关 + Unix Socket + HTTP RPC + 按 Tab 级并发锁）。
- `packages/cli`：`brem` 命令行、`brem mcp` 桥接器、`brem doctor/install`（支持 `bun build --compile` 单二进制打包）。
- `packages/extension`：基于 WXT 的 Chrome / Chromium MV3 扩展（L1 DOM 引擎 + L2 按需 CDP + 极简控制台面板）。

### 分阶段实施计划
1. **Phase 1**：`pnpm` Monorepo 初始化、`packages/protocol` 协议定义、`packages/hub` 单实例守护进程与 `packages/cli`（含 MCP 与 HTTP Tool 接口）。
2. **Phase 2**：WXT Chrome MV3 扩展骨架、零重排分区快照器、跨域 `all_frames` 引用、L1 极速交互引擎、自动增量 Diff 与 `flow` 流水线。
3. **Phase 3**：Chrome L2 按需 CDP 升级器、极简 Popup/SidePanel 控制台（配对、Profile 命名、分组静音、黑名单、Kill Switch）。
4. **Phase 4**：单元测试、性能基准对比测试与 Chrome MV3 打包验证。
