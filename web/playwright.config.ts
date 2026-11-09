import { defineConfig, devices } from "@playwright/test";

// Fresh server per run on a dedicated port; mock API (NOD_API_URL unset). The test key is for this run only.
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.pw.ts",
  fullyParallel: false,
  workers: 1,
  use: { baseURL: "http://localhost:3199", trace: "retain-on-failure" },
  // One project: both would share a server whose state this story mutates.
  projects: [{ name: "mobile", use: { ...devices["Pixel 7"] } }],
  webServer: {
    command: "npm run build && npx next start -p 3199",
    url: "http://localhost:3199/login",
    reuseExistingServer: false,
    timeout: 180_000,
    env: { NOD_USER_KEY: "e2e-key-not-a-secret", NOD_API_URL: "" },
  },
});
