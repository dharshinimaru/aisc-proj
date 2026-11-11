import { FrontierEngine } from "../core/engine/frontier.js";
import { createAnthropicEngineLlm, type EngineLlm } from "../core/engine/llm.js";
import { MODELS } from "../core/engine/pricing.js";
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
 *  ANTHROPIC_API_KEY       engine + lesson extraction
 *  ADMIN_API_KEY           enables GET /v1/metrics (only its sha256 is kept)
 *  PERSONIFY_ENGINE_MODEL  default claude-haiku-5-5
 *  RATE_LIMIT_BURST / RATE_LIMIT_PER_SEC   per-agent token bucket (default 60 / 1)
 * Neon is never migrated here: run `npm run db:migrate` deliberately. PGlite is migrated automatically.
 */
export async function createAppFromEnv(env: NodeJS.ProcessEnv = process.env, opts: { llm?: EngineLlm; defer?: (p: Promise<unknown>) => void } = {}): Promise<Built> {
  const db = await createDbFromEnv(env);
  if (!env.DATABASE_URL) await migrate(db);
  const store = new Store(db);
  const llm = opts.llm ?? createAnthropicEngineLlm(env.ANTHROPIC_API_KEY);
  const model = env.PERSONIFY_ENGINE_MODEL ?? MODELS.haiku;
  const app = createApp({
    store,
    engine: new FrontierEngine({ llm, model }),
    calibrator: new PersistentCalibrator(store), // Track A's HierarchicalCalibrator on the pooled logistic map, persisted to `calibration`
    state: new UserStateService(store, new HaikuLessonExtractor(llm)),
    limiter: new TokenBucketLimiter(Number(env.RATE_LIMIT_BURST ?? 60), Number(env.RATE_LIMIT_PER_SEC ?? 1)),
    userAuth: { userByKey: (k) => store.userByKey(k) },
    adminKeyHash: env.ADMIN_API_KEY ? sha256(env.ADMIN_API_KEY) : null,
    ...(opts.defer ? { defer: opts.defer } : {}),
  });
  return { app, store, db };
}
