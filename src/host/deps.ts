// What every host function takes: the port and the injectable parts.

import { type KeyedQueue, accountLocks } from "./lock.ts";
import { type Clock, type HostPort, type Random, realClock, realRandom } from "./port.ts";

/**
 * How long after a batch's submitted mark its rows may still land (spec §7.2): twice the 300 s that
 * Wealthfolio 3.13.1's client gives `import` (its config/timeouts.json).
 */
export const IMPORT_SETTLED_MS = 600_000;

/**
 * This session's view of submitted batches (spec §7.2): when, on the monotonic clock, the session
 * marked each one, or first saw it pending. Kept in memory only, so a reload starts every wait again.
 */
export class PendingHolds {
  private readonly started = new Map<string, number>();

  static key(accountId: string, planHash: string, submittedAt: number): string {
    return `${accountId}\u0000${planHash}\u0000${submittedAt}`;
  }

  /** The session marked this batch now. */
  marked(key: string, monotonic: number): void {
    this.started.set(key, monotonic);
  }

  /**
   * Whether an unsettled submission (its `import` never answered) must still wait: until both ten minutes
   * of wall-clock time after its mark and ten minutes on this session's monotonic clock since it
   * marked or first saw it have passed. Undefined when it needn't; else the milliseconds left.
   */
  remaining(key: string, submittedAt: number, clock: Clock): number | undefined {
    const now = clock.monotonic();
    let start = this.started.get(key);
    if (start === undefined) {
      start = now;
      this.started.set(key, start);
    }
    const left = Math.max(submittedAt + IMPORT_SETTLED_MS - clock.now(), start + IMPORT_SETTLED_MS - now);
    return left > 0 ? left : undefined;
  }
}

export interface HostDeps {
  host: HostPort;
  clock: Clock;
  random: Random;
  /** The per-account lock (spec §7.2): one queue for the add-on, shared by import and Forget. */
  locks: KeyedQueue;
  /** This session's submitted-batch waits (spec §7.2). */
  holds: PendingHolds;
}

/** The add-on's one record of submitted batches seen in this session. */
export const pendingHolds = new PendingHolds();

/** The add-on's deps on a port: the real clock, real randomness, the add-on's one lock queue and holds. */
export const hostDeps = (host: HostPort, over: Partial<Omit<HostDeps, "host">> = {}): HostDeps => ({
  host, clock: realClock, random: realRandom, locks: accountLocks, holds: pendingHolds, ...over,
});
