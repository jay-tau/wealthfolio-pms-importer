import { beforeEach } from "node:test";

const RUNNER_SETTINGS = ["PMS_SPIKE_IMAGE", "PMS_SPIKE_PORT", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG",
  "DOCKER_DEFAULT_PLATFORM", "PLAYWRIGHT_BROWSERS_PATH"];

// Clear the proof and real-host runner settings before each test and restore them after,
// so a maintainer's own settings (an image override, a port) can't change the result.
// Tests that exercise a setting set it themselves.
export function isolateRunnerSettings() {
  beforeEach((t) => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("PMS_PROOF_") || RUNNER_SETTINGS.includes(key)) {
        const value = process.env[key];
        delete process.env[key];
        t.after(() => { process.env[key] = value; });
      }
    }
  });
}
