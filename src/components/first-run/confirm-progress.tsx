// What shows while listings are being confirmed: one steady line and bar for Confirm all matched,
// in place of the cards, and the Cancel of a read that takes a while.

import { Button } from "@wealthfolio/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CONFIRMING, STOP, STOP_NOW, STOPPING, confirmingListing, listingsConfirmed } from "./texts.ts";

/** Cancels a read, once it has run this long: on a quick one the button would only flash. */
const LATE_MS = 500;

export function LateCancel({ onCancel }: { onCancel: () => void }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), LATE_MS);
    return () => clearTimeout(timer);
  }, []);
  return late && <button type="button" onClick={onCancel}>Cancel</button>;
}

export interface Batch {
  done: number;
  total: number;
  /** Stop was pressed: the listing being confirmed is the last. */
  stopping?: boolean;
}

export function ConfirmProgress({ batch: { done, total, stopping }, running, onStop, onStopNow, onLeave }: {
  batch: Batch;
  running: boolean;
  onStop: () => void;
  /** Ends the read the last listing waits for, while there is one. */
  onStopNow?: () => void;
  /** It goes while it has the focus. */
  onLeave: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const leave = useRef(onLeave);
  const off = !running || (stopping === true && !onStopNow);
  useLayoutEffect(() => { leave.current = onLeave; });
  // It replaces the button that started it, so it takes that button's focus, which also says it has started.
  useLayoutEffect(() => {
    const element = box.current;
    const active = document.activeElement;
    if (!active || active === document.body || active.closest("[hidden]")) element?.focus({ preventScroll: true });
    return () => { if (element?.contains(document.activeElement)) leave.current(); };
  }, []);
  // Done, its button hides: the line keeps the focus the button had.
  useLayoutEffect(() => {
    if (!running && box.current?.contains(document.activeElement)) box.current.focus({ preventScroll: true });
  }, [running]);
  return (
    <div ref={box} role="group" aria-label={CONFIRMING} tabIndex={-1} data-confirm-progress className="flex flex-col gap-2 outline-none">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Not a live region: a screen reader hears the start (the focus) and the end (the caller's status), not every listing. */}
        <p className="text-sm tabular-nums">{stopping && running ? STOPPING : done < total ? confirmingListing(done + 1, total) : listingsConfirmed(total)}</p>
        {/* Off until there's a read to stop, it keeps the focus. */}
        <Button type="button" variant="outline" size="sm" focusableWhenDisabled disabled={off} style={{ visibility: running ? undefined : "hidden", opacity: off ? 0.5 : undefined }}
          onClick={stopping ? onStopNow : onStop}>{stopping ? STOP_NOW : STOP}</Button>
      </div>
      <div role="progressbar" aria-label="Listings confirmed" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} className="h-2 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${(done / total) * 100}%` }} />
      </div>
    </div>
  );
}
