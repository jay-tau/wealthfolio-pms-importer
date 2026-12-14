// The settings panel (spec §7.3, §5): the accounts this add-on keeps a saved history for, each with
// "Release the unfinished import" (spec §7.2's release of a batch that provably wrote nothing) and
// "Forget this account" behind a confirmation; and a sortable table of confirmed listings with
// their current status. Change checks again before opening the first run's listing card. Every
// outcome is read back by reading the panel again, and the page checks its drop again.

import { readWithinDeadline } from "../../host/read-deadline.ts";
import { type FixReason, type ForgottenAccount, type ListingFixReview, reviewListingFix, runListingFix } from "../../host/fix-listing.ts";
import { Button } from "@wealthfolio/ui";
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  type HostAccount, type HostDeps, type ListingOption, type ListingSuggestions, type MappingStatus, type RecordRead, type StoredListing, HostError, changeBlock, confirmListing, currentBseScrip, forgetAccount,
  listMappings, listingOwnerKey, readListing, readMappingDetails, readMappingStatuses, readRecord, readSettingsAccounts, releaseBatch, sameListing, searchListings, serializeListing, suggestListings,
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
function fixFailure(reason: FixReason, inGuide = true): string {
  if (reason === "archived") return "Review the archived accounts before switching. Choose Check again.";
  if (reason === "open-batch") return `Finish or release the unfinished import. If that fails after you delete this add-on’s activities, use Forget this account… after any required wait. Then ${inGuide ? "choose Check again" : "press Continue again"}.`;
  if (reason === "account-hidden") return "Unarchive or activate the account in Wealthfolio, then check again.";
  if (reason === "activities-remain") return "Imported activities remain. Choose Check again to see what’s left.";
  if (reason === "target-changed") return "The replacement changed in Wealthfolio. Pick the listing again.";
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
  "Status/Action": (row) => row.locked ? TEXT.lockedListing : row.archiveReview ? "Fix listing" : "Change",
};

type Confirmation = { ok: boolean; text: string; cleanupWarning?: true };
type FixNotice = {
  target: StoredListing;
  accounts: ForgottenAccount[];
  pending: ForgottenAccount[];
  state?: "unknown" | "written" | "other" | "verified";
  cleanupWarning?: true;
};

const fixText = {
  unknown: "The listing switch may not have been saved. Press Read Wealthfolio again to see the listing.",
  written: "The replacement listing was found. Its final checks are still unverified.",
  other: "The selected replacement wasn’t found. Check the listing before importing.",
  verified: "Listing fixed.",
};

const fixReadState = (target: StoredListing, current: StoredListing | undefined) =>
  current && sameListing(target, current) ? "written" : "other";

function ConfirmationNotice({ result, reimport, isin, off, onDismiss }: { result?: Confirmation; reimport?: string; isin?: string; off: boolean; onDismiss: () => void }) {
  return (
    <div data-mapping={isin} className="flex items-baseline gap-2 text-sm">
      <div>
        {result && <p role={result.ok ? "status" : "alert"}>{isin ? `${isin} ` : ""}{result.text}</p>}
        {result?.cleanupWarning && <p role="alert">Ownership records for the old listing or asset may still be saved.</p>}
        {reimport && <p role="alert">{!result && isin ? `${isin} ` : ""}{reimport}</p>}
      </div>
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
function MappingRow({ deps, row, blocked, canFix, notChecked, off, hidden, confirmation, fixNotice, onFixNotice, onAccountsRead, onOpen, onConfirmation, onBusy, rowReads, readSignal, onReadFailure, isCurrent, canOpen, dropId }: {
  deps: HostDeps;
  row: MappingStatus;
  blocked: boolean;
  canFix: boolean;
  notChecked: boolean;
  off: boolean;
  hidden: boolean;
  confirmation: Confirmation | undefined;
  fixNotice: ReactNode;
  onFixNotice: (notice: FixNotice) => void;
  onAccountsRead: (snapshot: SettingsAccounts, signal: AbortSignal, turnSignal?: AbortSignal) => void;
  onOpen: () => void;
  isCurrent: () => boolean;
  canOpen: () => boolean;
  dropId: number;
  onConfirmation: (result?: Confirmation) => void;
  /** Claims the page's write turn (true when granted), or gives it back. */
  onBusy: (busy: boolean, listingChanged?: boolean) => boolean;
  rowReads: RefObject<AbortController>;
  readSignal: () => AbortSignal | undefined;
  onReadFailure: () => void;
}) {
  const { isin, listing, name, locked, archiveReview, prices, bseScrip } = row;
  const [phase, setPhase] = useState<"idle" | "checking" | "open">("idle");
  const showFix = (locked || archiveReview) && canFix && phase !== "open";
  const [said, setSaid] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<"change" | "fix">("change");
  const [preview, setPreview] = useState<ListingFixReview>();
  const needsArchiveReview = preview && preview.archived.length > 0 && !preview.archivedAcknowledged;
  const remaining = preview?.accounts.some(({ count }) => count > 0);
  const history = preview?.accounts.filter(({ savedHistory }) => savedHistory) ?? [];
  const otherActivities = history.filter((account) => account.otherActivities);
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
    const turnSignal = rowReads.current.signal;
    const current = () => !retired.current && isCurrent() && latest.current === id;
    const cancel = () => { if (current()) close(); };
    turnSignal.addEventListener("abort", cancel, { once: true });
    return { active: () => !controller.signal.aborted && current(), signal: controller.signal, turnSignal, finish: () => turnSignal.removeEventListener("abort", cancel) };
  };

  const search = (run: (active: () => boolean) => Promise<ListingSuggestions>) => {
    const { active, finish } = startRead();
    setCard((c) => ({ ...c, searching: true, search: c.search + 1, problem: undefined }));
    run(active).then(
      (suggestions) => active() && setCard((c) => ({ ...c, suggestions, searching: false })),
      (e) => active() && setCard((c) => ({ ...c, suggestions: { options: [], searched: true }, searching: false, problem: errorText(e) })),
    ).finally(finish);
  };
  const open = async (mode: "change" | "fix") => {
    if (!canOpen()) return;
    const { active, finish } = startRead();
    expected.current = listing;
    setSaid(undefined);
    setMode(mode);
    setPhase("checking");
    onOpen();
    try {
      const block = await changeBlock(deps.host, listing, deps, active);
      if (!active()) return;
      if (mode === "fix" ? block !== "imported" && block !== "archived" : block !== undefined) {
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
  const reviewFix = async (option: ListingOption) => {
    const before = expected.current;
    if (!before || !canOpen()) return;
    const { active, finish, signal, turnSignal } = startRead();
    setCard((c) => ({ ...c, searching: true, problem: undefined }));
    try {
      const result = await reviewListingFix(deps, {
        isin, old: before, option, accounts: preview?.accounts ?? [],
        archived: preview?.archived ?? [], archivedAcknowledged: preview?.archivedAcknowledged ?? false,
      }, signal, (snapshot) => { if (active()) onAccountsRead(snapshot, signal, turnSignal); });
      if (!active()) return;
      if (result.ok) setPreview(result.value);
      else setCard((c) => ({ ...c, problem: fixFailure(result.reason, preview !== undefined) }));
    } catch (e) {
      if (active()) setCard((c) => ({ ...c, problem: errorText(e) }));
    } finally {
      if (active()) setCard((c) => ({ ...c, searching: false }));
      finish();
    }
  };
  const confirm = async (option: ListingOption, review?: ListingFixReview) => {
    if (busy || !onBusy(true)) return;
    setBusy(true);
    setCard((c) => ({ ...c, problem: undefined }));
    const before = expected.current;
    let listingChanged = false;
    let mappingChanged = false;
    const target = review && option.listing;
    let fix: Awaited<ReturnType<typeof runListingFix>> | undefined;
    const reportFix = (state: FixNotice["state"], cleanupWarning?: true) => {
      if (!target || !fix) return;
      const pending = "pending" in fix && fix.pending ? [fix.pending] : [];
      const hasOutcome = fix.mappingWrite || fix.completed.length > 0;
      if (hasOutcome || pending.length) onFixNotice({ target, accounts: fix.completed, pending, state: hasOutcome ? state : undefined, cleanupWarning });
    };
    try {
      if (review) {
        const signal = rowReads.current.signal;
        fix = await runListingFix(deps, review, (snapshot) => onAccountsRead(snapshot, signal));
        listingChanged = fix.ok;
        if (fix.ok) {
          close();
          reportFix("verified", fix.value.cleanupWarning);
        } else {
          const problem = "error" in fix ? errorText(fix.error) : fixFailure(fix.reason);
          setCard((c) => ({ ...c, problem }));
          reportFix("unknown");
        }
      } else {
        const r = await confirmListing(deps.host, deps.locks, isin, option, deps, { mapping: expected.current });
        listingChanged = r.ok;
        if (r.ok) close();
        onConfirmation({ ok: r.ok, text: changeText(r), cleanupWarning: r.ok ? r.cleanupWarning : undefined });
        mappingChanged = !r.ok && r.reason === "changed";
      }
    } catch (e) {
      if (review) setCard((c) => ({ ...c, problem: errorText(e) }));
      else onConfirmation({ ok: false, text: errorText(e) });
    } finally {
      // Read back this mapping before the page reconciles and refreshes Settings.
      try {
        const signal = readSignal();
        if (!signal || signal.aborted) return;
        const result = await readWithinDeadline(deps.clock, readListing(deps.host, isin).then((listing) => ({ listing })), signal);
        if (signal.aborted) return;
        if (!result) {
          if (fix?.mappingWrite) close();
          onReadFailure();
          return;
        }
        const after = result.listing;
        const moved = after !== undefined && (!before || serializeListing(after) !== serializeListing(before));
        if (target && !listingChanged) reportFix(fixReadState(target, after));
        if (review && moved) close();
        listingChanged ||= moved;
        if (mappingChanged && !review) {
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
          {archiveReview && <p>{showFix ? changeBlockText("archived") : TEXT.archivedMayHoldTrades}</p>}
          {!locked && notChecked && <p>{TEXT.listingNotChecked}</p>}
          {prices?.symbols.map(({ provider, symbol }) => (
            <p key={provider} className="text-muted-foreground">{TEXT.listingPrices(symbol)} · {provider}</p>
          ))}
          {prices?.needsSave && <p className="text-muted-foreground">{TEXT.listingPriceSave}</p>}
          {!locked && !archiveReview && !blocked && phase !== "open" && (
            <Button type="button" size="sm" variant="outline" aria-label={`Change listing for ${isin}`}
              data-change-listing disabled={off || phase === "checking"} onClick={() => void open("change")}>
              Change
            </Button>
          )}
          {showFix && (
            <Button type="button" size="sm" variant="outline" aria-label={`Fix listing for ${isin}`}
              disabled={off || phase === "checking"} onClick={() => void open("fix")}>Fix listing…</Button>
          )}
        </td>
      </tr>
      {(bseScrip || phase !== "idle" || said || confirmation || fixNotice) && (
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
                  {preview.archived.length > 0 && (
                    <fieldset className="flex flex-col gap-2">
                      <legend className="font-medium">Archived accounts</legend>
                      <ul className="list-disc pl-5">{preview.archived.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
                      <p>Unarchive these accounts in Wealthfolio and choose Check again, or confirm that they hold no PMS trades.</p>
                      <label className="flex items-start gap-2">
                        <input type="checkbox" checked={preview.archivedAcknowledged} disabled={off || card.searching}
                          onChange={(event) => setPreview({ ...preview, archivedAcknowledged: event.currentTarget.checked })} />
                        None of these archived accounts holds PMS trades
                      </label>
                    </fieldset>
                  )}
                  {!needsArchiveReview && (
                    <>
                      {preview.accounts.length > 0 && <ul className="list-disc pl-5">
                        {preview.accounts.map(({ id, count, name, savedHistory }) =>
                          <li key={id}><span>{name} · {count} {count === 1 ? "imported activity" : "imported activities"} remaining</span>{savedHistory && " · saved PMS history"}</li>)}
                      </ul>}
                      {remaining ? (
                        <>
                          <p>Deleting an activity also deletes any activities linked to it, even in other accounts. Leave alone any group containing an activity you want to keep.</p>
                          <p>In Wealthfolio, open <strong>Activities</strong> and use the <strong>Account</strong> filter for each account above. In <strong>Edit mode</strong>, select only the activities imported by this add-on. Choose <strong>Delete</strong>, then <strong>Save</strong>.</p>
                          <p>Leave activities you entered separately unselected and unlinked so they stay. Edits and notes on imported activities go with them.</p>
                        </>
                      ) : history.length > 0 && (
                        <>
                          <p>Forget the saved PMS history for {history.map(({ name }) => name).join(", ")} and switch the listing. Your account choices stay.</p>
                          <p>{otherActivities.length > 0 && `Other activities remain in ${otherActivities.map(({ name }) => name).join(", ")}. `}Manual entries and other imports block re-import. Move them to another Wealthfolio account before re-importing.</p>
                        </>
                      )}
                      {history.length > 0 &&
                        <p>If the guide closes after you delete the imports, use <strong>Forget this account…</strong> for the accounts marked as having saved PMS history. Then use <strong>Change</strong> if available, or open <strong>Fix listing…</strong> again.</p>}
                    </>
                  )}
                  {card.problem && <p role="alert" className="text-sm text-destructive">{card.problem}</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" disabled={off || card.searching} onClick={() => void reviewFix(preview.option)}>Check again</Button>
                    {!needsArchiveReview && !remaining && !card.problem &&
                      <Button type="button" variant="destructive" disabled={off || card.searching} onClick={() => void confirm(preview.option, preview)}>
                        {history.length > 0 ? "Forget and switch listing" : "Switch listing"}
                      </Button>}
                    <Button type="button" variant="outline" disabled={off} onClick={close}>Close</Button>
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
                    onConfirm={(option) => { if (mode === "fix") void reviewFix(option); else void confirm(option); }}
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
              {fixNotice}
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
  const [fixNotices, setFixNotices] = useState<Record<string, FixNotice>>({});
  const pendingForgets = useRef<ForgottenAccount[]>([]);
  const [accountReadBackFailed, setAccountReadBackFailed] = useState(false);
  const [listingReadBackFailed, setListingReadBackFailed] = useState(false);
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

  useLayoutEffect(() => {
    pendingForgets.current = Object.values(fixNotices).flatMap((notice) => notice.pending);
  }, [fixNotices]);

  const resolvePending = useCallback(({ records }: SettingsAccounts, signal: AbortSignal, turnSignal?: AbortSignal) => {
    if (signal.aborted || turnSignal?.aborted) return;
    const kinds = new Map(records.map(({ account, read }) => [account.id, read.kind]));
    if (kinds.size !== records.length) return;
    const reconcile = (kindOf: (account: ForgottenAccount) => RecordRead["kind"] | undefined) => {
      setFixNotices((current) => {
        let next = current;
        for (const [isin, notice] of Object.entries(current)) {
          if (!notice.pending.length) continue;
          const accounts = new Map(notice.accounts.map((account) => [account.id, account]));
          const pending: ForgottenAccount[] = [];
          for (const account of notice.pending) {
            const kind = kindOf(account);
            if (kind === "none") accounts.set(account.id, account);
            else if (kind !== "ok") pending.push(account);
          }
          if (pending.length === notice.pending.length) continue;
          if (next === current) next = { ...current };
          if (notice.state || accounts.size || pending.length) next[isin] = { ...notice, accounts: [...accounts.values()], pending };
          else delete next[isin];
        }
        return next;
      });
    };
    reconcile(({ id }) => kinds.get(id));
    const missing = new Set(pendingForgets.current.filter(({ id }) => !kinds.has(id)));
    const ids = new Set([...missing].map(({ id }) => id));
    for (const id of ids) {
      void readWithinDeadline(deps.clock, () => readRecord(deps.host, id, deps), signal, turnSignal).then((read) => {
        if (!read || read.kind === "unreadable" || signal.aborted || turnSignal?.aborted || lifetime.current?.signal.aborted) return;
        reconcile((account) => account.id === id && missing.has(account) ? read.kind : undefined);
      });
    }
  }, [deps]);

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
        if (!signal.aborted) {
          setRows(accounts ? readRows(accounts) : null);
          if (accounts) resolvePending(accounts, signal);
        }
        return accounts;
      }),
      readWithinDeadline(deps.clock, (readSignal) => listMappings(deps.host, readSignal), signal).then((mappings) => {
        if (!signal.aborted) setListingsFailed(mappings === undefined);
        return mappings;
      }),
    ]).then(([accounts, mappings]) => {
      if (signal.aborted || !mappings) return;
      setBase({ accounts, mappings, accountBlock, signal });
      setFixNotices((current) => {
        const pending = Object.entries(current).filter(([, notice]) => notice.state === "unknown");
        if (!pending.length) return current;
        const next = { ...current };
        for (const [isin, notice] of pending) {
          next[isin] = { ...notice, state: fixReadState(notice.target, mappings.find((row) => row.isin === isin)?.listing) };
        }
        return next;
      });
    });
  }, [deps, resolvePending]);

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

  const visibleConfirmation = listingRechecking && confirmation?.ok ? undefined : confirmation;
  const off = disabled || busy || changing;
  const accountsFailed = rows === null || accountReadBackFailed;
  const value = sortValue[sort.column];
  const plainRows = base?.mappings.map(({ isin, listing }) => ({ isin, listing, locked: listing.assetId !== undefined }));
  const mappings = [...(status?.rows ?? plainRows ?? [])].sort((a, b) =>
    (sort.ascending ? 1 : -1) * value(a).localeCompare(value(b)) || a.isin.localeCompare(b.isin));
  const block = listingsFailed ? undefined : status?.block;
  const notChecked = block === "unprovable";
  const blocked = status === undefined || (block !== undefined && !notChecked);
  const renderFixNotice = (isin: string, label = false) => {
    const notice = fixNotices[isin];
    if (!notice || (!notice.state && !notice.accounts.length)) return null;
    const { state, accounts, cleanupWarning } = notice;
    const reimport = accounts.length ? `Re-import from inception for ${accounts.map(({ name }) => name).join(", ")}.` : undefined;
    const result = state ? { ok: state === "verified", text: fixText[state], cleanupWarning } : undefined;
    return <ConfirmationNotice key={isin} result={result} reimport={reimport} isin={label ? isin : undefined} off={off}
      onDismiss={() => setFixNotices((current) => {
        const next = { ...current };
        const notice = next[isin];
        if (notice?.pending.length) next[isin] = { ...notice, state: undefined, accounts: [], cleanupWarning: undefined };
        else delete next[isin];
        return next;
      })} />;
  };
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
              <Button type="button" variant="outline" disabled={off} onClick={() => setConfirming(account.id)}>
                {TEXT.forget}
              </Button>
            </div>
            {confirming === account.id && (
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
      {(listingsFailed || listingReadBackFailed) && <p role="alert" className="text-destructive text-sm">{TEXT.listingsReadFailed}</p>}
      {visibleConfirmation && (listingsFailed || !mappings.some(({ isin }) => isin === visibleConfirmation.isin)) && (
        <ConfirmationNotice result={visibleConfirmation} isin={visibleConfirmation.isin} off={off} onDismiss={() => setConfirmation(undefined)} />
      )}
      {Object.keys(fixNotices).filter((isin) => listingsFailed || !mappings.some((row) => row.isin === isin)).map((isin) => renderFixNotice(isin, true))}
      {base && !listingsFailed && mappings.length === 0 && <p className="text-sm">{TEXT.noListings}</p>}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        {block && <p role="status">{notChecked ? TEXT.listingChangesUnproven : changeBlockText(block)}</p>}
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
              confirmation={visibleConfirmation?.isin === isin ? visibleConfirmation : undefined}
              fixNotice={listingsFailed ? null : renderFixNotice(isin)}
              onAccountsRead={resolvePending}
              onFixNotice={(notice) => {
                // The post-write refresh can read before React renders the notice.
                pendingForgets.current.push(...notice.pending);
                setFixNotices((current) => {
                  const prev = current[isin];
                  const accounts = new Map(prev?.accounts.map((account) => [account.id, account]));
                  const pending = new Map(prev?.pending.map((account) => [account.id, account]));
                  for (const account of notice.pending) pending.set(account.id, account);
                  for (const account of notice.accounts) {
                    accounts.set(account.id, account);
                    pending.delete(account.id);
                  }
                  return { ...current, [isin]: { ...notice, accounts: [...accounts.values()], pending: [...pending.values()] } };
                });
              }}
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
