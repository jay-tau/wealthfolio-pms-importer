import { readDrop, type Drop, type DropText } from "../wealthspectrum/index.ts";
import { readReport, sniffKind } from "../wealthspectrum/detect.ts";
import { LIMITS, limitProblem } from "../wealthspectrum/limits.ts";
import { problem, type ReportKind } from "../wealthspectrum/problems.ts";

export interface Selection {
  drop: Drop;
  files: { index: number; kind: ReportKind | undefined }[];
  replacements: number[];
}

async function decode(file: Blob | undefined): Promise<DropText> {
  if (!file) return { refused: "file-unreadable" };
  if (file.size > LIMITS.bytes) return { refused: "file-too-large" };
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    return { refused: "file-unreadable" };
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { refused: "invalid-utf8" };
  }
}

export async function readSelection(candidates: readonly (Blob | undefined)[], signal?: AbortSignal): Promise<Selection> {
  const files: Selection["files"] = [];
  const replacements = new Set<number>();
  const texts: DropText[] = [];
  for (const [index, file] of candidates.entries()) {
    signal?.throwIfAborted();
    const text = await decode(file);
    const kind = typeof text === "string" && !limitProblem(text, 1)
      ? readReport(text, 1).kind ?? sniffKind(text, 1)
      : undefined;
    const previous = kind === undefined ? -1 : files.findIndex((entry) => entry.kind === kind);
    const position = previous === -1 ? files.length : previous;
    if (previous !== -1) replacements.add(position);
    files[position] = { index, kind };
    if (position < LIMITS.files) texts[position] = text;
  }
  const drop = files.length > LIMITS.files
    ? { files: [], problems: [problem("too-many-files")] }
    : readDrop(texts, files.map(({ kind }) => kind));
  return { drop, files, replacements: [...replacements] };
}
