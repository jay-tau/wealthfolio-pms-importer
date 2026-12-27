// A listing card (spec §5): the printed name and ISIN, Wealthfolio's search results with the matched
// result preselected, and a search the user can type when nothing suitable was found.

import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input } from "@wealthfolio/ui";
import { type ReactNode, useId, useState } from "react";
import { sameListing, type StoredListing, type ListingOption, type ListingSuggestions, type OptionIssue } from "../../host/index.ts";
import { MANUAL_LISTING_REASON } from "./texts.ts";

export const OPTION_ISSUES: Record<OptionIssue, string> = {
  "block-deal": "A block-deal ticker, not the normal market.",
  "bse-scrip": "This BSE code belongs to a different listing.",
  "other-isin": "This ticker belongs to another security.",
  "not-nse": "Use NSE unless this security trades only on BSE.",
  "not-inr": "Not quoted in rupees.",
  "no-canonical": "Wealthfolio could not identify this listing.",
  "listing-taken": "Another security already uses this listing.",
  "asset-taken": "Another security already uses this Wealthfolio asset.",
  "unsupported-type": "Not a tradable share or ETF.",
};

export const KIND_MISMATCH = "The search result and the ISIN identify different kinds of securities. Check the name.";
export const KIND_UNKNOWN = "Check the saved asset's name to make sure it matches.";
const KIND_UNKNOWN_RESULT = "Check the search result's name to make sure it matches.";

const CHOOSE = "Choose its NSE listing, or its BSE listing if it only trades on BSE.";

/** A search result as the screen names it: its exchange and ticker, and the provider's name for it. */
export function optionText({ result }: ListingOption) {
  const exchange = result.canonicalExchangeMic === "XNSE" ? "NSE"
    : result.canonicalExchangeMic === "XBOM" ? "BSE"
    : result.exchangeName || result.exchange || result.canonicalExchangeMic;
  return { heading: [exchange, result.canonicalSymbol ?? result.symbol].filter(Boolean).join(" · "), providerName: result.longName ?? result.shortName };
}

export type ListingPick = { search: number; result: ListingOption["result"] };

export function pickedListingIndex(options: readonly ListingOption[], searchId: number, pick: ListingPick | undefined, fallback: number | undefined) {
  // Re-ranking keeps the result, even when it moves or becomes blocked. A new search starts over.
  const kept = pick && pick.search === searchId ? options.findIndex((o) => o.result === pick.result) : -1;
  return kept >= 0 ? kept : fallback;
}

export function ListingCard({
  isin, name, suggestions, searching, searchId, busy, problem, currentListing, pick, onSearch, onConfirm, onPick, reviewFirst, ranking, progress, bare, describedBy,
}: {
  /** What's said above the card, for whoever starts at its search box. */
  describedBy?: string;
  /** Only its results: a line above them names the security (the matches' list). */
  bare?: boolean;
  isin: string;
  /** The name the reports print. */
  name: string;
  /** Undefined while the first search runs. */
  suggestions: ListingSuggestions | undefined;
  searching: boolean;
  /** These results are being ranked again: they stay in view, but nothing can be picked or confirmed. */
  ranking?: boolean;
  /** The search the results came from: results ranked again keep it (and the pick); a new search has another. */
  searchId: number;
  busy: boolean;
  /** Why the last confirmation or search didn't work, as fixed text. */
  problem?: string;
  currentListing?: StoredListing;
  reviewFirst?: boolean;
  /** Shown beside the button while this card's confirmation runs. */
  progress?: ReactNode;
  pick?: ListingPick;
  onSearch: (text: string) => void;
  onPick: (pick: ListingPick | undefined) => void;
  onConfirm: (option: ListingOption) => void;
}) {
  const group = useId();
  const [expandedSearch, setExpandedSearch] = useState<number | null>(null);
  const [text, setText] = useState("");
  const options = suggestions?.options ?? [];
  const isCurrent = ({ listing }: ListingOption) => listing !== undefined && currentListing !== undefined && sameListing(listing, currentListing);
  const currentIndex = options.findIndex(isCurrent);
  const currentLabel = currentListing && `${currentListing.exchangeMic === "XBOM" ? "BSE" : "NSE"} · ${currentListing.symbol} · Current`;
  const picked = pickedListingIndex(options, searchId, pick, currentListing && !reviewFirst ? currentIndex : suggestions?.preselected);
  const chosen = searching || picked === undefined ? undefined : options[picked];
  const manualReason = !currentListing && !searching && !suggestions?.tableDamaged && suggestions?.preselected === undefined ? suggestions?.manualReason : undefined;
  const canConfirm = !busy && !ranking && chosen !== undefined && chosen.blocked.length === 0 && !isCurrent(chosen);
  const indexed = options.map((option, index) => ({ option, index })).filter(({ option }) => !reviewFirst || !isCurrent(option));
  const isUsable = ({ option, index }: (typeof indexed)[number]) =>
    index === currentIndex || option.blocked.every((issue) => issue === "listing-taken" || issue === "asset-taken");
  const usable = indexed.filter(isUsable);
  const other = indexed.filter((entry) => !isUsable(entry));
  const renderOption = ({ option: o, index: i }: (typeof indexed)[number]) => {
    const { result } = o;
    const { heading, providerName } = optionText(o);
    const reason = o.blocked[0];
    const existing = result.isExisting === true || Boolean(result.existingAssetId);
    const note = reason === "not-nse" && o.listing?.exchangeMic !== "XBOM" ? "This exchange isn’t supported."
      : reason ? OPTION_ISSUES[reason]
      : o.kind === "differs" ? (isin.startsWith("INE")
        ? "Looks like a fund, but this ISIN belongs to a company's share."
        : "Looks like a share, but this ISIN belongs to a fund.")
      : o.kind === "unknown" ? (existing ? KIND_UNKNOWN : KIND_UNKNOWN_RESULT) : undefined;
    const status = i === currentIndex ? "Current" : note;
    return (
      <label key={i} className="flex items-start gap-2">
        <input type="radio" name={group} data-mic={o.listing?.exchangeMic} data-symbol={o.listing?.symbol} aria-label={[heading, providerName, status].filter(Boolean).join(" ")} checked={picked === i} disabled={busy || ranking || (i !== currentIndex && o.blocked.length > 0)}
          onChange={() => onPick({ search: searchId, result: o.result })} />
        <span className="flex min-w-0 flex-col">
          <span className="font-medium" style={{ overflowWrap: "anywhere" }}>{heading}</span>
          {providerName && <span className="truncate text-muted-foreground text-sm" title={providerName}>{providerName}</span>}
          {status && <span className="text-muted-foreground text-sm">{status}</span>}
        </span>
      </label>
    );
  };
  const tableDate = suggestions?.tableDate && <p className="text-muted-foreground text-sm">Exchange data from {suggestions.tableDate.split("-").reverse().join("/")}</p>;
  const results = (
    <>
      {suggestions === undefined || searching ? (
        <p className="text-muted-foreground text-sm">Searching…</p>
      ) : (
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="sr-only">Listings</legend>
          {manualReason && <p className="text-muted-foreground text-sm">{MANUAL_LISTING_REASON[manualReason]}</p>}
          {reviewFirst && currentLabel && <p>{currentLabel}</p>}
          {!reviewFirst && currentLabel && currentIndex < 0 && (
            <label className="flex items-center gap-2">
              <input type="radio" name={group} checked={picked === -1} disabled={busy || ranking} onChange={() => onPick(undefined)} />
              <span>{currentLabel}</span>
            </label>
          )}
          {usable.length ? usable.map(renderOption) : (
            <p className="text-muted-foreground text-sm">
              {suggestions.searched ? "No usable listings found." : "This ISIN isn't searched automatically."} Type a search below.
            </p>
          )}
          {other.length > 0 && (
            <details open={expandedSearch === searchId}>
              <summary onClick={(event) => {
                event.preventDefault();
                setExpandedSearch(expandedSearch === searchId ? null : searchId);
              }}>{`Show ${other.length} other ${other.length === 1 ? "result" : "results"}`}</summary>
              <div className="flex flex-col gap-2">{other.map(renderOption)}</div>
            </details>
          )}
        </fieldset>
      )}
      {/* No <form>: Wealthfolio's add-on frame is sandboxed without allow-forms, which blocks a
          form's submission before its submit event fires. The button and Enter search instead. */}
      <div role="search" className="flex gap-2">
        <Input
          aria-label={`Search for ${name}'s listing`}
          aria-describedby={describedBy}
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
      {currentListing && <p>Pick a different listing to change it, or Close.</p>}
      {currentListing && currentListing.assetId === undefined && !reviewFirst && <p>If an archived account holds PMS trades, unarchive it first.</p>}
      {!currentListing && !searching && (!chosen || chosen.blocked.length > 0) && <p className="text-sm">Select an eligible listing to enable Confirm. Search by NSE symbol or BSE scrip code if the listing is missing.</p>}
      {suggestions?.tableUnavailable && (suggestions.tableDamaged || manualReason !== "table-unavailable") && <p role="status">{suggestions.tableDamaged ? "The add-on’s exchange data is damaged. Reinstall the add-on. Manual NSE search still works." : "Exchange data could not load. Search again to retry, or check the listing manually."}</p>}
      {problem && <p role="alert" className="text-destructive text-sm">{problem}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" disabled={!canConfirm} onClick={() => canConfirm && onConfirm(chosen)}>
          {reviewFirst ? "Continue" : "Confirm this listing"}
        </Button>
        {progress}
      </div>
    </>
  );
  if (bare) return (
    <div data-listing-card="" data-isin={isin} className="flex flex-col gap-3">
      <p className="text-muted-foreground text-sm">{CHOOSE}</p>
      {tableDate}
      {results}
    </div>
  );
  return (
    <Card data-listing-card="" data-isin={isin}>
      <CardHeader>
        <CardTitle>{name}</CardTitle>
        <CardDescription>ISIN {isin}. {CHOOSE}</CardDescription>
        {tableDate}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{results}</CardContent>
    </Card>
  );
}
