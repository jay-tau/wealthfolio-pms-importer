// The first-run questions (spec §8 step 2) for a parsed drop: the account (with the one-device note)
// and one card per traded ISIN without a confirmed listing. Answers are saved as they're given, so
// each question appears once per client and listing; when nothing is left to ask, `onDone` gets the
// account. The check screen comes after it (step 8).

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type FirstRunState, type HostDeps, type ListingOption, type ListingSuggestions, HostError, chooseAccount, confirmListing, createAccount, firstRunState,
  searchListings, suggestListings,
} from "../../host/index.ts";
import type { Statement } from "../../wealthspectrum/types.ts";
import { AccountPicker } from "./account-picker.tsx";
import { ListingCard } from "./listing-card.tsx";
import { OneDeviceNote } from "./one-device-note.tsx";

/** An error as the screen says it: a host error's fixed text, or a fixed sentence; never a thrown value's text. */
export const problemText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");

const CONFIRM_REFUSED: Record<string, string> = {
  imported: "This security has imported activities, so its listing can't be changed.",
  "listing-taken": "That listing is already confirmed for another security.",
  "asset-taken": "That Wealthfolio asset is already another security's.",
  "not-nse": "That isn't an NSE listing.",
  "not-inr": "That listing isn't quoted in INR.",
  "no-canonical": "Wealthfolio didn't give that result's listing.",
};

export const CHOOSE_REFUSED = "That account can't be used any more. Choose again.";

interface CardState {
  suggestions?: ListingSuggestions;
  searching: boolean;
  problem?: string;
}

export function FirstRunQuestions({ deps, statement, onDone }: { deps: HostDeps; statement: Statement; onDone: (accountId: string) => void }) {
  const [state, setState] = useState<FirstRunState | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [cards, setCards] = useState<Record<string, CardState>>({});
  const searched = useRef(new Set<string>());
  const done = useRef(false);

  const reload = useCallback(async () => {
    try {
      setState(await firstRunState(deps, statement));
      setProblem(undefined);
    } catch (e) {
      setProblem(problemText(e));
    }
  }, [deps, statement]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Each card's automatic search runs once.
  useEffect(() => {
    for (const q of state?.listingQuestions ?? []) {
      if (searched.current.has(q.isin)) continue;
      searched.current.add(q.isin);
      setCards((c) => ({ ...c, [q.isin]: { searching: true } }));
      suggestListings(deps.host, q.isin).then(
        (suggestions) => setCards((c) => ({ ...c, [q.isin]: { suggestions, searching: false } })),
        (e) => setCards((c) => ({ ...c, [q.isin]: { suggestions: { options: [], searched: true }, searching: false, problem: problemText(e) } })),
      );
    }
  }, [deps, state]);

  useEffect(() => {
    if (state?.done && state.account && !done.current) {
      done.current = true;
      onDone(state.account.id);
    }
  }, [state, onDone]);

  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };

  if (!state) return problem ? <p role="alert" className="text-destructive text-sm">{problem}</p> : <p className="text-muted-foreground text-sm">Reading Wealthfolio…</p>;
  const search = (isin: string, text: string) => {
    setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: true, problem: undefined } }));
    searchListings(deps.host, isin, text).then(
      (suggestions) => setCards((c) => ({ ...c, [isin]: { suggestions, searching: false } })),
      (e) => setCards((c) => ({ ...c, [isin]: { ...c[isin], searching: false, problem: problemText(e) } })),
    );
  };
  const confirm = (isin: string, option: ListingOption) =>
    act(async () => {
      try {
        const r = await confirmListing(deps.host, deps.locks, isin, option);
        if (!r.ok) setCards((c) => ({ ...c, [isin]: { ...c[isin], problem: CONFIRM_REFUSED[r.reason] } }));
        else await reload();
      } catch (e) {
        setCards((c) => ({ ...c, [isin]: { ...c[isin], problem: problemText(e) } }));
      }
    });

  return (
    <div className="flex flex-col gap-4">
      {problem && <p role="alert" className="text-destructive text-sm">{problem}</p>}
      {state.accountQuestion && (
        <>
          <AccountPicker
            choices={state.accountQuestion}
            busy={busy}
            onChoose={(id) =>
              act(async () => {
                try {
                  const r = await chooseAccount(deps.host, deps.locks, state.fingerprint, id);
                  if (!r.ok) setProblem(CHOOSE_REFUSED);
                  await reload();
                } catch (e) {
                  setProblem(problemText(e));
                }
              })}
            onCreate={() =>
              act(async () => {
                try {
                  await createAccount(deps.host, deps.locks, state.fingerprint);
                  await reload();
                } catch (e) {
                  setProblem(problemText(e));
                }
              })}
          />
          {state.oneDeviceNote && <OneDeviceNote />}
        </>
      )}
      {state.listingQuestions.map((q) => {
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
            onSearch={(text) => search(q.isin, text)}
            onConfirm={(option) => void confirm(q.isin, option)}
          />
        );
      })}
    </div>
  );
}
