import { createApp, type AppDeps } from "../../src/api/app.js";
import { IdentityCalibrator } from "../../src/api/identityCalibrator.js";
import { TokenBucketLimiter } from "../../src/api/ratelimit.js";
import type { UserAuthenticator } from "../../src/api/auth.js";
import { createPgliteDb, type Db } from "../../src/core/store/db.js";
import { migrate } from "../../src/core/store/migrate.js";
import { Store, sha256 } from "../../src/core/store/store.js";
import { UserStateService } from "../../src/core/state/userState.js";
import type { LessonExtractor } from "../../src/core/state/lessons.js";
import type { Calibrator, DecisionEngine, EngineInput, EngineOutput } from "../../src/shared/decision.js";

export const ADMIN_KEY = "admin-secret";
export const AGENT_KEY = "agent-key-1";
export const USER_KEYS: Record<string, string> = { "user-key-a": "usr_a", "user-key-b": "usr_b" };

export interface Harness {
  db: Db; store: Store; app: ReturnType<typeof createApp>; calls: EngineInput[];
  observed: unknown[]; engine: { out: EngineOutput | (() => never) };
  req(method: string, path: string, key: string | null, body?: unknown): Promise<{ status: number; body: any; headers: Headers }>;
}

export const noulOut = (p: number): EngineOutput => ({ raw: { ok: { type: "noul", p } }, why: "Because.", engine_version: "fake-v1", cost_usd: 0.002 });

export async function harness(over: Partial<AppDeps> & { extractor?: LessonExtractor } = {}): Promise<Harness> {
  const db = await createPgliteDb();
  await migrate(db);
  const store = new Store(db);
  await store.createAgent({ id: "agt_1", owner: "o", name: "One", apiKey: AGENT_KEY });
  await store.createAgent({ id: "agt_2", owner: "o", name: "Two", apiKey: "agent-key-2" });
  await store.ensureUser("usr_a");
  await store.ensureUser("usr_b");
  const calls: EngineInput[] = [];
  const observed: unknown[] = [];
  const engine = { out: noulOut(0.97) as EngineOutput | (() => never) };
  const fake: DecisionEngine = {
    version: "fake-v1",
    async score(input) { calls.push(input); if (typeof engine.out === "function") engine.out(); return engine.out as EngineOutput; },
  };
  const base = new IdentityCalibrator();
  const calibrator: Calibrator = { calibrate: (k, r) => base.calibrate(k, r), observe: async (...a) => { observed.push(a); }, refitPriors: async () => {} };
  const userAuth: UserAuthenticator = { userByKey: async (k) => USER_KEYS[k] ?? null };
  const app = createApp({
    store, engine: fake, calibrator, state: new UserStateService(store, over.extractor ?? null),
    limiter: new TokenBucketLimiter(1000, 1000), userAuth, adminKeyHash: sha256(ADMIN_KEY), ...over,
  });
  return {
    db, store, app, calls, observed, engine,
    async req(method, path, key, body) {
      const res = await app.request(path, {
        method,
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
    },
  };
}

export const decideBody = (over: Record<string, unknown> = {}) => ({
  user: "usr_a", agent: "agt_1", domain: "coding", state: { repo: "acme/app" },
  questions: { ok: { type: "noul", instructions: "Merge?" } }, ...over,
});

export const grantAgent1 = (h: Harness, over: Record<string, unknown> = {}) =>
  h.store.upsertGrant({ user: "usr_a", agent: "agt_1", domains: ["coding"], ...over } as any);
