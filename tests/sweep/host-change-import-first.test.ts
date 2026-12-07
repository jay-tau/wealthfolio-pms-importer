// The change sweep (change-sweep.ts) over the import: a first, a next and a recovery.
import { sweepTests } from "./change-sweep.ts";

sweepTests((name) => name.startsWith("import"));
