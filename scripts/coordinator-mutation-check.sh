#!/usr/bin/env sh
# Coordinator targeted mutations (needs PostgreSQL via TEST_DATABASE_URL). Exit 0 only if the baseline passes and every mutant is killed.
cd "$(dirname "$0")/.." || exit 2
exec node scripts/coordinator-mutation-check.mjs "$@"
