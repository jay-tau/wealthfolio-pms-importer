// The settings panel (spec §7.3, §5): the accounts this add-on keeps a saved history for, each with
// "Release the unfinished import" (spec §7.2's release of a batch that provably wrote nothing) and
// "Forget this account" behind a confirmation; and the confirmed listings, each ISIN with its saved
// listing and "Change", which says why when the listing can't change (changeBlock), and
// otherwise opens the first run's listing card for a search and a confirmation. Accounts are named as
// Wealthfolio names them; a listing shows its ISIN and Wealthfolio's symbol (spec §10's exception,
// as the card's); what the panel says of each is fixed text. Every outcome is read back by reading
// the panel again, and the page checks its drop again.

import { readWithinDeadline } from "../../host/read-deadline.ts";
import { Button } from "@wealthfolio/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  type HostAccount, type HostDeps, type ListingOption, type ListingSuggestions, type StoredListing, HostError, changeBlock, confirmListing, currentBseScrip, forgetAccount,
  listMappings, readAccounts, readListing, readRecord, releaseBatch, searchListings, serializeListing, suggestListings, validAccountId,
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

interface Mapping {
  isin: string;
  listing: StoredListing;
}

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
function MappingRow({ deps, isin, listing, off, hidden, confirmation, onOpen, onConfirmation, onBusy, readSignal, onReadFailure, isCurrent, canOpen, dropId }: {
  deps: HostDeps;
  isin: string;
  listing: StoredListing;
  off: boolean;
  hidden: boolean;
  confirmation: Confirmation | undefined;
  onOpen: () => void;
  isCurrent: () => boolean;
  canOpen: () => boolean;
  dropId: number;
  onConfirmation: (result?: Confirmation) => void;
  /** Claims the page's write turn (true when granted), or gives it back. */
  onBusy: (busy: boolean, listingChanged?: boolean) => boolean;
  readSignal: () => AbortSignal | undefined;
  onReadFailure: () => void;
}) {
  const [phase, setPhase] = useState<"idle" | "checking" | "open">("idle");
  const [said, setSaid] = useState<string | undefined>(undefined);
  const [card, setCard] = useState<{ suggestions?: ListingSuggestions; pick?: ListingPick; searching: boolean; search: number; problem?: string }>({ searching: false, search: 0 });
  const [busy, setBusy] = useState(false);
  const [discrepancy, setDiscrepancy] = useState<{ listing: StoredListing; scrip: string }>();
  useEffect(() => {
    let current = true;
    void currentBseScrip(deps.host, isin, listing).then((scrip) => {
      if (current) setDiscrepancy(scrip ? { listing, scrip } : undefined);
    });
    return () => { current = false; };
  }, [deps.host, isin, listing]);
  const [accountReadBackFailed, setAccountReadBackFailed] = useState(false);
  const [listingReadBackFailed, setListingReadBackFailed] = useState(false);
  const latest = useRef(0);
  const expected = useRef<StoredListing | undefined>(undefined);
  const retired = useRef(false);
  useLayoutEffect(() => {
    retired.current = false;
    return () => {
      retired.current = true;
      latest.current++;
    };
  }, []);
  useLayoutEffect(() => {
    latest.current++;
    expected.current = undefined;
    setPhase("idle");
    setSaid(undefined);
    setCard({ searching: false, search: 0 });
  }, [dropId]);
  const close = () => {
    latest.current++;
    setPhase("idle");
  };

  const search = (run: (active: () => boolean) => Promise<ListingSuggestions>) => {
    const id = ++latest.current;
    setCard((c) => ({ ...c, searching: true, search: c.search + 1, problem: undefined }));
    const active = () => !retired.current && isCurrent() && latest.current === id;
    run(active).then(
      (suggestions) => active() && setCard((c) => ({ ...c, suggestions, searching: false })),
      (e) => active() && setCard((c) => ({ ...c, suggestions: { options: [], searched: true }, searching: false, problem: errorText(e) })),
    );
  };
  const open = async () => {
    if (!canOpen()) return;
    expected.current = listing;
    setSaid(undefined);
    setPhase("checking");
    onOpen();
    try {
      const block = await changeBlock(deps.host, listing, deps, () => !retired.current && isCurrent());
      if (retired.current || !isCurrent()) return;
      if (block) {
        setSaid(changeBlockText(block));
        setPhase("idle");
        return;
      }
      setPhase("open");
      search((active) => suggestListings(deps.host, isin, "", undefined, undefined, active));
    } catch (e) {
      if (retired.current || !isCurrent()) return;
      setSaid(errorText(e));
      setPhase("idle");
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
    <li data-mapping={hidden ? undefined : isin} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span>{TEXT.mapping(isin, listing.symbol, listing.exchangeMic)}</span>
        {phase !== "open" && (
          <Button type="button" size="sm" variant="outline" aria-label={`Change listing for ${isin}`}
            data-change-listing disabled={off || phase === "checking"} onClick={() => void open()}>
            Change
          </Button>
        )}
      </div>
      {discrepancy?.listing === listing && (
        <p className="text-sm text-muted-foreground">The current exchange table lists BSE scrip {discrepancy.scrip} for this ISIN.</p>
      )}
      {phase === "checking" && <p role="status" className="text-sm text-muted-foreground">{TEXT.checkingChange}</p>}
      {phase === "open" && (
        <div className="flex flex-col gap-2">
          <ListingCard
            isin={isin}
            name={listing.symbol}
            currentListing={listing}
            suggestions={card.suggestions}
            searching={card.searching}
            searchId={card.search}
            pick={card.pick}
            onPick={(pick) => setCard((current) => ({ ...current, pick }))}
            busy={off || busy}
            problem={confirmation?.text ?? card.problem}
            onSearch={(text) => {
              if (!isCurrent()) return;
              onConfirmation();
              search((active) => searchListings(deps.host, isin, text, "", undefined, active));
            }}
            onConfirm={(option) => void confirm(option)}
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
    </li>
  );
}

/** The accounts Wealthfolio lists that have a record of this add-on, read afresh. */
async function readRows(deps: HostDeps): Promise<Row[]> {
  const { accounts } = await readAccounts(deps.host);
  const rows: Row[] = [];
  for (const account of accounts) {
    if (!validAccountId(account.id)) continue;
    const r = await readRecord(deps.host, account.id, deps);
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

export function SettingsPanel({ deps, disabled, registerRefresh, listingRechecking, dropId, onBusy, isCurrent, canOpen }: {
  deps: HostDeps;
  /** An import is running: nothing here can be pressed. */
  disabled: boolean;
  /** Bumped by the page when what's stored may have changed (an import ran): the panel reads again. */
  registerRefresh: (read: () => Promise<unknown>) => void;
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
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [listingsFailed, setListingsFailed] = useState(false);
  const [listingsRead, setListingsRead] = useState(false);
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
  const latest = useRef(0);
  const lifetime = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    const mounted = new AbortController();
    lifetime.current = mounted;
    return () => {
      mounted.abort();
    };
  }, []);

  useLayoutEffect(() => {
    setConfirmation(undefined);
  }, [dropId]);

  const read = useCallback(() => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    const mine = ++latest.current;
    return Promise.all([
      readWithinDeadline(deps.clock, readRows(deps), signal).then((fresh) => {
        if (!signal.aborted && latest.current === mine) setRows(fresh ?? null);
      }),
      readWithinDeadline(deps.clock, listMappings(deps.host), signal).then((listed) => {
        if (signal.aborted || latest.current !== mine) return undefined;
        setListingsFailed(listed === undefined);
        if (listed !== undefined) {
          setMappings(listed);
          setListingsRead(true);
        }
        return listed;
      }),
    ]);
  }, [deps]);

  useEffect(() => { void read(); }, [read]);

  useLayoutEffect(() => {
    registerRefresh(async () => read());
  }, [read, registerRefresh]);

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

  return (
    <section aria-label={TEXT.settingsTitle} aria-busy={disabled || busy || changing} className="flex flex-col gap-3 border-t pt-4">
      <h2 className="font-medium">{TEXT.settingsTitle}</h2>
      <p className="text-sm text-muted-foreground">{TEXT.settingsIntro}</p>
      {(accountsFailed || listingsFailed || listingReadBackFailed) && (
        <div><button type="button" className="underline" disabled={off} onClick={() => {
          setAccountReadBackFailed(false);
          setListingReadBackFailed(false);
          void read();
        }}>{TEXT.readAgain}</button></div>
      )}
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
      <p className="text-sm text-muted-foreground">{TEXT.listingsIntro}</p>
      {(listingsFailed || listingReadBackFailed) && <p role="alert" className="text-destructive text-sm">{TEXT.listingsReadFailed}</p>}
      {visibleConfirmation && (listingsFailed || !mappings.some(({ isin }) => isin === visibleConfirmation.isin)) && (
        <ConfirmationNotice result={visibleConfirmation} isin={visibleConfirmation.isin} off={off} onDismiss={() => setConfirmation(undefined)} />
      )}
      {listingsRead && !listingsFailed && mappings.length === 0 && <p className="text-sm">{TEXT.noListings}</p>}
      <ul className="flex flex-col gap-3" hidden={listingsFailed} style={listingsFailed ? { display: "none" } : undefined} aria-label={TEXT.listingsTitle}>
        {(mappings ?? []).map(({ isin, listing }) => (
          <MappingRow key={isin} deps={deps} isin={isin} listing={listing} off={off || listingsFailed} hidden={listingsFailed} isCurrent={isCurrent} canOpen={canOpen} dropId={dropId} onBusy={changeTurn} readSignal={() => lifetime.current?.signal} onReadFailure={() => setListingReadBackFailed(true)}
            confirmation={visibleConfirmation?.isin === isin ? visibleConfirmation : undefined}
            onOpen={() => setConfirmation(undefined)}
            onConfirmation={(result) => setConfirmation((previous) =>
              result ? { ...result, isin } : previous?.isin === isin ? undefined : previous
            )}
          />
        ))}
      </ul>
    </section>
  );
}
