// The first-run questions (spec §8 step 2) for a parsed drop: the account (with the one-device note)
// and one card per traded ISIN without a confirmed listing. Answers are saved as they're given, so
// each question appears once per client and listing; when nothing is left to ask, `onDone` gets the
// account. The check screen comes after it (step 8).
//
// Everything is one session of one drop on one host: a new drop or host starts a new session, so no
// answer, search or completion of the old one reaches it. Within a session only each card's latest
// search counts, and a refusal's message stays through the refresh.
//
// Every answer is a write that can land and lose its reply, so after each one the state is read
// again, and what storage says wins: a question whose write landed is gone, one storage reopened is
// asked again. Until a read succeeds after a write, no other answer can be given (a lost create
// can't become two accounts), the session can't finish, and a "Read Wealthfolio again" button retries
// the read; meanwhile only the answers this screen saw succeed are hidden.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type FirstRunState, type HostAccount, type HostDeps, type ListingOption, type ListingSuggestions, HostError, NEW_ACCOUNT, chooseAccount, confirmListing,
  createAccount, firstRunState, searchListings, suggestListings,
} from "../../host/index.ts";
import type { Statement } from "../../wealthspectrum/types.ts";
import { AccountPicker } from "./account-picker.tsx";
import { ListingCard } from "./listing-card.tsx";
import { OneDeviceNote } from "./one-device-note.tsx";

/** An error as the screen says it: a host error's fixed text, or a fixed sentence; never a thrown value's text. */
export const problemText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");

const CONFIRM_REFUSED: Record<string, string> = {
  imported: "This security has imported activities, so its listing can't be changed.",
  "open-batch": "An import is unfinished, so listings can't be changed until it's finished or released.",
  unprovable: "An archived account, or one whose record can't be read, may hold this security's trades, so its listing can't be changed.",
  "listing-taken": "That listing is already confirmed for another security.",
  "asset-taken": "That Wealthfolio asset is already another security's.",
  "not-nse": "That isn't an NSE listing.",
  "not-inr": "That listing isn't quoted in INR.",
  "no-canonical": "Wealthfolio didn't give that result's listing.",
  "unsupported-type": "That listing isn't a share or ETF this add-on imports.",
  "not-isin": "That security's ISIN isn't valid.",
  changed: "Something this confirmation depends on changed while it ran (perhaps in another tab). Try again.",
};

export const CHOOSE_REFUSED = "That account can't be used any more. Choose again.";
export const CREATE_UNCERTAIN = "Wealthfolio didn't confirm the new account. If an empty account named PMS is listed now, choose it.";
export const CREATE_NOT_REMEMBERED = "The account named PMS was created, but the choice couldn't be saved. Choose it below.";
export const CREATE_TAKEN =
  "The account named PMS was created, but another client's statements were imported into it meanwhile, so it can't be used here. Choose another account, or create one.";
export const READ_AGAIN = "Read Wealthfolio again";
export const CREATE_PENDING =
  "A new account may still appear: Wealthfolio didn't confirm the last one. Create comes back once a read two minutes after that attempt shows no new account named PMS; if one appears, choose it.";
/**
 * How long after a create whose reply was lost its account may still appear: twice the 60 s that
 * Wealthfolio 3.13.1's client gives `create_account` (the "interactive" budget, config/timeouts.json).
 */
export const CREATE_SETTLED_MS = 120_000;
export const STALE = "Wealthfolio couldn't be read after the last answer, so nothing else can be answered until it is.";

interface CardState {
  suggestions?: ListingSuggestions;
  searching: boolean;
  problem?: string;
}

/**
 * Creates whose reply was lost, per host and client, for the page: a new drop's remount keeps them
 * (the create may still land), a reload drops them. `at`: when the create was sent (monotonic);
 * `before`: the accounts listed just before it.
 */
const lostCreates = new WeakMap<object, Map<string, { at: number; before: ReadonlySet<string> }>>();
const lostCreate = (host: object, fingerprint: string) => lostCreates.get(host)?.get(fingerprint);
function setLostCreate(host: object, fingerprint: string, v: { at: number; before: ReadonlySet<string> } | undefined) {
  const m = lostCreates.get(host) ?? new Map<string, { at: number; before: ReadonlySet<string> }>();
  if (v) m.set(fingerprint, v);
  else m.delete(fingerprint);
  lostCreates.set(host, m);
}

const ids = new WeakMap<object, number>();
let nextId = 0;
const idOf = (o: object) => {
  let id = ids.get(o);
  if (id === undefined) ids.set(o, (id = ++nextId));
  return id;
};

export function FirstRunQuestions(props: { deps: HostDeps; statement: Statement; onDone: (accountId: string) => void }) {
  return <Session key={`${idOf(props.deps)}:${idOf(props.statement)}`} {...props} />;
}

function Session({ deps, statement, onDone }: { deps: HostDeps; statement: Statement; onDone: (accountId: string) => void }) {
  const [state, setState] = useState<FirstRunState | undefined>(undefined);
  const [loadProblem, setLoadProblem] = useState<string | undefined>(undefined);
  /** A refusal or caution about the last answer: kept through the refresh that follows it. */
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [cards, setCards] = useState<Record<string, CardState>>({});
  /** Answers seen to succeed since the last successful read: shown as answered only until a read succeeds. */
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [chosen, setChosen] = useState<HostAccount | undefined>(undefined);
  /** A write was attempted since the last successful read: nothing else can be answered, and the session can't finish. */
  const [stale, setStale] = useState(false);
  /** A read in flight: one at a time. */
  const [reading, setReading] = useState(false);
  /**
   * A create whose reply was lost, for this client (kept for the page, lostCreates): Create stays
   * off across reads until one begun CREATE_SETTLED_MS after it was sent shows no new account named
   * PMS, or one appears (then it's offered).
   */
  const [createHeld, setCreateHeld] = useState(false);
  const searched = useRef(new Set<string>());
  const latest = useRef(new Map<string, number>());
  const done = useRef(false);
  /** Bumped by every answer and every read as it begins: a read's reply lands only if nothing newer began after it. */
  const epoch = useRef(0);
  /** The read in flight, which the next one waits for: one read at a time. */
  const inflight = useRef<Promise<void> | undefined>(undefined);
  /** An answer in progress (set synchronously, before React re-renders): a second click waits for nothing. */
  const acting = useRef(false);

  const readOnce = useCallback(async () => {
    const mine = ++epoch.current;
    setReading(true);
    try {
      const startedAt = deps.clock.monotonic();
      const fresh = await firstRunState(deps, statement);
      if (epoch.current !== mine) return;
      setState(fresh);
      setLoadProblem(undefined);
      // Storage is the truth now: local answers no longer stand in for it.
      setStale(false);
      setAnswered(new Set());
      setChosen(undefined);
      const pending = lostCreate(deps.host, fresh.fingerprint);
      if (pending) {
        const listed = fresh.accountQuestion ? [...fresh.accountQuestion.offered, ...fresh.accountQuestion.notOffered].map((c) => c.account) : [];
        const landed = listed.some((a) => !pending.before.has(a.id) && a.name === NEW_ACCOUNT.name);
        if (landed || fresh.account !== undefined || startedAt - pending.at >= CREATE_SETTLED_MS) setLostCreate(deps.host, fresh.fingerprint, undefined);
      }
      setCreateHeld(lostCreate(deps.host, fresh.fingerprint) !== undefined);
    } catch (e) {
      if (epoch.current === mine) setLoadProblem(problemText(e));
    } finally {
      if (epoch.current === mine) setReading(false);
    }
  }, [deps, statement]);

  /** A read, queued behind any read in flight. */
  const reload = useCallback(() => {
    const next = (inflight.current ?? Promise.resolve()).then(readOnce);
    inflight.current = next;
    void next.finally(() => {
      if (inflight.current === next) inflight.current = undefined;
    });
    return next;
  }, [readOnce]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Runs a search for a card; only the card's latest one lands. */
  const searchFor = useCallback((isin: string, run: () => Promise<ListingSuggestions>) => {
    const id = (latest.current.get(isin) ?? 0) + 1;
    latest.current.set(isin, id);
    setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: true, problem: undefined } }));
    run().then(
      (suggestions) => {
        if (latest.current.get(isin) === id) setCards((c) => ({ ...c, [isin]: { suggestions, searching: false } }));
      },
      (e) => {
        // A failed search leaves no result set to confirm from (not the older one): its fixed
        // error, and the search controls.
        if (latest.current.get(isin) === id) setCards((c) => ({ ...c, [isin]: { ...c[isin], suggestions: { options: [], searched: true }, searching: false, problem: problemText(e) } }));
      },
    );
  }, []);

  // Each card's automatic search runs once.
  useEffect(() => {
    for (const q of state?.listingQuestions ?? []) {
      if (searched.current.has(q.isin)) continue;
      searched.current.add(q.isin);
      searchFor(q.isin, () => suggestListings(deps.host, q.isin));
    }
  }, [deps, state, searchFor]);

  const account = state?.account;
  // Local answers are set only during a write and cleared by the read after it: they stand in for
  // storage only while that read fails.
  const listingQuestions = (state?.listingQuestions ?? []).filter((q) => !answered.has(q.isin));
  const finished = state !== undefined && !stale && account !== undefined && listingQuestions.length === 0;
  useEffect(() => {
    if (finished && account && !done.current) {
      done.current = true;
      onDone(account.id);
    }
  }, [finished, account, onDone]);

  /** An answer: a write, then the state read again whatever happened. */
  const act = async (f: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    // A read still in flight began before this answer: its reply is dropped, and the read after the
    // answer waits for it to settle (one at a time).
    epoch.current += 1;
    setReading(false);
    setBusy(true);
    setStale(true);
    try {
      await f();
    } finally {
      await reload();
      setBusy(false);
      acting.current = false;
    }
  };
  const locked = busy || stale;

  if (!state) return loadProblem ? <p role="alert" className="text-destructive text-sm">{loadProblem}</p> : <p className="text-muted-foreground text-sm">Reading Wealthfolio…</p>;
  const confirm = (isin: string, option: ListingOption) =>
    act(async () => {
      try {
        const r = await confirmListing(deps.host, deps.locks, isin, option);
        if (!r.ok) setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: false, problem: CONFIRM_REFUSED[r.reason] } }));
        else setAnswered((a) => new Set([...a, isin]));
      } catch (e) {
        setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: false, problem: problemText(e) } }));
      }
    });

  return (
    <div className="flex flex-col gap-4">
      {loadProblem && <p role="alert" className="text-destructive text-sm">{loadProblem}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {(stale || createHeld) && !busy && (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          {stale ? STALE : CREATE_PENDING}
          <button type="button" className="underline" disabled={reading} onClick={() => void reload()}>
            {READ_AGAIN}
          </button>
        </p>
      )}
      {state.accountQuestion && !chosen && (
        <>
          <AccountPicker
            choices={state.accountQuestion}
            busy={locked}
            onChoose={(id) =>
              act(async () => {
                try {
                  const r = await chooseAccount(deps.host, deps.locks, state.fingerprint, id);
                  setNotice(r.ok ? undefined : CHOOSE_REFUSED);
                  if (r.ok) setChosen(r.account);
                } catch (e) {
                  setNotice(problemText(e));
                }
              })}
            createHeld={createHeld}
            onCreate={() =>
              act(async () => {
                try {
                  const r = await createAccount(deps.host, deps.locks, state.fingerprint, deps.clock);
                  if (r.ok) {
                    setChosen(r.account);
                    setNotice(undefined);
                  } else if (r.reason === "uncertain") {
                    // Sent, unconfirmed: it may still land. Held from when it was sent, against the
                    // accounts read just before it.
                    setNotice(CREATE_UNCERTAIN);
                    setLostCreate(deps.host, state.fingerprint, { at: r.dispatchedAt, before: new Set(r.before) });
                    setCreateHeld(true);
                  } else setNotice(r.reason === "other-client" ? CREATE_TAKEN : CREATE_NOT_REMEMBERED);
                } catch (e) {
                  // A failure before anything was sent: nothing to hold.
                  setNotice(problemText(e));
                }
                // The choices are read again (act) before anything else: a lost reply's account is listed then.
              })}
          />
          {state.oneDeviceNote && <OneDeviceNote />}
        </>
      )}
      {listingQuestions.map((q) => {
        const card = cards[q.isin] ?? { searching: true };
        return (
          <ListingCard
            key={q.isin}
            isin={q.isin}
            name={q.name}
            suggestions={card.suggestions}
            searching={card.searching}
            busy={locked}
            {...(card.problem ? { problem: card.problem } : {})}
            onSearch={(text) => searchFor(q.isin, () => searchListings(deps.host, q.isin, text))}
            onConfirm={(option) => void confirm(q.isin, option)}
          />
        );
      })}
    </div>
  );
}
