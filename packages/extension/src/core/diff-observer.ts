import type { IncrementalDiff, SnapshotElementItem } from '@browser-remote/protocol';
import { collectDocumentSnapshot, formatSnapshotItemLine } from './snapshot.js';

interface BaselineItemState {
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
}

export interface DiffBaseline {
  url: string;
  title: string;
  openModals: Set<string>;
  itemsByRef: Map<string, BaselineItemState>;
}

export function captureDiffBaseline(doc: Document, frameId = 0): DiffBaseline {
  const snap = collectDocumentSnapshot(doc, { frameId, limit: 250, skipViewportCheck: true });
  const itemsByRef = new Map<string, BaselineItemState>();
  for (const item of snap.items) {
    itemsByRef.set(item.ref, {
      role: item.role,
      name: item.name,
      value: item.value,
      checked: item.checked,
      disabled: item.disabled,
      expanded: item.expanded,
    });
  }
  return {
    url: snap.result.url,
    title: snap.result.title,
    openModals: new Set(snap.openModals),
    itemsByRef,
  };
}

function describeStateChange(prev: BaselineItemState, next: SnapshotElementItem): string | null {
  const diffs: string[] = [];
  if (prev.name !== next.name) {
    diffs.push(`name: "${prev.name}" -> "${next.name}"`);
  }
  if (prev.value !== next.value) {
    diffs.push(`val="${next.value ?? ''}"`);
  }
  if (prev.checked !== next.checked) {
    diffs.push(next.checked ? 'checked' : 'unchecked');
  }
  if (prev.expanded !== next.expanded) {
    diffs.push(next.expanded ? 'expanded' : 'collapsed');
  }
  if (prev.disabled !== next.disabled) {
    diffs.push(next.disabled ? 'disabled' : 'enabled');
  }
  return diffs.length > 0 ? diffs.join(', ') : null;
}

export function computeIncrementalDiff(
  doc: Document,
  baseline: DiffBaseline,
  mutationCount: number,
  frameId = 0,
): IncrementalDiff {
  const post = collectDocumentSnapshot(doc, { frameId, limit: 250, skipViewportCheck: true });
  const currentUrl = post.result.url;
  const currentTitle = post.result.title;
  const urlChanged = baseline.url !== currentUrl;
  const titleChanged = baseline.title !== currentTitle;

  const modalsAdded: string[] = [];
  for (const m of post.openModals) {
    if (!baseline.openModals.has(m)) {
      modalsAdded.push(m);
    }
  }

  const addedElements: Array<{ ref: string; role: string; name: string; section: string }> = [];
  const changedElements: Array<{ ref: string; role: string; name: string; change: string }> = [];
  const currentRefs = new Set<string>();

  for (const item of post.items) {
    currentRefs.add(item.ref);
    const prev = baseline.itemsByRef.get(item.ref);
    if (!prev) {
      if (addedElements.length < 30) {
        addedElements.push({
          ref: item.ref,
          role: item.role,
          name: item.name,
          section: item.section,
        });
      }
    } else {
      const change = describeStateChange(prev, item);
      if (change && changedElements.length < 25) {
        changedElements.push({
          ref: item.ref,
          role: item.role,
          name: item.name,
          change,
        });
      }
    }
  }

  let removedCount = 0;
  for (const oldRef of baseline.itemsByRef.keys()) {
    if (!currentRefs.has(oldRef)) {
      removedCount++;
    }
  }

  const summaryLines: string[] = [];
  if (urlChanged) {
    summaryLines.push(`URL -> ${currentUrl}`);
  }
  if (modalsAdded.length > 0) {
    summaryLines.push(`New Modal/Overlay: ${modalsAdded.join(', ')}`);
    const overlayItems = post.items.filter((i) => i.section === 'overlay').slice(0, 15);
    for (const ov of overlayItems) {
      summaryLines.push(formatSnapshotItemLine(ov, '  + '));
    }
  }
  if (addedElements.length > 0) {
    const nonModalAdded =
      modalsAdded.length > 0
        ? addedElements.filter((a) => a.section !== 'overlay')
        : addedElements;
    if (nonModalAdded.length > 0) {
      summaryLines.push(`Added (${nonModalAdded.length}):`);
      for (const a of nonModalAdded.slice(0, 12)) {
        summaryLines.push(`  + ${a.ref} ${a.role}${a.name ? ` "${a.name}"` : ''}`);
      }
    }
  }
  if (changedElements.length > 0) {
    summaryLines.push(`Updated (${changedElements.length}):`);
    for (const c of changedElements.slice(0, 10)) {
      summaryLines.push(`  ~ ${c.ref} ${c.role}${c.name ? ` "${c.name}"` : ''} (${c.change})`);
    }
  }
  if (removedCount > 0) {
    summaryLines.push(`Removed: ${removedCount} elements`);
  }
  if (summaryLines.length === 0) {
    summaryLines.push('DOM stable (no interactive changes)');
  }

  return {
    urlChanged,
    previousUrl: baseline.url,
    currentUrl,
    titleChanged,
    currentTitle,
    modalsAdded,
    addedElements,
    changedElements,
    removedCount,
    mutationCount,
    summary: summaryLines.join('\n'),
  };
}

/**
 * Run an action wrapped with a MutationObserver + active-request micro-wait:
 * - Waits a tiny 25ms initial flush for async framework renders (React/Vue) or fetch kickoff.
 * - If DOM mutations occur or in-flight page requests are active, waits for `settleMs` (default 50ms)
 *   of quietness, bounded strictly by `maxWaitMs` (default 300ms).
 */
export async function runWithAutoDiff<T>(
  doc: Document,
  actionFn: () => T | Promise<T>,
  options: {
    frameId?: number;
    settleMs?: number;
    maxWaitMs?: number;
    enabled?: boolean;
    hasActiveRequests?: () => boolean;
  } = {},
): Promise<{ output: T; diff?: IncrementalDiff; baseline?: DiffBaseline }> {
  if (options.enabled === false) {
    const output = await actionFn();
    return { output };
  }

  const frameId = options.frameId ?? 0;
  const settleMs = options.settleMs ?? 50;
  const maxWaitMs = options.maxWaitMs ?? 300;
  const baseline = captureDiffBaseline(doc, frameId);

  const checkInFlight = (): boolean => {
    if (options.hasActiveRequests?.()) return true;
    const win = doc.defaultView as (Window & { __bremCapture?: { inFlight?: number } }) | null;
    return (win?.__bremCapture?.inFlight ?? 0) > 0;
  };

  let mutationCount = 0;
  let lastMutationAt = 0;
  let scheduleSettleCheck: (() => void) | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const ObserverCtor =
    (doc.defaultView as (Window & { MutationObserver?: typeof MutationObserver }) | null)
      ?.MutationObserver ?? globalThis.MutationObserver;

  let observer: MutationObserver | null = null;
  if (ObserverCtor && doc.documentElement) {
    observer = new ObserverCtor((records) => {
      mutationCount += records.length;
      lastMutationAt = performance.now();
      scheduleSettleCheck?.();
    });
    observer.observe(doc.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'open',
        'hidden',
        'disabled',
        'checked',
        'value',
        'aria-expanded',
        'aria-checked',
        'aria-hidden',
        'aria-modal',
        'class',
        'style',
      ],
    });
  }

  let output: T;
  try {
    output = await actionFn();

    if (maxWaitMs > 0) {
      const initialWait = Math.min(25, maxWaitMs);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(maxTimer);
          if (quietTimer) clearTimeout(quietTimer);
          if (pollTimer) clearInterval(pollTimer);
          resolve();
        };

        const maxTimer = setTimeout(finish, maxWaitMs);

        scheduleSettleCheck = () => {
          if (quietTimer) clearTimeout(quietTimer);
          quietTimer = setTimeout(() => {
            if (!checkInFlight()) {
              finish();
            }
          }, settleMs);
        };

        quietTimer = setTimeout(() => {
          const busy = checkInFlight();
          if (mutationCount === 0 && !busy) {
            finish();
            return;
          }
          const elapsedSinceMutation = lastMutationAt > 0 ? performance.now() - lastMutationAt : 0;
          const remainingQuiet = Math.max(5, settleMs - elapsedSinceMutation);
          if (!busy) {
            quietTimer = setTimeout(() => {
              if (!checkInFlight()) finish();
            }, remainingQuiet);
          } else {
            // Poll lightly until active requests finish, then wait settleMs for framework DOM flush
            pollTimer = setInterval(() => {
              if (!checkInFlight()) {
                if (pollTimer) {
                  clearInterval(pollTimer);
                  pollTimer = null;
                }
                scheduleSettleCheck?.();
              }
            }, 20);
          }
        }, initialWait);
      });
    }
  } finally {
    if (quietTimer) clearTimeout(quietTimer);
    if (pollTimer) clearInterval(pollTimer);
    observer?.disconnect();
  }

  const diff = computeIncrementalDiff(doc, baseline, mutationCount, frameId);
  return { output, diff, baseline };
}
