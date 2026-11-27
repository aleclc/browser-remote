import { chromeApi } from './ext-api.js';

/**
 * Chrome / Chromium AI Tab Grouping & Background Auto-Mute Manager.
 *
 * - Groups AI-operated tabs into an orange `"⚡ BrowserRemote"` tab group via `chrome.tabs.group` + `chrome.tabGroups`.
 * - Never activates or steals focus from the user's current foreground tab!
 * - Automatically mutes background AI tabs (`autoMuteBackground`) so autoplay media/ads stay silent,
 *   and restores mute state on cleanup if the tab wasn't previously muted.
 * - Automatically ungroups after an idle grace window (`idleDissolveMs`) — ZERO mandatory `say` tool!
 */
export class AiTabManager {
  private readonly managedTabIds = new Set<number>();
  private readonly dedicatedTabIds = new Set<number>();
  private readonly autoMutedTabIds = new Set<number>();
  private lastPreferredTabId: number | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleDissolveMs: number;

  constructor(idleDissolveMs = 60_000) {
    this.idleDissolveMs = idleDissolveMs;
  }

  isManaged(tabId: number): boolean {
    return this.managedTabIds.has(tabId) || this.dedicatedTabIds.has(tabId);
  }

  markDedicatedTab(tabId: number): void {
    this.dedicatedTabIds.add(tabId);
    this.lastPreferredTabId = tabId;
  }

  getPreferredTabId(): number | null {
    if (this.lastPreferredTabId != null) return this.lastPreferredTabId;
    for (const id of this.dedicatedTabIds) return id;
    for (const id of this.managedTabIds) return id;
    return null;
  }

  async markTabOperating(
    tabId: number,
    options: { autoMuteBackground: boolean; enableTabGrouping: boolean },
  ): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    this.managedTabIds.add(tabId);

    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await chromeApi.tabs.get(tabId);
    } catch {
      return;
    }
    if (!tab) return;

    // 1. Auto-mute non-active background tab so background videos/ads never interrupt user
    if (options.autoMuteBackground && !tab.active && !tab.mutedInfo?.muted) {
      try {
        await chromeApi.tabs.update(tabId, { muted: true });
        this.autoMutedTabIds.add(tabId);
      } catch {
        // Ignore
      }
    }

    // 2. Group into orange "⚡ BrowserRemote" group without changing active focus
    if (options.enableTabGrouping && typeof chromeApi.tabs?.group === 'function') {
      try {
        let existingGroup: chrome.tabGroups.TabGroup | undefined;
        if (typeof chromeApi.tabGroups?.query === 'function' && tab.windowId != null) {
          const groups = await chromeApi.tabGroups.query({ windowId: tab.windowId });
          existingGroup = groups.find(
            (g) => g.color === 'orange' && (g.title || '').includes('BrowserRemote'),
          );
        }

        const alreadyInTargetGroup =
          existingGroup != null && tab.groupId != null && tab.groupId === existingGroup.id;

        const groupId = alreadyInTargetGroup
          ? existingGroup!.id
          : await chromeApi.tabs.group({
              tabIds: [tabId],
              ...(existingGroup != null
                ? { groupId: existingGroup.id }
                : tab.windowId != null
                  ? { createProperties: { windowId: tab.windowId } }
                  : {}),
            });

        if (
          typeof chromeApi.tabGroups?.update === 'function' &&
          (!alreadyInTargetGroup || existingGroup?.collapsed)
        ) {
          await chromeApi.tabGroups.update(groupId, {
            title: '⚡ BrowserRemote',
            color: 'orange',
            collapsed: false,
          });
        }
      } catch {
        // Ignore non-groupable windows (e.g., Chrome popup/app windows or transient drag state)
      }
    }
  }

  scheduleIdleCleanup(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.releaseAll({ restoreMute: false, clearDedicated: false });
    }, this.idleDissolveMs);
  }

  async releaseAll(
    options: { restoreMute?: boolean; clearDedicated?: boolean } = {},
  ): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const tabIds = [...this.managedTabIds];
    this.managedTabIds.clear();
    if (options.clearDedicated !== false) {
      this.dedicatedTabIds.clear();
      this.lastPreferredTabId = null;
    }

    if (tabIds.length > 0 && typeof chromeApi.tabs?.ungroup === 'function') {
      try {
        await chromeApi.tabs.ungroup(tabIds);
      } catch {
        // Ignore closed tabs
      }
    }

    if (options.restoreMute) {
      for (const mutedId of this.autoMutedTabIds) {
        try {
          await chromeApi.tabs.update(mutedId, { muted: false });
        } catch {
          // Ignore closed tabs
        }
      }
      this.autoMutedTabIds.clear();
    }
  }

  onTabRemoved(tabId: number): void {
    this.managedTabIds.delete(tabId);
    this.dedicatedTabIds.delete(tabId);
    this.autoMutedTabIds.delete(tabId);
    if (this.lastPreferredTabId === tabId) {
      this.lastPreferredTabId = null;
    }
  }
}
