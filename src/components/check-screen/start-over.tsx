// "Start over…" in Settings (spec §7.3): what it clears and what has to go in Wealthfolio first, then the clearing.

import { Button } from "@wealthfolio/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { type HostDeps, type StartOverOutcome, type StartOverReview, reviewStartOver, startOver } from "../../host/index.ts";
import { readWithinDeadline } from "../../host/read-deadline.ts";
import { START_OVER, plural } from "./texts.ts";
import { startOverText } from "./view.ts";

export function StartOver({ deps, off, saved, run }: {
  deps: HostDeps;
  /** The page or Settings is busy. */
  off: boolean;
  /** There's something saved to clear. */
  saved: boolean;
  /** Runs it in the page's write turn; undefined when the turn is taken. */
  run: (clear: () => Promise<StartOverOutcome>) => Promise<StartOverOutcome | undefined>;
}) {
  const [review, setReview] = useState<StartOverReview | "reading" | "failed">();
  /** The archived accounts the user answered for: only while the list is the one shown. */
  const [answered, setAnswered] = useState<StartOverReview["archived"]>();
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const reading = useRef<AbortController>(undefined);
  const open = review !== undefined;
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    const active = document.activeElement;
    if (!active || active === document.body) (open ? panel : button).current?.focus();
  }, [open]);
  useLayoutEffect(() => () => reading.current?.abort(), []);
  // Saved again since (an import, a listing confirmed), "cleared" no longer holds.
  useLayoutEffect(() => { if (saved) setSaid((was) => was?.ok ? undefined : was); }, [saved]);

  const read = async () => {
    reading.current?.abort();
    const mine = new AbortController();
    reading.current = mine;
    setSaid(undefined);
    setReview("reading");
    const result = await readWithinDeadline(deps.clock, (signal) => reviewStartOver(deps, signal), mine.signal);
    if (!mine.signal.aborted) setReview(result ?? "failed");
  };
  const close = () => {
    reading.current?.abort();
    setReview(undefined);
    setAnswered(undefined);
  };
  const clear = async ({ archived }: StartOverReview) => {
    const outcome = await run(() => startOver(deps, archived));
    if (!outcome) return;
    setSaid({ ok: outcome.kind === "done", text: startOverText(outcome) });
    close();
  };

  if (!saved && !open && !said) return null;
  const shown = typeof review === "object" ? review : undefined;
  const left = shown?.accounts.filter(({ count }) => count > 0) ?? [];
  const unanswered = shown !== undefined && shown.archived.length > 0 && answered !== shown.archived;
  return (
    <div data-start-over className="flex flex-col gap-2 border-t pt-4">
      <h3 className="font-medium">{START_OVER.title}</h3>
      <p className="text-sm text-muted-foreground">{START_OVER.about}</p>
      {!open && saved && <div><Button ref={button} type="button" variant="outline" disabled={off} onClick={() => void read()}>{START_OVER.open}</Button></div>}
      {said && <p role={said.ok ? "status" : "alert"} className="text-sm">{said.text}</p>}
      {open && (
        <div ref={panel} role="alertdialog" aria-label={START_OVER.title} tabIndex={-1} className="flex flex-col gap-2 rounded border p-3 text-sm outline-none">
          {review === "reading" && <p role="status">{START_OVER.reading}</p>}
          {review === "failed" && <p role="alert" className="text-destructive">{START_OVER.unread}</p>}
          {shown && <>
            <p>{START_OVER.clears(shown.listings)}</p>
            <p className="text-muted-foreground">{START_OVER.instead}</p>
            {left.length > 0 && <>
              <p className="font-medium">{START_OVER.first}</p>
              <ul className="list-disc ps-5">
                {left.map(({ id, name, count }) => <li key={id}><span className="whitespace-pre-wrap break-words">{name}</span> · {plural(count, "imported activity", "imported activities")}</li>)}
              </ul>
              <p>{START_OVER.then}</p>
            </>}
            {left.length === 0 && shown.archived.length > 0 && (
              <fieldset className="flex flex-col gap-2">
                <legend className="font-medium">{START_OVER.archivedTitle}</legend>
                <ul className="list-disc ps-5">{shown.archived.map(({ id, name }) => <li key={id} className="whitespace-pre-wrap break-words">{name}</li>)}</ul>
                <p>{START_OVER.archived}</p>
                <label className="flex items-start gap-2">
                  <input type="checkbox" checked={!unanswered} disabled={off} onChange={(event) => setAnswered(event.currentTarget.checked ? shown.archived : undefined)} />
                  {START_OVER.archivedNone}
                </label>
              </fieldset>
            )}
          </>}
          <div className="flex flex-wrap gap-2">
            {shown && left.length === 0 && <Button type="button" variant="destructive" disabled={off || unanswered} onClick={() => void clear(shown)}>{START_OVER.clear}</Button>}
            {review !== "reading" && (left.length > 0 || unanswered || review === "failed") &&
              <Button type="button" variant="outline" disabled={off} onClick={() => void read()}>{START_OVER.again}</Button>}
            <Button type="button" variant="outline" disabled={off} onClick={close}>{START_OVER.close}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
