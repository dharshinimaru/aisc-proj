import type { Context, MiddlewareHandler } from "hono";
import { timingSafeEqual } from "node:crypto";
import type { UserId } from "../shared/decision.js";
import { sha256, type AgentRow, type Store } from "../core/store/store.js";

/** Resolves a user key to its user. The key itself is never stored; implementations compare hashes. */
export interface UserAuthenticator {
  userByKey(key: string): Promise<UserId | null>;
}

export type Env = { Variables: { agent: AgentRow; user: UserId } };

export const bearer = (c: Context): string | null => {
  const h = c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1]! : null;
};

export const unauthorized = (c: Context) => c.json({ error: "unauthorized", message: "Missing or invalid bearer key." }, 401);

export const agentAuth = (store: Store): MiddlewareHandler<Env> => async (c, next) => {
  const key = bearer(c);
  const agent = key ? await store.agentByKey(key) : null;
  if (!agent) return unauthorized(c);
  c.set("agent", agent);
  await next();
};

export const userAuth = (auth: UserAuthenticator): MiddlewareHandler<Env> => async (c, next) => {
  const key = bearer(c);
  const user = key ? await auth.userByKey(key) : null;
  if (!user) return unauthorized(c);
  c.set("user", user);
  await next();
};

/** Admin key: only its sha256 is held in memory/config; compared in constant time. */
export const adminAuth = (adminKeyHash: string | null): MiddlewareHandler<Env> => async (c, next) => {
  const key = bearer(c);
  if (!adminKeyHash || !key) return unauthorized(c);
  const a = Buffer.from(sha256(key));
  const b = Buffer.from(adminKeyHash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return unauthorized(c);
  await next();
};
