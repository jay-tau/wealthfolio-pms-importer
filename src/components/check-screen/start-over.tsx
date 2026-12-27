// "Start over…" in Settings (spec §7.3): what it clears and what has to go in Wealthfolio first, then the clearing.

import { Button } from "@wealthfolio/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type HostDeps, type StartOverOutcome, type StartOverReview, reviewStartOver, startOver } from "../../host/index.ts";
import { readWithinDeadline } from "../../host/read-deadline.ts";
import { START_OVER, plural } from "./texts.ts";
import { startOverText } from "./view.ts";

export function StartOver({ deps, off, records, listings, listingsFailed, seen, run }: {
  deps: HostDeps;
  /** The page or Settings is busy. */
  off: boolean;
  /** The accounts' saved histories and the confirmed listings, as Settings last read each: another array each time it could. */
  records: readonly unknown[] | null | undefined;
  listings: readonly unknown[] | undefined;
  /** Its last read of the listings failed: some may be saved that it can't list. */
  listingsFailed: boolean;
  /** Settings' latest attempt to read, and the drop shown: another, and what the panel says is read again. */
  seen: unknown;
  /** Runs it in the page's write turn; undefined when the turn is taken. */
  run: (clear: () => Promise<StartOverOutcome>) => Promise<StartOverOutcome | undefined>;
}) {
  const saved = Boolean(records?.length || listings?.length || listingsFailed);
  const [review, setReview] = useState<StartOverReview | "reading" | "failed">();
  /** The review whose archived accounts the user answered for: another one asks again. */
  const [answered, setAnswered] = useState<StartOverReview>();
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const outcome = useRef<HTMLParagraphElement>(null);
  const reading = useRef<AbortController>(undefined);
  const open = review !== undefined;
  /** The user's last action was here: what it leaves behind keeps the focus. */
  const acted = useRef(false);
  useLayoutEffect(() => {
    if (!acted.current) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    (open ? panel : said ? outcome : button).current?.focus();
  }, [open, review, said]);
  useLayoutEffect(() => () => reading.current?.abort(), []);
  // Once Settings reads either again and something is saved (an import, a listing confirmed), "cleared" no longer holds,
  // whether or not it could read the other. (Until then it may still show what it read before the clearing.)
  useLayoutEffect(() => { if (records?.length) setSaid((was) => was?.ok ? undefined : was); }, [records]);
  useLayoutEffect(() => { if (listings?.length) setSaid((was) => was?.ok ? undefined : was); }, [listings]);

  const read = useCallback(async () => {
    reading.current?.abort();
    const mine = new AbortController();
    reading.current = mine;
    setReview("reading");
    const result = await readWithinDeadline(deps.clock, (signal) => reviewStartOver(deps, signal), mine.signal);
    if (!mine.signal.aborted) setReview(result ?? "failed");
  }, [deps]);
  const isOpen = useRef(open);
  useLayoutEffect(() => { isOpen.current = open; });
  // Open while something else changed what's saved: what it says, and an answer given to it, are out of date.
  const was = useRef(seen);
  useEffect(() => {
    if (was.current === seen) return;
    was.current = seen;
    if (isOpen.current) void read();
  }, [seen, read]);
  const begin = () => {
    acted.current = true;
    setSaid(undefined);
    void read();
  };
  const close = () => {
    reading.current?.abort();
    setReview(undefined);
    setAnswered(undefined);
  };
  const clear = async (review: StartOverReview) => {
    acted.current = true;
    const result = await run(() => startOver(deps, review));
    if (!result) return;
    setSaid({ ok: result.kind === "done", text: startOverText(result) });
    close();
  };

  if (!saved && !open && !said) return null;
  const shown = typeof review === "object" ? review : undefined;
  const left = shown?.accounts.filter(({ count }) => count > 0) ?? [];
  const unanswered = shown !== undefined && shown.archived.length > 0 && answered !== shown;
  /** What a screen reader hears of the panel: it's there before it has anything to say. */
  const heard = said ? "" : review === "reading" ? START_OVER.reading : review === "failed" ? START_OVER.unread
    : !shown ? "" : left.length > 0 ? START_OVER.heardLeft(left.map(({ name }) => name).join(", ")) : shown.archived.length > 0 ? START_OVER.heardArchived : START_OVER.ready;
  return (
    <div data-start-over className="flex flex-col gap-2 border-t pt-4" onBlur={({ relatedTarget }) => { if (relatedTarget && !(relatedTarget as HTMLElement).closest("[data-start-over]")) acted.current = false; }}>
      <details>
        <summary><h3 className="inline font-medium">{START_OVER.title}</h3></summary>
        <div className="flex flex-col gap-2 pt-2">
          <p className="text-sm text-muted-foreground">{START_OVER.about}</p>
          <p role="status" data-start-over-heard className="sr-only">{heard}</p>
          {!open && saved && <div><Button ref={button} type="button" variant="outline" disabled={off} onClick={begin}>{START_OVER.open}</Button></div>}
          {open && (
            <div ref={panel} role="alertdialog" aria-label={START_OVER.title} tabIndex={-1} className="flex flex-col gap-2 rounded border p-3 text-sm outline-none">
              {review === "reading" && <p>{START_OVER.reading}</p>}
              {review === "failed" && <p className="text-destructive">{START_OVER.unread}</p>}
              {shown && <>
                <p>{START_OVER.clears(shown.listings.length)}</p>
                <p className="text-muted-foreground">{START_OVER.instead}</p>
                {left.length > 0 && <>
                  <p className="font-medium">{START_OVER.first}</p>
                  <ul className="list-disc ps-5">
                    {left.map(({ id, name, count }) => <li key={id}><span className="whitespace-pre-wrap break-words">{name}</span> · {plural(count, "imported activity", "imported activities")}</li>)}
                  </ul>
                  <p>{START_OVER.linked}</p>
                  <p>{START_OVER.then}</p>
                </>}
                {left.length === 0 && shown.archived.length > 0 && (
                  <fieldset className="flex flex-col gap-2">
                    <legend className="font-medium">{START_OVER.archivedTitle}</legend>
                    <ul className="list-disc ps-5">{shown.archived.map(({ id, name }) => <li key={id} className="whitespace-pre-wrap break-words">{name}</li>)}</ul>
                    <p>{START_OVER.archived}</p>
                    <label className="flex items-start gap-2">
                      <input type="checkbox" checked={!unanswered} disabled={off} onChange={(event) => setAnswered(event.currentTarget.checked ? shown : undefined)} />
                      {START_OVER.archivedNone}
                    </label>
                  </fieldset>
                )}
              </>}
              <div className="flex flex-wrap gap-2">
                {shown && left.length === 0 && <Button type="button" variant="destructive" disabled={off || unanswered} onClick={() => void clear(shown)}>{START_OVER.clear}</Button>}
                {review !== "reading" && (left.length > 0 || unanswered || review === "failed") &&
                  <Button type="button" variant="outline" disabled={off} onClick={begin}>{START_OVER.again}</Button>}
                <Button type="button" variant="outline" disabled={off} onClick={() => { acted.current = true; close(); }}>{START_OVER.close}</Button>
              </div>
            </div>
          )}
        </div>
      </details>
      {/* How the clearing went is outside what can be folded away: that may be closed while it runs. */}
      <p role="status" data-start-over-said className="sr-only">{said?.text ?? ""}</p>
      {said && <p ref={outcome} tabIndex={-1} data-start-over-outcome={said.ok ? "done" : "stopped"} className={`text-sm outline-none ${said.ok ? "" : "text-destructive"}`}>{said.text}</p>}
    </div>
  );
}
