# Decision API: local dev and deploy

## Local (PGlite, no database needed)
    ANTHROPIC_API_KEY=... npm run dev:api
First run seeds a dev agent, user (`usr_dev`) and wildcard grant and prints their keys once.
Data persists in `.personify/dev-pglite` (delete the directory to reset).

## Production (Vercel, Node runtime, Neon)
1. Create a Neon database; set `DATABASE_URL`, `ANTHROPIC_API_KEY`, `ADMIN_API_KEY` in Vercel (see `api.env.example`).
2. Apply the schema once, deliberately: `DATABASE_URL=... npm run db:migrate` (idempotent; the API never migrates Neon itself).
3. Mint keys: `DATABASE_URL=... npm run keys -- agent <owner> <name>` and `... -- user <user_id>`.
4. Deploy. `vercel.json` rewrites `/v1/*` and `/healthz` to `api/index.ts` and bundles `db/schema.sql`.

Notes: the rate limiter is an in-memory token bucket, so limits are per serverless instance until a shared
`RateLimiter` implementation replaces it. Lesson extraction runs after the response is built; pass `defer`
(Vercel `waitUntil`) to take it off the request path.
