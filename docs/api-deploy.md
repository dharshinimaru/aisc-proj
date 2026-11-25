# Decision API: local dev and deploy

## Local (PGlite, no database needed)
    ANTHROPIC_API_KEY=... npm run dev:api
First run seeds a dev agent, user (`usr_dev`) and wildcard grant and prints their keys once.
Data persists in `.personify/dev-pglite` (created on first run; delete the directory to reset).

### Local engine (no Anthropic key)
    PERSONIFY_ENGINE=local npm run dev:api
Decisions come from a scoring server on this machine (`aic.engine/v1`, see
`docs/proposals/aic-local-engine.md`) at `PERSONIFY_LOCAL_ENGINE_URL` (default `http://127.0.0.1:8770`,
loopback only). `ANTHROPIC_API_KEY` is optional in this mode: without it decisions and calibration work,
but no lessons are extracted from outcomes. If the server is down, `decide` returns 502 and callers fail open.

## Production (Vercel, Node runtime, Neon)
1. Create a Neon database; set `DATABASE_URL`, `ANTHROPIC_API_KEY`, `ADMIN_API_KEY` in Vercel (see `api.env.example`).
2. Apply the schema once, deliberately: `DATABASE_URL=... npm run db:migrate` (idempotent; the API never migrates Neon itself).
3. Mint keys: `DATABASE_URL=... npm run keys -- agent <owner> <name>` and `... -- user <user_id>`.
4. Deploy. `vercel.json` rewrites `/v1/*` and `/healthz` to `api/index.ts` and bundles `db/schema.sql`.

Notes: the rate limiter is an in-memory token bucket, so limits are per serverless instance until a shared
`RateLimiter` implementation replaces it. Lesson extraction runs after the response is built; pass `defer`
(Vercel `waitUntil`) to take it off the request path.
