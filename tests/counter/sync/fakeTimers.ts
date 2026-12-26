import type { SchedulerTimers } from '../../../src/counter/sync/scheduler';

/**
 * Fake timers for the scheduler only. Dexie and fake-indexeddb keep the real ones (faking those
 * can deadlock), so each fired timer's run is awaited before time moves on.
 */
export class FakeTimers implements SchedulerTimers {
  now = 0;
  private queue: { at: number; fn: () => void; id: number }[] = [];
  private n = 0;
  constructor(private readonly settle: () => Promise<void>) {}
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.n;
    this.queue.push({ at: this.now + ms, fn, id });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((t) => t.id !== handle);
  }
  /** Delays from now of the pending timers. */
  pending(): number[] {
    return this.queue.map((t) => t.at - this.now).sort((a, b) => a - b);
  }
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const next = [...this.queue].sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next || next.at > target) break;
      this.queue = this.queue.filter((t) => t !== next);
      this.now = next.at;
      next.fn();
      await this.settle();
    }
    this.now = target;
  }
}
