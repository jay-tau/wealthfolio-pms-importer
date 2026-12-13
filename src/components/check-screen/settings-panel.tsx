// The settings panel (spec §7.3, §5): the accounts this add-on keeps a saved history for, each with
// "Release the unfinished import" (spec §7.2's release of a batch that provably wrote nothing) and
// "Forget this account" behind a confirmation; and a sortable table of confirmed listings with
// their current status. Change checks again before opening the first run's listing card. Every
// outcome is read back by reading the panel again, and the page checks its drop again.

import { readWithinDeadline } from "../../host/read-deadline.ts";
import { previewListingFix, readListingFix, runListingFix } from "../../host/fix-listing.ts";
import { Button } from "@wealthfolio/ui";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  type HostAccount, type HostDeps, type ListingOption, type ListingSuggestions, type MappingStatus, type StoredListing, HostError, changeBlock, confirmListing, currentBseScrip, forgetAccount,
  listMappings, listingOwnerKey, readListing, readMappingDetails, readMappingStatuses, readRecord, readSettingsAccounts, releaseBatch, searchListings, serializeListing, suggestListings,
} from "../../host/index.ts";
import { ListingCard, type ListingPick } from "../first-run/listing-card.tsx";
import { TEXT } from "./texts.ts";
import { changeBlockText, changeText, forgetText, releaseText } from "./view.ts";

interface Row {
  account: HostAccount;
  /** The record's state, as the panel words it. */
  state: "history" | "unfinished" | "forgetting" | "unreadable";
  /** An open batch never handed to `import`: one release may clear. */
  releasable: boolean;
}

/** A fixed text: a host error's own, or a fixed sentence (never a thrown value's text). */
const errorText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");
type FixInput = NonNullable<Parameters<typeof runListingFix>[1]>;
type FixPreview = Extract<FixInput, { isin: string }>;
type FixFailure = Extract<Awaited<ReturnType<typeof runListingFix>>, { ok: false }>;

function fixFailure({ reason, waitMs }: FixFailure): string {
  if (reason === "delete-pending") return waitMs === undefined
    ? "A delete may still finish. Try again in a few minutes."
    : `A delete may still finish. Wait at least ${Math.ceil(waitMs / 60_000)} min, then try again.`;
  if (waitMs !== undefined) return `An import may still finish. Wait at least ${Math.ceil(waitMs / 60_000)} min, then try again.`;
  if (reason === "account-hidden") return "Unarchive or activate the account in Wealthfolio, then try again.";
  if (reason === "delete-incomplete") return "Wealthfolio didn’t confirm all the deletions. Use Finish fixing the listing to continue.";
  if (reason === "target-changed") return "The replacement asset changed in Wealthfolio. Pick the listing again.";
  if (reason === "linked-activity") return "Unlink or ungroup the imported activities in Wealthfolio, then try again.";
  if (reason === "name-pending") return "Wealthfolio is still saving a listing name. Try again.";
  if (reason === "review-accounts") return "The affected accounts changed. Review their current activities before continuing.";
  return changeText({ ok: false, reason });
}

const exchange = (row: MappingStatus) => row.listing.exchangeMic === "XBOM" ? "BSE" : "NSE";
const columns = ["Ticker", "Name", "Exchange", "ISIN", "Status/Action"] as const;
type Column = typeof columns[number];
const sortValue: Record<Column, (row: MappingStatus) => string> = {
  Ticker: (row) => row.listing.symbol,
  Name: (row) => row.name ?? "",
  Exchange: exchange,
  ISIN: (row) => row.isin,
  "Status/Action": (row) => row.locked ? TEXT.lockedListing : "Change",
};

type Confirmation = { ok: boolean; text: string };

function ConfirmationNotice({ result, isin, off, onDismiss }: { result: Confirmation; isin?: string; off: boolean; onDismiss: () => void }) {
  return (
    <div data-mapping={isin} className="flex items-baseline gap-2 text-sm">
      <p role={result.ok ? "status" : "alert"}>{isin ? `${isin} ` : ""}{result.text}</p>
      <button type="button" className="underline" disabled={off} onClick={onDismiss}>Dismiss</button>
    </div>
  );
}

/**
 * One confirmed listing and its change: "Change" first asks whether it can change; when it
 * can't, the fixed reason shows; when it can, the listing card searches by the ISIN, and the user may
 * search too; only the card's latest search shows. A confirmation's refusal stays on the card until
 * the next search or confirmation; a change closes it.
 */
function MappingRow({ deps, row, blocked, canFix, replacementPlan, reviewChoice, notChecked, off, hidden, confirmation, onOpen, onConfirmation, onBusy, rowReads, readSignal, onReadFailure, isCurrent, canOpen, onFix, dropId }: {
  deps: HostDeps;
  row: MappingStatus;
  blocked: boolean;
  canFix: boolean;
  replacementPlan?: string;
  reviewChoice?: ListingOption;
  notChecked: boolean;
  off: boolean;
  hidden: boolean;
  confirmation: Confirmation | undefined;
  onOpen: () => void;
  isCurrent: () => boolean;
  canOpen: () => boolean;
  onFix: (input: FixInput) => Promise<boolean>;
  dropId: number;
  onConfirmation: (result?: Confirmation) => void;
  /** Claims the page's write turn (true when granted), or gives it back. */
  onBusy: (busy: boolean, listingChanged?: boolean) => boolean;
  rowReads: RefObject<AbortController>;
  readSignal: () => AbortSignal | undefined;
  onReadFailure: () => void;
}) {
  const { isin, listing, name, locked, prices, bseScrip } = row;
  const [phase, setPhase] = useState<"idle" | "checking" | "open">("idle");
  const [said, setSaid] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<"change" | "fix" | "replacement">("change");
  const [preview, setPreview] = useState<FixPreview>();
  const [card, setCard] = useState<{ suggestions?: ListingSuggestions; pick?: ListingPick; searching: boolean; search: number; problem?: string }>({ searching: false, search: 0 });
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const rowRead = useRef<AbortController | undefined>(undefined);
  const expected = useRef<StoredListing | undefined>(undefined);
  const retired = useRef(false);
  useLayoutEffect(() => {
    retired.current = false;
    return () => {
      retired.current = true;
      latest.current++;
      rowRead.current?.abort();
    };
  }, []);
  useLayoutEffect(() => {
    latest.current++;
    rowRead.current?.abort();
    expected.current = undefined;
    setPhase("idle");
    setSaid(undefined);
    setPreview(undefined);
    setCard({ searching: false, search: 0 });
  }, [dropId]);
  const close = () => {
    latest.current++;
    rowRead.current?.abort();
    setPhase("idle");
    setPreview(undefined);
  };

  const startRead = () => {
    const id = ++latest.current;
    rowRead.current?.abort();
    const controller = new AbortController();
    rowRead.current = controller;
    const signal = rowReads.current.signal;
    const current = () => !retired.current && isCurrent() && latest.current === id;
    const cancel = () => { if (current()) close(); };
    signal.addEventListener("abort", cancel, { once: true });
    return { active: () => !controller.signal.aborted && current(), signal: controller.signal, finish: () => signal.removeEventListener("abort", cancel) };
  };

  const search = (run: (active: () => boolean) => Promise<ListingSuggestions>) => {
    const { active, finish } = startRead();
    setCard((c) => ({ ...c, searching: true, search: c.search + 1, problem: undefined }));
    run(active).then(
      (suggestions) => active() && setCard((c) => ({ ...c, suggestions, searching: false })),
      (e) => active() && setCard((c) => ({ ...c, suggestions: { options: [], searched: true }, searching: false, problem: errorText(e) })),
    ).finally(finish);
  };
  const open = async (mode: "change" | "fix" | "replacement") => {
    if (!canOpen()) return;
    const { active, finish } = startRead();
    expected.current = listing;
    setSaid(undefined);
    setMode(mode);
    setPhase("checking");
    onOpen();
    try {
      const block = mode === "replacement" ? undefined : await changeBlock(deps.host, listing, deps, active);
      if (!active()) return;
      if (mode === "fix" ? block !== "imported" : block !== undefined) {
        setSaid(block ? changeBlockText(block) : "This listing can now be changed. Read Wealthfolio again.");
        setPhase("idle");
        return;
      }
      setPhase("open");
      search((active) => suggestListings(deps.host, isin, "", undefined, undefined, active));
    } catch (e) {
      if (!active()) return;
      setSaid(errorText(e));
      setPhase("idle");
    } finally {
      finish();
    }
  };
  const reviewFix = async (option: ListingOption, savedText?: string) => {
    const before = expected.current;
    if (!before || !canOpen()) return;
    const { active, finish, signal } = startRead();
    setCard((c) => ({ ...c, searching: true, problem: undefined }));
    try {
      const result = await previewListingFix(deps, isin, before, option, signal, savedText);
      if (active()) {
        if (result.ok) {
          setPreview(result.value);
          if (savedText) setPhase("open");
        }
        else if (savedText) { setSaid(fixFailure(result)); close(); }
        else setCard((c) => ({ ...c, problem: fixFailure(result) }));
      }
    } catch (e) {
      if (active()) {
        if (savedText) { setSaid(errorText(e)); close(); }
        else setCard((c) => ({ ...c, problem: errorText(e) }));
      }
    } finally {
      if (active()) setCard((c) => ({ ...c, searching: false }));
      finish();
    }
  };
  const confirm = async (option: ListingOption) => {
    if (busy || !onBusy(true)) return;
    setBusy(true);
    setCard((c) => ({ ...c, problem: undefined }));
    const before = expected.current;
    let listingChanged = false;
    let mappingChanged = false;
    try {
      const r = await confirmListing(deps.host, deps.locks, isin, option, deps, { mapping: expected.current });
      listingChanged = r.ok;
      if (r.ok) close();
      onConfirmation({ ok: r.ok, text: changeText(r) });
      mappingChanged = !r.ok && r.reason === "changed";
    } catch (e) {
      onConfirmation({ ok: false, text: errorText(e) });
    } finally {
      // Read back this mapping before the page reconciles and refreshes Settings.
      try {
        const signal = readSignal();
        if (!signal || signal.aborted) return;
        const result = await readWithinDeadline(deps.clock, readListing(deps.host, isin).then((listing) => ({ listing })), signal);
        if (signal.aborted) return;
        if (!result) {
          onReadFailure();
          return;
        }
        const after = result.listing;
        if (after) listingChanged ||= !before || serializeListing(after) !== serializeListing(before);
        if (mappingChanged) {
          expected.current = after;
          if (after) search((active) => suggestListings(deps.host, isin, "", undefined, undefined, active));
          else close();
        }
      } finally {
        setBusy(false);
        onBusy(false, listingChanged);
      }
    }
  };

  return (
    <tbody data-mapping={hidden ? undefined : isin} className="border-t align-top">
      <tr>
        <th scope="row" className="px-2 py-2 text-start font-medium [overflow-wrap:anywhere]">{listing.symbol}</th>
        <td className="px-2 py-2 [overflow-wrap:anywhere]">{name}</td>
        <td className="px-2 py-2">{exchange(row)}</td>
        <td className="px-2 py-2">{isin}</td>
        <td className="px-2 py-2 [overflow-wrap:anywhere]">
          {locked && <p>{TEXT.lockedListing}</p>}
          {!locked && notChecked && <p>{TEXT.listingNotChecked}</p>}
          {prices?.symbols.map(({ provider, symbol }) => (
            <p key={provider} className="text-muted-foreground">{TEXT.listingPrices(symbol)} · {provider}</p>
          ))}
          {prices?.needsSave && <p className="text-muted-foreground">{TEXT.listingPriceSave}</p>}
          {!locked && !blocked && phase !== "open" && (
            <Button type="button" size="sm" variant="outline" aria-label={`Change listing for ${isin}`}
              data-change-listing disabled={off || phase === "checking"} onClick={() => void open("change")}>
              Change
            </Button>
          )}
          {locked && canFix && phase !== "open" && (
            <Button type="button" size="sm" variant="outline" aria-label={`Fix listing for ${isin}`}
              disabled={off || phase === "checking"} onClick={() => void open("fix")}>Fix listing…</Button>
          )}
          {replacementPlan && phase !== "open" && (
            <Button type="button" size="sm" variant="outline" disabled={off} onClick={() => void open("replacement")}>Pick another listing…</Button>
          )}
          {replacementPlan && reviewChoice && phase !== "open" && (
            <Button type="button" size="sm" variant="outline" disabled={off || phase === "checking"} onClick={() => {
              expected.current = listing;
              setSaid(undefined);
              setPhase("checking");
              void reviewFix(reviewChoice, replacementPlan);
            }}>Review affected accounts…</Button>
          )}
        </td>
      </tr>
      {(bseScrip || phase !== "idle" || said || confirmation) && (
        <tr>
          <td colSpan={columns.length} className="px-2 pb-2">
            <div className="flex flex-col gap-2">
              {bseScrip && (
                <p className="text-sm text-muted-foreground">The current exchange table lists BSE scrip {bseScrip} for this ISIN.</p>
              )}
              {phase === "checking" && <p role="status" className="text-sm text-muted-foreground">{TEXT.checkingChange}</p>}
              {phase === "open" && preview && (
                <div role="alertdialog" aria-label="Fix listing" className="flex flex-col gap-2 rounded border p-3">
                  <p className="font-medium">Switch from {listing.symbol} to {preview.option.listing?.symbol}?</p>
                  <p>Activities you entered separately stay. Edits and notes on imported activities are deleted with them.</p>
                  <p>Unarchive any accounts holding PMS trades before you continue.</p>
                  <p>Run Fix listing in one tab and close other Wealthfolio windows while it runs. A change in another tab can still land during the fix.</p>
                  <ul className="list-disc pl-5">
                    {preview.accounts.map(({ id, count, name }) => <li key={id}>{name} · {count} current {count === 1 ? "activity" : "activities"}</li>)}
                  </ul>
                  <p>Approval covers all activities from this add-on in these accounts at the time of deletion.</p>
                  <p>It then forgets their import history and switches the listing. After that, add the files from each account’s inception and import again.</p>
                  <div className="flex gap-2">
                    <Button type="button" variant="destructive" disabled={off} onClick={() => void onFix(preview).then((saved) => { if (saved) close(); })}>Delete and fix</Button>
                    <Button type="button" variant="outline" disabled={off} onClick={close}>Keep it as it is</Button>
                  </div>
                </div>
              )}
              {phase === "open" && !preview && (
                <div className="flex flex-col gap-2">
                  <ListingCard
                    isin={isin}
                    name={listing.symbol}
                    currentListing={listing}
                    reviewFirst={mode === "fix"}
                    suggestions={card.suggestions}
                    searching={card.searching}
                    searchId={card.search}
                    pick={card.pick}
                    onPick={(pick) => setCard((current) => ({ ...current, pick }))}
                    busy={off || busy}
                    problem={confirmation?.text ?? card.problem}
                    onSearch={(text) => {
                      if (!canOpen()) return;
                      onConfirmation();
                      search((active) => searchListings(deps.host, isin, text, "", undefined, active));
                    }}
                    onConfirm={(option) => {
                      if (mode === "replacement") {
                        if (replacementPlan) void onFix({ replacement: option, expected: replacementPlan }).then((saved) => { if (saved) close(); });
                      } else if (mode === "fix") void reviewFix(option);
                      else void confirm(option);
                    }}
                  />
                  <div>
                    <Button type="button" variant="outline" disabled={off || busy} onClick={() => {
                      onConfirmation();
                      close();
                    }}>{TEXT.closeChange}</Button>
                  </div>
                </div>
              )}
              {said && <p role="status" className="text-sm">{said}</p>}
              {phase === "idle" && confirmation && <ConfirmationNotice result={confirmation} off={off} onDismiss={() => onConfirmation()} />}
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}

type SettingsAccounts = Awaited<ReturnType<typeof readSettingsAccounts>>;

/** The accounts Wealthfolio lists that have a record of this add-on, read afresh. */
function readRows({ records }: SettingsAccounts): Row[] {
  const rows: Row[] = [];
  for (const { account, read: r } of records) {
    if (r.kind === "none") continue;
    if (r.kind === "unreadable") rows.push({ account, state: "unreadable", releasable: false });
    else {
      const batch = r.record.batch;
      const state = r.record.forgetting ? "forgetting" : batch ? "unfinished" : "history";
      rows.push({ account, state, releasable: batch !== undefined && batch.submittedAt === undefined && !r.record.forgetting });
    }
  }
  return rows;
}

export type SettingsRefresh = {
  read: () => Promise<unknown>;
  abort: () => void;
};

export function SettingsPanel({ deps, disabled, writing, registerRefresh, listingRechecking, dropId, onBusy, isCurrent, canOpen }: {
  deps: HostDeps;
  /** An import is running: nothing here can be pressed. */
  disabled: boolean;
  writing: boolean;
  registerRefresh: (refresh: SettingsRefresh) => void;
  listingRechecking: boolean;
  dropId: number;
  isCurrent: () => boolean;
  canOpen: () => boolean;
  /**
   * Claims the page's write turn before an action writes (true when granted: no import is running),
   * and gives it back after: Settings' writes and Import never overlap.
   */
  onBusy: (busy: boolean, listingChanged?: boolean) => boolean;
  /** Something here changed what's stored (a release, a Forget, a listing): the page checks its drop again. */
}) {
  const [rows, setRows] = useState<Row[] | null | undefined>(undefined);
  const [base, setBase] = useState<{
    accounts?: SettingsAccounts;
    accountBlock?: SettingsAccounts["block"];
    mappings: Awaited<ReturnType<typeof listMappings>>;
    signal: AbortSignal;
  }>();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof readMappingStatuses>>>();
  const [listingsFailed, setListingsFailed] = useState(false);
  const [sort, setSort] = useState<{ column: Column; ascending: boolean }>({ column: "Ticker", ascending: true });
  /** A listing change is being confirmed: the panel is busy (it writes). */
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  /**
   * The account whose Forget is being confirmed, by its ID (kept in this component's state, never put
   * in the page): a read that adds or drops rows above it can't move the confirmation to another.
   */
  const [confirming, setConfirming] = useState<string | undefined>(undefined);
  /** An outcome, and the account it's about (kept here, never in the page). */
  const [outcome, setOutcome] = useState<{ account: string; text: string } | undefined>(undefined);
  const [confirmation, setConfirmation] = useState<(Confirmation & { isin: string }) | undefined>(undefined);
  const [accountReadBackFailed, setAccountReadBackFailed] = useState(false);
  const [listingReadBackFailed, setListingReadBackFailed] = useState(false);
  const [savedFix, setSavedFix] = useState<Awaited<ReturnType<typeof readListingFix>>>();
  const [fixReadFailed, setFixReadFailed] = useState(false);
  const [fixNotice, setFixNotice] = useState<Confirmation>();
  const [needsAccountReview, setNeedsAccountReview] = useState(false);
  const refresh = useRef<AbortController | undefined>(undefined);
  const rowReads = useRef(new AbortController());
  const lifetime = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    const mounted = new AbortController();
    lifetime.current = mounted;
    return () => {
      mounted.abort();
      refresh.current?.abort();
    };
  }, []);

  useLayoutEffect(() => {
    setConfirmation(undefined);
  }, [dropId]);

  const read = useCallback(() => {
    if (!lifetime.current || lifetime.current.signal.aborted) return;
    refresh.current?.abort();
    const controller = new AbortController();
    refresh.current = controller;
    setStatus(undefined);
    const { signal } = controller;
    let accountBlock: SettingsAccounts["block"];
    return Promise.all([
      readWithinDeadline(deps.clock, (readSignal) => readSettingsAccounts(deps.host, deps, readSignal, (block) => { accountBlock = block; }), signal).then((accounts) => {
        if (!signal.aborted) setRows(accounts ? readRows(accounts) : null);
        return accounts;
      }),
      readWithinDeadline(deps.clock, (readSignal) => listMappings(deps.host, readSignal), signal).then((mappings) => {
        if (!signal.aborted) setListingsFailed(mappings === undefined);
        return mappings;
      }),
      readWithinDeadline(deps.clock, () => readListingFix(deps.host).then((fix) => ({ fix })), signal).then((result) => {
        if (!signal.aborted) {
          if (result) setSavedFix(result.fix);
          setFixReadFailed(!result);
        }
      }),
    ]).then(([accounts, mappings]) => {
      if (!signal.aborted && mappings) setBase({ accounts, mappings, accountBlock, signal });
    });
  }, [deps]);

  useEffect(() => { void read(); }, [read]);

  useLayoutEffect(() => {
    registerRefresh({
      read: async () => read(),
      abort: () => {
        refresh.current?.abort();
        rowReads.current.abort();
        rowReads.current = new AbortController();
      },
    });
  }, [read, registerRefresh]);

  useEffect(() => {
    if (writing || !base?.mappings.length || base.signal.aborted) return;
    const scan = new AbortController();
    const abort = () => scan.abort();
    base.signal.addEventListener("abort", abort, { once: true });
    const matched = new Set<string>();
    void readWithinDeadline(deps.clock, (signal) => readMappingStatuses(deps.host, base.mappings, base.accounts, signal, (key) => matched.add(key)), scan.signal).then((result) => {
      if (scan.signal.aborted) return;
      setStatus({
        rows: result?.rows ?? base.mappings.map(({ isin, listing }) => ({
          isin, listing, profileRead: false,
          locked: listing.assetId !== undefined || matched.has(listingOwnerKey(listing.exchangeMic, listing.symbol)),
        })),
        block: base.accountBlock ?? (result ? result.block : "unprovable"),
      });
      if (!result) return;
      return readWithinDeadline(deps.clock, (signal) => {
        const show = (isin: string, details: Partial<MappingStatus>) => {
          if (!signal.aborted) setStatus((current) => current && {
            ...current, rows: current.rows.map((row) => row.isin === isin ? { ...row, ...details } : row),
          });
        };
        return Promise.all([
          readMappingDetails(deps.host, result.rows, (row) => show(row.isin, row), signal),
          ...result.rows.map(async ({ isin, listing }) => {
            signal.throwIfAborted();
            const bseScrip = await currentBseScrip(deps.host, isin, listing);
            if (bseScrip) show(isin, { bseScrip });
          }),
        ]);
      }, scan.signal);
    });
    return () => {
      base.signal.removeEventListener("abort", abort);
      scan.abort();
    };
  }, [base, deps, writing]);

  const act = async (accountId: string, run: () => Promise<string>) => {
    if (busy || !onBusy(true)) return;
    setConfirmation(undefined);
    setBusy(true);
    setConfirming(undefined);
    const signal = lifetime.current?.signal;
    try {
      setOutcome({ account: accountId, text: await run() });
    } catch (e) {
      setOutcome({ account: accountId, text: errorText(e) });
    } finally {
      try {
        if (signal && !signal.aborted) {
          const result = await readWithinDeadline(deps.clock, readRecord(deps.host, accountId, deps), signal);
          if (!signal.aborted) setAccountReadBackFailed(!result);
        }
      } finally {
        setBusy(false);
        onBusy(false);
      }
    }
  };
  /** A listing change's turn: the page's first, then the panel's own busy state. */
  const changeTurn = (b: boolean, listingChanged?: boolean) => {
    if (b && !onBusy(true)) return false;
    if (b) setConfirmation(undefined);
    if (!b) onBusy(false, listingChanged);
    setChanging(b);
    return true;
  };

  const fix = async (input?: FixInput) => {
    if (!changeTurn(true)) return false;
    setFixNotice(undefined);
    let changed = false;
    let saved = false;
    try {
      const result = await runListingFix(deps, input);
      changed = result.ok;
      setNeedsAccountReview(!result.ok && result.reason === "review-accounts");
      const text = !result.ok ? fixFailure(result) : result.value.accountsClear
        ? "Listing fixed. Add the files from each affected account’s inception and import again."
        : "Listing fixed. The add-on couldn’t confirm the affected accounts were still clear. Check them in Wealthfolio before importing again.";
      setFixNotice({ ok: result.ok, text });
    } catch (e) {
      setFixNotice({ ok: false, text: errorText(e) });
    } finally {
      try {
        const signal = lifetime.current?.signal;
        if (signal && !signal.aborted) {
          const isin = input && "isin" in input ? input.isin : savedFix?.plan.isin;
          const result = await readWithinDeadline(deps.clock, async () => {
            const pending = await readListingFix(deps.host);
            if (isin) await readListing(deps.host, isin);
            return { pending };
          }, signal);
          if (!signal.aborted) {
            if (result) setSavedFix(result.pending);
            saved = !!result?.pending;
            setFixReadFailed(!result);
          }
        }
      } finally {
        changeTurn(false, changed);
      }
    }
    return changed || saved;
  };

  const visibleConfirmation = listingRechecking && confirmation?.ok ? undefined : confirmation;
  const off = disabled || busy || changing;
  const accountsFailed = rows === null || accountReadBackFailed;
  const value = sortValue[sort.column];
  const plainRows = base?.mappings.map(({ isin, listing }) => ({ isin, listing, locked: listing.assetId !== undefined }));
  const mappings = [...(status?.rows ?? plainRows ?? [])].sort((a, b) =>
    (sort.ascending ? 1 : -1) * value(a).localeCompare(value(b)) || a.isin.localeCompare(b.isin));
  const block = listingsFailed || savedFix ? undefined : status?.block;
  const notChecked = block === "unprovable";
  const archivedHistory = base?.accounts?.records.some(({ account, read }) => account.isArchived && read.kind !== "none");
  const blocked = !!savedFix || fixReadFailed || status === undefined || (block !== undefined && !notChecked);
  const canForget = (id: string, state: Row["state"]) => !fixReadFailed &&
    (!savedFix || (state === "forgetting" && !savedFix.plan.accounts.some((a) => a.id === id)));

  return (
    <section aria-label={TEXT.settingsTitle} aria-busy={disabled || busy || changing} className="flex flex-col gap-3 border-t pt-4">
      <h2 className="font-medium">{TEXT.settingsTitle}</h2>
      <p className="text-sm text-muted-foreground">{TEXT.settingsIntro}</p>
      {accountsFailed && <p role="alert" className="text-destructive text-sm">{TEXT.accountsReadFailed}</p>}
      {rows && rows.length === 0 && <p className="text-sm">{TEXT.noAccounts}</p>}
      <ul className="flex flex-col gap-3" aria-label={TEXT.accountsList}>
        {(rows ?? []).map(({ account, state, releasable }) => (
          <li key={account.id} className="flex flex-col gap-2">
            <span>
              <span className="whitespace-pre-wrap break-words">{account.name}</span>
              {state !== "history" && <span className="text-muted-foreground text-sm"> ({state === "unfinished" ? TEXT.unfinished : state === "forgetting" ? TEXT.forgetting : TEXT.unreadableRecord})</span>}
            </span>
            <div className="flex flex-wrap gap-2">
              {releasable && (
                <Button type="button" variant="outline" disabled={off} onClick={() => void act(account.id, async () => releaseText(await releaseBatch(deps, account.id)))}>
                  {TEXT.release}
                </Button>
              )}
              <Button type="button" variant="outline" disabled={off || !canForget(account.id, state)} onClick={() => setConfirming(account.id)}>
                {TEXT.forget}
              </Button>
            </div>
            {confirming === account.id && canForget(account.id, state) && (
              <div role="alertdialog" aria-label={TEXT.forgetConfirmTitle} className="flex flex-col gap-2 rounded border p-3">
                <p className="font-medium">{TEXT.forgetConfirmTitle}</p>
                <p className="text-sm">{TEXT.forgetConfirm}</p>
                <div className="flex gap-2">
                  <Button type="button" variant="destructive" disabled={off} onClick={() => void act(account.id, async () => forgetText(await forgetAccount(deps, account.id)))}>
                    {TEXT.forgetYes}
                  </Button>
                  <Button type="button" variant="outline" disabled={off} onClick={() => setConfirming(undefined)}>
                    {TEXT.forgetNo}
                  </Button>
                </div>
              </div>
            )}
            {outcome?.account === account.id && <p role="status" className="text-sm">{outcome.text}</p>}
          </li>
        ))}
      </ul>
      {/* An outcome for an account the panel no longer lists (forgotten): still said. */}
      {outcome && !(rows ?? []).some((r) => r.account.id === outcome.account) && <p role="status" className="text-sm">{outcome.text}</p>}
      <h3 className="font-medium">{TEXT.listingsTitle}</h3>
      {fixReadFailed && <p role="alert">Couldn't read the saved listing repair. Use Read Wealthfolio again.</p>}
      {savedFix && (
        <div className="flex flex-col gap-2">
          <p>Finish switching {savedFix.plan.old.symbol} to {savedFix.plan.option.listing?.symbol}.</p>
          <div><Button type="button" variant="outline" disabled={off || fixReadFailed} onClick={() => void fix()}>Finish fixing the listing</Button></div>
        </div>
      )}
      {fixNotice && <ConfirmationNotice result={fixNotice} off={off} onDismiss={() => setFixNotice(undefined)} />}
      {(listingsFailed || listingReadBackFailed) && <p role="alert" className="text-destructive text-sm">{TEXT.listingsReadFailed}</p>}
      {visibleConfirmation && (listingsFailed || !mappings.some(({ isin }) => isin === visibleConfirmation.isin)) && (
        <ConfirmationNotice result={visibleConfirmation} isin={visibleConfirmation.isin} off={off} onDismiss={() => setConfirmation(undefined)} />
      )}
      {base && !listingsFailed && mappings.length === 0 && <p className="text-sm">{TEXT.noListings}</p>}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        {block && <p role="status">{notChecked
          ? archivedHistory ? "Unarchive the account in Wealthfolio before changing or fixing listings." : TEXT.listingChangesUnproven
          : changeBlockText(block)}</p>}
        <button type="button" className="underline" disabled={off} onClick={() => {
          if (!canOpen()) return;
          setAccountReadBackFailed(false);
          setListingReadBackFailed(false);
          void read();
        }}>{TEXT.readAgain}</button>
      </div>
      {!listingsFailed && mappings.some((row) => row.locked) && <p className="text-sm text-muted-foreground">{TEXT.listingPriceHelp}</p>}
      {mappings.length > 0 && <div style={{ minWidth: 0, overflowX: "auto" }} hidden={listingsFailed} role="region" aria-label={TEXT.listingsTitle} tabIndex={0}>
        <table className="w-full text-sm" aria-label={TEXT.listingsTitle}>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column} scope="col" className="whitespace-nowrap px-2 py-2 text-start" aria-sort={sort.column === column ? (sort.ascending ? "ascending" : "descending") : undefined}>
                  <button type="button" className="font-medium underline underline-offset-2" disabled={off || listingsFailed}
                    onClick={() => setSort({ column, ascending: sort.column !== column || !sort.ascending })}>
                    {column}{sort.column === column && <span aria-hidden="true">{sort.ascending ? " ↑" : " ↓"}</span>}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          {mappings.map((row) => {
            const { isin } = row;
            return <MappingRow key={isin} deps={deps} row={row} blocked={blocked} canFix={!blocked && !block} notChecked={notChecked} off={off || listingsFailed} hidden={listingsFailed} isCurrent={isCurrent} canOpen={canOpen} dropId={dropId} onBusy={changeTurn} rowReads={rowReads} readSignal={() => lifetime.current?.signal} onReadFailure={() => setListingReadBackFailed(true)}
              onFix={fix}
              replacementPlan={!fixReadFailed && savedFix?.plan.isin === isin && serializeListing(row.listing) === serializeListing(savedFix.plan.old) ? savedFix.text : undefined}
              reviewChoice={needsAccountReview ? savedFix?.plan.option : undefined}
              confirmation={visibleConfirmation?.isin === isin ? visibleConfirmation : undefined}
              onOpen={() => setConfirmation(undefined)}
              onConfirmation={(result) => setConfirmation((previous) =>
                result ? { ...result, isin } : previous?.isin === isin ? undefined : previous
              )}
            />;
          })}
        </table>
      </div>}
    </section>
  );
}
