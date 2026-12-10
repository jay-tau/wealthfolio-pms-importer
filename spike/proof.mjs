import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { proofEnv } from "./proof-safety.mjs";

export async function launchProof({ env = process.env, directory = "", start = spawn, signals = process, stderr = console.error } = {}) {
  if (env.PMS_SPIKE_IMAGE) {
    stderr('{"verdict":"FAIL","code":"image-override"}');
    return 1;
  }
  const child = start(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "proof-worker.mjs")], {
    env: proofEnv(env, true), stdio: ["pipe", "inherit", "inherit"],
  });
  let stopping = false;
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => [signal, () => {
    if (stopping) return;
    stopping = true;
    child.kill(signal);
  }]);
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  child.stdin.on("error", () => {});
  try {
    return await new Promise((resolve) => {
      child.once("error", () => { stderr('{"verdict":"FAIL","code":"worker"}'); resolve(1); });
      child.once("close", (code) => resolve(code ?? 1));
      child.stdin.end(directory);
    });
  } finally {
    for (const [signal, handler] of handlers) signals.off(signal, handler);
  }
}

// USR1 announces that Node can receive cancellation. The shell replies with
// either its latched signal or USR2 to let Node start the worker.
async function waitForShell(shellPid) {
  let finish;
  const decision = new Promise((resolve) => { finish = resolve; });
  const handlers = [["SIGUSR2", 0], ["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]
    .map(([signal, code]) => [signal, () => finish(code)]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const deadline = setTimeout(() => finish(1), 5_000);
  try {
    process.kill(shellPid, "SIGUSR1");
    return await decision;
  } catch {
    return 1;
  } finally {
    clearTimeout(deadline);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

if (import.meta.main) {
  const shellPid = Number(process.argv[2]);
  const input = readFileSync(0, "utf8").split("\0");
  if (shellPid <= 1 || shellPid !== process.ppid || input.length !== 6 || input[5] !== "") {
    console.error('{"verdict":"FAIL","code":"input"}');
    process.exitCode = 1;
  } else {
    const [directory, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, PLAYWRIGHT_BROWSERS_PATH] = input;
    const env = { ...process.env, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, PLAYWRIGHT_BROWSERS_PATH };
    const status = await waitForShell(shellPid);
    process.exitCode = status || await launchProof({ directory, env });
  }
}
