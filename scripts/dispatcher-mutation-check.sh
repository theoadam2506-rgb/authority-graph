#!/usr/bin/env sh
# Dispatcher targeted mutations (needs PostgreSQL via TEST_DATABASE_URL). Exit 0 only if the baseline passes and every mutant is killed.
cd "$(dirname "$0")/.." || exit 2
exec node scripts/dispatcher-mutation-check.mjs "$@"
