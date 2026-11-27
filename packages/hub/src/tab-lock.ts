export type LockMode = 'read' | 'write';

interface Waiter {
  mode: LockMode;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
}

interface LockBucket {
  profileId: string;
  tabKey: string;
  activeReaders: number;
  activeWriter: boolean;
  queue: Waiter[];
}

/**
 * Per-Tab Readers/Writer Lock Manager.
 *
 * - Different tabs (`Profile-A:101` vs `Profile-A:102`) NEVER block each other,
 *   enabling true multi-agent parallelism within the same browser profile.
 * - Read operations (`snapshot`, `inspect`) share concurrent read access on the same tab
 *   when no write (`act`, `navigate`, `flow`, `eval`) is active or queued.
 * - Mutating operations serialize cleanly in FIFO order per tab.
 * - `abortProfile(profileId)` immediately cancels all queued waiters and resets state on Kill Switch.
 */
export class TabLockManager {
  private readonly buckets = new Map<string, LockBucket>();

  private makeKey(profileId: string, tabId?: number | string): string {
    return `${profileId}:${tabId ?? 'default'}`;
  }

  async acquire(
    profileId: string,
    tabId: number | string | undefined,
    mode: LockMode,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error(String(signal.reason || 'Operation aborted'));
    }

    const key = this.makeKey(profileId, tabId);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        profileId,
        tabKey: String(tabId ?? 'default'),
        activeReaders: 0,
        activeWriter: false,
        queue: [],
      };
      this.buckets.set(key, bucket);
    }

    const canGrantImmediately =
      mode === 'read'
        ? !bucket.activeWriter && bucket.queue.length === 0
        : !bucket.activeWriter && bucket.activeReaders === 0 && bucket.queue.length === 0;

    if (canGrantImmediately) {
      if (mode === 'read') {
        bucket.activeReaders += 1;
      } else {
        bucket.activeWriter = true;
      }
      return this.createReleaser(key, bucket, mode);
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { mode, resolve, reject };
      bucket!.queue.push(waiter);

      if (signal) {
        const onAbort = () => {
          const idx = bucket!.queue.indexOf(waiter);
          if (idx >= 0) {
            bucket!.queue.splice(idx, 1);
            this.cleanupIfIdle(key, bucket!);
            reject(new Error(String(signal.reason || 'Operation aborted')));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async runWithLock<T>(
    profileId: string,
    tabId: number | string | undefined,
    mode: LockMode,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const release = await this.acquire(profileId, tabId, mode, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getBusyTabs(profileId: string): number[] {
    const busy: number[] = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.profileId !== profileId) continue;
      if (bucket.activeWriter || bucket.activeReaders > 0) {
        const parsed = Number.parseInt(bucket.tabKey, 10);
        if (Number.isInteger(parsed)) {
          busy.push(parsed);
        }
      }
    }
    return busy;
  }

  getTotalActiveLocks(): number {
    let total = 0;
    for (const bucket of this.buckets.values()) {
      if (bucket.activeWriter) total += 1;
      total += bucket.activeReaders;
    }
    return total;
  }

  abortProfile(profileId: string, reason = 'Aborted by Kill Switch'): void {
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.profileId !== profileId) continue;
      const waiters = bucket.queue.splice(0, bucket.queue.length);
      bucket.activeReaders = 0;
      bucket.activeWriter = false;
      this.buckets.delete(key);
      for (const w of waiters) {
        w.reject(new Error(reason));
      }
    }
  }

  private createReleaser(key: string, bucket: LockBucket, mode: LockMode): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Ignore if bucket was already force-cleared by Kill Switch
      if (this.buckets.get(key) !== bucket) return;

      if (mode === 'read') {
        bucket.activeReaders = Math.max(0, bucket.activeReaders - 1);
      } else {
        bucket.activeWriter = false;
      }

      this.pumpQueue(key, bucket);
    };
  }

  private pumpQueue(key: string, bucket: LockBucket): void {
    if (bucket.queue.length === 0) {
      this.cleanupIfIdle(key, bucket);
      return;
    }

    const next = bucket.queue[0]!;
    if (next.mode === 'write') {
      if (!bucket.activeWriter && bucket.activeReaders === 0) {
        bucket.queue.shift();
        bucket.activeWriter = true;
        next.resolve(this.createReleaser(key, bucket, 'write'));
      }
      return;
    }

    // Grant all contiguous queued readers when no writer is active
    if (!bucket.activeWriter) {
      while (bucket.queue.length > 0 && bucket.queue[0]!.mode === 'read') {
        const reader = bucket.queue.shift()!;
        bucket.activeReaders += 1;
        reader.resolve(this.createReleaser(key, bucket, 'read'));
      }
    }
  }

  private cleanupIfIdle(key: string, bucket: LockBucket): void {
    if (!bucket.activeWriter && bucket.activeReaders === 0 && bucket.queue.length === 0) {
      this.buckets.delete(key);
    }
  }
}
