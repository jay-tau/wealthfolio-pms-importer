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
// can't become two accounts), the session can't finish, and a "Refresh" button retries
// the read; meanwhile only the answers this screen saw succeed are hidden.

import { Button } from "@wealthfolio/ui";
import { readWithinDeadline } from "../../host/read-deadline.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  type FirstRunState, type HostAccount, type HostDeps, type ListingOption, type ListingQuestion, type ListingSuggestions, type StoredListing, HostError, chooseAccount, confirmListing,
  createAccount, firstRunState, rankResults, readListing, repairListing, reconcileCreate, sameListing, searchListings, serializeListing, suggestListings,
} from "../../host/index.ts";
import type { Statement } from "../../wealthspectrum/types.ts";
import { AccountPicker } from "./account-picker.tsx";
import { CancelRead, useLateRead } from "./late-cancel.tsx";
import { Fold } from "./fold.tsx";
import { onUserInput } from "../step-in-view.ts";
import { ListingCard, pickedListingIndex, type ListingPick } from "./listing-card.tsx";
import { MatchList, type MatchRow } from "./match-list.tsx";
import { OneDeviceNote } from "./one-device-note.tsx";
import { ACCOUNT_NAME_LENGTH, CONFIRM_REFUSED, CREATE_NOT_REMEMBERED, CREATE_PENDING, CREATE_UNCERTAIN, MATCHES, SAVING, STOP, STOP_NOW, STOPPING, confirmingListing, confirmingListings, listingsConfirmed,
  manualListingCount, unconfirmedCreateWarning } from "./texts.ts";

/** An error as the screen says it: a host error's fixed text, or a fixed sentence; never a thrown value's text. */
export const problemText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");

export { CONFIRM_REFUSED, CREATE_NOT_REMEMBERED, CREATE_PENDING, CREATE_UNCERTAIN };

export const CHOOSE_REFUSED = "That account can't be used any more. Choose again.";
export const CHOSEN_ELSEWHERE = "Another tab has already chosen an account for these statements, and that choice stands.";
export const CREATE_UNUSABLE = (name: string) =>
  `The account named ${name} was created, but it changed in Wealthfolio meanwhile (archived, its settings, or activities added), so it can't be used here. Choose another account, or create one.`;
export const CREATE_TAKEN = (name: string) =>
  `The account named ${name} was created, but another client's statements were imported into it meanwhile, so it can't be used here. Choose another account, or create one.`;
export const READ_AGAIN = "Refresh";
export const OUT_OF_RANGE = "These files cover dates before 1 January 1990 or after 31 December 2099, outside the dates this add-on handles. Nothing was read or written.";
export const CREATE_CHANGED = "This client's account choice changed while Create ran (perhaps in another tab), so nothing was created. Choose an account, or create one.";
export { CREATE_SETTLED_MS } from "../../host/index.ts";
export const STALE = "Wealthfolio couldn't be read after the last answer, so nothing else can be answered until it is.";

interface CardState {
  suggestions?: ListingSuggestions;
  pick?: ListingPick;
  searching: boolean;
  /** The results shown are being ranked again after a read: they stay in view, with nothing to pick or confirm. */
  ranking?: boolean;
  /**
   * The result set's search: each search the card or the user starts bumps it; ranking the same
   * results again (after a read) keeps it, and with it the user's pick (ListingCard).
   */
  search: number;
  /** Why the last search or ranking failed, as fixed text: the next one clears it. */
  searchProblem?: string;
  /** Why the last confirmation was refused, as fixed text: kept through rankings and reads, until the user searches or confirms again. */
  refusal?: string;
}

/** The card whose own confirmation runs, as it was when pressed. It stays until the answer is settled, then folds away (in the list, under its line). */
interface Closing {
  question: ListingQuestion;
  card: CardState;
  saving: boolean;
  /** What a line of the list is being confirmed as. */
  line?: ListingOption;
}

/** A line of the list, and the listing it's confirmed as, or was sent to be. */
interface Line {
  question: ListingQuestion;
  option: ListingOption;
}

/** Confirm all's run: how many of its listings are confirmed, and the one being confirmed. */
interface Batch {
  done: number;
  total: number;
  line?: Line;
  /** Stop was pressed: the listing being confirmed is the last. */
  stopping?: boolean;
}

const ids = new WeakMap<object, number>();
let nextId = 0;
const idOf = (o: object) => {
  let id = ids.get(o);
  if (id === undefined) ids.set(o, (id = ++nextId));
  return id;
};

export function FirstRunQuestions(props: { deps: HostDeps; statement: Statement; disabled?: boolean; registerReload?: (reload?: () => Promise<string | undefined>) => void; onDone: (accountId: string) => void; isCurrent?: () => boolean; onBusy?: (busy: boolean, account?: string) => boolean; /** The user answered, or asked for another read. */ onAnswer?: () => void }) {
  return <Session key={`${idOf(props.deps)}:${idOf(props.statement)}`} {...props} />;
}

function Session({ deps, statement, disabled, registerReload, onDone, onBusy, onAnswer, isCurrent }: { deps: HostDeps; statement: Statement; disabled?: boolean; registerReload?: (reload?: () => Promise<string | undefined>) => void; onDone: (accountId: string) => void; isCurrent?: () => boolean; onBusy?: (busy: boolean, account?: string) => boolean; onAnswer?: () => void }) {
  const [state, setState] = useState<FirstRunState | undefined>(undefined);
  const [loadProblem, setLoadProblem] = useState<string | undefined>(undefined);
  /** A refusal or caution about the last answer: kept through the refresh that follows it. */
  /** The notice, and the account it's about (a create's account, or a choice found saved), if any. */
  const [noticeState, setNoticeState] = useState<{ text: string; account?: string; asksToChoose?: boolean } | undefined>(undefined);
  const setNotice = (text: string | undefined, details?: { account?: string; asksToChoose?: boolean }) =>
    setNoticeState(text === undefined ? undefined : { text, ...details });
  const [listingRefusal, renderListingRefusal] = useState<{ isin: string; text: string }>();
  const currentRefusal = useRef<typeof listingRefusal>(undefined);
  const approvedListings = useRef(new Map<string, StoredListing>());
  const setListingRefusal = useCallback((refusal: typeof listingRefusal) => {
    currentRefusal.current = refusal;
    renderListingRefusal(refusal);
  }, []);
  const [busy, setBusy] = useState(false);
  const [manualCards, setManualCards] = useState<ReadonlySet<string>>(new Set());
  const [cards, setCards] = useState<Record<string, CardState>>({});
  const [closing, setClosing] = useState<Closing | undefined>(undefined);
  const [batch, setBatch] = useState<Batch | undefined>(undefined);
  /**
   * The list's lines opened to change, each with the result set it had, until their results have folded
   * away again. One being confirmed keeps its results as they were (`sent`): they fold away once it's saved.
   */
  const [opened, setOpened] = useState<ReadonlyMap<string, { search: number; closing?: boolean; sent?: { card: CardState; option: ListingOption } }>>(new Map());
  /** The lines sent to be confirmed. `saved` once a read shows storage has that listing: only then are they ticked, and they stay. */
  const [sent, setSent] = useState<ReadonlyMap<string, Line & { saved: boolean }>>(new Map());
  /** Every first search has an answer: only then do the securities to pick move out of the list, all at once. */
  const [sorted, setSorted] = useState(false);
  const stopBatch = useRef(false);
  /** How many listings the running batch has confirmed, and what a screen reader hears once it ends. */
  const batchDone = useRef<number>(undefined);
  const [batchSaid, setBatchSaid] = useState("");
  const questions = useRef<HTMLDivElement>(null);
  const recovery = useRef<HTMLParagraphElement>(null);
  /** Confirm all's button, which is Stop while it runs. It keeps the focus; gone at the end, the way to read again takes it, or the questions. */
  const batchButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (batch || !refocus.current) return;
    refocus.current = false;
    if (!batchButton.current || batchButton.current.style.visibility === "hidden") (recovery.current ?? questions.current)?.focus({ preventScroll: true });
  }, [batch]);
  /** Refresh goes while it reads. What the read brings takes the focus it had, if the user has done nothing since. */
  const all = useRef<HTMLDivElement>(null);
  const retried = useRef(false);
  const [retries, setRetries] = useState(0);
  useEffect(() => onUserInput(() => { retried.current = false; }), []);
  useLayoutEffect(() => {
    if (retried.current && document.hasFocus() && document.activeElement === document.body) (recovery.current ?? all.current)?.focus({ preventScroll: true });
    retried.current = false;
  }, [retries]);
  /** A line that left the list with the focus in it: its own card takes it, or the questions. */
  const lineLeft = useRef<string>(undefined);
  useLayoutEffect(() => {
    const isin = lineLeft.current;
    if (isin === undefined) return;
    lineLeft.current = undefined;
    const card = questions.current?.querySelector<HTMLElement>(`[data-question="${isin}"]`);
    (card ?? questions.current ?? recovery.current)?.focus({ preventScroll: true });
  });
  /** Answers seen to succeed since the last successful read: shown as answered only until a read succeeds. */
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [chosen, setChosen] = useState<HostAccount | undefined>(undefined);
  /** A write was attempted since the last successful read: nothing else can be answered, and the session can't finish. */
  const [stale, setStale] = useState(false);
  /** A read in flight: one at a time. */
  const [reading, setReading] = useState(false);
  /** The latest read's number. */
  const [readNumber, setReadNumber] = useState(0);
  const lateRead = useLateRead(reading ? readNumber : undefined);
  /**
   * A create for this client that may still land (the host layer's createPending, kept with the
   * page's lock queue): Create stays off across reads until reconcileCreate settles it.
   */
  const [pendingCreateName, setPendingCreateName] = useState<string>();
  /** A refused answer or an expired hold can leave the create's outcome unconfirmed. */
  const [unconfirmedCreateName, setUnconfirmedCreateName] = useState<string>();
  const searchedCards = useRef(new Set<string>());
  const latest = useRef(new Map<string, number>());
  const done = useRef(false);
  /** Bumped by every answer and every read as it begins: a read's reply lands only if nothing newer began after it. */
  const epoch = useRef(0);
  /** The screen was retired (a new drop's questions replaced it): it starts no read and lands none. */
  const retired = useRef(false);
  /** The read in flight, which the next one waits for: one read at a time. */
  const pageReadProblem = useRef<string | undefined>(undefined);
  const inflight = useRef<Promise<"ok" | "rerank-failed" | "read-failed" | undefined> | undefined>(undefined);
  /** An answer in progress (set synchronously, before React re-renders): a second click waits for nothing. */
  const acting = useRef(false);
  /**
   * Each card's latest settled results, or "searching" while a search or ranking runs, set as they
   * settle (not at the next render): a read landing in the same batch as a search's results ranks
   * them again, as §8 requires.
   */
  const settledNow = useRef(new Map<string, ListingSuggestions | "searching">());
  /** Reads that landed: a ranking that a read landed during is ranked again before it shows. */
  const readsLanded = useRef(0);
  const currentQuestions = useRef<readonly ListingQuestion[]>([]);

  /**
   * Runs a search for a card (`fresh`: a new result set, which clears the last refusal, unless it's
   * "again", the automatic one a closed line goes back to), or ranks its
   * results again (not fresh: the set, its pick and the refusal stay); only the card's latest lands.
   * A ranking whose ownership reads a read landed during is ranked again before it shows, so a
   * listing another card took meanwhile never shows as free.
   */
  const searchFor = useCallback((isin: string, run: (active: () => boolean) => Promise<ListingSuggestions>, fresh: boolean | "again", name: string, readCurrent?: () => boolean) => {
    const start = (run: (active: () => boolean) => Promise<ListingSuggestions>, fresh: boolean | "again"): Promise<boolean> => {
      const id = (latest.current.get(isin) ?? 0) + 1;
      latest.current.set(isin, id);
      const previous = settledNow.current.get(isin);
      settledNow.current.set(isin, "searching");
      const since = readsLanded.current;
      setCards((c) => {
        const was = c[isin] ?? { searching: true, search: 0 };
        const ranking = !fresh && !was.searching;
        return { ...c, [isin]: { ...was, searching: !ranking, ranking, searchProblem: undefined, search: was.search + (fresh ? 1 : 0), ...(fresh === true ? { refusal: undefined } : {}) } };
      });
      const active = () => !retired.current && isCurrent?.() !== false && readCurrent?.() !== false && latest.current.get(isin) === id;
      return run(active).then(
        (suggestions) => {
          // A retired screen applies nothing and ranks nothing again.
          if (!active()) return false;
          if (readsLanded.current !== since && suggestions.options.length > 0) {
            const cached = suggestions;
            settledNow.current.set(isin, cached);
            setCards((c) => ({ ...c, [isin]: { ...c[isin], suggestions: cached } }));
            const results = suggestions.options.map((o) => o.result);
            return start((current) => rankResults(deps.host, isin, results, name, undefined, currentQuestions.current.find((q) => q.isin === isin)?.mapping, current), false);
          } else {
            settledNow.current.set(isin, suggestions);
            setCards((c) => ({ ...c, [isin]: { ...c[isin], suggestions, searching: false, ranking: false } }));
            return true;
          }
        },
        (e) => {
          // A failed search leaves no result set to confirm from (not the older one): its fixed
          // error, and the search controls.
          // (Equivalent mutant, step 7 round 11 sweep Q4: a failure ranks nothing, and a retired
          // screen's state goes nowhere; checked as the result is.)
          if (!active()) return false;
          const none: ListingSuggestions = { options: [], searched: true };
          if (!fresh) setStale(true);
          settledNow.current.set(isin, !fresh && previous && previous !== "searching" ? previous : none);
          setCards((c) => ({ ...c, [isin]: { ...c[isin], suggestions: fresh ? none : c[isin]?.suggestions, searching: false, ranking: false, searchProblem: problemText(e) } }));
          return false;
        },
      );
    };
    return start(run, fresh);
  }, [deps, isCurrent]);

  const closeCard = useCallback((isin: string) => {
    currentQuestions.current = currentQuestions.current.filter((question) => question.isin !== isin);
    latest.current.set(isin, (latest.current.get(isin) ?? 0) + 1);
    searchedCards.current.delete(isin);
    settledNow.current.delete(isin);
    setManualCards((previous) => {
      const next = new Set(previous);
      next.delete(isin);
      return next;
    });
    setCards((previous) => {
      const next = { ...previous };
      delete next[isin];
      return next;
    });
  }, []);

  const reconciledListings = useRef<FirstRunState["listings"]>(undefined);
  const resolvedAccount = useRef<string | undefined>(undefined);
  const cancelRead = useRef<(() => void) | undefined>(undefined);
  const readOnce = useCallback(async (insideTurn = false) => {
    // A read queued before the screen was retired doesn't start.
    if (retired.current || isCurrent?.() === false) return "read-failed" as const;
    if (!insideTurn && !acting.current && onBusy?.(true) === false) {
      setLoadProblem("Wait until the current operation finishes, then press Refresh.");
      return "read-failed" as const;
    }
    const ownsTurn = !insideTurn && !acting.current;
    resolvedAccount.current = undefined;
    const mine = ++epoch.current;
    setReading(true);
    setReadNumber(mine);
    let cancelled = false;
    let stop!: () => void;
    const stopped = new Promise<undefined>((resolve) => {
      stop = () => {
        cancelled = true;
        resolve(undefined);
      };
    });
    cancelRead.current = stop;
    try {
      const startedAt = deps.clock.monotonic();
      const current = () => !cancelled && !retired.current && epoch.current === mine && isCurrent?.() !== false;
      let saltWrite: Promise<void> | undefined;
      const read = firstRunState(deps, statement, () => {
        if (!current()) throw new Error("selection-retired");
      }, (write) => { saltWrite = write; }, (name) => {
        setPendingCreateName(name);
        if (readsLanded.current === 0) setUnconfirmedCreateName(name);
      });
      const fresh = await Promise.race([read, stopped]);
      if (!fresh) {
        await saltWrite?.catch(() => undefined);
        if (!retired.current && epoch.current === mine) {
          setStale(true);
          setLoadProblem("Stopped reading Wealthfolio.");
        }
        return "read-failed" as const;
      }
      if (!current()) return "read-failed" as const;
      for (const { isin } of currentQuestions.current) {
        if (!fresh.listingQuestions.some((question) => question.isin === isin)) closeCard(isin);
      }
      const refusal = currentRefusal.current;
      if (refusal && !fresh.listingQuestions.some(({ isin }) => isin === refusal.isin)) {
        const saved = fresh.listings?.[refusal.isin];
        const approved = approvedListings.current.get(refusal.isin);
        setListingRefusal(saved && approved && sameListing(saved, approved)
          ? undefined : { isin: refusal.isin, text: CONFIRM_REFUSED.changed });
      }
      reconciledListings.current = fresh.listings;
      currentQuestions.current = fresh.listingQuestions;
      // A line is confirmed while storage has the listing it was sent with, however that landed. Asked again, or on another listing, it isn't one.
      const questionOf = (isin: string) => fresh.listingQuestions.find((question) => question.isin === isin);
      const isSaved = (isin: string, { listing }: ListingOption) => {
        const now = fresh.listings?.[isin];
        return now !== undefined && listing !== undefined && sameListing(now, listing) && !questionOf(isin);
      };
      setSent((before) => new Map([...before].filter(([isin, { option }]) => isSaved(isin, option)).map(([isin, line]) => [isin, { ...line, saved: true }])));
      // A line still asked stays open. One confirmed keeps its entry until its results have folded; any other, gone or with a card of its own now, isn't open.
      setOpened((before) => new Map([...before].flatMap(([isin, { sent, ...line }]) => {
        const question = questionOf(isin);
        if (question) return question.mapping ? [] : [[isin, line] as const];
        return sent && isSaved(isin, sent.option) ? [[isin, { sent, ...line }] as const] : [];
      })));
      setState(fresh);
      const pendingName = reconcileCreate(deps.locks, fresh.fingerprint, fresh, startedAt);
      setPendingCreateName(pendingName);
      if (fresh.account) setUnconfirmedCreateName(undefined);
      setNoticeState((notice) => {
        if (fresh.account && notice?.text === CREATE_NOT_REMEMBERED && notice.account === fresh.account.id) return undefined;
        if (!notice && pendingName !== undefined) return { text: CREATE_UNCERTAIN, asksToChoose: true };
        return notice;
      });
      pageReadProblem.current = undefined;
      setLoadProblem(undefined);
      // Storage is the truth now: local answers no longer stand in for it.
      setStale(false);
      setAnswered(new Set());
      setChosen(undefined);
      readsLanded.current += 1;
      // Each open card's results ranked again against what storage says now (another card's
      // confirmation may have taken a listing it preselected), without asking the provider again.
      // A card still searching ranks its results again when they come (searchFor).
      const settled = new Map(settledNow.current);
      const rankings = [];
      for (const q of fresh.listingQuestions) {
        const cached = settled.get(q.isin);
        if (cached === undefined || cached === "searching" || cached.options.length === 0) continue;
        rankings.push(searchFor(q.isin, (active) => rankResults(deps.host, q.isin, cached.options.map((o) => o.result), q.name, undefined, q.mapping, active), false, q.name, current));
      }
      const results = await Promise.race([Promise.all(rankings), stopped]);
      if (cancelled && !retired.current && epoch.current === mine) {
        for (const [isin, cached] of settled) {
          if (!cached || cached === "searching" || settledNow.current.get(isin) !== "searching") continue;
          settledNow.current.set(isin, cached);
          setCards((c) => ({ ...c, [isin]: { ...c[isin], suggestions: cached, searching: false, ranking: false } }));
        }
      }
      const ranked = results?.every(Boolean) === true;
      if (!retired.current && epoch.current === mine && !ranked) setStale(true);
      if (ranked && !currentRefusal.current && fresh.listingQuestions.length === 0) resolvedAccount.current = fresh.account?.id;
      return ranked ? "ok" as const : "rerank-failed" as const;
    } catch (e) {
      if (epoch.current === mine) {
        setStale(true);
        pageReadProblem.current = problemText(e);
        setLoadProblem(pageReadProblem.current);
      }
      return "read-failed" as const;
    } finally {
      if (cancelRead.current === stop) cancelRead.current = undefined;
      if (epoch.current === mine) setReading(false);
      if (ownsTurn) onBusy?.(false, resolvedAccount.current);
    }
  }, [deps, statement, searchFor, closeCard, onBusy, isCurrent, setListingRefusal]);

  /** A read, queued behind any read in flight. */
  const reload = useCallback(() => {
    const next = (inflight.current ?? Promise.resolve()).then(() => readOnce());
    inflight.current = next;
    void next.finally(() => {
      if (inflight.current === next) inflight.current = undefined;
    });
    return next;
  }, [readOnce]);

  /** The user's own Refresh. */
  const retry = () => {
    onAnswer?.();
    retried.current = true;
    void reload().then(() => setRetries((n) => n + 1));
  };

  useEffect(() => {
    void reload();
  }, [reload]);

  useLayoutEffect(() => {
    registerReload?.(async () => {
      const result = await readOnce(true);
      return result === "ok" && !retired.current && isCurrent?.() !== false ? resolvedAccount.current : undefined;
    });
    return () => registerReload?.();
  }, [registerReload, readOnce, isCurrent]);

  // A retired screen (a new drop's questions replaced it) ends here: a read still in flight is
  // dropped when it comes back, and none starts after (a queued one, an answer's follow-up), so no
  // older picture can settle the page's create hold. A layout effect, so it's retired in the commit
  // that unmounts it, before anything the replacement's layout effects settle can reach it (a passive
  // cleanup runs later). Set again on every mount (React's development mode mounts twice).
  useLayoutEffect(() => {
    retired.current = false;
    return () => {
      retired.current = true;
      cancelRead.current?.();
    };
  }, []);

  const searchAutomatically = useCallback((q: ListingQuestion, fresh: true | "again" = true) => {
    void searchFor(q.isin, (active) => suggestListings(deps.host, q.isin, q.name, undefined,
      () => currentQuestions.current.find((question) => question.isin === q.isin)?.mapping,
      () => active() &&
        currentQuestions.current.some((question) => question.isin === q.isin)), fresh, q.name);
  }, [deps, searchFor]);

  // Each card's automatic search runs once.
  useEffect(() => {
    for (const q of currentQuestions.current) {
      if (searchedCards.current.has(q.isin)) continue;
      searchedCards.current.add(q.isin);
      searchAutomatically(q);
    }
  }, [state, searchAutomatically]);

  const account = state?.account;
  // Local answers are set only during a write and cleared by the read after it: they stand in for
  // storage only while that read fails.
  const listingQuestions = (state?.listingQuestions ?? []).filter((q) => !answered.has(q.isin));
  const finished = state !== undefined && !reading && !busy && !listingRefusal && !stale && account !== undefined && listingQuestions.length === 0;
  useEffect(() => {
    if (finished && account && !done.current) {
      done.current = true;
      onDone(account.id);
    }
  }, [finished, account, onDone]);

  /** An answer: a write, then the state read again whatever happened. */
  const act = async (f: () => Promise<void>, reconcile = true) => {
    if (retired.current || acting.current || onBusy?.(true) === false) return;
    onAnswer?.();
    acting.current = true;
    // A read still in flight began before this answer: its reply is dropped, and the read after the
    // answer waits for it to settle (one at a time).
    epoch.current += 1;
    setReading(false);
    setBusy(true);
    setStale(true);
    setBatch(undefined);
    setBatchSaid("");
    batchDone.current = undefined;
    try {
      await f();
    } finally {
      // (Equivalent mutant, step 7 round 10 sweep Q3: a read a retired screen queues returns at once;
      // not queuing it at all is the plainer rule.)
      if (reconcile && !retired.current) await reload();
      setBusy(false);
      if (batchDone.current !== undefined) setBatchSaid(listingsConfirmed(batchDone.current));
      refocus.current = batchButton.current !== null && batchButton.current === document.activeElement;
      setBatch(undefined);
      // An answered card folds away now; one still asked is simply shown.
      setClosing((c) => c && !currentQuestions.current.some(({ isin }) => isin === c.question.isin) ? { ...c, saving: false } : undefined);
      acting.current = false;
      onBusy?.(false, resolvedAccount.current);
    }
  };
  const orphanRefusal = listingRefusal && !listingQuestions.some(({ isin }) => isin === listingRefusal.isin)
    ? listingRefusal : undefined;
  const locked = disabled || busy || stale || Boolean(orphanRefusal);

  // The notice reconciled with the choice storage shows now. "That choice stands" only while a choice
  // does (one gone unusable since reopens the picker). A notice asking to choose below gives way,
  // once a read finds a choice, to "that choice stands" when the choice is another account than the
  // one the notice is about (another tab's, saved while Create or a pick ran), and to nothing when
  // it's that very account (this screen's create, whose choice write landed though its reply was
  // lost). This screen's own successful choice clears the notice as it's made. Until the read after
  // the answer succeeds (stale), the notice shows as it was set.
  const chosenId = state?.account?.id;
  const shownNotice = noticeState === undefined ? undefined
    : stale ? noticeState.text
    : noticeState.text === CHOSEN_ELSEWHERE ? (chosenId !== undefined ? CHOSEN_ELSEWHERE : undefined)
    : chosenId !== undefined && noticeState.asksToChoose ? (chosenId === noticeState.account ? undefined : CHOSEN_ELSEWHERE)
    : noticeState.text;
  const cancelLookup = () => cancelRead.current?.();
  const unconfirmedName = chosen || shownNotice === CHOSEN_ELSEWHERE ? undefined : pendingCreateName ?? unconfirmedCreateName;
  const unconfirmedNotice = unconfirmedName !== undefined && <p role="status" className="text-sm">{CREATE_UNCERTAIN}</p>;
  const unconfirmedWarning = unconfirmedName !== undefined && (
    <span role="status" className="min-w-0 whitespace-pre-wrap break-words">
      {unconfirmedCreateWarning(unconfirmedName)}{pendingCreateName !== undefined && ` ${CREATE_PENDING}`}
    </span>
  );
  if (!state) {
    if (reading || !loadProblem) return (
      <div className="flex items-center gap-2">
        <p className="text-muted-foreground text-sm">Reading Wealthfolio…</p>
        {reading && <button type="button" onClick={cancelLookup}>Cancel</button>}
      </div>
    );
    // The first read failed: its fixed text, and a way to read again without dropping the files again.
    return (
      <div ref={all} tabIndex={-1} className="flex flex-col gap-2 outline-none">
        <p role="alert" className="text-destructive text-sm">{loadProblem}</p>
        {unconfirmedNotice}
        {unconfirmedWarning && <p className="text-sm">{unconfirmedWarning}</p>}
        <div>
          <button type="button" className="underline text-sm" disabled={disabled || reading} onClick={retry}>
            {READ_AGAIN}
          </button>
        </div>
      </div>
    );
  }
  // C2's period gate: nothing is asked for files outside the dates the add-on handles.
  if (state.outOfRange) return <p role="alert" className="text-destructive text-sm">{OUT_OF_RANGE}</p>;
  // A refusal is the card's own (not a search's): rankings and reads after it keep it.
  const confirm = async (question: ListingQuestion, option: ListingOption | undefined, batch: boolean, listed: boolean) => {
    const { isin, mapping } = question;
    const approved = option?.listing ?? mapping;
    if (approved) approvedListings.current.set(isin, approved);
    else approvedListings.current.delete(isin);
    // Sent once its mapping is about to be written: a failure before that wrote nothing.
    let wrote = false;
    const markSent = () => {
      wrote = true;
      if (listed && option) setSent((before) => new Map(before).set(isin, { question, option, saved: false }));
    };
    /** Nothing was saved from here: its line, if open, is open as before. */
    const unsend = () => setOpened((before) => { const { sent, ...line } = before.get(isin) ?? { search: 0 }; return sent ? new Map(before).set(isin, line) : before; });
    setCards((current) => ({ ...current, [isin]: { ...(current[isin] ?? { search: 0, searching: true }), refusal: undefined } }));
    setListingRefusal(undefined);
    let lostReply = false;
    let refusal: string | undefined;
    let readBackTimedOut = false;
    let confirmed: StoredListing | undefined;
    setStale(true);
    try {
      const current = settledNow.current.get(isin);
      const latestOption = current && current !== "searching" && current.options.find((item) => item.result === option?.result);
      const result = !option && question.repairable && mapping
        ? await repairListing(deps.host, deps.locks, isin, mapping)
        : latestOption && latestOption.blocked.length === 0
          ? await confirmListing(deps.host, deps.locks, isin, latestOption, deps, { mapping, onMappingWrite: markSent })
          : { ok: false, reason: "changed" } as const;
      if (!result.ok) {
        refusal = CONFIRM_REFUSED[result.reason];
        // Refused after its mapping was written (its owner changed since, say): as with a lost reply, what storage has decides.
        lostReply = wrote;
        if (!wrote) unsend();
      }
      else {
        confirmed = result.listing;
        markSent();
        closeCard(isin);
        setAnswered((answers) => new Set([...answers, isin]));
      }
    } catch (error) {
      lostReply = true;
      if (!wrote) unsend();
      refusal = problemText(error);
    }
    if (batch && confirmed && !retired.current && isCurrent?.() !== false) {
      try {
        const result = await readWithinDeadline(deps.clock, readListing(deps.host, isin).then(
          (listing) => ({ listing, error: undefined }), (error: unknown) => ({ listing: undefined, error: problemText(error) }),
        ));
        if (!result) {
          readBackTimedOut = true;
          refusal = problemText(undefined);
        }
        else if (result.error) refusal = result.error;
        else if (!result.listing || !sameListing(result.listing, confirmed)) refusal = CONFIRM_REFUSED.changed;
      } catch (error) {
        refusal = problemText(error);
      }
    }
    const refreshed = readBackTimedOut ? "read-failed" : await reload();
    if (retired.current) return false;
    const resolvedDespiteRefusal = lostReply && refreshed !== "read-failed" &&
      !currentQuestions.current.some((question) => question.isin === isin);
    if (resolvedDespiteRefusal) {
      const saved = reconciledListings.current?.[isin];
      refusal = approved && saved && sameListing(saved, approved)
        ? undefined : CONFIRM_REFUSED.changed;
    }
    if (batch && confirmed && !refusal && refreshed !== "read-failed") {
      const saved = reconciledListings.current?.[isin];
      const reopened = currentQuestions.current.find((open) => open.isin === isin);
      if (!saved || !sameListing(saved, confirmed)) refusal = CONFIRM_REFUSED.changed;
      else if (reopened) refusal = reopened.repairable
        ? "The listing's owner is missing. Repair the saved listing."
        : CONFIRM_REFUSED["listing-taken"];
    }
    if (refusal && ((batch && confirmed) || resolvedAccount.current)) {
      resolvedAccount.current = undefined;
      setStale(true);
    }
    if (batch && refreshed === "read-failed" && !refusal) refusal = pageReadProblem.current;
    setCards((current) => ({ ...current, [isin]: { ...(current[isin] ?? { search: 0, searching: true }), refusal } }));
    setListingRefusal(refusal ? { isin, text: refusal } : undefined);
    // Counted once storage shows it, as its tick is, even if the batch can't go on from here: but not one it was refused, which another tab saved.
    const stored = refreshed === "read-failed" || !(confirmed || (lostReply && wrote)) ? undefined : reconciledListings.current?.[isin];
    if (batch && approved && stored && sameListing(stored, approved) && !currentQuestions.current.some((question) => question.isin === isin)) {
      const done = batchDone.current = (batchDone.current ?? 0) + 1;
      setBatch((b) => b && { ...b, done });
    }
    return refreshed === "ok" && !refusal && !resolvedDespiteRefusal;
  };
  const matched = (questions: readonly ListingQuestion[], rendered = false) => questions.flatMap((question) => {
    const card = cards[question.isin];
    const suggestions = rendered ? (card?.searching ? undefined : card?.suggestions) : settledNow.current.get(question.isin);
    if (!suggestions || suggestions === "searching" || suggestions.preselected === undefined ||
      question.mapping || manualCards.has(question.isin) || opened.has(question.isin) || sent.has(question.isin)) return [];
    const option = suggestions.options[suggestions.preselected];
    return option && option.blocked.length === 0 ? [{ question, option }] : [];
  });

  const renderedMatches = matched(listingQuestions, true);
  const needsManualPick = listingQuestions.filter(({ isin, repairable }) => {
    const card = cards[isin];
    if (repairable || !card?.suggestions || card.searching) return false;
    const { options, preselected } = card.suggestions;
    const chosen = pickedListingIndex(options, card.search, card.pick, preselected);
    return chosen === undefined || options[chosen]?.blocked.length !== 0;
  }).length;

  // The list holds the securities still searched, those matched, those confirmed in it, and, until every
  // first search has an answer, those the user has to pick: they move out together, once, so results that
  // land one by one don't push the page about. The rest have a card of their own above it.
  if (!sorted && listingQuestions.length > 0 && listingQuestions.every(({ isin, mapping }) => mapping || cards[isin]?.suggestions)) setSorted(true);
  const isMatched = (isin: string) => renderedMatches.some(({ question }) => question.isin === isin);
  const isListed = ({ isin, mapping }: ListingQuestion) => !mapping &&
    (opened.has(isin) || sent.has(isin) || isMatched(isin) || !cards[isin]?.suggestions || (!manualCards.has(isin) && (!sorted || cards[isin].searching)));
  const byIsin = (a: ListingQuestion, b: ListingQuestion) => (a.isin < b.isin ? -1 : 1);
  const isAsked = (isin: string) => listingQuestions.some((q) => q.isin === isin);
  /** The card being confirmed, once storage no longer asks for it. */
  const kept = closing && !closing.line && !isAsked(closing.question.isin) ? closing : undefined;
  const cardQuestions = [...listingQuestions.filter((q) => !isListed(q)), ...(kept ? [kept.question] : [])].sort(byIsin);
  /** The line being confirmed: it stays until its answer is settled, unless a read finds it a mapping of another kind, which gets a card to settle. */
  const saving = batch?.line ?? (closing?.saving && closing.line ? { question: closing.question, option: closing.line } : undefined);
  const settled = [...sent.values(), ...(saving && !sent.has(saving.question.isin) ? [saving] : [])].map(({ question }) => question);
  const listed = [...listingQuestions.filter(isListed), ...settled.filter(({ isin }) => !isAsked(isin))].sort(byIsin);
  const ranking = listingQuestions.some(({ isin }) => cards[isin]?.ranking);

  const without = <K, V>(map: ReadonlyMap<K, V>, key: K) => new Map([...map].filter(([k]) => k !== key));
  const openLine = (isin: string) => {
    setOpened((before) => new Map(before).set(isin, { search: cards[isin]?.search ?? 0 }));
  };
  /**
   * Back to what the automatic search found: searched again if the user searched for something else. Why
   * its last confirmation was refused stays, on the line. Until its results have folded away it's still
   * open to Confirm all: what they show isn't what would be saved.
   */
  const closeLine = (q: ListingQuestion) => {
    const searched = cards[q.isin]?.search !== opened.get(q.isin)?.search;
    setOpened((before) => { const was = before.get(q.isin); return was ? new Map(before).set(q.isin, { ...was, closing: true }) : before; });
    setManualCards((before) => new Set([...before].filter((isin) => isin !== q.isin)));
    setCards((before) => before[q.isin] ? { ...before, [q.isin]: { ...before[q.isin], pick: undefined } } : before);
    if (searched) searchAutomatically(q, "again");
  };
  const confirmAll = () => renderedMatches.length > 0 && void act(async () => {
    const approved = renderedMatches;
    let reconciled = false;
    stopBatch.current = false;
    batchDone.current = 0;
    setBatchSaid(confirmingListings(approved.length));
    setBatch({ done: 0, total: approved.length });
    for (const { question, option } of approved) {
      if (retired.current || stopBatch.current) break;
      setBatch((b) => b && { ...b, line: { question, option } });
      const next = matched(currentQuestions.current).find((candidate) => candidate.question.isin === question.isin);
      if (!next?.option.listing || !option.listing ||
        serializeListing(next.option.listing) !== serializeListing(option.listing)) {
        if (!reconciled) await reload();
        break;
      }
      // Each confirmation reconciles once. A failed read needs the user’s retry.
      if (!await confirm(next.question, next.option, true, true)) break;
      reconciled = true;
    }
  }, false);
  const stopAll = () => {
    if (batch?.stopping) {
      cancelLookup();
      return;
    }
    stopBatch.current = true;
    setBatch((b) => b && { ...b, stopping: true });
  };
  /** A security's results: a card of its own, or (`bare`) under its line in the list. */
  const listingCard = (q: ListingQuestion, bare: boolean) => {
    const answeredCard = isAsked(q.isin) ? undefined : bare ? opened.get(q.isin)?.sent?.card : q.isin === closing?.question.isin ? closing.card : undefined;
    const card = answeredCard ?? cards[q.isin] ?? { searching: true, search: 0 };
    const saving = closing?.saving === true && closing.question.isin === q.isin;
    const problem = [card.refusal, card.searchProblem].filter(Boolean).join(" ");
    /** This card's own confirmation (`option`), or its repair. */
    const answer = (option?: ListingOption) => void act(async () => {
      const shown = { ...card, refusal: undefined, searchProblem: undefined };
      setClosing({ question: q, card: shown, saving: true, ...(bare ? { line: option } : {}) });
      if (bare && option) setOpened((before) => { const line = before.get(q.isin); return line ? new Map(before).set(q.isin, { ...line, sent: { card: shown, option } }) : before; });
      await confirm(q, option, false, bare);
    }, false);
    return (
      <>
        {q.mapping && !q.repairable && (
          <p>The saved listing belongs to another security. Choose a replacement and confirm it on this card.</p>
        )}
        {q.repairable && q.mapping && (
          <button type="button" disabled={locked || answeredCard !== undefined} onClick={() => answer()}>
            Repair {q.mapping.symbol} on {q.mapping.exchangeMic === "XBOM" ? "BSE" : "NSE"}
          </button>
        )}
        <ListingCard
          bare={bare}
          isin={q.isin}
          name={q.name}
          suggestions={card.suggestions}
          searching={card.searching}
          ranking={card.ranking}
          busy={locked || answeredCard !== undefined}
          searchId={card.search}
          pick={card.pick}
          progress={saving && <>
            <span role="status" className="text-muted-foreground text-sm">{SAVING}</span>
            {lateRead && <CancelRead onCancel={cancelLookup} />}
          </>}
          {...(problem ? { problem } : {})}
          onSearch={(text) => {
            if (retired.current || isCurrent?.() === false) return;
            setManualCards((current) => new Set([...current, q.isin]));
            void searchFor(q.isin, (active) => searchListings(deps.host, q.isin, text, q.name, q.mapping, active), true, q.name);
          }}
          onPick={(pick) => {
            setCards((current) => current[q.isin] ? { ...current, [q.isin]: { ...current[q.isin], pick } } : current);
            setManualCards((current) => new Set([...current, q.isin]));
          }}
          onConfirm={answer}
        />
      </>
    );
  };
  const rows = listed.map((q): MatchRow => {
    const { isin, name } = q;
    const card = cards[isin];
    const asked = isAsked(isin);
    const isSaving = saving?.question.isin === isin;
    // What it's confirmed as, being confirmed as, or was sent as; otherwise what Confirm all would confirm it as.
    const answer = isSaving ? saving : sent.get(isin);
    const found = card?.searching ? undefined : card?.suggestions;
    const option = answer?.option ?? (found?.preselected === undefined ? undefined : found.options[found.preselected]);
    const line = opened.get(isin);
    return {
      isin, name, option, search: card?.search ?? 0, onOpen: () => openLine(isin), onClose: () => closeLine(q), onLeave: () => { lineLeft.current = isin; },
      // (A read that finds it still asked, or saved, settles what was sent.)
      state: isSaving ? "saving" : sent.has(isin) ? (sent.get(isin)!.saved ? "saved" : "unsettled") : option ? "matched" : !card || card.searching ? "searching" : "unsure",
      // A question no longer asked has its refusal above the questions, with a way to dismiss it.
      problem: asked ? [card?.refusal, card?.searchProblem].filter(Boolean).join(" ") || undefined : undefined,
      open: line !== undefined && !line.closing && (asked || (isSaving && !batch)),
      onFolded: () => {
        setOpened((before) => before.get(isin)?.closing || !asked ? without(before, isin) : before);
        setClosing((c) => c?.question.isin === isin && !c.saving ? undefined : c);
      },
      children: opened.has(isin) && listingCard(q, true),
    };
  });
  /** What's being confirmed shows its own Cancel, while its card or its open line is there: a read can move it, or take it away. */
  const savingInView = closing?.saving === true && [...cardQuestions, ...rows.filter(({ open }) => open)].some(({ isin }) => isin === closing.question.isin);
  const toMatch = renderedMatches.length;
  const counted = batch
    ? batch.stopping ? STOPPING : batch.done < batch.total ? confirmingListing(batch.done + 1, batch.total) : listingsConfirmed(batch.total)
    : rows.every(({ state }) => state === "saved") ? listingsConfirmed(rows.length)
    : MATCHES.count(toMatch, rows.filter(({ state }) => state === "searching").length, rows.filter(({ state }) => state === "saved").length);

  const showReadAgain = !busy && (stale || Boolean(orphanRefusal) || pendingCreateName !== undefined);

  return (
    <div ref={all} tabIndex={-1} className="flex flex-col gap-4 outline-none">
      <span role="status" className="sr-only">{batchSaid}</span>
      {lateRead && !batch && !savingInView && <CancelRead onCancel={cancelLookup} />}
      {loadProblem && <p role="alert" className="text-destructive text-sm">{loadProblem}</p>}
      {orphanRefusal &&
        <p role="alert" className="text-destructive text-sm">{orphanRefusal.text}{" "}
          <button type="button" className="underline" disabled={disabled || reading || busy} onClick={() => {
            approvedListings.current.delete(orphanRefusal.isin);
            setListingRefusal(undefined);
            if (stale) void reload();
          }}>Dismiss</button>
        </p>}
      {shownNotice && shownNotice !== CREATE_UNCERTAIN && <p role="status" className="whitespace-pre-wrap break-words text-sm">{shownNotice}</p>}
      {unconfirmedNotice}
      {(showReadAgain || unconfirmedWarning) && (
        <p ref={recovery} tabIndex={-1} className="flex flex-wrap items-center gap-2 text-sm outline-none">
          {showReadAgain && stale && STALE}
          {unconfirmedWarning}
          {showReadAgain && (
            <button type="button" className="underline" disabled={disabled || reading} onClick={retry}>
              {READ_AGAIN}
            </button>
          )}
        </p>
      )}
      {state.accountQuestion && !chosen && (
        <>
          <AccountPicker
            choices={state.accountQuestion}
            busy={locked}
            justCreatedId={shownNotice === CREATE_NOT_REMEMBERED ? noticeState?.account : undefined}
            onChoose={(id) =>
              act(async () => {
                try {
                  const r = await chooseAccount(deps.host, deps.locks, state.fingerprint, id, deps);
                  setNotice(r.ok ? undefined : r.reason === "chosen-elsewhere" ? CHOSEN_ELSEWHERE : CHOOSE_REFUSED, { asksToChoose: true });
                  if (r.ok) {
                    setChosen(r.account);
                    setUnconfirmedCreateName(undefined);
                  }
                } catch (e) {
                  setNotice(problemText(e));
                }
              })}
            createHeld={pendingCreateName !== undefined}
            onCreate={(name) =>
              act(async () => {
                try {
                  const r = await createAccount(deps.host, deps.locks, state.fingerprint, name, deps.clock, deps);
                  if (r.ok) {
                    setChosen(r.account);
                    setUnconfirmedCreateName(undefined);
                    // A choice saved before this create stands (another tab's): nothing was created.
                    setNotice(r.chosenBefore ? CHOSEN_ELSEWHERE : undefined, { account: r.account.id });
                  } else if (r.reason === "uncertain" || r.reason === "pending") {
                    // Sent (now, or earlier) and unconfirmed: it may still land, and stays pending
                    // (createAccount registered it when it was sent) until a read settles it.
                    const pendingName = r.reason === "pending" ? r.name : name;
                    setNotice(CREATE_UNCERTAIN, { asksToChoose: true });
                    setPendingCreateName(pendingName);
                    setUnconfirmedCreateName(pendingName);
                  } else if (r.reason === "changed") {
                    // Nothing was sent: another tab's choice, saved meanwhile, is the likely cause; the
                    // read after this shows it as standing once it finds it.
                    setNotice(CREATE_CHANGED, { asksToChoose: true });
                  } else if (r.reason === "invalid-name") setNotice(ACCOUNT_NAME_LENGTH);
                  else {
                    setUnconfirmedCreateName(undefined);
                    const text = r.reason === "other-client" ? CREATE_TAKEN(name) : r.reason === "unusable" ? CREATE_UNUSABLE(name) : CREATE_NOT_REMEMBERED;
                    setNotice(text, { asksToChoose: true, account: r.account.id });
                  }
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
      {(cardQuestions.length > 0 || rows.length > 0 || batch) && <div ref={questions} tabIndex={-1} className="flex flex-col gap-4 outline-none">
        <Fold show={sorted && needsManualPick > 0}>
          <p role="status" className="text-sm">{manualListingCount(needsManualPick)}</p>
        </Fold>
        <Fold show={cardQuestions.length > 0}>
          <p className="text-muted-foreground text-sm">An ISIN is shared by the NSE and BSE listings of the same security.</p>
        </Fold>
        {cardQuestions.map((q) => (
          <Fold key={q.isin} live show={q !== kept?.question || kept.saving} onFolded={() => setClosing(undefined)}>
            <div data-question={q.isin} tabIndex={-1} className="outline-none">{listingCard(q, false)}</div>
          </Fold>
        ))}
        {/* Whatever a read has found, the batch keeps its Stop. */}
        {(rows.length > 0 || batch) && (
          <MatchList rows={rows} off={locked} count={counted}>
            {/* One button, so it keeps its place and the focus. Off until there's a read to stop, and out of sight with nothing to confirm. */}
            <Button ref={batchButton} type="button" size="sm" variant={batch ? "outline" : "default"} focusableWhenDisabled
              style={{ visibility: batch || toMatch > 0 ? undefined : "hidden" }}
              disabled={batch ? !busy || (batch.stopping === true && !reading) : locked || ranking || toMatch === 0}
              onClick={({ detail }) => {
                // The second click of a double-click is no Stop, nor, once a quick batch is over, another start.
                if (detail > 1) return;
                if (batch) stopAll();
                else confirmAll();
              }}>{batch ? batch.stopping && reading ? STOP_NOW : STOP : MATCHES.confirm(toMatch)}</Button>
          </MatchList>
        )}
      </div>}
    </div>
  );
}
