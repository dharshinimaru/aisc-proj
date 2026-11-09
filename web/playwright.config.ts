import { defineConfig, devices } from "@playwright/test";

// Default: LIVE. A fresh PGlite DB is seeded and served by the real `npm run dev:api` (port 8791), and Nod is
// pointed at it via NOD_API_URL. Set E2E_MODE=mock to run against lib/mock.ts instead. The key is test-only.
const live = process.env.E2E_MODE !== "mock";
const KEY = "e2e-key-not-a-secret";
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.pw.ts",
  fullyParallel: false,
  workers: 1,
  use: { baseURL: "http://localhost:3199", trace: "retain-on-failure" },
  // One project: both would share a server whose state this story mutates.
  projects: [{ name: "mobile", use: { ...devices["Pixel 7"] } }],
  webServer: [
    ...(live
      ? [{
          command: "sh e2e/start-api.sh",
          url: "http://localhost:8791/v1/me/trust", // 401 without a key = up
          reuseExistingServer: false,
          timeout: 120_000,
          // dev:api refuses to boot without an Anthropic key, but /v1/me/* never calls the LLM: a fake placeholder is enough.
          env: { NOD_USER_KEY: KEY, ANTHROPIC_API_KEY: "sk-ant-placeholder-e2e-never-called" },
        }]
      : []),
    {
      command: "npm run build && npx next start -p 3199",
      url: "http://localhost:3199/login",
      reuseExistingServer: false,
      timeout: 180_000,
      env: { NOD_USER_KEY: KEY, NOD_API_URL: live ? "http://localhost:8791" : "" },
    },
  ],
});
