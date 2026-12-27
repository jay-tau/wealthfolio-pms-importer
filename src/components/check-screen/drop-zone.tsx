// The drop zone (spec §8 step 1) and the checklist of the reports a drop is made of, each ticked with
// its file's position once a dropped file is recognised as it. A file the parser doesn't recognise is
// listed by its position and the kind of problem only: never its name or anything in it.

import { useRef, useState, type DragEvent } from "react";
import type { Drop } from "../../wealthspectrum/index.ts";
import { EXPORT_ROUTE, EXPORT_DATES, EXPORT_DEFAULTS, EXPORT_REPORTS } from "./export-settings.ts";
import { TEXT } from "./texts.ts";
import { checklist, unrecognisedFiles } from "./view.ts";

export function DropZone({ disabled, onFiles }: { disabled: boolean; onFiles: (files: File[]) => void }) {
  const [hover, setHover] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const stop = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div
      role="region"
      aria-label="Drop zone"
      aria-disabled={disabled}
      className={`flex flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-6 text-center ${
        hover && !disabled ? "border-primary bg-muted" : "border-muted-foreground/40"
      }`}
      onDragEnter={(event) => {
        stop(event);
        if (!disabled) setHover(true);
      }}
      onDragOver={stop}
      onDragLeave={(event) => {
        stop(event);
        setHover(false);
      }}
      onDrop={(event) => {
        stop(event);
        setHover(false);
        if (event.dataTransfer.files.length) onFiles([...event.dataTransfer.files]);
      }}
    >
      {/* As tall as the taller of the two, so nothing below moves when it's switched off and on. */}
      <div className="text-muted-foreground" style={{ display: "grid" }}>
        {[TEXT.dropHere, TEXT.dropDisabled].map((text) => (
          <p key={text} style={{ gridArea: "1 / 1", visibility: (text === TEXT.dropDisabled) === disabled ? undefined : "hidden" }}>{text}</p>
        ))}
      </div>
      <input
        ref={input}
        type="file"
        multiple
        accept=".csv,text/csv"
        className="sr-only"
        tabIndex={-1}
        aria-label={TEXT.choose}
        disabled={disabled}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          // The same files can be chosen again (a recovery drops the same files).
          event.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
      <button type="button" className="underline text-sm" disabled={disabled} onClick={() => input.current?.click()}>
        {TEXT.choose}
      </button>
    </div>
  );
}

export function ReportChecklist({ drop }: { drop: Drop | undefined }) {
  const items = checklist(drop);
  const unrecognised = drop ? unrecognisedFiles(drop) : [];
  return (
    <section aria-label={TEXT.checklistTitle} className="flex flex-col gap-2">
      <h2 className="font-medium">{TEXT.checklistTitle}</h2>
      <ul className="flex flex-col gap-1 text-sm">
        {items.map((item) => (
          <li key={item.kind} data-report={item.kind} data-recognised={item.file !== undefined}
            data-report-count={drop?.files.filter((file) => file.kind === item.kind).length ?? 0}>
            <span aria-hidden="true">{item.file !== undefined ? "✓" : "○"}</span> {item.name}{" "}
            <span className="text-muted-foreground">
              ({TEXT[item.need]}): {item.file !== undefined ? TEXT.recognised(item.file) : TEXT.notDropped}
            </span>
          </li>
        ))}
      </ul>
      <details className="space-y-2 text-sm">
        <summary>How to export</summary>
        <p>{EXPORT_ROUTE}</p>
        <p>{EXPORT_DATES}</p>
        <p>{EXPORT_DEFAULTS}</p>
        <ul className="space-y-2">
          {items.map(({ kind, name }) => {
            const report = EXPORT_REPORTS[kind];
            return (
              <li key={kind}>
                <p><strong>{name}</strong> · {report.purpose}</p>
                <ul className="list-disc ps-5">
                  {report.settings.map(([setting, value]) => (
                    <li key={setting}><strong>{setting}</strong>: {value}</li>
                  ))}
                </ul>
                {"note" in report && <p>{report.note}</p>}
              </li>
            );
          })}
        </ul>
      </details>
      {unrecognised.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">{TEXT.unrecognisedTitle}</h3>
          <ul className="flex flex-col gap-1 text-sm" aria-label={TEXT.unrecognisedTitle}>
            {unrecognised.map((f) => (
              <li key={f.file}>{f.problems.join(" ")}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
