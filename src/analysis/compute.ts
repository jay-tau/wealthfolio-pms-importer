// The drop's pure work, behind one interface (spec §2: the core stays pure): reading the files
// (the parser) and analysing and checking a drop (analyseDrop, then checkDrop). The add-on runs it
// in a Web Worker (worker-client.ts), off the page's thread, so a drop that takes a minute to refuse
// (a pathological pairing or C9 shape, spec §3.6, §6) leaves the page responsive and cancellable;
// tests and the host layer's default run it inline. Host calls never go through here: the SDK
// works only in the add-on's frame, so evaluateDrop makes its reads there and hands this only what
// it read.

import { type AccountFacts, type CheckReport, type DropAnalysis, type DropInput, analyseDrop, checkDrop } from "../core/index.ts";
import { type Drop, type DropText, readDrop } from "../wealthspectrum/index.ts";

/** What analyseDrop takes, and the account facts checkDrop adds (C3). */
export interface AnalyseInput extends DropInput {
  account: AccountFacts;
}

export interface Analysed {
  analysis: DropAnalysis;
  report: CheckReport;
}

/** Where the work is: shown on the page while it runs. */
export type ComputeStage = "start" | "read" | "analyse" | "check";

export interface Compute {
  /** The parser: each file's kind and problems, and the statement when nothing refuses it. */
  parse(texts: readonly DropText[]): Promise<Drop>;
  /** analyseDrop, then checkDrop on its result: the two always run together, back to back. */
  analyse(input: AnalyseInput): Promise<Analysed>;
}

/** The pair evaluateDrop needs, computed in this thread. */
export function analyseAndCheck(input: AnalyseInput, stage: (s: ComputeStage) => void = () => {}): Analysed {
  stage("analyse");
  const { account, ...drop } = input;
  const analysis = analyseDrop(drop);
  stage("check");
  const report = checkDrop({ statement: input.statement, built: input.built, analysis, account });
  return { analysis, report };
}

/** The parser, in this thread. */
export function parseTexts(texts: readonly DropText[], stage: (s: ComputeStage) => void = () => {}): Drop {
  stage("read");
  return readDrop(texts);
}

/** Everything in the calling thread: tests, and the host layer when no worker is given. */
export const inlineCompute: Compute = {
  parse: async (texts) => parseTexts(texts),
  analyse: async (input) => analyseAndCheck(input),
};
