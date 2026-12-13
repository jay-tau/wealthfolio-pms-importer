import type { HostDeps } from "./deps.ts";

export async function readWithinDeadline<T>(clock: HostDeps["clock"], read: Promise<T>, lifetime?: AbortSignal): Promise<T | undefined> {
  if (lifetime?.aborted) return undefined;
  const timer = new AbortController();
  const abort = () => timer.abort();
  lifetime?.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([read.catch(() => undefined), clock.sleep(30_000, timer.signal).then(() => undefined)]);
  } finally {
    lifetime?.removeEventListener("abort", abort);
    timer.abort();
  }
}
