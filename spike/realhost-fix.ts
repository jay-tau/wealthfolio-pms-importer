import { errors, type Frame } from "playwright-core";
import { accountKey } from "../src/core/index.ts";
import { ADDON_ID, RECORD_PREFIX, listingKey, parseListing } from "../src/host/index.ts";
import type { Item } from "./realhost-expected.ts";

const ISIN = "INE000X01014";
export const REPLACEMENT = "EXFIXNEW";

export async function checkListingRepair(
  frame: Frame,
  query: (sql: string, ...args: string[]) => Record<string, unknown>[],
  account: string,
  assetId: string,
  deleteActivity: (id: string) => Promise<unknown>,
  reimport: () => Promise<boolean>,
): Promise<Item> {
  const item = "Fix listing verifies manual deletion and reimports on the replacement";
  const storage = (key: string) => query("SELECT value FROM addon_storage WHERE addon_id = ? AND key = ?", ADDON_ID, key)[0]?.value;
  const rows = () => query("SELECT id, asset_id FROM activities WHERE account_id = ? AND source_record_id LIKE ?", account, `${RECORD_PREFIX}%`);
  const original = rows();
  const prior = storage(listingKey(ISIN));
  const oldAsset = typeof prior === "string" ? parseListing(prior)?.assetId : undefined;
  const mapping = frame.locator(`[data-mapping="${ISIN}"]`);
  const detail = frame.locator(`[data-mapping-detail="${ISIN}"]`);
  try {
    await mapping.getByRole("button", { name: `Actions for ${ISIN}`, exact: true }).click();
    await frame.getByRole("menuitem", { name: `Fix listing for ${ISIN}`, exact: true }).click();
    const card = detail.locator("[data-listing-card]");
    await card.getByRole("textbox").fill(REPLACEMENT);
    await card.getByRole("button", { name: "Search", exact: true }).click();
    await card.locator(`input[data-symbol="${REPLACEMENT}"]`).check();
    await card.getByRole("button", { name: "Continue", exact: true }).click();
    const guide = detail.getByRole("alertdialog", { name: "Fix listing" });
    await guide.getByText(`PMS · ${original.length} imported activities remaining`, { exact: true }).waitFor();
    for (const { id } of original) {
      if (typeof id !== "string") throw new Error("Missing test activity ID");
      await deleteActivity(id);
    }
    await guide.getByRole("button", { name: "Check again" }).click();
    await guide.getByRole("button", { name: "Forget and switch listing" }).click();
    await detail.getByText("Listing fixed.", { exact: true }).waitFor();
    await detail.getByText("Re-import from inception for PMS.", { exact: true }).waitFor();
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    const rowText = (await frame.locator(`[data-mapping="${ISIN}"], [data-mapping-detail="${ISIN}"]`).allInnerTexts().catch(() => [])).join("\n").trim();
    throw new Error(`${error.message}\nFix listing fixture row:\n${rowText || "(row unavailable)"}`);
  }
  const empty = rows().length === 0;
  const recordGone = storage(accountKey(account)) === undefined;
  const raw = storage(listingKey(ISIN));
  const changed = typeof raw === "string" ? parseListing(raw) : undefined;
  const switched = changed?.symbol === REPLACEMENT && changed.assetId === undefined;
  const imported = await reimport();
  const rebound = storage(listingKey(ISIN));
  const after = rows();
  const bound = oldAsset !== undefined && typeof rebound === "string" && parseListing(rebound)?.assetId === assetId
    && after.some((row) => row.asset_id === assetId) && !after.some((row) => row.asset_id === oldAsset);
  return { required: true, item, verdict: original.length > 0 && empty && recordGone && switched && imported && bound ? "PASS" : "FAIL",
    evidence: `${original.length} original add-on activities; manually cleared: ${empty}; record gone: ${recordGone}; switched: ${switched}; inception reimported: ${imported}; replacement used: ${bound}` };
}
