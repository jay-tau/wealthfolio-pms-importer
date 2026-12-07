// The fixed text of each host refusal (evaluate.ts's blockers), for the check screen. Like every
// host message (spec §10), it names no value: the screen adds which security, by its row, or which
// stored rows, by record ID.

import type { Blocker } from "./evaluate.ts";

export const BLOCKER_TEXTS: Record<Blocker["code"], string> = {
  "listing-needed": "A traded security has no confirmed NSE listing: confirm it first",
  "asset-missing": "A security's Wealthfolio asset can't be found any more: fix it in Wealthfolio",
  "asset-changed": "A security's Wealthfolio asset isn't its confirmed NSE listing any more (symbol, exchange, currency or type): fix it in Wealthfolio",
  "asset-unmapped": "The account has trades on a Wealthfolio asset no confirmed listing names",
  "asset-ambiguous": "A security's imported trades are on more than one Wealthfolio asset",
  "asset-taken": "A security's Wealthfolio asset is another security's confirmed listing",
  "future-dated": "This drop has activities dated after today, which Wealthfolio's holdings don't count yet: import it once they're past",
  "holdings-unverifiable": "This drop's values are too large for Wealthfolio's holdings to be checked to the paisa",
};

export const blockerText = (b: Blocker): string => BLOCKER_TEXTS[b.code];
