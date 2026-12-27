// The securities whose listing the add-on found (spec §5): a line each to check, a way to change it in
// place, and after the last one the button that confirms them together. A confirmed line stays, ticked,
// so nothing on the page moves while they're saved.

import { Button } from "@wealthfolio/ui";
import { CircleCheck, LoaderCircle } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ListingOption } from "../../host/index.ts";
import { reducedMotion } from "../reduced-motion.ts";
import { Fold } from "./fold.tsx";
import { optionText } from "./listing-card.tsx";
import { MATCHES } from "./texts.ts";

export interface MatchRow {
  isin: string;
  /** The name the reports print. */
  name: string;
  /** `unsure`: its search is over, but the user has to pick. `unsettled`: sent, and not read back since. */
  state: "searching" | "unsure" | "matched" | "saving" | "unsettled" | "saved";
  option?: ListingOption;
  /** Its latest search. */
  search: number;
  /** Why its last confirmation didn't work, as fixed text. */
  problem?: string;
  /** Its results are open under it, to pick from. */
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** Its results have folded away. */
  onFolded: () => void;
  /** It leaves the list while it has the focus. */
  onLeave: () => void;
  /** Those results. */
  children: ReactNode;
}

const anywhere = { overflowWrap: "anywhere" } as const;
/** The button's column has one width, whatever it says, so the others line up on every line. */
const COLUMNS = { display: "grid", gridTemplateColumns: "1rem minmax(0, 1fr) 5.5rem" } as const;
/** The security and its listing: side by side, or, in a narrow window, one over the other. */
const PAIR = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 9rem), 1fr))" } as const;
/** A search that has run this long can be taken over: on a quick one the button would only flash. */
const LATE_MS = 2_000;

function useLate(running: boolean, search: number) {
  /** The search that has: another one starts its own wait at once, not a render later. */
  const [late, setLate] = useState<number>();
  useEffect(() => {
    if (!running) {
      setLate(undefined);
      return;
    }
    const timer = setTimeout(() => setLate(search), LATE_MS);
    return () => clearTimeout(timer);
  }, [running, search]);
  return running && late === search;
}

function Row({ row: { isin, name, state, option, search, problem, open, onOpen, onClose, onFolded, onLeave, children }, off }: { row: MatchRow; off: boolean }) {
  const item = useRef<HTMLLIElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const was = useRef(open);
  const late = useLate(state === "searching", search);
  /** Nothing to change: sent, or just being searched. Out of sight, the button keeps the line's height. */
  const hidden = !open && (state === "saved" || state === "unsettled" || (state === "searching" && !late));
  const leave = useRef(onLeave);
  useLayoutEffect(() => { leave.current = onLeave; });
  useLayoutEffect(() => {
    const element = item.current;
    return () => { if (element?.contains(document.activeElement)) leave.current(); };
  }, []);
  // Opened, its results take the focus; closed or confirmed, its button does, or without one the line.
  useLayoutEffect(() => {
    if (was.current === open) return;
    was.current = open;
    const active = document.activeElement;
    if (open) results.current?.focus({ preventScroll: true });
    else if (!active || active === document.body || item.current?.contains(active)) {
      (hidden ? item.current : button.current)?.focus({ preventScroll: true });
    }
  }, [open, hidden]);
  const found = option && optionText(option);
  return (
    <li ref={item} tabIndex={-1} data-match-row data-isin={isin} data-state={state} className="flex flex-col gap-3 px-4 py-2 outline-none">
      <div className="items-center gap-3" style={COLUMNS}>
        <span className="flex items-center justify-center">
          {state === "saved" ? <CircleCheck aria-hidden="true" className="size-4 text-success" />
            : state === "saving" && <LoaderCircle aria-hidden="true" className={reducedMotion() ? "size-4" : "size-4 animate-spin"} />}
        </span>
        {/* The names and listings are marked, so the tests can check that nothing else on the page carries one (spec §10). */}
        <span className="min-w-0 gap-3" style={PAIR}>
          <span data-match-names className="flex min-w-0 flex-col">
            <span className="font-medium" style={anywhere}>{name}</span>
            <span className="font-mono text-xs text-muted-foreground" style={anywhere}>{isin}</span>
          </span>
          <span className="flex min-w-0 flex-col">
            {found ? <span data-match-names className="flex min-w-0 flex-col">
              <span className="font-medium" style={anywhere}>{found.heading}</span>
              {found.providerName && <span className="text-xs text-muted-foreground" style={anywhere}>{found.providerName}</span>}
            </span> : <span className="text-muted-foreground">{state === "searching" ? MATCHES.searching : MATCHES.unsure}</span>}
            {state === "unsettled" && <span className="text-xs">{MATCHES.unsettled}</span>}
            {(state === "saving" || state === "saved") && <span className="sr-only">{state === "saved" ? MATCHES.saved : MATCHES.saving}</span>}
          </span>
        </span>
        <Button ref={button} type="button" variant="ghost" size="sm" disabled={off} style={{ visibility: hidden ? "hidden" : undefined }}
          aria-expanded={open} className="justify-self-end" aria-label={open ? MATCHES.closeFor(name) : state === "matched" ? MATCHES.changeFor(name) : MATCHES.pickFor(name)} onClick={open ? onClose : onOpen}>
          {open ? MATCHES.close : state === "matched" ? MATCHES.change : MATCHES.pick}
        </Button>
      </div>
      {problem && !open && <p role="alert" className="text-destructive text-sm">{problem}</p>}
      {/* Closed, they fold as they were. Sent, they follow what happens: a Cancel due by then never shows. */}
      <Fold show={open} live={state === "saving" || state === "saved" || state === "unsettled"} onFolded={onFolded}>
        <div ref={results} tabIndex={-1} role="group" aria-label={MATCHES.resultsFor(name)} className="pb-2 outline-none" style={{ paddingInlineStart: "1.75rem" }}>{children}</div>
      </Fold>
    </li>
  );
}

export function MatchList({ rows, off, count, children }: {
  rows: readonly MatchRow[];
  /** Nothing can be changed now. */
  off: boolean;
  /** What's matched, confirmed or being saved, in words. */
  count: string;
  /** The button. */
  children?: ReactNode;
}) {
  return (
    <section aria-label={MATCHES.title} data-matches className="overflow-hidden rounded-lg border bg-card text-sm">
      <div aria-hidden="true" className="gap-3 px-4 py-2 text-xs text-muted-foreground" style={COLUMNS}>
        <span /><span className="min-w-0 gap-3" style={PAIR}><span>{MATCHES.printed}</span><span>{MATCHES.found}</span></span><span />
      </div>
      <ul className="divide-y border-t">
        {rows.map((row) => <Row key={row.isin} row={row} off={off} />)}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3">
        {/* Not a live region: a screen reader hears the start and the end (the caller's status), not every listing. */}
        <p data-match-count className="tabular-nums">{count}</p>
        {children}
      </div>
    </section>
  );
}
