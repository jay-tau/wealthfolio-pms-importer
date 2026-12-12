import { spawn } from "node:child_process";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { proofEnv } from "./proof-safety.mjs";

const signalStatus = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

export async function launchProof({ env = process.env, start = spawn, signals = process, stderr = console.error,
  pause = async () => { await nextTurn(); await nextTurn(); },
} = {}) {
  let child;
  let interrupted;
  const handlers = Object.keys(signalStatus).map((signal) => [signal, () => {
    if (interrupted) return;
    interrupted = signal;
    child?.kill(signal);
  }]);
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  try {
    // The first check phase can precede dispatch of a pending native signal.
    await pause();
    if (interrupted) return signalStatus[interrupted];
    if (env.PMS_SPIKE_IMAGE) {
      stderr('{"verdict":"FAIL","code":"image-override"}');
      return 1;
    }
    child = start(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "proof-worker.mjs")], {
      env: proofEnv(env, true), stdio: ["pipe", "inherit", "inherit"],
    });
    child.stdin.on("error", () => {});
    const status = await new Promise((resolve) => {
      let failed = false;
      child.once("error", () => { failed = true; stderr('{"verdict":"FAIL","code":"worker"}'); });
      child.once("close", (code) => resolve(failed ? 1 : code ?? 1));
      if (interrupted) child.kill(interrupted);
      child.stdin.end(env.PMS_PROOF_DIR || "");
    });
    return interrupted ? signalStatus[interrupted] : status;
  } finally {
    for (const [signal, handler] of handlers) signals.off(signal, handler);
  }
}

if (import.meta.main) process.exitCode = await launchProof();
