import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// Suffix `.ct.ts(x)` (not `.test`/`.spec`) so the repo-root `vitest run` never picks these up.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": fileURLToPath(new URL("./", import.meta.url)) } },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.ct.{ts,tsx}"],
    setupFiles: ["tests/setup.ts"],
    css: false,
  },
});
