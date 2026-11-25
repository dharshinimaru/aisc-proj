import { FrontierEngine } from "../core/engine/frontier.js";
import { LocalEngine } from "../core/engine/local.js";
import { createAnthropicEngineLlm, type EngineLlm } from "../core/engine/llm.js";
import { MODELS } from "../core/engine/pricing.js";
import type { DecisionEngine } from "../shared/decision.js";
import { HaikuLessonExtractor } from "../core/state/lessons.js";
import { UserStateService } from "../core/state/userState.js";
import { createDbFromEnv, type Db } from "../core/store/db.js";
import { migrate } from "../core/store/migrate.js";
import { sha256, Store } from "../core/store/store.js";
import { createApp, type PersonifyApp } from "./app.js";
import { PersistentCalibrator } from "./persistentCalibrator.js";
import { TokenBucketLimiter } from "./ratelimit.js";

export interface Built { app: PersonifyApp; store: Store; db: Db }

/**
 * Wires the API from environment variables.
 *  DATABASE_URL            Neon connection string (production). Unset → PGlite (PERSONIFY_PGLITE_DIR or in-memory).
 *  PERSONIFY_ENGINE        "frontier" (default) or "local": an open-weight model served on this machine
 *  PERSONIFY_LOCAL_ENGINE_URL  local engine server (default http://127.0.0.1:8770, loopback only)
 *  ANTHROPIC_API_KEY       frontier engine + lesson extraction. Required for "frontier"; optional for "local"
 *                          (without it the local engine still decides and calibrates, but no lessons are extracted)
 *  ADMIN_API_KEY           enables GET /v1/metrics (only its sha256 is kept)
 *  PERSONIFY_ENGINE_MODEL  default claude-haiku-5-5
 *  RATE_LIMIT_BURST / RATE_LIMIT_PER_SEC   per-agent token bucket (default 60 / 1)
 * Neon is never migrated here: run `npm run db:migrate` deliberately. PGlite is migrated automatically.
 */
export async function createAppFromEnv(env: NodeJS.ProcessEnv = process.env, opts: { llm?: EngineLlm; defer?: (p: Promise<unknown>) => void } = {}): Promise<Built> {
  const db = await createDbFromEnv(env);
  if (!env.DATABASE_URL) await migrate(db);
  const store = new Store(db);
  const kind = env.PERSONIFY_ENGINE ?? "frontier";
  if (kind !== "frontier" && kind !== "local") throw new Error(`PERSONIFY_ENGINE must be "frontier" or "local", not ${JSON.stringify(kind)}`);
  // The frontier engine needs a key; the local engine does not, so a missing key only turns off lesson extraction.
  const llm = opts.llm ?? (kind === "frontier" || env.ANTHROPIC_API_KEY ? createAnthropicEngineLlm(env.ANTHROPIC_API_KEY) : null);
  const engine: DecisionEngine = kind === "local"
    ? new LocalEngine({ url: env.PERSONIFY_LOCAL_ENGINE_URL ?? "http://127.0.0.1:8770" })
    : new FrontierEngine({ llm: llm!, model: env.PERSONIFY_ENGINE_MODEL ?? MODELS.haiku });
  const app = createApp({
    store,
    engine,
    calibrator: new PersistentCalibrator(store), // Track A's HierarchicalCalibrator on the pooled logistic map, persisted to `calibration`
    state: new UserStateService(store, llm ? new HaikuLessonExtractor(llm) : null),
    limiter: new TokenBucketLimiter(Number(env.RATE_LIMIT_BURST ?? 60), Number(env.RATE_LIMIT_PER_SEC ?? 1)),
    userAuth: { userByKey: (k) => store.userByKey(k) },
    adminKeyHash: env.ADMIN_API_KEY ? sha256(env.ADMIN_API_KEY) : null,
    ...(opts.defer ? { defer: opts.defer } : {}),
  });
  return { app, store, db };
}
