// The Cancel of a read that takes a while.

import { useEffect, useState } from "react";

/** Cancels a read, once it has run this long: on a quick one the button would only flash. */
const LATE_MS = 500;

/** Whether the read running now, by its number, has run that long. Wherever its Cancel shows, it's the one wait. */
export function useLateRead(read: number | undefined): boolean {
  const [late, setLate] = useState<number>();
  useEffect(() => {
    if (read === undefined) return;
    const timer = setTimeout(() => setLate(read), LATE_MS);
    return () => clearTimeout(timer);
  }, [read]);
  return read !== undefined && late === read;
}

export const CancelRead = ({ onCancel }: { onCancel: () => void }) => <button type="button" onClick={onCancel}>Cancel</button>;
