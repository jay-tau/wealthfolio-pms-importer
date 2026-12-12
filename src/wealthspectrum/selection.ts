import type { ReportKind } from "./problems.ts";

export function selectReport<T extends { digest: string; kind: ReportKind | undefined }>(entries: T[], incoming: T) {
  if (entries.some(({ digest }) => digest === incoming.digest)) return;
  const index = incoming.kind === undefined ? -1 : entries.findIndex(({ kind }) => kind === incoming.kind);
  if (index === -1) entries.push(incoming);
  else {
    entries[index] = incoming;
    return index + 1;
  }
}
