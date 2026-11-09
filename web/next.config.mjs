import path from "node:path";
import { fileURLToPath } from "node:url";

// Root is the repo root so web/ can import type + const from ../src/shared/decision.ts.
// On Vercel: Root Directory = web, with "Include source files outside of the Root Directory" enabled.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  outputFileTracingRoot: root,
  turbopack: { root },
};
export default nextConfig;
