// The Cancel of a read that takes a while.

import { useEffect, useState } from "react";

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
