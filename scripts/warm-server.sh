#!/bin/bash
# warm-server.sh — DEV-SANDBOX ONLY one-shot dev-server warmer (G6.6).
# ----------------------------------------------------------------------------
# Use right before reloading the preview panel, or after any restart:
#   bash scripts/warm-server.sh            # default budget: 36 tries x 5 s (~3 min)
#   bash scripts/warm-server.sh 60 10      # custom budget / interval seconds
#
# What it does:
#   1. Probes GET / until it answers 200 — absorbing the Turbopack
#      cold-compile window so the USER's next reload hits a warm server.
#   2. Pre-requests the homepage's bootstrap APIs (/api/sf/app-config,
#      /api/market/home, /api/auth/me, /api/cart) so the first hydration
#      fires at already-compiled route modules.
#
# Why this guarantees "warm right before I reload": Turbopack dev warmth is
# STICKY — compiled routes stay in memory for the life of the process; a dev
# server never idles back to cold. The only cold moments are (a) right after
# a (re)start and (b) the first request after code edits (Fast Refresh). So
# "warm at reload time" == "process alive + routes compiled", which is
# exactly the state this script produces and holds.
#
# dev-supervisor.sh runs this automatically after every respawn, and sweeps
# the same URLs every 5 minutes (keep-warm belt). Safe to run any number of
# times in parallel — it only ever issues cheap idempotent GETs.
cd "$(cd "$(dirname "$0")/.." && pwd)" || exit 1

MAX_TRIES="${1:-36}"   # default: 36 tries
SLEEP_S="${2:-5}"      # default: 5 s apart (~3 min total budget)

code=""
i=0
while [ "$i" -lt "$MAX_TRIES" ]; do
  code=$(curl -s -m 8 -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/ 2>/dev/null)
  [ "$code" = "200" ] && break
  i=$((i + 1))
  sleep "$SLEEP_S"
done

if [ "$code" != "200" ]; then
  echo "warm-server: dev server did not answer 200 within budget (last='${code:-none}')" >&2
  exit 1
fi

# Bootstrap API sweep (order mirrors the homepage's post-hydration fetches).
a1=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/sf/app-config" 2>/dev/null)
a2=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/market/home" 2>/dev/null)
a3=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/auth/me" 2>/dev/null)
a4=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/cart" 2>/dev/null)
echo "warm-server: homepage 200; app-config ${a1:-none} / market-home ${a2:-none} / auth-me ${a3:-none} / cart ${a4:-none} — warm as of $(date -u +%FT%TZ)"
exit 0
