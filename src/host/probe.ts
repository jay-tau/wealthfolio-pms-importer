// A probe for the change sweep (tests/host-change-sweep.test.ts): marks where a write's final
// validation group begins, so the sweep can tell a change inside that group (the accepted gap of
// spec §7.2's tab rule, and the stated import exception) from a stale read. Nothing sets it in the
// add-on; marking costs nothing then.

export const probe: { group?: (name: string) => void } = {};

/** A final validation group begins here (its write follows it, with no other kind of call between). */
export const groupStarts = (name: string) => probe.group?.(name);
