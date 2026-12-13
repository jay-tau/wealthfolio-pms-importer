// First-run questions (spec §8 step 2): which account, each traded ISIN's NSE listing, and the
// one-device note. Each question appears once per client and listing: the account is remembered
// under `client:<fingerprint>` and each listing under `isin:<ISIN>`, so a later drop of the same
// client with the same securities asks nothing.

import { fingerprintOf, inDateRange } from "../core/index.ts";
import type { Statement } from "../wealthspectrum/types.ts";
import { type AccountChoices, accountChoices, pendingCreateName, rememberedAccount } from "./accounts.ts";
import type { HostDeps } from "./deps.ts";
import { listingOwner, readListings } from "./listings.ts";
import type { HostAccount } from "./port.ts";
import { FIX_LISTING_KEY, ensureSalt, readSalt, storageRead } from "./storage.ts";

export interface ListingQuestion {
  repairable?: true;
  isin: string;
  /** The name the reports print for it (shown on the card with the ISIN). */
  name: string;
  mapping?: NonNullable<Awaited<ReturnType<typeof readListings>>[string]>;
}

export interface FirstRunState {
  listings?: Awaited<ReturnType<typeof readListings>>;
  /** The client's salted fingerprint: the key its account choice is remembered under. */
  fingerprint: string;
  /** The account remembered for this client, while Wealthfolio still lists it. */
  account?: HostAccount;
  /** Asked when no account is remembered: the accounts offered, and those that aren't. */
  accountQuestion?: AccountChoices;
  /** Shown with the account question (spec §7.2: one device). */
  oneDeviceNote: boolean;
  /** One card per traded ISIN without a confirmed listing (or whose listing isn't its own by its owner key), in ISIN order. */
  listingQuestions: ListingQuestion[];
  /** Nothing left to ask. */
  done: boolean;
  /**
   * The drop's period is outside 1 January 1990 … 31 December 2099 (C2's period gate, spec §3.7):
   * refused before anything is asked, and before any call to Wealthfolio, the salt's included.
   */
  outOfRange?: true;
  fixing?: true;
}

export async function firstRunState(
  deps: HostDeps,
  statement: Pick<Statement, "clientCode" | "trades" | "isinByName" | "period">,
  assertCurrent?: () => void,
  onSaltWrite?: (write: Promise<void>) => void,
  onPendingCreate?: (name: string) => void,
): Promise<FirstRunState> {
  // C2's period gate first, as evaluateDrop has it: nothing is read or written for such a drop.
  if (!inDateRange(statement.period.from) || !inDateRange(statement.period.to)) {
    return { fingerprint: "", oneDeviceNote: false, listingQuestions: [], done: false, outOfRange: true };
  }
  const host = assertCurrent ? new Proxy(deps.host, {
    get(target, key) {
      const member = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        assertCurrent();
        return Reflect.apply(member, target, args);
      };
    },
  }) : deps.host;
  if ((await storageRead(host, FIX_LISTING_KEY)) !== null) {
    const salt = await readSalt(host);
    const fingerprint = salt === undefined ? "" : fingerprintOf(salt, statement.clientCode);
    const account = salt === undefined ? undefined : await rememberedAccount(host, fingerprint, deps);
    // A remembered account can reach the check screen, which admits only recovery outside the repair.
    return { fingerprint, account, oneDeviceNote: false, listingQuestions: [], done: !!account, fixing: true };
  }
  const salt = await ensureSalt(host, deps.random, deps.locks, assertCurrent, onSaltWrite);
  assertCurrent?.();
  const fingerprint = fingerprintOf(salt, statement.clientCode);
  const pendingName = pendingCreateName(deps.locks, fingerprint);
  if (pendingName !== undefined) onPendingCreate?.(pendingName);
  const account = await rememberedAccount(host, fingerprint, deps);
  assertCurrent?.();
  const accountQuestion = account ? undefined : await accountChoices(host, fingerprint, deps);
  assertCurrent?.();
  // Each traded ISIN with its first trade's name (the name its card shows), in one pass, in ISIN order.
  const firstName = new Map<string, string>();
  for (const t of statement.trades) {
    const isin = statement.isinByName.get(t.name);
    if (isin !== undefined && !firstName.has(isin)) firstName.set(isin, t.name);
  }
  const traded = [...firstName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const listings = await readListings(host, traded.map(([isin]) => isin));
  // A card for each ISIN without a mapping, and for one whose listing isn't its own (its owner key
  // missing or stale, which confirming the same listing again claims, or another ISIN's, which only a
  // listing change can settle, as far as the change guard allows): the import needs it (§5).
  const listingQuestions: ListingQuestion[] = [];
  for (const [isin, name] of traded) {
    assertCurrent?.();
    const l = listings[isin];
    const owner = l && await listingOwner(host, l);
    if (!l) listingQuestions.push({ isin, name });
    else if (owner !== isin) listingQuestions.push({ isin, name, mapping: l, ...(owner === undefined ? { repairable: true } : {}) });
  }
  if ((await storageRead(host, FIX_LISTING_KEY)) !== null) {
    return { fingerprint, account, oneDeviceNote: false, listingQuestions: [], done: !!account, fixing: true };
  }
  return {
    fingerprint, listings, ...(account ? { account } : {}), ...(accountQuestion ? { accountQuestion } : {}),
    oneDeviceNote: accountQuestion !== undefined, listingQuestions, done: account !== undefined && listingQuestions.length === 0,
  };
}
