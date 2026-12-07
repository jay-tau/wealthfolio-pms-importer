// Identifier rules shared by the listings and the stored record (spec §5, §7.2).

export const utf8 = (s: string) => new TextEncoder().encode(s);

/** At most this many UTF-8 bytes, so `asset:<hex asset ID>` stays within 128 characters. */
export const MAX_ASSET_ID_BYTES = 61;

/** An asset ID the add-on stores: text, non-empty, no surrounding whitespace, at most 61 UTF-8 bytes. */
export const validAssetId = (id: unknown): id is string =>
  typeof id === "string" && id !== "" && id.trim() === id && utf8(id).length <= MAX_ASSET_ID_BYTES;
