// The change sweep (change-sweep.ts) over every other writing operation: Forget, release, the
// listings and the first run's account.
import { sweepTests } from "./change-sweep.ts";

sweepTests((name) => !name.startsWith("import"));
