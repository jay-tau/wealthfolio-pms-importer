// The per-account lock (spec §7.2): import and "Forget this account" for one account are serialised by
// an in-process queue keyed by account ID. v1 supports one device, so nothing coordinates across
// devices. A task runs only after every earlier task on its key has settled, whether it resolved or
// threw, and a failure never blocks the next one.

export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /** Runs `task` after every earlier task queued on `key`; resolves or rejects as it does. */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const before = this.tails.get(key) ?? Promise.resolve();
    const result = before.then(task);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Whether a task is queued or running on `key` (for tests). */
  busy(key: string): boolean {
    return this.tails.has(key);
  }
}

/** The account's lock key. */
export const accountLockKey = (accountId: string) => `account:${accountId}`;

/** The add-on's one queue: the import and Forget of the same account share it. */
export const accountLocks = new KeyedQueue();
