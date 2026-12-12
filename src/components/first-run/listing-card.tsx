// A listing card (spec §5): the printed name and ISIN, Wealthfolio's search results with the matched
// result preselected, and a search the user can type when nothing suitable was found.

import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input } from "@wealthfolio/ui";
import { useId, useState } from "react";
import type { ListingOption, ListingSuggestions, OptionIssue } from "../../host/index.ts";

export const OPTION_ISSUES: Record<OptionIssue, string> = {
  "bse-scrip": "does not match the BSE scrip in the exchange table",
  "other-isin": "exchange symbol assigned to another ISIN",
  "not-nse": "requires NSE, or a BSE-only row in the exchange table",
  "not-inr": "not quoted in INR",
  "no-canonical": "Wealthfolio didn't give this result's listing",
  "listing-taken": "already confirmed for another security",
  "asset-taken": "its Wealthfolio asset is already another security's",
  "unsupported-type": "its instrument type isn't a share or ETF this add-on imports",
};

/** Whether an option is an asset Wealthfolio already has. */
const existing = (o: ListingOption) => o.result.isExisting === true || (typeof o.result.existingAssetId === "string" && o.result.existingAssetId !== "");

export const KIND_MISMATCH = "its kind doesn't match the ISIN's (a share for a fund, or a fund for a share): check the name";
export const KIND_UNKNOWN = "an asset already in Wealthfolio, whose kind (share or fund) the search doesn't say: check the name";
export const KIND_UNKNOWN_RESULT = "its kind (share or fund) isn't known from the search: check the name";

const describe = (o: ListingOption) => {
  const r = o.result;
  return [r.canonicalSymbol ?? r.symbol, r.longName ?? r.shortName, r.exchangeName ?? r.exchange].filter(Boolean).join(" · ");
};

export function ListingCard({
  isin, name, suggestions, searching, searchId, busy, problem, onSearch, onConfirm, onPick,
}: {
  isin: string;
  /** The name the reports print. */
  name: string;
  /** Undefined while the first search runs. */
  suggestions: ListingSuggestions | undefined;
  searching: boolean;
  /** The search the results came from: results ranked again keep it (and the pick); a new search has another. */
  searchId: number;
  busy: boolean;
  /** Why the last confirmation or search didn't work, as fixed text. */
  problem?: string;
  onSearch: (text: string) => void;
  onPick?: (option: ListingOption) => void;
  onConfirm: (option: ListingOption) => void;
}) {
  const group = useId();
  // A pick is a result of one search: the same results ranked again (after a read, with other
  // ownership) keep it, wherever it's ranked now, and blocked now if it's been taken; a new search
  // brings its own preselection, and a pick from an older one (hidden while a search runs) is never
  // confirmed.
  const [pick, setPick] = useState<{ search: number; result: ListingOption["result"] } | undefined>(undefined);
  const [text, setText] = useState("");
  const options = suggestions?.options ?? [];
  const kept = pick && pick.search === searchId ? options.findIndex((o) => o.result === pick.result) : -1;
  const picked = kept >= 0 ? kept : suggestions?.preselected;
  const chosen = searching || picked === undefined ? undefined : options[picked];
  return (
    <Card data-listing-card="">
      <CardHeader>
        <CardTitle>{name}</CardTitle>
        <CardDescription>
          ISIN {isin}. Choose its NSE listing, or its BSE listing if it only trades on BSE.
        </CardDescription>
        {suggestions?.tableDate && <p className="text-muted-foreground text-sm">Exchange data from {suggestions.tableDate.split("-").reverse().join("/")}</p>}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {suggestions === undefined || searching ? (
          <p className="text-muted-foreground text-sm">Searching…</p>
        ) : options.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {suggestions.searched ? "Nothing suitable was found." : "This ISIN isn't searched automatically."} Type a search below.
          </p>
        ) : (
          <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">Listings</legend>
            {options.map((o, i) => {
              const notes = [...o.blocked.map((b) => OPTION_ISSUES[b]), ...(o.kind === "differs" ? [KIND_MISMATCH] : o.kind === "unknown" ? [existing(o) ? KIND_UNKNOWN : KIND_UNKNOWN_RESULT] : [])];
              return (
                <label key={i} className="flex items-start gap-2">
                  <input type="radio" name={group} checked={picked === i} disabled={busy || o.blocked.length > 0} onChange={() => {
                    setPick({ search: searchId, result: o.result });
                    onPick?.(o);
                  }} />
                  <span className="flex flex-col">
                    <span>{describe(o)}</span>
                    {notes.length > 0 && <span className="text-muted-foreground text-sm">{notes.join("; ")}</span>}
                  </span>
                </label>
              );
            })}
          </fieldset>
        )}
        {/* No <form>: Wealthfolio's add-on frame is sandboxed without allow-forms, which blocks a
            form's submission before its submit event fires. The button and Enter search instead. */}
        <div role="search" className="flex gap-2">
          <Input
            aria-label={`Search for ${name}'s listing`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              // (A disabled box, while busy, gets no keys.)
              if (text.trim()) onSearch(text);
            }}
            disabled={busy}
          />
          <Button type="button" variant="outline" disabled={busy || !text.trim()} onClick={() => text.trim() && onSearch(text)}>
            Search
          </Button>
        </div>
        {!searching && (!chosen || chosen.blocked.length > 0) && <p>Select an eligible listing to enable Confirm. Search by NSE symbol or BSE scrip code if the listing is missing.</p>}
        {suggestions?.tableUnavailable && <p role="status">{suggestions.tableDamaged ? "The add-on’s exchange data is damaged. Reinstall the add-on. Manual NSE search still works." : "Exchange data could not load. Search again to retry, or check the listing manually."}</p>}
        {problem && <p role="alert" className="text-destructive text-sm">{problem}</p>}
        <div>
          <Button type="button" disabled={busy || searching || !chosen || chosen.blocked.length > 0} onClick={() => chosen && onConfirm(chosen)}>
            Confirm this listing
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
