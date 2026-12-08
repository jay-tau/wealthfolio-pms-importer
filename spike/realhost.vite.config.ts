// Builds an add-on for the real-host test (spike/realhost.mjs): the add-on itself (src/addon.tsx)
// or its probe (spike/realhost-addon.tsx), with the add-on's own externals. realhost.mjs passes
// --outDir, PMS_REALHOST_ENTRY and PMS_SPIKE_VITE_CACHE, so the bundle and Vite's cache go into the
// run's folder under /var/tmp, never into the repository.
import { mergeConfig } from "vite";
import base from "../vite.config";

const cacheDir = process.env.PMS_SPIKE_VITE_CACHE;
const entry = process.env.PMS_REALHOST_ENTRY;
if (!cacheDir || !entry) throw new Error("PMS_SPIKE_VITE_CACHE or PMS_REALHOST_ENTRY isn't set; build it with pnpm realhost");

export default mergeConfig(base, {
  cacheDir,
  build: {
    lib: { entry },
    outDir: undefined,
  },
});
