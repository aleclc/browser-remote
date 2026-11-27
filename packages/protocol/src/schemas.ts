import { z } from 'zod';
import { CORE_TOOL_NAMES } from './constants.js';
import { isAllowedExtensionOrigin } from './refs.js';

export const BrowserFamilySchema = z.literal('chromium');
export type BrowserFamily = z.infer<typeof BrowserFamilySchema>;

export const EngineModeSchema = z.enum(['auto', 'l1', 'l2']);
export type EngineMode = z.infer<typeof EngineModeSchema>;

export const TabSummarySchema = z.object({
  id: z.number().int(),
  windowId: z.number().int().optional().default(0),
  index: z.number().int().optional().default(0),
  title: z.string().default(''),
  url: z.string().default(''),
  active: z.boolean().default(false),
  muted: z.boolean().default(false),
  groupId: z.number().int().optional(),
  aiManaged: z.boolean().optional(),
});
export type TabSummary = z.infer<typeof TabSummarySchema>;

export const BrowserProfileInfoSchema = z.object({
  profileId: z.string(),
  label: z.string(),
  browserFamily: BrowserFamilySchema.default('chromium'),
  userAgent: z.string().default(''),
  extensionOrigin: z.string().default(''),
  authorized: z.boolean(),
  pendingPairing: z.boolean().optional(),
  active: z.boolean().default(false),
  connectedAt: z.string(),
  cdpAvailable: z.boolean().default(false),
  blocklist: z.array(z.string()).default([]),
  tabsCount: z.number().int().default(0),
  busyTabs: z.array(z.number().int()).default([]),
  tabs: z.array(TabSummarySchema).optional(),
});
export type BrowserProfileInfo = z.infer<typeof BrowserProfileInfoSchema>;

// ── Locators ──────────────────────────────────────────────────────────────────

export const ElementLocatorSchema = z.object({
  role: z.string().optional(),
  text: z.string().optional(),
  css: z.string().optional(),
  exact: z.boolean().optional().default(false),
  nth: z.number().int().min(0).optional().default(0),
});
export type ElementLocator = z.infer<typeof ElementLocatorSchema>;

// ── 8 Core Tool Input Schemas ─────────────────────────────────────────────────

export const BrowsersArgsSchema = z.object({
  action: z.enum(['list', 'status', 'pair', 'request_pair', 'revoke']).optional().default('list'),
  browser: z.string().optional(),
});
export type BrowsersArgs = z.infer<typeof BrowsersArgsSchema>;

export const TabArgsSchema = z.object({
  browser: z.string().optional(),
  action: z.enum(['list', 'new', 'activate', 'close', 'mute', 'unmute', 'group', 'ungroup']).default('list'),
  tabId: z.number().int().optional(),
  url: z.string().optional(),
  active: z.boolean().optional(),
  muted: z.boolean().optional(),
  waitUntil: z.enum(['domcontentloaded', 'load', 'none']).optional().default('domcontentloaded'),
  timeoutMs: z.number().int().positive().optional().default(15000),
  includeSnapshot: z.boolean().optional().default(true),
  snapshotLimit: z.number().int().positive().optional().default(80),
});
export type TabArgs = z.infer<typeof TabArgsSchema>;

export const NavigateArgsSchema = z.object({
  browser: z.string().optional(),
  tabId: z.number().int().optional(),
  action: z.enum(['goto', 'back', 'forward', 'reload']).optional().default('goto'),
  url: z.string().optional(),
  waitUntil: z.enum(['domcontentloaded', 'load', 'none']).optional().default('domcontentloaded'),
  timeoutMs: z.number().int().positive().optional().default(15000),
  includeSnapshot: z.boolean().optional().default(true),
  snapshotLimit: z.number().int().positive().optional().default(80),
});
export type NavigateArgs = z.infer<typeof NavigateArgsSchema>;

export const SnapshotScopeSchema = z.enum(['all', 'viewport', 'main', 'dialog', 'nav']);
export type SnapshotScope = z.infer<typeof SnapshotScopeSchema>;

export const SnapshotArgsSchema = z.object({
  browser: z.string().optional(),
  tabId: z.number().int().optional(),
  mode: z.enum(['interactive', 'landmarks', 'all', 'text']).optional().default('landmarks'),
  scope: SnapshotScopeSchema.optional().default('all'),
  query: z.string().optional(),
  selector: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional().default(120),
  depth: z.number().int().min(1).max(30).optional().default(16),
  includeFrames: z.boolean().optional().default(true),
});
export type SnapshotArgs = z.infer<typeof SnapshotArgsSchema>;

export const UploadedFilePayloadSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  base64: z.string(),
  size: z.number().int().nonnegative(),
});
export type UploadedFilePayload = z.infer<typeof UploadedFilePayloadSchema>;

export const ActKindSchema = z.enum([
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
]);
export type ActKind = z.infer<typeof ActKindSchema>;

export const KeyModifierSchema = z.enum(['Alt', 'Control', 'Meta', 'Shift']);
export type KeyModifier = z.infer<typeof KeyModifierSchema>;

export const ActArgsSchema = z.object({
  browser: z.string().optional(),
  tabId: z.number().int().optional(),
  kind: ActKindSchema,
  ref: z.union([z.string(), z.number()]).transform(String).optional(),
  locator: ElementLocatorSchema.optional(),
  toRef: z.union([z.string(), z.number()]).transform(String).optional(),
  toLocator: ElementLocatorSchema.optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  steps: z.number().int().min(1).max(100).optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  modifiers: z.array(KeyModifierSchema).optional(),
  scrollX: z.number().optional(),
  scrollY: z.number().optional(),
  files: z.array(z.string()).optional(),
  uploadedFiles: z.array(UploadedFilePayloadSchema).optional(),
  clearFirst: z.boolean().optional().default(true),
  engine: EngineModeSchema.optional().default('auto'),
  diff: z.boolean().optional().default(true),
  settleMs: z.number().int().min(0).max(500).optional().default(50),
  maxWaitMs: z.number().int().min(0).max(2000).optional().default(300),
});
export type ActArgs = z.infer<typeof ActArgsSchema>;

export const FlowStepSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('navigate'),
    action: z.enum(['goto', 'back', 'forward', 'reload']).optional().default('goto'),
    url: z.string().optional(),
    waitUntil: z.enum(['domcontentloaded', 'load', 'none']).optional().default('domcontentloaded'),
  }),
  z.object({
    op: z.literal('act'),
    kind: ActKindSchema,
    ref: z.union([z.string(), z.number()]).transform(String).optional(),
    locator: ElementLocatorSchema.optional(),
    toRef: z.union([z.string(), z.number()]).transform(String).optional(),
    toLocator: ElementLocatorSchema.optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
    steps: z.number().int().min(1).max(100).optional(),
    value: z.string().optional(),
    key: z.string().optional(),
    modifiers: z.array(KeyModifierSchema).optional(),
    scrollX: z.number().optional(),
    scrollY: z.number().optional(),
    files: z.array(z.string()).optional(),
    uploadedFiles: z.array(UploadedFilePayloadSchema).optional(),
    clearFirst: z.boolean().optional().default(true),
    engine: EngineModeSchema.optional().default('auto'),
  }),
  z.object({
    op: z.literal('wait'),
    selector: z.string().optional(),
    text: z.string().optional(),
    role: z.string().optional(),
    urlIncludes: z.string().optional(),
    urlContains: z.string().optional(),
    delayMs: z.number().int().min(0).max(10000).optional(),
    timeoutMs: z.number().int().min(50).max(30000).optional().default(5000),
    state: z.enum(['visible', 'hidden']).optional().default('visible'),
  }),
  z.object({
    op: z.literal('assert'),
    selector: z.string().optional(),
    text: z.string().optional(),
    role: z.string().optional(),
    urlIncludes: z.string().optional(),
    urlContains: z.string().optional(),
  }),
  z.object({
    op: z.literal('snapshot'),
    mode: z.enum(['interactive', 'landmarks', 'all', 'text']).optional().default('landmarks'),
    scope: SnapshotScopeSchema.optional().default('all'),
    query: z.string().optional(),
    selector: z.string().optional(),
    limit: z.number().int().min(1).max(500).optional().default(120),
    depth: z.number().int().min(1).max(30).optional().default(16),
    includeFrames: z.boolean().optional().default(true),
  }),
  z.object({
    op: z.literal('eval'),
    expression: z.string(),
    args: z.array(z.unknown()).optional(),
    frameId: z.number().int().min(0).optional().default(0),
    engine: EngineModeSchema.optional().default('auto'),
  }),
]);
export type FlowStep = z.infer<typeof FlowStepSchema>;

export const FlowArgsSchema = z.object({
  browser: z.string().optional(),
  tabId: z.number().int().optional(),
  steps: z.array(FlowStepSchema).min(1),
  stopOnError: z.boolean().optional().default(true),
  finalSnapshot: z.boolean().optional().default(true),
  timeoutMs: z.number().int().positive().optional().default(30000),
});
export type FlowArgs = z.infer<typeof FlowArgsSchema>;

export const EvalArgsSchema = z.object({
  browser: z.string().optional(),
  tabId: z.number().int().optional(),
  frameId: z.number().int().min(0).optional().default(0),
  expression: z.string(),
  args: z.array(z.unknown()).optional().default([]),
  awaitPromise: z.boolean().optional().default(true),
  engine: EngineModeSchema.optional().default('auto'),
});
export type EvalArgs = z.infer<typeof EvalArgsSchema>;

export const InspectArgsSchema = z.object({
  browser: z.string().optional(),
  tabId: z.number().int().optional(),
  kind: z.enum(['screenshot', 'console', 'network', 'enable_capture', 'perf']).default('screenshot'),
  fullPage: z.boolean().optional().default(false),
  format: z.enum(['webp', 'jpeg', 'png']).optional().default('webp'),
  quality: z.number().min(0.1).max(1).optional().default(0.8),
  maxWidth: z.number().int().min(200).max(4096).optional().default(1440),
  engine: EngineModeSchema.optional().default('auto'),
  clear: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(500).optional().default(50),
  urlFilter: z.string().optional(),
  levelFilter: z.enum(['all', 'error', 'warn', 'info', 'log']).optional().default('all'),
});
export type InspectArgs = z.infer<typeof InspectArgsSchema>;

export const TOOL_SCHEMAS = {
  browsers: BrowsersArgsSchema,
  tab: TabArgsSchema,
  navigate: NavigateArgsSchema,
  snapshot: SnapshotArgsSchema,
  act: ActArgsSchema,
  flow: FlowArgsSchema,
  eval: EvalArgsSchema,
  inspect: InspectArgsSchema,
} as const;

// ── Snapshot & Diff Output Types ──────────────────────────────────────────────

export interface SnapshotElementItem {
  ref: string;
  role: string;
  name: string;
  tag: string;
  section: 'overlay' | 'main' | 'navigation';
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  href?: string;
  inViewport?: boolean;
}

export interface SnapshotResult {
  ok: true;
  tabId: number;
  url: string;
  title: string;
  mode: 'interactive' | 'landmarks' | 'all' | 'text';
  scope?: SnapshotScope;
  query?: string;
  tree: string;
  refsCount: number;
  truncated: boolean;
  hasChildFrames?: boolean;
  landmarks: {
    overlayCount: number;
    mainCount: number;
    navigationCount: number;
  };
  text?: string;
  elapsedMs: number;
}

export interface IncrementalDiff {
  urlChanged: boolean;
  previousUrl: string;
  currentUrl: string;
  titleChanged: boolean;
  currentTitle: string;
  modalsAdded: string[];
  addedElements: Array<{ ref: string; role: string; name: string; section: string }>;
  changedElements: Array<{ ref: string; role: string; name: string; change: string }>;
  removedCount: number;
  mutationCount: number;
  summary: string;
}

export interface ActResult {
  ok: true;
  tabId: number;
  kind: ActKind;
  target: string;
  engineUsed: 'l1' | 'l2';
  elapsedMs: number;
  url: string;
  title: string;
  diff?: IncrementalDiff;
}

// ── Hub <-> Extension Wire Frames ─────────────────────────────────────────────

export const CoreToolNameSchema = z.enum(CORE_TOOL_NAMES);

export const ExtensionHelloFrameSchema = z.object({
  type: z.literal('hello'),
  protocolVersion: z.number().int(),
  profileId: z.string(),
  label: z.string(),
  browserFamily: BrowserFamilySchema.default('chromium'),
  userAgent: z.string().default(''),
  extensionOrigin: z.string().refine(isAllowedExtensionOrigin, {
    message: 'Only Chrome / Chromium extension origins (chrome-extension://) are supported',
  }),
  pairingToken: z.string().optional(),
  cdpAvailable: z.boolean().default(false),
  blocklist: z.array(z.string()).default([]),
  tabs: z.array(TabSummarySchema).default([]),
});

export const ExtensionTabsSyncFrameSchema = z.object({
  type: z.literal('tabs_sync'),
  profileId: z.string(),
  tabs: z.array(TabSummarySchema),
});

export const ExtensionPairConfirmFrameSchema = z.object({
  type: z.literal('pair_confirm'),
  profileId: z.string(),
  label: z.string(),
  pairingToken: z.string(),
  approved: z.boolean(),
});

export const ExtensionProfileUpdateFrameSchema = z.object({
  type: z.literal('profile_update'),
  profileId: z.string(),
  label: z.string(),
  blocklist: z.array(z.string()),
  cdpAvailable: z.boolean().optional(),
});

export const ExtensionKillSwitchFrameSchema = z.object({
  type: z.literal('kill_switch'),
  profileId: z.string(),
  reason: z.string().optional(),
});

export const ExtensionCmdResultFrameSchema = z.object({
  type: z.literal('cmd_result'),
  id: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
});

export const ExtensionPingPongSchema = z.object({
  type: z.enum(['ping', 'pong']),
  ts: z.number(),
});

export const ExtensionToHubFrameSchema = z.discriminatedUnion('type', [
  ExtensionHelloFrameSchema,
  ExtensionTabsSyncFrameSchema,
  ExtensionPairConfirmFrameSchema,
  ExtensionProfileUpdateFrameSchema,
  ExtensionKillSwitchFrameSchema,
  ExtensionCmdResultFrameSchema,
  ExtensionPingPongSchema,
]);
export type ExtensionToHubFrame = z.infer<typeof ExtensionToHubFrameSchema>;

export const HubWelcomeFrameSchema = z.object({
  type: z.literal('welcome'),
  hubId: z.string(),
  version: z.string(),
  authorized: z.boolean(),
  profileId: z.string(),
  label: z.string(),
});

export const HubAuthUpdatedFrameSchema = z.object({
  type: z.literal('auth_updated'),
  authorized: z.boolean(),
  trustedAt: z.string().optional(),
});

export const HubPairRequestFrameSchema = z.object({
  type: z.literal('pair_request'),
  hubId: z.string(),
  requestedAt: z.string(),
});

export const HubCmdFrameSchema = z.object({
  type: z.literal('cmd'),
  id: z.string(),
  command: CoreToolNameSchema,
  args: z.record(z.unknown()),
  tabId: z.number().int().optional(),
});

export const HubCmdAbortFrameSchema = z.object({
  type: z.literal('cmd_abort'),
  id: z.string(),
  reason: z.string(),
});

export const HubToExtensionFrameSchema = z.discriminatedUnion('type', [
  HubWelcomeFrameSchema,
  HubAuthUpdatedFrameSchema,
  HubPairRequestFrameSchema,
  HubCmdFrameSchema,
  HubCmdAbortFrameSchema,
  ExtensionPingPongSchema,
]);
export type HubToExtensionFrame = z.infer<typeof HubToExtensionFrameSchema>;

// ── Client <-> Hub IPC / RPC Frames ───────────────────────────────────────────

export const HubRpcRequestSchema = z.object({
  id: z.string(),
  method: z.enum(['call_tool', 'list_tools', 'status', 'shutdown']),
  params: z.record(z.unknown()).optional(),
});
export type HubRpcRequest = z.infer<typeof HubRpcRequestSchema>;

export const HubRpcResponseSchema = z.object({
  id: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
});
export type HubRpcResponse = z.infer<typeof HubRpcResponseSchema>;
