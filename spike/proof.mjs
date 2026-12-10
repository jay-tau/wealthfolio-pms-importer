import { spawn } from "node:child_process";
import { join } from "node:path";
import { proofEnv } from "./proof-safety.mjs";

if (process.env.PMS_SPIKE_IMAGE !== undefined) {
  console.error('{"verdict":"FAIL","code":"image-override"}');
  process.exitCode = 1;
} else {
  const directory = process.env.PMS_PROOF_DIR ?? "";
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "proof-worker.mjs")], {
    env: proofEnv(process.env, true), stdio: ["pipe", "inherit", "inherit"],
  });
  child.stdin.on("error", () => {});
  child.stdin.end(directory);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => child.kill(signal));
  child.once("error", () => { console.error('{"verdict":"FAIL","code":"worker"}'); process.exitCode = 1; });
  child.once("close", (code) => { process.exitCode = code ?? 1; });
}
