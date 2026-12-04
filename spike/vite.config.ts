// Builds the spike add-on (spike/addon.tsx) into spike/dist, with the add-on's own externals.
import { mergeConfig } from "vite";
import base from "../vite.config";

export default mergeConfig(base, {
  build: {
    lib: { entry: "spike/addon.tsx" },
    outDir: "spike/dist",
    emptyOutDir: true,
  },
});
