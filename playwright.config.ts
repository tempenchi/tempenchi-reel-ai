import { defineConfig, devices } from "@playwright/test";

const projectId = process.env.CI_EDITOR_PROJECT_ID ?? "ci-editor-e2e";
const port = Number(process.env.CI_EDITOR_PORT ?? "4173");
if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Playwrightのproject idまたはportが不正です");
}

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  retries: 0,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: `node scripts/editor-server.mjs ${projectId} --port ${port}`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
