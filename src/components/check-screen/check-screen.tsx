// The check screen (spec §8 step 3, §6): the verdict line, C1 … C11 with ticks or crosses, each
// failing check's findings (their fixed text and positions) with what to compare or do, the refusals
// that belong to no check, the host's own refusals, and for a drop the checks reached, what it adds,
// by day, what it finds already there, and the listings without recorded imports (view.ts). Import is
// beside the verdict. When it's on, that's the next step, so what the checks found is folded away.

import type { ReactNode } from "react";
import type { CheckReport } from "../../core/index.ts";
import type { Evaluation } from "../../host/index.ts";
import { STATUS_LABELS, TEXT } from "./texts.ts";
import { type CheckView, type FindingView, blockerViews, checkViews, otherViews, readyHeading, screenVerdict, summary, totals } from "./view.ts";

const ICON: Record<CheckView["status"], string> = { pass: "✓", fail: "✗", "not-applicable": "–", "not-evaluated": "·" };

function FindingItem({ f }: { f: FindingView }) {
  const extra = [f.days.length ? TEXT.storedDays(f.days) : undefined, f.storedRows ? TEXT.storedRows(f.storedRows) : undefined].filter(Boolean);
  return (
    <li data-finding={f.code}>
      {f.message}
      {extra.length > 0 && <span className="text-muted-foreground"> ({extra.join("; ")})</span>}
    </li>
  );
}

function CheckItem({ c }: { c: CheckView }) {
  return (
    <li data-check={c.check} data-status={c.status} className="flex flex-col gap-1">
      <span>
        <span aria-hidden="true" className={c.status === "fail" ? "text-destructive" : ""}>{ICON[c.status]}</span> {c.check} {c.title}:{" "}
        <span className={c.status === "fail" ? "text-destructive" : "text-muted-foreground"}>{c.statusLabel}</span>
      </span>
      {c.findings.length > 0 && (
        <ul className="list-disc ps-5 text-sm">
          {c.findings.map((f, i) => (
            <FindingItem key={i} f={f} />
          ))}
        </ul>
      )}
      {c.hint && <p data-hint className="ps-5 text-sm text-muted-foreground">{c.hint}</p>}
    </li>
  );
}

/** What the screen folds away, by name. */
export type Folded = "checks" | "days" | "listings";

/** Something the reader can open: closed until then. */
function More({ summary, open, onToggle, children }: { summary: string; open: boolean; onToggle: (open: boolean) => void; children: ReactNode }) {
  return (
    <details open={open} onToggle={(event) => onToggle(event.currentTarget.open)} className="border-t pt-3 text-sm">
      <summary>{summary}</summary>
      <div className="flex flex-col gap-3 pt-3">{children}</div>
    </details>
  );
}

const NONE: ReadonlySet<Folded> = new Set();

/**
 * The checks of a drop. With only `report` (the parser refused the files, C1 or C2; or, `reason`
 * "period", C2's period gate refused them before anything was read), the checks after them say they
 * weren't run; with an `evaluation`, the host's refusals and the drop's summary too.
 */
export function CheckScreen({ report, evaluation, reason = "files", importButton, opened = NONE, onToggle, onClearAsset, writing = false }: {
  report: CheckReport;
  evaluation?: Evaluation;
  /** Why only the report shows: the files didn't read, or their period is out of range. */
  reason?: "files" | "period";
  /** The page's Import, beside the verdict. */
  importButton: ReactNode;
  /** What the reader opened: the page keeps it while the files are checked again. */
  opened?: ReadonlySet<Folded>;
  onToggle?: (name: Folded, open: boolean) => void;
  /** Offered beside an `asset-deleted` refusal: clear that security's deleted asset. */
  onClearAsset?: (security: number) => void;
  /** Another of the page's writes is running: Clear waits for it. */
  writing?: boolean;
}) {
  const checks = checkViews(report, evaluation);
  const other = otherViews(report, evaluation);
  const blockers = evaluation ? blockerViews(evaluation) : [];
  const v = screenVerdict(report, evaluation);
  const s = evaluation ? summary(evaluation) : undefined;
  const parserOnly = !evaluation;
  const importable = evaluation?.importable === true;
  const ready = readyHeading(evaluation);
  const fold = (name: Folded) => ({ open: opened.has(name), onToggle: (open: boolean) => onToggle?.(name, open) });
  const count = (status: CheckView["status"]) => checks.filter((c) => c.status === status).length;
  const checkList = (
    <ul className="flex flex-col gap-2" aria-label={TEXT.checksTitle}>
      {checks.map((c) => (
        <CheckItem key={c.check} c={c} />
      ))}
    </ul>
  );
  const totalList = evaluation && (
    <div className="flex flex-col gap-1 text-sm">
      <h3 className="font-medium">{TEXT.totalsTitle}</h3>
      <ul aria-label={TEXT.totalsTitle}>
        {totals(report).map((t) => (
          <li key={t.label}>
            {t.label}: {TEXT.totalStatus[t.status]}
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <section aria-label={TEXT.checksTitle} data-summary={s ? "" : undefined} className={importable ? "flex flex-col gap-3 rounded-lg border bg-card p-4" : "flex flex-col gap-4"}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1 text-sm">
          {ready && <h2 className="text-lg font-semibold">{ready}</h2>}
          {/* Said by the page's own status region, which is there before the check ends. */}
          <p className={ready ? undefined : `text-lg font-semibold ${v.ok ? "" : "text-destructive"}`}>
            {ready && <span aria-hidden="true">✓ </span>}<span data-verdict={v.ok ? "matches" : "differs"}>{v.text}</span>
          </p>
        </div>
        {importButton}
      </div>
      <div className="flex flex-col gap-1 text-sm">
        {!importable && <p className="text-muted-foreground">{TEXT.importDisabled}</p>}
        {s && <p data-period>{TEXT.period(s.period.from, s.period.to)}</p>}
        {s?.recovery && <p>{importable ? TEXT.recovery : TEXT.recoveryRefused}</p>}
        {s && importable && <p>{s.recovery ? TEXT.toFinish(s.toAdd) : TEXT.toAdd(s.toAdd)}</p>}
        {s && s.alreadyImported > 0 && <p>{TEXT.alreadyImported(s.alreadyImported)}</p>}
        {s && s.settlements > 0 && <p>{TEXT.settlements(s.settlements)}</p>}
        {s && s.pending > 0 && <p>{TEXT.pendingAtTo(s.pending)}</p>}
      </div>
      {parserOnly && <p className="text-sm">{reason === "period" ? TEXT.periodRefused : TEXT.filesRefused}</p>}
      {!importable && checkList}
      {parserOnly && <p className="text-sm text-muted-foreground">{reason === "period" ? TEXT.notCheckedPeriod : TEXT.notChecked}</p>}
      {other.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="font-medium">{TEXT.otherTitle}</h3>
          <ul className="list-disc ps-5 text-sm">
            {other.map((o, i) => (
              <li key={i} data-other={o.finding.code}>
                {o.finding.message}
                {o.hint && <span data-hint className="text-muted-foreground"> {o.hint}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {blockers.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="font-medium">{TEXT.hostTitle}</h3>
          <ul className="list-disc ps-5 text-sm" aria-label={TEXT.hostTitle}>
            {blockers.map((b, i) => {
              const security = evaluation!.blockers[i].security;
              return (
                <li key={i} data-blocker={b.code}>
                  {b.text}
                  {b.where && <span className="text-muted-foreground"> ({b.where})</span>}
                  {b.code === "asset-deleted" && security !== undefined && onClearAsset && (
                    <button type="button" className="ms-2 underline" disabled={writing} onClick={() => onClearAsset(security)}>
                      {TEXT.clearAsset}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!importable && totalList}
      {importable && (
        <More summary={TEXT.checksPassed(count("pass"), count("not-applicable"))} {...fold("checks")}>
          {checkList}
          {totalList}
          {s && <p className="text-muted-foreground">{s.holdingsCheck ? TEXT.holdingsAfter : TEXT.noHoldingsCheck}</p>}
        </More>
      )}
      {importable && s && s.days.length > 0 && (
        <More summary={TEXT.byDay(s.toAdd)} {...fold("days")}>
          <ul className="list-disc ps-5">
            {s.days.map((d) => (
              <li key={d.day}>{TEXT.dayLine(d.day, d.count, d.kinds)}</li>
            ))}
          </ul>
        </More>
      )}
      {s && s.lockingListings.length > 0 && (
        <More summary={TEXT.lockingListings(s.lockingListings.length)} {...fold("listings")}>
          {/* What to do comes before the list: after a long one it reads as another item. */}
          {(s.recovery ? [TEXT.recoveryListingsHint] : TEXT.lockingListingsHints).map((text) => <p key={text} className="text-muted-foreground">{text}</p>)}
          <ul className="list-disc ps-5" aria-label={TEXT.lockingListingsTitle}>
            {s.lockingListings.map(({ label, name }) => (
              <li key={label}>{label} — <span data-locking-listing-name>{name}</span></li>
            ))}
          </ul>
        </More>
      )}
    </section>
  );
}

export { STATUS_LABELS };
