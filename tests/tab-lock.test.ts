import { describe, expect, it } from 'vitest';
import { TabLockManager } from '@browser-remote/hub';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('TabLockManager — Fine-Grained Per-Tab Concurrency', () => {
  it('runs write operations on DIFFERENT tabs within the same profile 100% in parallel', async () => {
    const locks = new TabLockManager();
    const t0 = performance.now();

    await Promise.all([
      locks.runWithLock('Profile-a1b2c3', 101, 'write', () => sleep(70)),
      locks.runWithLock('Profile-a1b2c3', 102, 'write', () => sleep(70)),
      locks.runWithLock('Profile-a1b2c3', 103, 'write', () => sleep(70)),
    ]);

    const elapsed = performance.now() - t0;
    // If serialized like AgentLimb's global toolChain, 3 x 70ms would take >= 210ms.
    expect(elapsed).toBeLessThan(150);
  });

  it('serializes write operations on the SAME tab strictly in FIFO order', async () => {
    const locks = new TabLockManager();
    const order: string[] = [];

    await Promise.all([
      locks.runWithLock('Profile-1', 101, 'write', async () => {
        order.push('w1-start');
        await sleep(30);
        order.push('w1-end');
      }),
      locks.runWithLock('Profile-1', 101, 'write', async () => {
        order.push('w2-start');
        await sleep(10);
        order.push('w2-end');
      }),
    ]);

    expect(order).toEqual(['w1-start', 'w1-end', 'w2-start', 'w2-end']);
  });

  it('allows concurrent readers on the same tab while queuing writers cleanly', async () => {
    const locks = new TabLockManager();
    const events: string[] = [];

    const r1 = locks.runWithLock('Profile-1', 10, 'read', async () => {
      events.push('r1-in');
      await sleep(40);
      events.push('r1-out');
    });
    const r2 = locks.runWithLock('Profile-1', 10, 'read', async () => {
      events.push('r2-in');
      await sleep(40);
      events.push('r2-out');
    });
    const w1 = locks.runWithLock('Profile-1', 10, 'write', async () => {
      events.push('w1-in');
      await sleep(15);
      events.push('w1-out');
    });

    await Promise.all([r1, r2, w1]);
    expect(events.slice(0, 2).sort()).toEqual(['r1-in', 'r2-in']);
    expect(events.indexOf('w1-in')).toBeGreaterThan(events.indexOf('r1-out'));
    expect(events.indexOf('w1-in')).toBeGreaterThan(events.indexOf('r2-out'));
  });

  it('immediately rejects queued waiters and frees locks on Kill Switch abortProfile', async () => {
    const locks = new TabLockManager();

    let releaseHolder!: () => void;
    const holderDone = new Promise<void>((r) => {
      releaseHolder = r;
    });

    const p1 = locks.runWithLock('Profile-kill', 55, 'write', () => holderDone);
    const p2 = locks.runWithLock('Profile-kill', 55, 'write', async () => 'should-not-run');

    expect(locks.getBusyTabs('Profile-kill')).toEqual([55]);

    locks.abortProfile('Profile-kill', 'Emergency Stop');
    await expect(p2).rejects.toThrow(/Emergency Stop/);
    expect(locks.getBusyTabs('Profile-kill')).toEqual([]);

    releaseHolder();
    await p1;
  });
});
