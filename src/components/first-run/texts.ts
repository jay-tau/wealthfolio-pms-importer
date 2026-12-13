// The fixed texts of a listing confirmation's refusals (spec §5), shared by the first-run cards and
// the settings panel's listing changes: one sentence per reason, no value.

import type { ConfirmResult } from "../../host/index.ts";

type Refusal = Extract<ConfirmResult, { ok: false }>["reason"];

export const CONFIRM_REFUSED: Record<Refusal, string> = {
  imported: "This security has imported activities, so its listing can't be changed.",
  "open-batch": "An import is unfinished, so listings can't be changed until it's finished or released.",
  forgetting: "Finish the account’s Forget action before changing listings.",
  unprovable: "An archived account, or one whose record can't be read, may hold this security's trades, so its listing can't be changed.",
  "listing-taken": "That listing is already confirmed for another security.",
  "asset-taken": "That Wealthfolio asset is already another security's.",
  "block-deal": "This is a block-deal ticker. Choose a replacement listing.",
  "bse-scrip": "Choose the BSE scrip listed for this ISIN in the exchange table.",
  "other-isin": "The exchange table assigns that symbol to another ISIN.",
  "not-nse": "Choose an NSE listing, or a BSE listing for an ISIN the exchange table lists only on BSE.",
  "not-inr": "That listing isn't quoted in INR.",
  "no-canonical": "Wealthfolio didn't give that result's listing.",
  "unsupported-type": "That listing isn't a share or ETF this add-on imports.",
  "not-isin": "That security's ISIN isn't valid.",
  changed: "Something this confirmation depends on changed while it ran (perhaps in another tab). Try again.",
};
