// Identifier rules shared by the listings and the stored record (spec §5, §7.2).

import { rustTrim } from "./identity.ts";

export const utf8 = (s: string) => new TextEncoder().encode(s);

/** At most this many UTF-8 bytes, so `asset:<hex asset ID>` stays within 128 characters. */
export const MAX_ASSET_ID_BYTES = 61;

/**
 * An asset ID the add-on stores and sends: text, non-empty, no surrounding whitespace by JavaScript's
 * rule or Rust's (3.13.1 trims a sent ID with `str::trim`, U+0085 included, so an ID it would trim is
 * read as another), at most 61 UTF-8 bytes.
 */
export const validAssetId = (id: unknown): id is string =>
  typeof id === "string" && id !== "" && id.trim() === id && rustTrim(id) === id && utf8(id).length <= MAX_ASSET_ID_BYTES;
