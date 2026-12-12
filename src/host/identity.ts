// An equity symbol on XNSE or XBOM as Wealthfolio 3.13.1 rewrites it (spec §4.1): what its `checkImport`
// makes of a trade's symbol (activities_service.rs, check_activities_import_for_account: Rust's
// trim, then parse_symbol_with_known_exchange), and what its `import` names a new asset
// (assets_service.rs, new_asset_from_spec → assets_model.rs, canonicalize_market_identity: Rust's
// trim and upper case, the same suffix parse, upper case again). These are the exchanges used
// for confirmed listings (§5).

/** Rust's `str::trim`: Unicode White_Space (JavaScript's `trim` differs: it trims U+FEFF, not U+0085). */
export const RUST_TRIM = /^\p{White_Space}+|\p{White_Space}+$/gu;
export const rustTrim = (s: string): string => s.replace(RUST_TRIM, "");

/**
 * 3.13.1's Yahoo exchange suffixes (market-data, exchanges.json: every catalog exchange's YAHOO
 * suffix, sorted and deduplicated as exchange_registry.rs sorts them), each with the one MIC it
 * names (null: two venues share it, so it names none) and that MIC's currency.
 */
const YAHOO_SUFFIXES: readonly (readonly [suffix: string, mic: string | null, currency: string | null])[] = [
  [".AE", null, null],
  [".AQ", "AQSE", "GBP"],
  [".AS", "XAMS", "EUR"],
  [".AT", "XATH", "EUR"],
  [".AX", "XASX", "AUD"],
  [".BA", "XBUE", "ARS"],
  [".BD", "XBUD", "HUF"],
  [".BE", "XBER", "EUR"],
  [".BK", "XBKK", "THB"],
  [".BO", "XBOM", "INR"],
  [".BR", "XBRU", "EUR"],
  [".CA", "XCAI", "EGP"],
  [".CN", "XCNQ", "CAD"],
  [".CO", "XCSE", "DKK"],
  [".DE", "XETR", "EUR"],
  [".DU", "XDUS", "EUR"],
  [".F", "XFRA", "EUR"],
  [".HA", "XHAN", "EUR"],
  [".HE", "XHEL", "EUR"],
  [".HK", "XHKG", "HKD"],
  [".HM", "XHAM", "EUR"],
  [".IC", "XICE", "ISK"],
  [".IR", "XDUB", "EUR"],
  [".IS", "XIST", "TRY"],
  [".JK", "XIDX", "IDR"],
  [".JO", "XJSE", "ZAR"],
  [".KL", "XKLS", "MYR"],
  [".KQ", "XKOS", "KRW"],
  [".KS", "XKRX", "KRW"],
  [".L", "XLON", "GBp"],
  [".LJ", "XLJU", "EUR"],
  [".LS", "XLIS", "EUR"],
  [".MC", "XMAD", "EUR"],
  [".MI", "XMIL", "EUR"],
  [".MU", "XMUN", "EUR"],
  [".MX", "XMEX", "MXN"],
  [".NE", "NEOE", "CAD"],
  [".NS", "XNSE", "INR"],
  [".NZ", "XNZE", "NZD"],
  [".OL", "XOSL", "NOK"],
  [".PA", "XPAR", "EUR"],
  [".PR", "XPRA", "CZK"],
  [".QA", "DSMD", "QAR"],
  [".RG", "XRIS", "EUR"],
  [".RO", "XBSE", "RON"],
  [".SA", "BVMF", "BRL"],
  [".SAU", "XSAU", "SAR"],
  [".SG", "XSTU", "EUR"],
  [".SI", "XSES", "SGD"],
  [".SN", "XSGO", "CLP"],
  [".SS", "XSHG", "CNY"],
  [".ST", "XSTO", "SEK"],
  [".SW", "XSWX", "CHF"],
  [".SZ", "XSHE", "CNY"],
  [".T", "XTKS", "JPY"],
  [".TA", "XTAE", "ILA"],
  [".TL", "XTAL", "EUR"],
  [".TO", "XTSE", "CAD"],
  [".TW", "XTAI", "TWD"],
  [".TWO", "ROCO", "TWD"],
  [".V", "XTSX", "CAD"],
  [".VI", "XWBO", "EUR"],
  [".VS", "XLIT", "EUR"],
  [".WA", "XWAR", "PLN"],
  [".XC", "BCXE", "GBP"],
  [".XD", "CCXE", "EUR"],
  [".ZA", "XZAG", "EUR"],
];
const SUFFIX_MIC = new Map(YAHOO_SUFFIXES.filter(([, mic]) => mic !== null).map(([s, mic]) => [s.slice(1).toUpperCase(), mic!]));
const MIC_CURRENCY = new Map(YAHOO_SUFFIXES.filter(([, mic]) => mic !== null).map(([, mic, c]) => [mic!, c]));

/** exchange_suffixes.rs, strip_ascii_suffix_ignore_case: the value without the suffix, compared ignoring ASCII case. */
function stripSuffix(value: string, suffix: string): string | undefined {
  if (value.length < suffix.length) return undefined;
  const tail = value.slice(value.length - suffix.length);
  return tail.replace(/[a-z]/g, (c) => c.toUpperCase()) === suffix.toUpperCase() ? value.slice(0, value.length - suffix.length) : undefined;
}

/** exchange_suffixes.rs, strip_yahoo_suffix: `=X`, `=F`, then the first sorted suffix naming one MIC. */
function stripYahooSuffix(symbol: string): string {
  for (const special of ["=X", "=F"]) {
    const base = stripSuffix(symbol, special);
    if (base !== undefined) return base;
  }
  for (const [suffix, mic] of YAHOO_SUFFIXES) {
    if (mic === null) continue;
    const base = stripSuffix(symbol, suffix);
    if (base !== undefined) return base;
  }
  return symbol;
}

/**
 * asset_id.rs, parse_symbol_with_known_exchange with an Indian MIC known: its own suffix stripped;
 * otherwise a known suffix is stripped unless its venue trades in another currency than INR (a
 * `.TO` is part of the ticker), so either Indian suffix goes, as do `=X` and `=F`. Returns the base symbol.
 */
function parseOnIndianExchange(symbol: string, mic: string): string {
  const trimmed = rustTrim(symbol);
  // (Equivalent mutant, step 7 round 11 sweep I2: `.NS` names XNSE in the table below too, so the
  // general parse strips it just the same; kept as 3.13.1 runs it, strip_yahoo_suffix_for_mic first.)
  const own = stripSuffix(trimmed, mic === "XBOM" ? ".BO" : ".NS");
  if (own !== undefined) return own;
  const base = stripYahooSuffix(trimmed);
  const rest = trimmed.slice(base.length);
  const suffixMic = rest.startsWith(".") ? SUFFIX_MIC.get(rest.slice(1).toUpperCase()) : undefined;
  if (suffixMic === undefined || suffixMic === mic) return base;
  const currency = MIC_CURRENCY.get(suffixMic);
  return currency !== null && currency !== undefined && currency !== "INR" ? trimmed : base;
}

/** The symbol 3.13.1's `checkImport` returns for a trade on XNSE or XBOM: trimmed, a matching suffix stripped, its case kept. */
export const checkedSymbol = (symbol: string, mic = "XNSE"): string => parseOnIndianExchange(symbol, mic);

/** The symbol 3.13.1's `import` gives a new equity asset on XNSE or XBOM (canonicalize_market_identity): trimmed and upper-cased, a matching suffix stripped. */
export const createdSymbol = (symbol: string, mic = "XNSE"): string => parseOnIndianExchange(rustTrim(symbol).toUpperCase(), mic).toUpperCase();

/** Yahoo's share-class notation as 3.13.1's resolver reads it (`yahoo_equity_provider_base_to_canonical`): `ABC-A` is `ABC.A`. */
export function shareClassSymbol(symbol: string): string {
  const s = symbol.trim();
  const at = s.lastIndexOf("-");
  if (at <= 0) return s;
  const cls = s.slice(at + 1);
  return /^[A-Za-z]$/.test(cls) ? `${s.slice(0, at)}.${cls}` : s;
}

/** Exchange table symbols and provider symbols use the same Yahoo identity for this venue. */
export function exchangeSymbol(symbol: string, mic: string): string {
  const suffix = mic === "XNSE" ? ".NS" : mic === "XBOM" ? ".BO" : undefined;
  const base = suffix ? stripSuffix(symbol, suffix) ?? symbol : symbol;
  return shareClassSymbol(base).toUpperCase();
}
