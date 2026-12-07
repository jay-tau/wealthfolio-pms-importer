// The add-on's locks (spec §7.2): the account's (import, Forget and release of one account) and
// LISTINGS_LOCK (every read-then-write of mappings and owner keys), always taken in that order
// (account, then listings), so two holders can't deadlock.
//
// Within one add-on instance a lock is an in-memory queue keyed by name. Across instances (two tabs
// of one Wealthfolio) the same names are taken through the Web Locks API, `navigator.locks.request(
// name, { mode: "exclusive" }, …)`, named with the add-on's ID, when the page has it. Wealthfolio
// 3.13.1 runs an add-on in an iframe sandboxed without `allow-same-origin`, whose opaque origin makes
// `request` reject with a SecurityError (and would give each instance a lock scope of its own
// anyway), so there the in-memory queue is all there is: a lock manager that's missing, or that
// refuses a request before running it, is set aside for the queue alone. What keeps two instances
// apart then is the tab rule (spec §7.2): every write comes right after a re-read of everything it
// depends on, with no other awaited call between, and a run that finds a change stops; a change
// inside that one call isn't seen (storage has no compare-and-swap). Nothing coordinates two devices.
//
// A task runs only after every earlier task on its key has settled, whether it resolved or threw, and
// a failure never blocks the next one.

/** The add-on's ID (manifest.json), naming its Web Locks. */
export const ADDON_ID = "pms-importer";

/** The part of the Web Locks API the locks use. */
export interface LockManagerLike {
  request<T>(name: string, options: { mode: "exclusive" }, callback: () => Promise<T>): Promise<T>;
}

/** The page's lock manager, when it has one. */
export function pageLocks(): LockManagerLike | undefined {
  const locks = (globalThis as { navigator?: { locks?: unknown } }).navigator?.locks;
  return typeof locks === "object" && locks !== null && typeof (locks as LockManagerLike).request === "function" ? (locks as LockManagerLike) : undefined;
}

/** A Web Lock's name: the add-on's ID and the queue key (which names the account, or the listings). */
export const webLockName = (key: string) => `${ADDON_ID}:${key}`;

export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private manager: LockManagerLike | undefined;

  /** `manager`: the Web Locks to take as well (the add-on's queue takes the page's); none, the queue alone. */
  constructor(manager?: LockManagerLike) {
    this.manager = manager;
  }

  /** Runs `task` after every earlier task queued on `key`, holding the key's Web Lock too when there is one. */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const before = this.tails.get(key) ?? Promise.resolve();
    const result = before.then(() => this.locked(key, task));
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Whether the Web Locks are in use (false once a request was refused, or when there are none). */
  get shared(): boolean {
    return this.manager !== undefined;
  }

  private async locked<T>(key: string, task: () => Promise<T>): Promise<T> {
    const manager = this.manager;
    if (!manager) return task();
    let started = false;
    try {
      return await manager.request(webLockName(key), { mode: "exclusive" }, () => {
        started = true;
        return task();
      });
    } catch (e) {
      if (started) throw e;
      // Refused before the task ran (an opaque origin's SecurityError, say): the queue alone, from now on.
      this.manager = undefined;
      return task();
    }
  }

  /** Whether a task is queued or running on `key` (for tests). */
  busy(key: string): boolean {
    return this.tails.has(key);
  }
}

/** The account's lock key. */
export const accountLockKey = (accountId: string) => `account:${accountId}`;

/** The add-on's one queue, with the page's Web Locks when it has them: every lock of the add-on's runs on it. */
export const accountLocks = new KeyedQueue(pageLocks());
