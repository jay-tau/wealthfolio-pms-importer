// The pinned crate itself: reads one JSON string per line and prints what rust_decimal 1.43.0's
// `Decimal::from_str` (Wealthfolio 3.13.1's reading of a text contract multiplier) makes of it:
// "ok <mantissa> <scale> <negative>" or "err". generate.mjs feeds it the corpus and writes
// ../rust-decimal-pinned.json, which tests/host-decimal-pinned.test.ts checks rust-decimal.ts
// against. Not built by CI: run `cargo build --locked --release` here (the first build fetches the
// pinned crate; once it's cached, `--offline` builds without the network), then `node generate.mjs`.
use rust_decimal::Decimal;
use std::io::{self, BufRead, Write};
use std::str::FromStr;

fn main() {
    let stdin = io::stdin();
    let mut out = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line.unwrap();
        // Lines are JSON strings: unescape the few escapes used (\" and \\ and \u00XX).
        let inner = &line[1..line.len() - 1];
        let mut s = String::new();
        let mut it = inner.chars();
        while let Some(c) = it.next() {
            if c == '\\' {
                match it.next().unwrap() {
                    'u' => {
                        let h: String = it.by_ref().take(4).collect();
                        s.push(char::from_u32(u32::from_str_radix(&h, 16).unwrap()).unwrap());
                    }
                    'n' => s.push('\n'),
                    't' => s.push('\t'),
                    'r' => s.push('\r'),
                    'b' => s.push('\u{8}'),
                    'f' => s.push('\u{c}'),
                    o => s.push(o),
                }
            } else {
                s.push(c);
            }
        }
        match Decimal::from_str(&s) {
            Ok(d) => writeln!(out, "ok {} {} {}", d.mantissa().unsigned_abs(), d.scale(), d.is_sign_negative()).unwrap(),
            Err(_) => writeln!(out, "err").unwrap(),
        }
    }
}
