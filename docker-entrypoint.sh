#!/bin/sh
set -e
# On a single-instance host without a managed Redis, run a small private one next to the app.
# Losing it is safe: riders ping again within seconds, and the sweeper rebuilds dispatch from Postgres.
if [ -z "$REDIS_URL" ]; then
  redis-server --bind 127.0.0.1 --port 6379 --save "" --appendonly no --maxmemory 64mb --maxmemory-policy noeviction --daemonize yes --dir /tmp
  export REDIS_URL=redis://127.0.0.1:6379
fi
exec node dist/main.js
