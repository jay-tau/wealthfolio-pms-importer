// The first-run questions (spec §8 step 2) for a parsed drop: the account (with the one-device note)
// and one card per traded ISIN without a confirmed listing. Answers are saved as they're given, so
// each question appears once per client and listing; when nothing is left to ask, `onDone` gets the
// account. The check screen comes after it (step 8).
//
// Everything is one session of one drop on one host: a new drop or host starts a new session, so no
// answer, search or completion of the old one reaches it. Within a session only each card's latest
// search counts, a question answered is retired even if the refresh after it fails, and a refusal's
// message stays through the refresh.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type FirstRunState, type HostAccount, type HostDeps, type ListingOption, type ListingSuggestions, HostError, chooseAccount, confirmListing, createAccount,
  firstRunState, searchListings, suggestListings,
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
};

export const CHOOSE_REFUSED = "That account can't be used any more. Choose again.";
export const CREATE_UNCERTAIN = "Wealthfolio didn't confirm the new account. If an empty account named PMS is listed now, choose it; otherwise create one again.";
export const CREATE_NOT_REMEMBERED = "The account named PMS was created, but the choice couldn't be saved. Choose it below.";

interface CardState {
  suggestions?: ListingSuggestions;
  searching: boolean;
  problem?: string;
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
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [chosen, setChosen] = useState<HostAccount | undefined>(undefined);
  const searched = useRef(new Set<string>());
  const latest = useRef(new Map<string, number>());
  const done = useRef(false);

  const reload = useCallback(async () => {
    try {
      setState(await firstRunState(deps, statement));
      setLoadProblem(undefined);
    } catch (e) {
      setLoadProblem(problemText(e));
    }
  }, [deps, statement]);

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
        if (latest.current.get(isin) === id) setCards((c) => ({ ...c, [isin]: { ...c[isin], suggestions: c[isin]?.suggestions ?? { options: [], searched: true }, searching: false, problem: problemText(e) } }));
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

  const account = state?.account ?? chosen;
  const listingQuestions = (state?.listingQuestions ?? []).filter((q) => !answered.has(q.isin));
  const finished = state !== undefined && account !== undefined && listingQuestions.length === 0;
  useEffect(() => {
    if (finished && account && !done.current) {
      done.current = true;
      onDone(account.id);
    }
  }, [finished, account, onDone]);

  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };

  if (!state) return loadProblem ? <p role="alert" className="text-destructive text-sm">{loadProblem}</p> : <p className="text-muted-foreground text-sm">Reading Wealthfolio…</p>;
  const confirm = (isin: string, option: ListingOption) =>
    act(async () => {
      try {
        const r = await confirmListing(deps.host, deps.locks, isin, option);
        if (!r.ok) {
          setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: false, problem: CONFIRM_REFUSED[r.reason] } }));
          return;
        }
        setAnswered((a) => new Set([...a, isin]));
      } catch (e) {
        setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: false, problem: problemText(e) } }));
        return;
      }
      await reload();
    });

  return (
    <div className="flex flex-col gap-4">
      {loadProblem && <p role="alert" className="text-destructive text-sm">{loadProblem}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {state.accountQuestion && !chosen && (
        <>
          <AccountPicker
            choices={state.accountQuestion}
            busy={busy}
            onChoose={(id) =>
              act(async () => {
                try {
                  const r = await chooseAccount(deps.host, deps.locks, state.fingerprint, id);
                  setNotice(r.ok ? undefined : CHOOSE_REFUSED);
                  if (r.ok) setChosen(r.account);
                } catch (e) {
                  setNotice(problemText(e));
                }
                await reload();
              })}
            onCreate={() =>
              act(async () => {
                try {
                  const r = await createAccount(deps.host, deps.locks, state.fingerprint);
                  if (r.ok) {
                    setChosen(r.account);
                    setNotice(undefined);
                  } else setNotice(r.reason === "uncertain" ? CREATE_UNCERTAIN : CREATE_NOT_REMEMBERED);
                } catch (e) {
                  setNotice(problemText(e));
                }
                // The choices are refreshed before another create is possible: a lost reply's account is listed.
                await reload();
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
            busy={busy}
            {...(card.problem ? { problem: card.problem } : {})}
            onSearch={(text) => searchFor(q.isin, () => searchListings(deps.host, q.isin, text))}
            onConfirm={(option) => void confirm(q.isin, option)}
          />
        );
      })}
    </div>
  );
}
