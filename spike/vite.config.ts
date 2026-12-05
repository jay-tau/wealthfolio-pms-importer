// Builds the spike add-on (spike/addon.tsx) with the add-on's own externals. spike/run.mjs passes
// --outDir, so the bundle goes into the run's folder under /var/tmp, never into the repository.
import { mergeConfig } from "vite";
import base from "../vite.config";

export default mergeConfig(base, {
  build: {
    lib: { entry: "spike/addon.tsx" },
    outDir: undefined,
  },
});
