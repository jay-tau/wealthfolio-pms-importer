// The running import: its steps (spec §7.2 steps 1–4), the one it's on, and one count of how long it has run.

import { Circle, CircleCheck, LoaderCircle } from "lucide-react";
import type { ImportStage } from "../../host/index.ts";
import { reducedMotion } from "../reduced-motion.ts";
import { IMPORT_STAGES, TEXT } from "./texts.ts";

export interface Progress {
  stage: ImportStage;
  /** When the import began, and when this stage did. */
  since: number;
  stageSince: number;
  /** This import has activities to send: finishing one whose activities all landed has none. */
  sends: boolean;
  /** This import waits for Wealthfolio's holdings. */
  waits: boolean;
  /** That wait is over: the activities are read back once more just before the history is saved, as part of that step. */
  waited: boolean;
}

/** A wait for Wealthfolio's holdings this long gets a line saying so. */
const SLOW_WAIT_MS = 30_000;

const STEPS: readonly ImportStage[] = ["rerun", "stage", "import", "read-back", "wait", "publish"];

const stepText = (step: ImportStage, sends: boolean) => step === "import" && !sends ? TEXT.nothingToSend : IMPORT_STAGES[step];
const isSlow = ({ stage, stageSince }: Progress, now: number) => stage === "wait" && now - stageSince >= SLOW_WAIT_MS;
/** The step it's on: the reading back after the wait is part of saving. */
const stepOf = ({ stage, waited }: Progress): ImportStage => waited && stage === "read-back" ? "publish" : stage;

/** What a screen reader hears of the import, once each: every step, the wait's limit with it, and that the wait is slow. */
export function progressSaid(progress: Progress, now: number): string {
  if (isSlow(progress, now)) return TEXT.slowWait;
  const step = stepOf(progress);
  return `${stepText(step, progress.sends)}.${step === "wait" ? ` ${TEXT.waitLimit}` : ""}`;
}

export function ImportProgress({ progress, now }: { progress: Progress; now: number }) {
  const { stage, since, sends, waits } = progress;
  const slow = isSlow(progress, now);
  const steps = STEPS.filter((step) => waits || step !== "wait");
  const current = steps.indexOf(stepOf(progress));
  return (
    <div data-import-progress data-stage={stage} className="flex flex-col gap-3 rounded-lg border bg-card p-4 text-sm">
      <div className="flex items-center justify-between gap-3">
        <p className="font-semibold">{TEXT.importing}</p>
        {/* In no live region, so a screen reader doesn't hear every second. */}
        <p className="text-muted-foreground tabular-nums" data-import-elapsed>{TEXT.elapsed(Math.floor((now - since) / 1000))}</p>
      </div>
      <ol className="flex flex-col gap-3">
        {steps.map((step, i) => (
          <li key={step} data-step={step} aria-current={i === current ? "step" : undefined} className="flex items-start gap-3">
            {/* As tall as the text's first line. */}
            <span aria-hidden="true" className="flex h-5 shrink-0 items-center">
              {i < current ? <CircleCheck className="size-4 text-success" />
                : i === current ? <LoaderCircle className={reducedMotion() ? "size-4" : "size-4 animate-spin"} />
                : <Circle className="size-4 text-muted-foreground" style={{ opacity: 0.4 }} />}
            </span>
            <span className="flex min-w-0 flex-col">
              <span className={i > current ? "text-muted-foreground" : i === current ? "font-medium" : undefined}>
                {stepText(step, sends)}{i < current && <span className="sr-only"> ({TEXT.stepDone})</span>}
              </span>
              {step === "wait" && <span className="text-muted-foreground" data-slow-wait={slow ? "" : undefined}>{i < current ? TEXT.waitDone : slow ? TEXT.slowWait : TEXT.waitLimit}</span>}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
