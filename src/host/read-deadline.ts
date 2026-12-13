import type { HostDeps } from "./deps.ts";

export async function readWithinDeadline<T>(clock: HostDeps["clock"], read: Promise<T> | ((signal: AbortSignal) => Promise<T>), lifetime?: AbortSignal): Promise<T | undefined> {
  if (lifetime?.aborted) return undefined;
  const timer = new AbortController();
  const abort = () => timer.abort();
  lifetime?.addEventListener("abort", abort, { once: true });
  try {
    const reading = typeof read === "function" ? read(timer.signal) : read;
    const result = await Promise.race([reading.catch(() => undefined), clock.sleep(30_000, timer.signal).then(() => undefined)]);
    return timer.signal.aborted ? undefined : result;
  } finally {
    lifetime?.removeEventListener("abort", abort);
    timer.abort();
  }
}
