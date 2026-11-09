#!/bin/sh
# Fresh PGlite dir → seed via the real Store → run the real `npm run dev:api` on it. Fails fast.
set -e
cd "$(dirname "$0")/../.."
DIR="${E2E_PGLITE_DIR:-$(mktemp -d)/pglite}"
rm -rf "$DIR"
npx tsx web/e2e/seed-api.ts "$DIR" "$NOD_USER_KEY"
export PERSONIFY_PGLITE_DIR="$DIR"
export PORT="${E2E_API_PORT:-8791}"
exec npm run dev:api
