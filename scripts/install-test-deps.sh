#!/usr/bin/env bash
set -eo pipefail
sudo apt-get update
sudo apt-get install --yes --no-install-recommends redis-server postgresql-16
redis-server --version
/usr/lib/postgresql/16/bin/initdb --version
/usr/lib/postgresql/16/bin/pg_ctl --version
