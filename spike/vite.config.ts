// Builds the spike add-on (spike/addon.tsx) with the add-on's own externals. spike/run.mjs passes
// --outDir and PMS_SPIKE_VITE_CACHE, so the bundle and Vite's cache go into the run's folder under
// /var/tmp, never into the repository.
import { mergeConfig } from "vite";
import base from "../vite.config";

const cacheDir = process.env.PMS_SPIKE_VITE_CACHE;
if (!cacheDir) throw new Error("PMS_SPIKE_VITE_CACHE isn't set; build the spike with pnpm spike");

export default mergeConfig(base, {
  cacheDir,
  build: {
    lib: { entry: "spike/addon.tsx" },
    outDir: undefined,
  },
});
