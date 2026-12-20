// The host port on the real SDK (`ctx.api`), with the names the spike confirmed (spike-results.md
// item 10): accounts.getAll/create, activities.getAll/checkImport/import, portfolio.getHoldings,
// events.portfolio.onUpdateComplete/onUpdateError, market.searchTicker, assets.getProfile,
// settings.get, and storage (granted to every add-on). Nothing is transformed here: the host layer
// reads every result defensively.

import type { AddonContext } from "@wealthfolio/addon-sdk";
import type { CheckedRow, HostAccount, HostActivity, HostAsset, HostHolding, HostPort, ImportResult, NewAccount, SearchResult } from "./port.ts";

type Api = AddonContext["api"];

export function sdkPort(api: Api, assets?: Pick<NonNullable<AddonContext["assets"]>, "has" | "getBlob">): HostPort {
  return {
    // The SDK's type has no parameter, but 3.14.0's bridge forwards `includeArchived`.
    listAccounts: async () => (await (api.accounts.getAll as unknown as (includeArchived: boolean) => Promise<unknown>)(true)) as HostAccount[],
    createAccount: async (payload: NewAccount) => (await api.accounts.create(payload)) as unknown as HostAccount,
    listActivities: async (accountId) => (await api.activities.getAll(accountId)) as unknown as HostActivity[],
    checkImport: async (rows) => (await api.activities.checkImport(rows as unknown as Parameters<Api["activities"]["checkImport"]>[0])) as unknown as CheckedRow[],
    importActivities: async (rows) => (await api.activities.import(rows as unknown as Parameters<Api["activities"]["import"]>[0])) as unknown as ImportResult,
    // 3.14.0's bridge reads the plain string "TOTAL" as every account (addons-runtime-context.ts,
    // LEGACY_PORTFOLIO_ACCOUNT_ID), so the account is named by an explicit scope.
    holdings: async (accountId) => (await api.portfolio.getHoldings({ type: "account", accountId })) as unknown as HostHolding[],
    onUpdateComplete: (handler) => api.events.portfolio.onUpdateComplete(() => handler()),
    onUpdateError: (handler) => api.events.portfolio.onUpdateError(() => handler()),
    loadExchangeTable: async () => {
      if (!assets) throw new Error("Packaged assets unavailable");
      const path = "dist/assets/exchange-listings.json";
      if (!assets.has(path)) throw new SyntaxError("Packaged exchange data is missing");
      return JSON.parse(await (await assets.getBlob(path)).text());
    },
    searchTicker: async (query) => (await api.market.searchTicker(query)) as unknown as SearchResult[],
    assetProfile: async (assetId) => (await api.assets.getProfile(assetId)) as unknown as HostAsset,
    timezone: async () => (await api.settings.get()).timezone,
    storageGet: (key) => api.storage.get(key),
    storageSet: (key, value) => api.storage.set(key, value),
    storageDelete: (key) => api.storage.delete(key),
  };
}
