import { describe, expect, it } from 'vitest';
import {
  ActArgsSchema,
  BrowserFamilySchema,
  CORE_TOOL_NAMES,
  ExtensionHelloFrameSchema,
  FlowArgsSchema,
  SnapshotArgsSchema,
  TabArgsSchema,
  formatElementRef,
  getMcpTools,
  getOpenAiTools,
  isAllowedExtensionOrigin,
  isRestrictedBrowserUrl,
  isUrlBlockedByList,
  parseElementRef,
  resolveProfileMatch,
} from '@browser-remote/protocol';

describe('@browser-remote/protocol', () => {
  describe('Element ref parsing & formatting', () => {
    it('parses top-frame short refs in all supported forms', () => {
      expect(parseElementRef('@e1')).toEqual({
        raw: '@e1',
        frameId: 0,
        refId: 1,
        canonical: '@e1',
      });
      expect(parseElementRef('e42')).toEqual({
        raw: 'e42',
        frameId: 0,
        refId: 42,
        canonical: '@e42',
      });
      expect(parseElementRef('ref=9')).toEqual({
        raw: 'ref=9',
        frameId: 0,
        refId: 9,
        canonical: '@e9',
      });
      expect(parseElementRef(15)).toEqual({
        raw: '15',
        frameId: 0,
        refId: 15,
        canonical: '@e15',
      });
    });

    it('parses and formats cross-frame @fN:eM refs', () => {
      expect(parseElementRef('@f2:e8')).toEqual({
        raw: '@f2:e8',
        frameId: 2,
        refId: 8,
        canonical: '@f2:e8',
      });
      expect(parseElementRef('f12:3')).toEqual({
        raw: 'f12:3',
        frameId: 12,
        refId: 3,
        canonical: '@f12:e3',
      });
      expect(formatElementRef(7, 0)).toBe('@e7');
      expect(formatElementRef(7, 4)).toBe('@f4:e7');
    });

    it('rejects empty, zero, negative, and malformed refs', () => {
      expect(() => parseElementRef('')).toThrow(/empty/i);
      expect(() => parseElementRef('@e0')).toThrow(/invalid/i);
      expect(() => parseElementRef('-5')).toThrow(/invalid/i);
      expect(() => parseElementRef('@bad')).toThrow(/invalid/i);
      expect(() => formatElementRef(0)).toThrow(/invalid/i);
    });
  });

  describe('Profile routing & underscore/hyphen compatibility', () => {
    const profiles = [
      { profileId: 'Profile-a1b2c3', label: 'Profile_work', authorized: true, active: false },
      { profileId: 'Profile-cc9900', label: 'chrome-personal', authorized: true, active: true },
      { profileId: 'Profile-unauth', label: 'guest', authorized: false, active: false },
    ];

    it('matches Profile_xxx against Profile-xxx and suffix seamlessly', () => {
      expect(resolveProfileMatch(profiles, 'Profile-a1b2c3').profileId).toBe('Profile-a1b2c3');
      expect(resolveProfileMatch(profiles, 'Profile_a1b2c3').profileId).toBe('Profile-a1b2c3');
      expect(resolveProfileMatch(profiles, 'a1b2c3').profileId).toBe('Profile-a1b2c3');
      expect(resolveProfileMatch(profiles, 'Profile-work').profileId).toBe('Profile-a1b2c3');
      expect(resolveProfileMatch(profiles, 'work').profileId).toBe('Profile-a1b2c3');
    });

    it('picks active authorized profile when target is omitted', () => {
      expect(resolveProfileMatch(profiles).profileId).toBe('Profile-cc9900');
    });

    it('throws clear errors on ambiguous, missing, or unpaired profiles', () => {
      expect(() => resolveProfileMatch(profiles, 'Profile')).toThrow(/ambiguous/i);
      expect(() => resolveProfileMatch(profiles, 'nonexistent')).toThrow(/not found/i);
      expect(() =>
        resolveProfileMatch([
          { profileId: 'Profile-unauth', label: 'guest', authorized: false },
        ]),
      ).toThrow(/not yet paired/i);
      expect(() => resolveProfileMatch([])).toThrow(/No browser connected/i);
    });
  });

  describe('Security origin & sensitive domain blocklist', () => {
    it('strictly validates Chrome / Chromium extension WebSocket origins and rejects non-Chromium or malformed origins', () => {
      expect(isAllowedExtensionOrigin('chrome-extension://abcdefghijklmnop')).toBe(true);
      expect(isAllowedExtensionOrigin('chrome-extension://')).toBe(false);
      expect(isAllowedExtensionOrigin('chrome-extension://   ')).toBe(false);
      expect(isAllowedExtensionOrigin('chrome-extension://abc/evil')).toBe(false);
      expect(isAllowedExtensionOrigin('chrome-extension://abc?x=1')).toBe(false);
      expect(isAllowedExtensionOrigin('chrome-extension://user@evil.com')).toBe(false);
      expect(isAllowedExtensionOrigin('moz-extension://12345678-90ab-cdef')).toBe(false);
      expect(isAllowedExtensionOrigin('safari-web-extension://12345678-90ab-cdef')).toBe(false);
      expect(isAllowedExtensionOrigin('http://127.0.0.1:19820')).toBe(false);
      expect(isAllowedExtensionOrigin('https://evil.com')).toBe(false);
      expect(isAllowedExtensionOrigin('null')).toBe(false);
      expect(isAllowedExtensionOrigin('')).toBe(false);
      expect(isAllowedExtensionOrigin(undefined)).toBe(false);
    });

    it('enforces chromium-only BrowserFamily and extensionOrigin in protocol schemas', () => {
      expect(BrowserFamilySchema.safeParse('chromium').success).toBe(true);
      expect(BrowserFamilySchema.safeParse('firefox').success).toBe(false);

      const helloOk = ExtensionHelloFrameSchema.safeParse({
        type: 'hello',
        protocolVersion: 1,
        profileId: 'Profile-d4e5f6',
        label: 'Profile-d4e5f6',
        extensionOrigin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      expect(helloOk.success).toBe(true);
      if (helloOk.success) {
        expect(helloOk.data.browserFamily).toBe('chromium');
      }

      const helloFirefox = ExtensionHelloFrameSchema.safeParse({
        type: 'hello',
        protocolVersion: 1,
        profileId: 'Profile-ff0001',
        label: 'firefox',
        browserFamily: 'firefox',
        extensionOrigin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      expect(helloFirefox.success).toBe(false);

      const helloMozOriginOnly = ExtensionHelloFrameSchema.safeParse({
        type: 'hello',
        protocolVersion: 1,
        profileId: 'Profile-ff0002',
        label: 'firefox-spoof',
        extensionOrigin: 'moz-extension://12345678-90ab-cdef',
      });
      expect(helloMozOriginOnly.success).toBe(false);
    });

    it('matches wildcard and exact sensitive domains without false positives', () => {
      const list = ['*.1password.com', 'vault.bitwarden.com', 'localhost:8443'];
      expect(isUrlBlockedByList('https://my.1password.com/signin', list)).toEqual({
        blocked: true,
        matchedPattern: '*.1password.com',
      });
      expect(isUrlBlockedByList('https://1password.com/', list).blocked).toBe(true);
      expect(isUrlBlockedByList('https://evil1password.com/', list).blocked).toBe(false);
      expect(isUrlBlockedByList('https://vault.bitwarden.com/#/vault', list).blocked).toBe(true);
      expect(isUrlBlockedByList('http://localhost:8443/admin', list).blocked).toBe(true);
      expect(isUrlBlockedByList('http://localhost:3000/app', list).blocked).toBe(false);
      expect(isUrlBlockedByList('https://github.com', list).blocked).toBe(false);
    });

    it('identifies restricted internal Chromium URLs while allowing about:blank', () => {
      expect(isRestrictedBrowserUrl('chrome://settings')).toBe(true);
      expect(isRestrictedBrowserUrl('chrome-extension://abc/popup.html')).toBe(true);
      expect(isRestrictedBrowserUrl('chrome-error://chromewebdata/')).toBe(true);
      expect(isRestrictedBrowserUrl('devtools://devtools/bundled/inspector.html')).toBe(true);
      expect(isRestrictedBrowserUrl('edge://settings')).toBe(true);
      expect(isRestrictedBrowserUrl('brave://settings')).toBe(true);
      expect(isRestrictedBrowserUrl('arc://settings')).toBe(true);
      expect(isRestrictedBrowserUrl('vivaldi://settings')).toBe(true);
      expect(isRestrictedBrowserUrl('opera://settings')).toBe(true);
      expect(isRestrictedBrowserUrl('about:blank')).toBe(false);
      expect(isRestrictedBrowserUrl('https://example.com')).toBe(false);
    });
  });

  describe('8 Core Tool Schemas (MCP & OpenAI)', () => {
    it('exposes exactly the 8 unified primitives without any mandatory `say` lock tool', () => {
      const mcp = getMcpTools();
      const openai = getOpenAiTools();
      expect(mcp.map((t) => t.name)).toEqual([...CORE_TOOL_NAMES]);
      expect(mcp.some((t) => (t.name as string) === 'say')).toBe(false);
      expect(openai).toHaveLength(8);
      expect(openai[0]?.type).toBe('function');
    });

    it('validates ActArgs, TabArgs, SnapshotArgs, and FlowArgs schemas cleanly', () => {
      const act = ActArgsSchema.parse({ kind: 'click', ref: 12 });
      expect(act.ref).toBe('12');
      expect(act.diff).toBe(true);
      expect(act.engine).toBe('auto');

      const dragAct = ActArgsSchema.parse({
        kind: 'drag',
        ref: '@e2',
        toRef: 7,
        deltaX: 15,
        deltaY: -10,
        steps: 12,
      });
      expect(dragAct.toRef).toBe('7');
      expect(dragAct.deltaX).toBe(15);
      expect(dragAct.steps).toBe(12);

      const tabNew = TabArgsSchema.parse({ action: 'new', url: 'https://example.com' });
      expect(tabNew.waitUntil).toBe('domcontentloaded');
      expect(tabNew.includeSnapshot).toBe(true);
      expect(tabNew.snapshotLimit).toBe(80);

      const snapArgs = SnapshotArgsSchema.parse({ scope: 'viewport', query: 'submit' });
      expect(snapArgs.scope).toBe('viewport');
      expect(snapArgs.query).toBe('submit');

      const flow = FlowArgsSchema.parse({
        steps: [
          { op: 'navigate', url: 'https://example.com' },
          { op: 'wait', text: 'Sign in', urlContains: 'example.com' },
          { op: 'act', kind: 'drag', ref: '@e1', toRef: '@e2' },
          { op: 'snapshot', scope: 'dialog', query: 'Confirm' },
          { op: 'assert', urlContains: '/dashboard' },
        ],
      });
      expect(flow.steps).toHaveLength(5);
      expect(flow.stopOnError).toBe(true);

      const mcpTools = getMcpTools();
      const actSpec = mcpTools.find((t) => t.name === 'act')!;
      expect(
        ((actSpec.inputSchema.properties as Record<string, { enum?: string[] }>).kind?.enum) ?? [],
      ).toContain('drag');
      const snapSpec = mcpTools.find((t) => t.name === 'snapshot')!;
      expect(
        (snapSpec.inputSchema.properties as Record<string, { enum?: string[] }>).scope?.enum,
      ).toEqual(['all', 'viewport', 'main', 'dialog', 'nav']);
    });
  });
});
