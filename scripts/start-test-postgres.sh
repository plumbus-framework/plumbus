#!/usr/bin/env bash
# Start a throwaway PostgreSQL 16 cluster for the PLUMBUS_PG_TEST-gated suites
# (packages/auth/src/stores/__tests__/postgres.test.ts) and export its URL.
#
# Usage: scripts/start-test-postgres.sh [port]
# In GitHub Actions the variables are appended to $GITHUB_ENV; locally they are printed
# as `export` lines (eval "$(scripts/start-test-postgres.sh)").
set -euo pipefail

port="${1:-55432}"
bin="${PLUMBUS_TEST_POSTGRES_BIN:-/usr/lib/postgresql/16/bin}"
data="$(mktemp -d "${RUNNER_TEMP:-/tmp}/plumbus-pg-XXXXXX")"

"$bin/initdb" -D "$data" -U postgres --auth=trust --no-sync >/dev/null
"$bin/pg_ctl" -D "$data" -l "$data/server.log" -w \
  -o "-p $port -k $data -c listen_addresses=127.0.0.1 -c fsync=off" start >/dev/null
"$bin/createdb" -h 127.0.0.1 -p "$port" -U postgres plumbus_test

url="postgres://postgres@127.0.0.1:$port/plumbus_test"
if [[ -n "${GITHUB_ENV:-}" ]]; then
  {
    echo "PLUMBUS_PG_TEST=1"
    echo "PLUMBUS_TEST_DATABASE_URL=$url"
  } >>"$GITHUB_ENV"
  echo "PostgreSQL test cluster on 127.0.0.1:$port ($data)"
else
  echo "export PLUMBUS_PG_TEST=1"
  echo "export PLUMBUS_TEST_DATABASE_URL=$url"
  echo "# stop: $bin/pg_ctl -D $data stop"
fi
