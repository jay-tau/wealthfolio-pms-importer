// The fixed text of each host refusal (evaluate.ts's blockers), for the check screen. Like every
// host message (spec §10), it names no value: the screen adds which security, by its row, or which
// stored rows, by record ID.

import type { Blocker } from "./evaluate.ts";

export const BLOCKER_TEXTS: Record<Blocker["code"], string> = {
  "listing-needed": "A traded security has no confirmed listing: confirm it first",
  "asset-missing": "A security's asset couldn't be read. If its imported trades are gone, use Change under Settings → Confirmed listings. Otherwise check the asset in Wealthfolio.",
  "asset-deleted": "A security's Wealthfolio asset was deleted: clear it from the security's listing to check the selected files again",
  "asset-deleted-meanwhile": "A security's Wealthfolio asset was deleted, with its activities, while the add-on read them: drop the files again",
  "asset-bound-deleted": "An earlier import of these files sent, or was about to send, a security's trades with a Wealthfolio asset that has since been deleted, so it can't be finished: delete the account's activities from this add-on in Wealthfolio, then forget the account and import again",
  "asset-changed": "A security's Wealthfolio asset isn't its confirmed listing any more (symbol, exchange, currency, type or contract multiplier): fix it in Wealthfolio",
  "asset-manual": "A security's Wealthfolio asset is priced manually, so importing would write the trade prices into its quotes: switch it to market pricing in Wealthfolio, then drop the files again",
  "asset-substituted": "An earlier import of these files sent a security's trades with one Wealthfolio asset, and they're stored on another: fix them in Wealthfolio (delete the activities, then forget the account)",
  "asset-unmapped": "The account has trades on a Wealthfolio asset no confirmed listing names",
  "asset-ambiguous": "A security's imported trades are on more than one Wealthfolio asset",
  "asset-taken": "A security's Wealthfolio asset isn't recorded as belonging to that security (another security's confirmed listing may name it)",
  "asset-shared": "Two securities' confirmed listings name the same Wealthfolio asset",
  "asset-unbound": "The account has imported trades on no Wealthfolio asset (its asset was deleted): delete those activities in Wealthfolio, then forget the account and import again",
  "listing-block-deal": "Its saved listing is an NSE block-deal ticker. Use Change under Settings → Confirmed listings to choose its normal listing.",
  "listing-taken": "A security's confirmed listing is recorded as another security's, or as no one's: confirm its listing again",
  "import-pending": "An earlier import of these files was handed to Wealthfolio and never answered, and rows it was sent don't show yet: it may still finish. Wait ten minutes from when the add-on first saw it (reloading the add-on starts the ten minutes again), then drop the same files again",
  "future-dated": "This drop has activities dated after today, which Wealthfolio's holdings don't count yet: import it once they're past",
  "holdings-unverifiable": "This drop's values are too large for Wealthfolio's holdings to be checked to the paisa",
  "chosen-elsewhere": "These statements' saved account choice doesn't name this account (another tab chose another account, perhaps): drop the files again",
  "fixing-listing": "Finish fixing the listing in Settings first.",
  "fix-deleting": "Fix listing is deleting activities. Wait for it to finish, then check the drop again.",
};

export const blockerText = (b: Blocker): string => BLOCKER_TEXTS[b.code];
