// First-run guidance and the listing confirmation refusals shared with Settings (spec §§5 and 8).

import type { ConfirmResult, ListingSuggestions } from "../../host/index.ts";

export const ACCOUNT_NAME_LENGTH = "Use 2 to 50 characters. Some symbols count as more than one (🌿 counts as two).";
export const JUST_CREATED_ACCOUNT = "Just created";
export const CREATE_NOT_REMEMBERED =
  `Wealthfolio created the account, but the choice couldn't be saved. If it's still offered, choose the account marked ${JUST_CREATED_ACCOUNT}.`;

export const CREATE_UNCERTAIN = "Wealthfolio didn't confirm the new account.";
export const CREATE_PENDING = "Two minutes after that attempt, press Refresh to bring Create back.";
export const unconfirmedCreateWarning = (name: string) =>
  `A new account may still appear. Other accounts can also be named “${name}”. If you choose an account now, make sure it's the one you meant.`;

type Refusal = Extract<ConfirmResult, { ok: false }>["reason"];

export const MANUAL_LISTING_REASON: Record<NonNullable<ListingSuggestions["manualReason"]>, string> = {
  "table-unavailable": "The exchange table could not load, so search again to retry or check the ticker and name before picking.",
  "no-table-row": "The exchange table has no entry for this ISIN, so check the ticker and name before picking.",
  "several-matches": "Several results match the ticker and name, so check which listing is right.",
  "conflicting-results": "Some results disagree about the same listing, so check the ticker and name before picking.",
  "different-ticker": "The table's ticker isn't available to pick here, so check the ticker and name or search again.",
  "different-name": "The ticker matches the exchange table, but the provider's name may be shortened or different, so check the name before picking.",
  "unverified-kind": "The result doesn't confirm the kind of security, so check whether it's the share or fund in the statement before picking.",
};

export const manualListingCount = (count: number) => count === 1 ? "1 security still needs you to pick a listing"
  : `${count} securities still need you to pick a listing`;

export const SAVING = "Saving…";
/** The list of matched securities. */
export const MATCHES = {
  title: "Matched listings",
  printed: "In your statement",
  found: "Matched to",
  searching: "Searching…",
  unsure: "No sure match",
  saving: "Being saved",
  saved: "Confirmed",
  unsettled: "Sent, but not read back yet",
  change: "Change",
  pick: "Pick",
  close: "Close",
  changeFor: (name: string) => `Change the listing for ${name}`,
  pickFor: (name: string) => `Pick a listing for ${name}`,
  closeFor: (name: string) => `Close the results for ${name}`,
  resultsFor: (name: string) => `Listings for ${name}`,
  confirm: (n: number) => n === 1 ? "Confirm this match" : `Confirm all ${n}`,
  /** What the list holds: lines to confirm, lines still being searched, lines confirmed. */
  count: (matched: number, searching: number, saved: number) => [
    matched > 0 && `${matched} matched`, searching > 0 && `${searching} still searching`, saved > 0 && `${saved} confirmed`,
  ].filter(Boolean).join(", ").replace(/.$/, matched > 0 ? "$&. Check, then confirm." : "$&."),
} as const;
export const confirmingListings = (total: number) => `Confirming ${total === 1 ? "1 listing" : `${total} listings`}`;
export const STOP = "Stop";
export const STOP_NOW = "Stop now";
export const STOPPING = "Stopping after this listing…";
export const confirmingListing = (n: number, total: number) => `Confirming ${n} of ${total}`;
export const listingsConfirmed = (total: number) => `Confirmed ${total === 1 ? "1 listing" : `${total} listings`}`;

export const CONFIRM_REFUSED: Record<Refusal, string> = {
  imported: "Imported activities may be blocking this change. Close any open card, then press Refresh and use the icon beside the ticker again.",
  "open-batch": "An import is unfinished, so listings can't be changed until it's finished or released.",
  forgetting: "Finish the account’s Forget action before changing listings.",
  archived: "There are archived accounts that may hold PMS trades. To change this listing, use the icon beside its ticker in Settings.",
  unprovable: "The add-on couldn't check all accounts for this security's trades, so its listing can't be changed.",
  "listing-taken": "That listing is already confirmed for another security.",
  "asset-taken": "That Wealthfolio asset is already another security's.",
  "block-deal": "A block-deal ticker, not the normal market.",
  "bse-scrip": "Choose the BSE scrip listed for this ISIN in the exchange table.",
  "other-isin": "The exchange table assigns that symbol to another ISIN.",
  "not-nse": "Choose an NSE listing, or a BSE listing for an ISIN the exchange table lists only on BSE.",
  "not-inr": "That listing isn't quoted in INR.",
  "no-canonical": "Wealthfolio didn't give that result's listing.",
  "unsupported-type": "That listing isn't a share or ETF this add-on imports.",
  "not-isin": "That security's ISIN isn't valid.",
  changed: "Something this confirmation depends on changed while it ran (perhaps in another tab). Try again.",
};
