import { readDrop, type Drop, type DropText } from "../wealthspectrum/index.ts";
import { selectionKind } from "../wealthspectrum/detect.ts";
import { LIMITS } from "../wealthspectrum/limits.ts";
import { problem, type ReportKind } from "../wealthspectrum/problems.ts";

export interface Selection {
  drop: Drop;
  files: { index: number; kind: ReportKind | undefined }[];
  replacements: number[];
}

export function readBytes(file: Blob, signal?: AbortSignal): Promise<ArrayBuffer> {
  if (!signal || typeof FileReader === "undefined") return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = new FileReader();
    const abort = () => {
      reject(signal.reason);
      reader.abort();
    };
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(reader.error ?? signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      reader.readAsArrayBuffer(file);
    } catch (error) {
      signal.removeEventListener("abort", abort);
      reject(error);
    }
  });
}

async function decode(file: Blob | undefined, signal?: AbortSignal): Promise<DropText> {
  if (!file) return { refused: "file-unreadable" };
  if (file.size > LIMITS.bytes) return { refused: "file-too-large" };
  let bytes: ArrayBuffer;
  try {
    bytes = await readBytes(file, signal);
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
    const text = await decode(file, signal);
    signal?.throwIfAborted();
    const kind = typeof text === "string" ? selectionKind(text) : undefined;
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
