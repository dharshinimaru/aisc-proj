/** Vercel function (Node runtime). All /v1/* and /healthz requests are rewritten here (see vercel.json). */
import { handle } from "hono/vercel";
import { createAppFromEnv } from "../src/api/factory.js";

export const config = { runtime: "nodejs" };

// Built once per warm instance. Neon is not migrated here.
let ready: Promise<ReturnType<typeof handle>> | undefined;
const handler = (req: Request) => {
  ready ??= createAppFromEnv().then(({ app }) => handle(app));
  return ready.then((h) => h(req));
};

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
