// Run in a child process with TZ set (tests/core-device-tz.test.ts), round 15's Codex 4: the core
// reads dates with UTC getters, so the device's own zone never matters. A 31 December 2026 drop
// pinned to Etc/GMT+12 is read back at 21:00:01Z and 21:00:02Z: 09:00:01 and 09:00:02 at −12:00 on
// 31 December, already 1 January on a device in Asia/Kolkata. Made-up figures.

import { csvDrop } from "./csv-drop.ts";
import { analyse, emptyFake, importInto, storedFromPlan } from "./stored-fake.ts";

const TZ = "Etc/GMT+12";
const d = "2026-12-31";
const st = csvDrop({ from: d, to: d, trades: [{ date: d, price: "1" }], rows: [{ kind: "dep", date: d, amount: "10", balance: "10" }, { kind: "buy", date: d, amount: "1", balance: "9" }] });
const f = emptyFake();
const listings = { INF000Z01018: { symbol: "EXETF", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "ETF", assetId: "asset-exetf" } };
const a = analyse(f, st, listings, TZ).analysis;
const rows = a.toSend.map((i) => storedFromPlan(a.plan[i], TZ));
let committed = false;
let error = "";
try {
  importInto(f, a, rows);
  committed = f.record?.to === d;
} catch (e) {
  error = String(e);
}
console.log(JSON.stringify({
  deviceOffsetMinutes: new Date(Date.parse("2026-12-31T21:00:01Z")).getTimezoneOffset(), deviceDate: new Date(Date.parse(rows[0]?.instant ?? "")).getDate(),
  refusals: a.refusals.map((r) => r.code), instants: rows.map((x) => x.instant), committed, error,
}));
