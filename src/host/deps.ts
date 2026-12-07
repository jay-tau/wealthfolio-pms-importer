// What every host function takes: the port and the injectable parts.

import { type KeyedQueue, accountLocks } from "./lock.ts";
import { type Clock, type HostPort, type Random, realClock, realRandom } from "./port.ts";

export interface HostDeps {
  host: HostPort;
  clock: Clock;
  random: Random;
  /** The per-account lock (spec §7.2): one queue for the add-on, shared by import and Forget. */
  locks: KeyedQueue;
}

/** The add-on's deps on a port: the real clock, real randomness and the add-on's one lock queue. */
export const hostDeps = (host: HostPort, over: Partial<Omit<HostDeps, "host">> = {}): HostDeps => ({
  host, clock: realClock, random: realRandom, locks: accountLocks, ...over,
});
