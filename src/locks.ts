/**
 * tokencode — keyed locks.
 *
 * A lightweight per-key mutex used to serialize writes to the same file while
 * allowing unrelated files to proceed in parallel. The scheduler is the sole
 * owner of these locks (tools must not acquire them internally, which would
 * deadlock).
 */
import type { LockManagerLike } from "./types";

export class LockManager implements LockManagerLike {
  /** Tail of the promise chain per key; never rejects. */
  private tails = new Map<string, Promise<void>>();
  private active = new Set<string>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate
    );
    this.tails.set(key, tail);

    await prev.catch(() => {});
    this.active.add(key);
    try {
      return await fn();
    } finally {
      this.active.delete(key);
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  activeKeys(): string[] {
    return [...this.active];
  }
}
