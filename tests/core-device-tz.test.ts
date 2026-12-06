// Round 15, Codex 4: the core's date checks use UTC getters, never the device's own zone. A
// child process runs a read-back with TZ=Asia/Kolkata (tests/support/device-tz-readback.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the device's own timezone doesn't matter: a 31/12 read-back at 21:00:01Z passes on an Asia/Kolkata device", () => {
  const r = spawnSync(process.execPath, ["--max-old-space-size=256", "tests/support/device-tz-readback.ts"], {
    encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", env: { ...process.env, TZ: "Asia/Kolkata" },
  });
  assert.equal(r.status, 0, r.stderr.slice(-500));
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  // The device is in Kolkata, where those instants are already 1 January.
  assert.equal(out.deviceOffsetMinutes, -330);
  assert.equal(out.deviceDate, 1);
  assert.deepEqual(out.refusals, []);
  assert.deepEqual(out.instants, ["2026-12-31T21:00:01+00:00", "2026-12-31T21:00:02+00:00"]);
  assert.deepEqual([out.committed, out.error], [true, ""]);
});
