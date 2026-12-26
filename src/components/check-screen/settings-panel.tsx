// The settings panel (spec §7.3, §5): the accounts this add-on keeps a saved history for, each with
// "Release the unfinished import" (spec §7.2's release of a batch that provably wrote nothing) and
// "Forget this account" behind a confirmation; and a sortable table of confirmed listings with
// their current status. Change checks again before opening the first run's listing card. Every
// outcome is read back by reading the panel again, and the page checks its drop again.

import { readWithinDeadline } from "../../host/read-deadline.ts";
import { type FixReason, type ForgottenAccount, type ListingFixReview, reviewListingFix, runListingFix } from "../../host/fix-listing.ts";
import { Badge, Button, Checkbox, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Input, Popover, PopoverContent, PopoverTrigger, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@wealthfolio/ui";
import { ChevronDown, Info, Lock, MoreHorizontal, Pencil, TriangleAlert } from "lucide-react";
import { type ReactNode, type Ref, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type ChangeBlock, type HostAccount, type HostDeps, type ListingOption, type ListingSuggestions, type MappingStatus, type RecordRead, type StartOverOutcome, type StoredListing, HostError, changeBlock, confirmListing, currentBseScrip, forgetAccount,
  listMappings, listingOwnerKey, readListing, readMappingDetails, readMappingStatuses, readRecord, readSettingsAccounts, releaseBatch, sameListing, searchListings, serializeListing, suggestListings,
} from "../../host/index.ts";
import { ListingCard, type ListingPick } from "../first-run/listing-card.tsx";
import { COLUMNS, STATUSES, STATUS_ORDER, type Column, type FilterColumn, type Filters, type Sort, cycleSort, filterChip, filterLabel, filterSelection, listingStatus, listingValue, listingValues, matchesFilters, setFilter, sortListings, toggleFilter, toggleFilterAll } from "./listing-table-state.ts";
import { RELEASE_OUTCOMES, TEXT, plural } from "./texts.ts";
import { StartOver } from "./start-over.tsx";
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

type Confirmation = { ok: boolean; text: string; cleanupWarning?: true };
type Refusal = { listing: StoredListing; text: string };
type FixNotice = {
  target: StoredListing;
  accounts: ForgottenAccount[];
  pending: ForgottenAccount[];
  state?: "unknown" | "written" | "other" | "verified";
  cleanupWarning?: true;
};

const fixText = {
  unknown: "The listing switch may not have been saved. Press Refresh to see the listing.",
  written: "The replacement listing was found. Its final checks are still unverified.",
  other: "The selected replacement wasn’t found. Check the listing before importing.",
  verified: "Listing fixed.",
};

const fixReadState = (target: StoredListing, current: StoredListing | undefined) =>
  current && sameListing(target, current) ? "written" : "other";

const statusIcons = { locked: Lock, change: Pencil, archived: TriangleAlert };
const statusClasses = { locked: "text-muted-foreground", change: "text-success", archived: "text-warning" };
const filterColumns = (filters: Filters) => (Object.keys(filters) as FilterColumn[]).filter((column) => filters[column] !== undefined);
const menuItem = "h-8 w-full justify-start rounded-sm border-0 px-2 text-sm font-normal";
/** Inline, like the table's minimum widths: the add-on ships no stylesheet, so a class Wealthfolio's
 * lacks does nothing, and its rule for spans in narrow windows overrides the class for this. */
const wrapAnywhere = { overflowWrap: "anywhere" } as const;
const visibleFocus = (element: HTMLElement | null | undefined) =>
  element && !element.closest("[hidden]") && element.getClientRects().length > 0 ? element : undefined;

/** The price-symbol notice; its tooltip state lives here, so it resets whenever the notice goes. */
function PriceNotice({ isin }: { isin: string }) {
  const [open, setOpen] = useState(false);
  const id = `listing-price-${isin}`;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger render={<button type="button" aria-label="Symbol mapping notice" aria-describedby={open ? id : undefined} className="inline-flex items-center rounded-sm focus-visible:outline-2 focus-visible:outline-ring" />}>
        <Info aria-hidden="true" className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent id={id} role="tooltip">{TEXT.listingPriceSave}</TooltipContent>
    </Tooltip>
  );
}

/** The row's status. The pencil is also the row's only action, Change listing: `change` holds it,
 * or why it's unavailable (the button then stays focusable, so its tooltip can say so). */
function StatusIcon({ row, notChecked, showFix, change, pencilRef }: {
  row: MappingStatus; notChecked: boolean; showFix: boolean; change: { reason?: string; run?: (button: HTMLElement) => void };
  pencilRef: Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  const status = listingStatus(row);
  const Icon = statusIcons[status];
  const pencil = status === "change";
  const text = pencil ? [TEXT.changeListing, ...(change.reason ? [change.reason] : notChecked ? [TEXT.listingNotChecked] : [])] : [
    ...(row.locked ? [TEXT.lockedListing] : []),
    ...(row.archiveReview ? [showFix ? changeBlockText("archived") : TEXT.archivedMayHoldTrades] : []),
    ...(!row.locked && notChecked ? [TEXT.listingNotChecked] : []),
  ];
  const id = `listing-status-${row.isin}`;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger ref={pencil ? pencilRef : undefined} render={<button type="button" data-change-available={pencil && change.run ? "" : undefined} aria-label={pencil ? `${TEXT.changeListing} for ${row.isin}` : STATUSES[status]} aria-describedby={open ? id : undefined}
        aria-disabled={pencil && !change.run ? true : undefined} onClick={pencil ? (event) => change.run?.(event.currentTarget) : undefined}
        className={`inline-flex size-6 shrink-0 items-center justify-center rounded-sm p-0 focus-visible:outline-2 focus-visible:outline-ring ${pencil && change.run ? "cursor-pointer" : "cursor-default"} ${statusClasses[status]}`} />}>
        <Icon aria-hidden="true" className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent id={id} role="tooltip">{text.map((line) => <span key={line} className="block">{line}</span>)}</TooltipContent>
    </Tooltip>
  );
}

function FilterMenu({ column, rows, filters, onFilter, onSort, disabled }: {
  column: Column; rows: MappingStatus[]; filters: Filters; onFilter: (column: FilterColumn, values: string[] | undefined) => void;
  onSort: (column: FilterColumn, ascending: boolean) => void; disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const values = listingValues(column, rows);
  const available = values.map(({ value }) => value);
  const selected = filters[column];
  const stale = selected?.filter((value) => !available.includes(value)).map((value) => ({ value, label: filterLabel(column, value), count: 0 })) ?? [];
  const displayed = [...values, ...stale].sort((a, b) => a.label.localeCompare(b.label));
  const matches = displayed.filter(({ label }) => label.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const selectable = matches.map(({ value }) => value);
  const { checked: all, indeterminate } = filterSelection(selected, selectable);
  const selectAll = () => onFilter(column, toggleFilterAll(filters, column, available, selectable, Boolean(search))[column]);
  const filter = (key: FilterColumn, value: string) => onFilter(key, toggleFilter(filters, key, value, key === "Status" ? [...STATUS_ORDER] : available)[key]);
  const clear = () => {
    onFilter(column, undefined);
    if (column === "Ticker") onFilter("Status", undefined);
    setOpen(false);
  };
  const sort = (key: FilterColumn, ascending: boolean) => { onSort(key, ascending); setOpen(false); };
  const checkbox = (key: FilterColumn, value: string, label: string, count: number) => (
    <label key={value} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted">
      <Checkbox aria-label={label} aria-describedby={`filter-${key}-${encodeURIComponent(value)}`} checked={filters[key] === undefined || filters[key]!.includes(value)} disabled={disabled} onCheckedChange={() => filter(key, value)} />
      <span data-listing-filter-value="" className="min-w-0 flex-1 break-words">{label}</span>
      <span id={`filter-${key}-${encodeURIComponent(value)}`} className="text-xs text-muted-foreground">
        <span aria-hidden="true">{count}</span><span className="sr-only">{plural(count, "listing")}</span>
      </span>
    </label>
  );
  return (
    <Popover open={open} onOpenChange={(value) => { setOpen(value); if (!value) setSearch(""); }}>
      <PopoverTrigger disabled={disabled} render={<Button type="button" variant="ghost" size="icon-xs" disabled={disabled} aria-label={`Filter ${column}`} aria-pressed={selected !== undefined || (column === "Ticker" && filters.Status !== undefined)}
        className={`size-5 shrink-0 rounded-sm p-0 max-lg:size-5 max-lg:after:-inset-2 ${selected !== undefined || (column === "Ticker" && filters.Status !== undefined) ? "bg-accent text-primary" : "text-muted-foreground"}`} />}>
        <ChevronDown aria-hidden="true" className="size-3" />
      </PopoverTrigger>
      <PopoverContent aria-label={`Filter ${column}`} align="end" collisionPadding={8} className="w-60 max-w-[calc(100vw-2rem)] p-2 text-sm">
        <div className="flex flex-col gap-0.5">
          <Button type="button" variant="ghost" size="xs" disabled={disabled} className={menuItem} onClick={() => sort(column, true)}>Sort ascending</Button>
          <Button type="button" variant="ghost" size="xs" disabled={disabled} className={menuItem} onClick={() => sort(column, false)}>Sort descending</Button>
        </div>
        <div className="my-2 border-t pt-2">
          <Input aria-label="Search" placeholder="Search" value={search} disabled={disabled} onChange={(event) => setSearch(event.currentTarget.value)} className="h-8" />
        </div>
        <div className="max-h-56 overflow-y-auto">
          <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-muted">
            <Checkbox aria-label="Select all" checked={all} indeterminate={indeterminate} disabled={disabled || selectable.length === 0} onCheckedChange={selectAll} />
            <span>Select all</span>
          </label>
          {matches.map(({ value, label, count }) => checkbox(column, value, label, count))}
        </div>
        {column === "Ticker" && (
          <div className="mt-2 border-t pt-2">
            <p className="px-2 py-1 font-medium">Status</p>
            <div className="flex flex-col gap-0.5">
              <Button type="button" variant="ghost" size="xs" disabled={disabled} className={menuItem} onClick={() => sort("Status", true)}>Sort by status ascending</Button>
              <Button type="button" variant="ghost" size="xs" disabled={disabled} className={menuItem} onClick={() => sort("Status", false)}>Sort by status descending</Button>
            </div>
            {listingValues("Status", rows).map(({ value, label, count }) => checkbox("Status", value, label, count))}
          </div>
        )}
        <div className="mt-2 border-t pt-2">
          <Button type="button" variant="ghost" size="xs" disabled={disabled} className={menuItem} onClick={clear}>Clear filter</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ConfirmationNotice({ result, reimport, isin, mapping = true, refusal = false, off, onDismiss }: { result?: Confirmation; reimport?: string; isin?: string; mapping?: boolean; refusal?: boolean; off: boolean; onDismiss: () => void }) {
  return (
    <div data-mapping={mapping ? isin : undefined} data-mapping-notice={isin} data-mapping-refusal={refusal ? isin : undefined} className="flex items-baseline gap-2 text-sm">
      <div>
        {result && <p role={result.ok ? "status" : "alert"} tabIndex={-1} data-row-notice="">{isin ? `${isin} ` : ""}{result.text}</p>}
        {result?.cleanupWarning && <p role="alert">Ownership records for the old listing or asset may still be saved.</p>}
        {reimport && <p role="alert" tabIndex={-1} data-row-notice="">{!result && isin ? `${isin} ` : ""}{reimport}</p>}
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
function MappingRow({ deps, row, block, blocked, canFix, notChecked, scanning, off, hidden, filtered, unavailable, refusal, confirmation, fixNotice, onRefusal, onFixNotice, onAccountsRead, onOpen, onPhase, onConfirmation, onBusy, rowReads, readSignal, onReadFailure, isCurrent, canOpen, dropId }: {
  deps: HostDeps;
  row: MappingStatus;
  block?: ChangeBlock;
  blocked: boolean;
  canFix: boolean;
  notChecked: boolean;
  /** The statuses are being read. */
  scanning: boolean;
  off: boolean;
  hidden: boolean;
  filtered: boolean;
  unavailable: boolean;
  refusal?: string;
  confirmation: Confirmation | undefined;
  fixNotice: ReactNode;
  onRefusal: (text?: string) => void;
  onFixNotice: (notice: FixNotice) => void;
  onAccountsRead: (snapshot: SettingsAccounts, signal: AbortSignal, turnSignal?: AbortSignal) => void;
  onOpen: () => void;
  onPhase: (isin: string, open: boolean) => void;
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
  const showFix = (locked || archiveReview === true) && canFix && phase !== "open";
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
  /** The row's ⋯, or its pencil: a row has one or the other. */
  const actions = useRef<HTMLButtonElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLTableCellElement>(null);
  const checking = useRef<HTMLParagraphElement>(null);
  const focusRequest = useRef<(() => void) | undefined>(undefined);
  const returnOnIdle = useRef(false);
  const [skipMenuFocus, setSkipMenuFocus] = useState(false);
  const view = phase === "open" ? (preview ? "preview" : "card") : phase;
  const previousView = useRef(view);
  const inRow = (target: Node | null) => target !== null && (actions.current?.contains(target) || detail.current?.contains(target) || menu.current?.contains(target));
  const ownsFocus = () => {
    const active = document.activeElement;
    return !active || active === document.body || inRow(active);
  };
  const endFocusRequest = () => {
    focusRequest.current?.();
    focusRequest.current = undefined;
    returnOnIdle.current = false;
  };
  const startFocusRequest = (returning = false) => {
    endFocusRequest();
    const active = document.activeElement;
    if (active && active !== document.body && !inRow(active)) return;
    // Blur to the body when our content unmounts fires no focusin; an outside control does.
    const leave = (event: FocusEvent) => {
      if (!inRow(event.target instanceof Node ? event.target : null)) endFocusRequest();
    };
    // Focus moving to Wealthfolio's page, outside this frame, blurs the window and fires no focusin here.
    const away = (event: FocusEvent) => {
      if (event.target === window) endFocusRequest();
    };
    document.addEventListener("focusin", leave);
    window.addEventListener("blur", away);
    focusRequest.current = () => {
      document.removeEventListener("focusin", leave);
      window.removeEventListener("blur", away);
    };
    returnOnIdle.current = returning;
  };
  const moveFocus = (target: HTMLElement | null | undefined) => {
    if (!focusRequest.current) return;
    if (!ownsFocus()) { endFocusRequest(); return; }
    // Base UI can refocus the chosen menu item after its click; hand it off to the new target.
    const active = document.activeElement;
    if (target && active instanceof HTMLElement && menu.current?.contains(active)) active.blur();
    target?.focus();
  };
  useLayoutEffect(() => {
    const previous = previousView.current;
    previousView.current = view;
    if (previous === view || !focusRequest.current) return;
    if (view === "checking") moveFocus(checking.current);
    if (view === "card") moveFocus(detail.current?.querySelector<HTMLElement>('[role="search"] input'));
    if (view === "preview") moveFocus(detail.current?.querySelector<HTMLElement>('[role="alertdialog"]'));
    if (view === "idle") {
      if (returnOnIdle.current) {
        const trigger = actions.current ?? pencil.current;
        const section = trigger?.closest("section");
        // While the statuses are being read, the row may be about to swap its pencil and ⋯.
        const usable = !scanning && trigger && !trigger.disabled && trigger.getAttribute("aria-disabled") !== "true";
        const target = !filtered && !hidden && usable ? visibleFocus(trigger) : undefined;
        const outside = section?.querySelector<HTMLElement>(`[data-mapping-refusal="${isin}"] [data-row-notice]`)
          ?? (filtered || hidden ? section?.querySelector<HTMLElement>(`[data-mapping-notice="${isin}"] [data-row-notice]`) : undefined);
        // The parent still pins a filtered row for this render; its detail notice is about to move outside.
        const notice = !filtered && !hidden ? detail.current?.querySelector<HTMLElement>("[data-row-notice]") : undefined;
        const table = section?.querySelector<HTMLElement>("table");
        moveFocus(target ?? visibleFocus(outside) ?? visibleFocus(notice) ?? visibleFocus(table));
      }
      endFocusRequest();
    }
  }, [view]);
  const turn = rowReads.current.signal;
  useLayoutEffect(() => {
    const cancel = endFocusRequest;
    turn.addEventListener("abort", cancel, { once: true });
    return () => turn.removeEventListener("abort", cancel);
  }, [turn]);
  useLayoutEffect(() => {
    retired.current = false;
    return () => {
      retired.current = true;
      latest.current++;
      rowRead.current?.abort();
      endFocusRequest();
    };
  }, []);
  useLayoutEffect(() => {
    latest.current++;
    rowRead.current?.abort();
    expected.current = undefined;
    endFocusRequest();
    setPhase("idle");
    setPreview(undefined);
    setCard({ searching: false, search: 0 });
  }, [dropId]);
  useLayoutEffect(() => {
    onPhase(isin, phase !== "idle");
    return () => onPhase(isin, false);
  }, [isin, phase, onPhase]);
  const close = (returning = false) => {
    latest.current++;
    rowRead.current?.abort();
    // Close is a new focus action, even when a write turn ended the menu request.
    if (returning) startFocusRequest(true);
    else endFocusRequest();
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
    const cancel = () => {
      if (!current()) return;
      close();
    };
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
  const refuse = (text: string) => {
    onRefusal(text);
    returnOnIdle.current = Boolean(focusRequest.current);
    setPhase("idle");
  };
  const open = async (mode: "change" | "fix", pencil?: HTMLElement) => {
    if (!canOpen()) return;
    // The pencil is outside `inRow`, so moving to it later still ends the request.
    pencil?.blur();
    startFocusRequest();
    setSkipMenuFocus(true);
    const { active, finish } = startRead();
    expected.current = listing;
    onRefusal();
    setMode(mode);
    setPhase("checking");
    onOpen();
    try {
      const block = await changeBlock(deps.host, listing, deps, active);
      if (!active()) return;
      if (mode === "fix" ? block !== "imported" && block !== "archived" : block !== undefined) {
        refuse(block ? changeBlockText(block) : "This listing can now be changed. Use Refresh.");
        return;
      }
      setPhase("open");
      search((active) => suggestListings(deps.host, isin, "", undefined, undefined, active));
    } catch (e) {
      if (!active()) return;
      refuse(errorText(e));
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

  const status = listingStatus(row);
  const changeReason = locked ? "Locked: it has imported activities" : archiveReview ? (showFix ? changeBlockText("archived") : TEXT.archivedMayHoldTrades) : block && !notChecked ? changeBlockText(block) :
    phase === "checking" ? TEXT.checkingChange : phase === "open" ? TEXT.changeOpen : blocked ? TEXT.checkingChange : off ? TEXT.settingsBusy : undefined;
  const canChange = !locked && !archiveReview && !blocked && phase === "idle" && !off;
  const reasonId = `change-reason-${isin}`;
  return (
    <>
      <TableRow data-mapping={unavailable ? undefined : isin} data-listing-status={status} hidden={hidden}>
        <TableHead scope="row" aria-label={listing.symbol} className="h-auto whitespace-nowrap px-2 py-1 text-foreground font-medium">
          <span className="flex items-center gap-1">
            <StatusIcon row={row} notChecked={notChecked} showFix={showFix}
              pencilRef={pencil} change={{ reason: changeReason, run: canChange ? (pencil) => void open("change", pencil) : undefined }} />
            <span>{listing.symbol}</span>
          </span>
        </TableHead>
        <TableCell className="px-2 py-1.5" style={{ minWidth: "9rem" }}>
          <span className="block" style={wrapAnywhere}>{name}</span>
          {prices && <div className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
            {prices.symbols.map(({ provider, symbol }) => (
              <span key={provider} style={wrapAnywhere}>{TEXT.listingPrices(symbol)} · {provider === "YAHOO" ? "Yahoo" : provider}</span>
            ))}
            {prices.needsSave && <PriceNotice isin={isin} />}
          </div>}
        </TableCell>
        <TableCell className="whitespace-nowrap px-2 py-1.5">{listingValue("Exchange", row)}</TableCell>
        <TableCell className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">{isin}</TableCell>
        <TableCell className="w-10 px-2 py-1 text-end">
          {status !== "change" && (
            <DropdownMenu onOpenChange={(open) => { if (open) setSkipMenuFocus(false); }}>
              {/* Off while the statuses are read, without the dimming, which would blink on every read. */}
              <DropdownMenuTrigger ref={actions} disabled={off || scanning || phase === "checking"} style={scanning && !off ? { opacity: 1 } : undefined} render={<Button type="button" variant="ghost" size="icon-xs" aria-label={`Actions for ${isin}`} disabled={off || scanning || phase === "checking"} className="size-6 rounded-sm p-0 text-muted-foreground max-lg:after:-inset-2" />}>
                <MoreHorizontal aria-hidden="true" className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent ref={menu} align="end" className="w-60" finalFocus={skipMenuFocus ? false : undefined}>
                <DropdownMenuItem aria-label={`Change listing for ${isin}`} aria-describedby={changeReason ? reasonId : undefined} disabled data-change-listing
                  className="flex-col items-start gap-0">
                  <span>{TEXT.changeListing}</span>
                  {changeReason && <span id={reasonId} className="text-xs text-muted-foreground">{changeReason}</span>}
                </DropdownMenuItem>
                {showFix && <DropdownMenuItem aria-label={`Fix listing for ${isin}`} disabled={off || phase === "checking"} onClick={() => void open("fix")}>Fix listing…</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </TableCell>
      </TableRow>
      {(bseScrip || phase !== "idle" || refusal || confirmation || fixNotice) && (
        <TableRow data-mapping-detail={unavailable ? undefined : isin} hidden={hidden}>
          {/* Focusable so a click on its padding or gaps keeps focus in this row, not the table, while a focus move is pending. */}
          <TableCell ref={detail} tabIndex={-1} colSpan={COLUMNS.length + 1} className="px-2 pb-2 pt-0">
            {/* Takes the table's width without adding to it, however long a search result's name is. */}
            <div className="flex flex-col gap-2" style={{ width: 0, minWidth: "100%" }}>
              {bseScrip && (
                <p className="text-sm text-muted-foreground">The current exchange table lists BSE scrip {bseScrip} for this ISIN.</p>
              )}
              {phase === "checking" && <p ref={checking} role="status" tabIndex={-1} className="text-sm text-muted-foreground">{TEXT.checkingChange}</p>}
              {phase === "open" && preview && (
                <div role="alertdialog" aria-label="Fix listing" tabIndex={-1} className="flex flex-col gap-2 rounded border p-3">
                  <p className="font-medium">Switch from {listing.symbol} to {preview.option.listing?.symbol}?</p>
                  {preview.archived.length > 0 && (
                    <fieldset className="flex flex-col gap-2">
                      <legend className="font-medium">Archived accounts</legend>
                      <ul className="list-disc ps-5">{preview.archived.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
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
                      {preview.accounts.length > 0 && <ul className="list-disc ps-5">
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
                        <p>If the guide closes after you delete the imports, use <strong>Forget this account…</strong> for the accounts marked as having saved PMS history. Then use the row’s pencil if it has one, or <strong>⋯ → Fix listing…</strong> again.</p>}
                    </>
                  )}
                  {card.problem && <p role="alert" className="text-sm text-destructive">{card.problem}</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" disabled={off || card.searching} onClick={() => void reviewFix(preview.option)}>Check again</Button>
                    {!needsArchiveReview && !remaining && !card.problem &&
                      <Button type="button" variant="destructive" disabled={off || card.searching} onClick={() => void confirm(preview.option, preview)}>
                        {history.length > 0 ? "Forget and switch listing" : "Switch listing"}
                      </Button>}
                    <Button type="button" variant="outline" disabled={off} onClick={() => close(true)}>Close</Button>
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
                      close(true);
                    }}>{TEXT.closeChange}</Button>
                  </div>
                </div>
              )}
              {refusal && <p role="status" tabIndex={-1} data-row-notice="" className="text-sm">{refusal}</p>}
              {phase === "idle" && confirmation && <ConfirmationNotice result={confirmation} off={off} onDismiss={() => onConfirmation()} />}
              {fixNotice}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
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
  onBusy: (busy: boolean, listingChanged?: boolean, startedOver?: boolean) => boolean;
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
  /** Each listing as last shown with its details: it keeps its name and price symbols while Settings reads them again. */
  const described = useRef<ReadonlyMap<string, MappingStatus>>(new Map());
  const [describing, setDescribing] = useState(true);
  const [listingsFailed, setListingsFailed] = useState(false);
  /** How many times Settings has started reading: whatever each finds, what Start over showed is read again. */
  const [reads, setReads] = useState(0);
  const [sort, setSort] = useState<Sort>({ column: "Ticker", ascending: true });
  const [filters, setFilters] = useState<Filters>({});
  const [openRows, setOpenRows] = useState<Set<string>>(new Set());
  /** A listing change is being confirmed: the panel is busy (it writes). */
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  /**
   * The account whose Forget is being confirmed, by its ID (kept in this component's state, never put
   * in the page): a read that adds or drops rows above it can't move the confirmation to another.
   */
  const [confirming, setConfirming] = useState<string | undefined>(undefined);
  /** An outcome, and the account it's about (kept here, never in the page). */
  const [outcome, setOutcome] = useState<{ account: string; text: string; dropId: number; releaseId?: number } | undefined>(undefined);
  const releases = useRef(0);
  const [confirmation, setConfirmation] = useState<(Confirmation & { isin: string }) | undefined>(undefined);
  const [refusals, setRefusals] = useState<Record<string, Refusal>>({});
  const [fixNotices, setFixNotices] = useState<Record<string, FixNotice>>({});
  const pendingForgets = useRef<ForgottenAccount[]>([]);
  const [accountReadBackFailed, setAccountReadBackFailed] = useState(false);
  const [listingReadBackFailed, setListingReadBackFailed] = useState(false);
  const refresh = useRef<AbortController | undefined>(undefined);
  const rowReads = useRef(new AbortController());
  const lifetime = useRef<AbortController | undefined>(undefined);
  const onRowPhase = useCallback((isin: string, open: boolean) => setOpenRows((current) => {
    if (current.has(isin) === open) return current;
    const next = new Set(current);
    if (open) next.add(isin);
    else next.delete(isin);
    return next;
  }), []);
  const onRefusal = (isin: string, refusal?: Refusal) => setRefusals((current) => {
    if (refusal?.text === current[isin]?.text && (!refusal || sameListing(refusal.listing, current[isin].listing))) return current;
    const next = { ...current };
    if (refusal === undefined) delete next[isin];
    else next[isin] = refusal;
    return next;
  });
  const onFilter = (column: FilterColumn, values: string[] | undefined) =>
    setFilters((current) => setFilter(current, column, values));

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
    setRefusals({});
  }, [dropId]);

  useLayoutEffect(() => {
    if (!base || listingsFailed) return;
    const listings = new Map(base.mappings.map(({ isin, listing }) => [isin, listing]));
    setRefusals((current) => {
      let next = current;
      for (const [isin, refusal] of Object.entries(current)) {
        const listing = listings.get(isin);
        if (listing && !sameListing(refusal.listing, listing)) {
          if (next === current) next = { ...current };
          delete next[isin];
        }
      }
      return next;
    });
  }, [base, listingsFailed, refusals]);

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
    setDescribing(true);
    setReads((n) => n + 1);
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
    setDescribing(true);
    void readWithinDeadline(deps.clock, (signal) => readMappingStatuses(deps.host, base.mappings, base.accounts, signal, (key) => matched.add(key)), scan.signal).then((result) => {
      if (scan.signal.aborted) return;
      setStatus({
        rows: result?.rows ?? base.mappings.map(({ isin, listing }) => ({
          isin, listing, profileRead: false,
          locked: listing.assetId !== undefined || matched.has(listingOwnerKey(listing.exchangeMic, listing.symbol)),
        })),
        block: base.accountBlock ?? (result ? result.block : "unprovable"),
      });
      if (!result) {
        setDescribing(false);
        return;
      }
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
      }, scan.signal).then(() => { if (!scan.signal.aborted) setDescribing(false); });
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
      const text = await run();
      setOutcome({ account: accountId, text, dropId, releaseId: text === RELEASE_OUTCOMES.released ? ++releases.current : undefined });
    } catch (e) {
      setOutcome({ account: accountId, text: errorText(e), dropId });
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
  /** Start over's turn. Once done, the page starts again too: its files were checked against what's gone. */
  const startOverTurn = async (clear: () => Promise<StartOverOutcome>) => {
    if (busy || !onBusy(true)) return undefined;
    setConfirmation(undefined);
    setOutcome(undefined);
    setBusy(true);
    let outcome: StartOverOutcome | undefined;
    try {
      outcome = await clear();
      // What a changed listing still asked for (re-importing an account) is part of starting over now.
      if (outcome.kind === "done") setFixNotices({});
      return outcome;
    } finally {
      setBusy(false);
      onBusy(false, true, outcome?.kind === "done");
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
  const seen = useMemo(() => ({ reads, dropId }), [reads, dropId]);
  // For tests only: the status scan is still running. Not aria-busy, which would hold back announcements; a failed mappings read leaves no scan.
  const statusReading = !listingsFailed && Boolean(base?.mappings.length) && status === undefined;
  const accountsFailed = rows === null || accountReadBackFailed;
  const plainRows = base?.mappings.map(({ isin, listing }) => ({ isin, listing, locked: listing.assetId !== undefined }));
  const mappings = sortListings((status?.rows ?? plainRows ?? []).map((row: MappingStatus): MappingStatus => {
    const before = describing ? described.current.get(row.isin) : undefined;
    if (!before || !sameListing(before.listing, row.listing)) return row;
    const { assetId } = row.listing;
    const sameAsset = before.listing.assetId === assetId;
    // Its lock or warning stays until the new scan says: every action is off meanwhile.
    const kept = !status && sameAsset ? { locked: before.locked, archiveReview: before.archiveReview } : {};
    // Price symbols are an asset's. With none recorded they came from a trade's, which can have changed.
    const prices = row.prices ?? (sameAsset && assetId !== undefined ? before.prices : undefined);
    return { ...row, ...kept, name: row.name ?? before.name, prices, bseScrip: row.bseScrip ?? before.bseScrip };
  }), sort);
  useLayoutEffect(() => { described.current = new Map(mappings.map((row) => [row.isin, row])); });
  const activeFilters = filterColumns(filters);
  const rowVisible = (row: MappingStatus) => matchesFilters(row, filters) || openRows.has(row.isin);
  const visible = mappings.filter(rowVisible);
  // A filtered row still owns data-mapping; only a missing or unavailable row needs the notice to carry it.
  const missing = (isin: string) => listingsFailed || !mappings.some((row) => row.isin === isin);
  const noticeOutside = (isin: string) => missing(isin) || !visible.some((row) => row.isin === isin);
  // The checking phase pins the row until the parent observes idle; a refusal must already be outside.
  const refusalOutside = (isin: string) => missing(isin) || !mappings.some((row) => row.isin === isin && matchesFilters(row, filters));
  const block = listingsFailed ? undefined : status?.block;
  const notChecked = block === "unprovable";
  const blocked = status === undefined || (block !== undefined && !notChecked);
  const renderFixNotice = (isin: string, label = false) => {
    const notice = fixNotices[isin];
    if (!notice || (!notice.state && !notice.accounts.length)) return null;
    const { state, accounts, cleanupWarning } = notice;
    const reimport = accounts.length ? `Re-import from inception for ${accounts.map(({ name }) => name).join(", ")}.` : undefined;
    const result = state ? { ok: state === "verified", text: fixText[state], cleanupWarning } : undefined;
    return <ConfirmationNotice key={isin} result={result} reimport={reimport} isin={label ? isin : undefined} mapping={missing(isin)} off={off}
      onDismiss={() => setFixNotices((current) => {
        const next = { ...current };
        const notice = next[isin];
        if (notice?.pending.length) next[isin] = { ...notice, state: undefined, accounts: [], cleanupWarning: undefined };
        else delete next[isin];
        return next;
      })} />;
  };
  return (
    <section aria-label={TEXT.settingsTitle} aria-busy={disabled || busy || changing} data-settings-scanning={statusReading ? "" : undefined} data-settings-release={outcome?.dropId === dropId ? outcome.releaseId : undefined} className="flex flex-col gap-3 border-t pt-4">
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
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{TEXT.listingsTitle}</h3>
        <div className="flex items-center gap-1">
          <Button type="button" variant="outline" size="xs" disabled={off} onClick={() => {
            if (!canOpen()) return;
            setAccountReadBackFailed(false);
            setListingReadBackFailed(false);
            void read();
          }}>{TEXT.readAgain}</Button>
          <Popover>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="icon-xs" aria-label="About Refresh" className="size-4 shrink-0 rounded-full p-0 text-muted-foreground max-lg:size-4 max-lg:after:-inset-[0.9375rem]" />}>
              <Info aria-hidden="true" className="size-3.5" />
            </PopoverTrigger>
            <PopoverContent aria-label="About Refresh" align="end" collisionPadding={8} className="w-72 max-w-[calc(100vw-2rem)] space-y-2 text-sm">
              <p>{TEXT.refreshAbout}</p>
              <p>{TEXT.refreshAfter}</p>
            </PopoverContent>
          </Popover>
        </div>
      </div>
      {(listingsFailed || listingReadBackFailed) && <p role="alert" className="text-destructive text-sm">{TEXT.listingsReadFailed}</p>}
      {Object.entries(refusals).filter(([isin]) => refusalOutside(isin)).map(([isin, { text }]) => (
        <ConfirmationNotice key={isin} result={{ ok: true, text }} isin={isin} mapping={missing(isin)} refusal off={off} onDismiss={() => onRefusal(isin)} />
      ))}
      {visibleConfirmation && noticeOutside(visibleConfirmation.isin) && (
        <ConfirmationNotice result={visibleConfirmation} isin={visibleConfirmation.isin} mapping={missing(visibleConfirmation.isin)} off={off} onDismiss={() => setConfirmation(undefined)} />
      )}
      {Object.keys(fixNotices).filter(noticeOutside).map((isin) => renderFixNotice(isin, true))}
      {base && !listingsFailed && mappings.length === 0 && activeFilters.length === 0 && <p className="text-sm">{TEXT.noListings}</p>}
      {block && <p role="status" className="text-sm">{notChecked ? TEXT.listingChangesUnproven : changeBlockText(block)}</p>}
      {activeFilters.length > 0 && <div className="flex flex-wrap items-center gap-2 text-sm">
        {!listingsFailed && <span aria-live="polite">{visible.length} of {mappings.length} listings</span>}
        {activeFilters.map((column) => <Badge key={column} variant="outline" className="gap-1">
          <span data-listing-filter-value="">{filterChip(column, filters[column]!)}</span>
          <button type="button" aria-label={`Remove ${column} filter`} disabled={off} className="rounded-sm focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50" onClick={() => onFilter(column, undefined)}>×</button>
        </Badge>)}
        <Button type="button" variant="link" size="xs" disabled={off} className="h-6 min-h-0 rounded-sm border-0 px-1 py-0 text-xs font-normal max-lg:min-h-0 pointer-coarse:min-h-0" onClick={() => setFilters({})}>Clear all filters</Button>
      </div>}
      {(mappings.length > 0 || activeFilters.length > 0) && <div style={{ minWidth: 0, overflowX: "auto" }} hidden={listingsFailed} role="region" aria-label={TEXT.listingsTitle} tabIndex={0}>
        <TooltipProvider>
          <Table aria-label={TEXT.listingsTitle} tabIndex={-1} style={{ minWidth: 560 }} containerClassName="overflow-visible">
            <TableHeader className="bg-muted">
              <TableRow>
                {COLUMNS.map((column) => {
                  const sorted = sort?.column === column || (column === "Ticker" && sort?.column === "Status") ? sort : undefined;
                  const label = column === "Ticker" && sort?.column === "Status" ? "Status" : column;
                  return (
                    <TableHead key={column} scope="col" aria-label={label} className="h-9 whitespace-nowrap px-2 py-1" aria-sort={sorted ? (sorted.ascending ? "ascending" : "descending") : undefined}
                      title={label === "Status" ? "Ticker, sorted by Status" : undefined}>
                      <div className="flex items-center justify-between gap-1">
                        <Button type="button" variant="ghost" size="xs" className="h-7 px-1 font-medium" disabled={off || listingsFailed}
                          onClick={() => setSort(cycleSort(sort, label))}>
                          {label}{sorted && <span aria-hidden="true">{sorted.ascending ? " ↑" : " ↓"}</span>}
                        </Button>
                        <FilterMenu column={column} rows={mappings} filters={filters} onFilter={onFilter} disabled={off || listingsFailed}
                          onSort={(column, ascending) => setSort({ column, ascending })} />
                      </div>
                    </TableHead>
                  );
                })}
                <TableHead scope="col" aria-label="Actions" className="h-9 w-10 px-2 py-1" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {mappings.map((row) => {
                const { isin } = row;
                const filtered = !matchesFilters(row, filters);
                const shown = !filtered || openRows.has(isin);
                return <MappingRow key={isin} deps={deps} row={row} block={block} blocked={blocked} canFix={!blocked && !block} notChecked={notChecked} scanning={status === undefined} off={off || listingsFailed}
                  hidden={listingsFailed || !shown} filtered={filtered} unavailable={listingsFailed} isCurrent={isCurrent} canOpen={canOpen} dropId={dropId} onBusy={changeTurn} rowReads={rowReads} readSignal={() => lifetime.current?.signal} onReadFailure={() => setListingReadBackFailed(true)}
                  refusal={!listingsFailed && !filtered ? refusals[isin]?.text : undefined} onRefusal={(text) => onRefusal(isin, text ? { listing: row.listing, text } : undefined)}
                  confirmation={shown && !listingsFailed && visibleConfirmation?.isin === isin ? visibleConfirmation : undefined}
                  fixNotice={shown && !listingsFailed ? renderFixNotice(isin) : null}
                  onAccountsRead={resolvePending} onPhase={onRowPhase}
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
              {visible.length === 0 && activeFilters.length > 0 && <TableRow><TableCell colSpan={COLUMNS.length + 1} className="px-2 py-3 text-muted-foreground">{TEXT.noMatchingListings}</TableCell></TableRow>}
            </TableBody>
          </Table>
        </TooltipProvider>
      </div>}
      {!listingsFailed && mappings.length > 0 && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-label="Listing status legend">
        {STATUS_ORDER.map((status) => {
          const Icon = statusIcons[status];
          return <span key={status} className="flex items-center gap-1"><Icon aria-hidden="true" className={`size-3.5 ${statusClasses[status]}`} />{STATUSES[status]}</span>;
        })}
      </div>}
      {!listingsFailed && mappings.some((row) => row.locked) && <p className="text-sm text-muted-foreground">{TEXT.listingPriceHelp}</p>}
      <StartOver deps={deps} off={off} saved={Boolean(rows?.length || base?.mappings.length || listingsFailed)} reading={base} seen={seen} run={startOverTurn} />
    </section>
  );
}
