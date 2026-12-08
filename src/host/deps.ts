// What every host function takes: the port and the injectable parts.

import type { Compute } from "../analysis/compute.ts";
import { type KeyedQueue, accountLocks } from "./lock.ts";
import { type Clock, type HostPort, type Random, realClock, realRandom } from "./port.ts";

/**
 * How long after a batch's submitted mark none of its writes is assumed still pending, its rows
 * landed or never to land (spec §7.2): twice the 300 s that Wealthfolio 3.13.1's client gives
 * `import` (its config/timeouts.json). An assumption, not a bound: that budget applies to the
 * request, the native client timer doesn't cancel the Rust command, and aborting a web request
 * doesn't prove the server stopped (3.13.1's docs/self-host/timeouts.md), and `import_activities`
 * has no deadline of its own. For the add-on's rows the command's work is local: every trade
 * carries its exchange, instrument type and quote currency, so `import` asks no market-data
 * provider anything (no symbol-to-exchange resolution, no quote-currency lookup:
 * activities_service.rs, apply_import_writer_policy and build_asset_spec; assets_service.rs,
 * resolve_quote_ccy); it reads accounts and assets, makes any new asset and FX pair, and inserts the
 * rows in one transaction; and it doesn't await the portfolio's recalculation (after the insert it
 * emits an activities-changed event, which queues an asynchronous recalculation). Were a write
 * still pending past the hold, its rows could land after another session's wait had ended and a
 * recovery or Forget had gone ahead. The next drop evaluates what is stored: if the committed digest
 * changed, C3 stops it; otherwise C11 refuses an add-on row past the checkpoint that the drop's
 * recovery doesn't explain (`overlap-after-to`), a planned row whose fields differ
 * (`overlap-differs`), and a record ID stored twice (`overlap-duplicate`); a late row that matches
 * the open batch's plan passes C11's overlap comparison (the recovery's other checks still apply).
 * Step 8's real-host test records a representative full first drop's time from the mark
 * to `import`'s resolution.
 */
export const IMPORT_SETTLED_MS = 600_000;

/** What Wealthfolio 3.13.1's client gives `import` before it stops waiting (config/timeouts.json). */
export const IMPORT_CLIENT_BUDGET_MS = 300_000;

/**
 * Room for the request's transit (spec §7.2): the guard runs in the add-on's iframe before the call
 * is posted, and neither the bridge nor the host bounds how long a request takes to reach the
 * command, so a minute of the hold is kept for it.
 */
export const SEND_TRANSIT_MARGIN_MS = 60_000;

/**
 * How long after its mark a run may still hand rows to `import` (spec §7.2): the request's transit
 * and the client's whole budget must still fit inside the hold, so that, on IMPORT_SETTLED_MS's
 * assumption (no write still pending when the hold ends), the rows have landed or will never land by
 * the time any session's wait for the mark is over. Neither the bridge, the client nor the host
 * enforces that; see IMPORT_SETTLED_MS for what the command does and what happens if it runs longer.
 */
export const SEND_WINDOW_MS = IMPORT_SETTLED_MS - IMPORT_CLIENT_BUDGET_MS - SEND_TRANSIT_MARGIN_MS;

/**
 * This session's view of submitted batches (spec §7.2): when, on the monotonic clock, the session
 * marked each one, or first saw it pending. Kept in memory only, so a reload starts every wait again.
 */
export class PendingHolds {
  private readonly started = new Map<string, number>();

  /**
   * A submission's hold, by its submission ID (spec §7.2): not by its time, which two submissions
   * can share (the same millisecond, a clock set back, or a new generation after Forget).
   */
  static key(accountId: string, submissionId: string): string {
    return JSON.stringify(["mark", accountId, submissionId]);
  }

  /**
   * An unreadable record's hold (spec §7.3): whether it holds a submission that may still land can't
   * be known, so Forget waits as if it did, from when this session first saw that very text.
   */
  static unreadableKey(accountId: string, text: string): string {
    return JSON.stringify(["unreadable", accountId, text]);
  }

  /** This session's holds as they are, in a view of their own (a test's forked session). */
  fork(): PendingHolds {
    const f = new PendingHolds();
    for (const [k, v] of this.started) f.started.set(k, v);
    return f;
  }

  /** The session marked this batch now. */
  marked(key: string, monotonic: number): void {
    this.started.set(key, monotonic);
  }

  /** The session sees this hold now: its ten minutes start here unless they already have. */
  seen(key: string, clock: Clock): void {
    if (!this.started.has(key)) this.started.set(key, clock.monotonic());
  }

  /**
   * Whether an unsettled submission (its `import` never resolved with a summary) must still wait:
   * until both ten minutes of wall-clock time after its mark and ten minutes on this session's
   * monotonic clock since it marked or first saw it have passed. Undefined when it needn't; else the
   * milliseconds left. An unreadable record's hold has no mark to count from: `submittedAt` minus
   * infinity.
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
  /**
   * Where a drop's analysis and checks run (src/analysis): the page's analysis worker, so a drop that
   * takes long to refuse leaves the page responsive and cancellable; in this thread when absent.
   */
  compute?: Compute;
}

/** The add-on's one record of submitted batches seen in this session. */
export const pendingHolds = new PendingHolds();

/** The add-on's deps on a port: the real clock, real randomness, the add-on's one lock queue and holds. */
export const hostDeps = (host: HostPort, over: Partial<Omit<HostDeps, "host">> = {}): HostDeps => ({
  host, clock: realClock, random: realRandom, locks: accountLocks, holds: pendingHolds, ...over,
});
