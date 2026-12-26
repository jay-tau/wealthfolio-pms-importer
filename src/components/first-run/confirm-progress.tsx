// What shows while listings are being confirmed: one steady line and bar for Confirm all matched,
// in place of the cards, and the Cancel of a read that takes a while.

import { Button } from "@wealthfolio/ui";
import { useEffect, useState } from "react";
import { STOP, STOP_NOW, STOPPING, confirmingListing, listingsConfirmed } from "./texts.ts";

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

export function ConfirmProgress({ batch: { done, total, stopping }, running, onStop, onStopNow }: {
  batch: Batch;
  running: boolean;
  onStop: () => void;
  /** Ends the read the last listing waits for, while there is one. */
  onStopNow?: () => void;
}) {
  return (
    <div data-confirm-progress className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Not a live region: a screen reader gets the bar's value, not a message for every listing. */}
        <p className="text-sm tabular-nums">{stopping && running ? STOPPING : done < total ? confirmingListing(done + 1, total) : listingsConfirmed(total)}</p>
        <Button type="button" variant="outline" size="sm" disabled={!running || (stopping && !onStopNow)} style={running ? undefined : { visibility: "hidden" }}
          onClick={stopping ? onStopNow : onStop}>{stopping ? STOP_NOW : STOP}</Button>
      </div>
      <div role="progressbar" aria-label="Listings confirmed" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} className="h-2 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${(done / total) * 100}%`, transition: "width 200ms ease-out" }} />
      </div>
    </div>
  );
}
