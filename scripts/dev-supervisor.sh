#!/bin/bash
# DEV-SANDBOX ONLY keepalive — not part of the application.
# ----------------------------------------------------------------------------
# G6.6 (watchdog/orchestrator architecture — 2026-11-14):
#
#   platform keepalive cron (hourly outer belt, OUT of machine)
#                     |
#   dev-watchdog.sh  <── mutual pair ──>  dev-supervisor.sh  (THIS script)
#                     |                            |
#          revives the supervisor         probes GET / every 10 s
#          when it dies                   respawns `bun run dev` on 2 failures
#                                           + WARMUP via warm-server.sh
#                                           + keep-warm sweep every 5 min
#                                           + revives the watchdog each cycle
#
#   • Killing EITHER the watchdog or the supervisor alone is self-healing
#     within one cycle (<= 30 s): each revives the other. Only a simultaneous
#     kill of both, or a machine reboot, escapes — covered by the hourly
#     platform keepalive cron.
#   • The keep-warm sweep exists because Turbopack dev warmth is STICKY
#     (compiled routes stay in memory while the process lives): the only
#     cold moments are right after a respawn (warm-server.sh absorbs that
#     BEFORE user traffic can hit it) and the first request after code edits.
#     The sweep's real jobs: fast death detection, post-edit recompile
#     pickup, and observable warmth in supervisor.log.
#
# G6.4 legacy behaviour kept: single-flight pid lockfile; kills scoped to
# /home/z/my-project by cwd (mini-services in other cwd's are NEVER touched);
# TWO consecutive probe failures (20 s) before acting, so a slow compile or a
# transient blip never triggers a restart; durable launch pattern
# `bash -c 'cd <dir> && nohup <cmd> >> log 2>&1 &'`.
# Never run in production.
# PORTABLE (2026-12-29): project root from the script's own location (no
# /home/z hardcode — this repo now also runs on a local Mac / a VPS), and a
# sandbox gate: on non-sandbox hosts this whole keepalive stack (which probes
# the sandbox's :3002 dev tier and the platform boot chain) stands down
# silently — `bun run dev` there routes to dev:local instead. Force with
# SM_PREVIEW_STACK=1, forbid with SM_PREVIEW_STACK=0.
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR" || exit 1

is_sandbox_host() {
  [ "${SM_PREVIEW_STACK:-}" = "1" ] && return 0
  [ "${SM_PREVIEW_STACK:-}" = "0" ] && return 1
  local v
  for v in ZCODE_SESSION_ID ZCODE_EXECPATH ZCODE_PROJECT_DIR ZAI_TASK ZAI_CHAT_KEY; do
    [ -n "${!v:-}" ] && return 0
  done
  return 1
}
if ! is_sandbox_host; then
  echo "[dev-supervisor $(date -u +%FT%TZ)] non-sandbox host — standing down (SM_PREVIEW_STACK=1 to force)" >> supervisor.log
  exit 0
fi

LOCK=/tmp/sm-dev-supervisor.pid
if [ -f "$LOCK" ]; then
  old=$(cat "$LOCK" 2>/dev/null)
  if [ -n "$old" ] && [ "$old" != "$$" ] && kill -0 "$old" 2>/dev/null; then
    echo "[supervisor $(date -u +%FT%TZ)] instance $old already alive — standing down" >> supervisor.log
    exit 0
  fi
fi
echo $$ > "$LOCK"
echo "[supervisor $(date -u +%FT%TZ)] started (pid $$ — health-probe + keep-warm + watchdog-reviver mode)" >> supervisor.log

WARM_INTERVAL_SEC="${WARM_INTERVAL_SEC:-300}" # keep-warm sweep cadence (env-overridable)
WDOG_LOCK=/tmp/sm-dev-watchdog.pid

# Is $1 a live process whose command line mentions $2? (pid-reuse-safe)
pid_is_alive_as() {
  local pid="$1" marker="$2" cmdline
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline=$(tr "\0" " " < "/proc/$pid/cmdline" 2>/dev/null)
  case "$cmdline" in
    *"$marker"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Revive the mutual-monitoring watchdog (it revives THIS script when we die).
revive_watchdog() {
  local wpid=""
  [ -f "$WDOG_LOCK" ] && wpid=$(cat "$WDOG_LOCK" 2>/dev/null)
  if ! pid_is_alive_as "$wpid" "dev-watchdog"; then
    echo "[supervisor $(date -u +%FT%TZ)] watchdog missing/dead — respawning" >> supervisor.log
    bash -c "cd '$PROJECT_DIR' && nohup bash scripts/dev-watchdog.sh >> supervisor.log 2>&1 &"
  fi
}

# Keep-warm sweep: homepage + the bootstrap APIs the homepage fires right
# after hydration. Cheap (~4 GETs); one log line so warmth is observable.
# Failure does NOT trigger a respawn by itself — the 10 s probe loop below is
# the sole respawn authority (sweep failures are logged for diagnosis; a hung
# API with a healthy / shows up here without false-killing the server).
warm_sweep() {
  local h a1 a2 a3 a4
  h=$(curl -s -m 8 -o /dev/null -w "%{http_code}" http://127.0.0.1:3002/ 2>/dev/null)
  a1=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3002/api/sf/app-config" 2>/dev/null)
  a2=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3002/api/market/home" 2>/dev/null)
  a3=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3002/api/auth/me" 2>/dev/null)
  a4=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3002/api/cart" 2>/dev/null)
  echo "[supervisor $(date -u +%FT%TZ)] warm sweep: / -> ${h:-none} app-config -> ${a1:-none} market/home -> ${a2:-none} auth/me -> ${a3:-none} cart -> ${a4:-none}" >> supervisor.log
}

# Kill THIS project's dev pipeline only. Matches are command-line based and
# then cwd-scoped to the project dir; the chat hub / scheduler / any other
# mini-service "bun run dev" processes live in other cwd's and survive.
kill_dev_pipeline() {
  local pid cwd cmdline
  for pid in $(pgrep -f "next dev -H 127.0.0.1 -p 3002" 2>/dev/null; pgrep -f "next-server" 2>/dev/null; pgrep -f "ensure-env.ts" 2>/dev/null); do
    [ -d "/proc/$pid" ] || continue
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
    [ "$cwd" = "$PROJECT_DIR" ] || continue
    kill "$pid" 2>/dev/null
  done
  for pid in $(pgrep -f "bun run dev" 2>/dev/null); do
    [ -d "/proc/$pid" ] || continue
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
    [ "$cwd" = "$PROJECT_DIR" ] || continue
    cmdline=$(tr "\0" " " < "/proc/$pid/cmdline" 2>/dev/null)
    case "$cmdline" in
      *"run dev"*) kill "$pid" 2>/dev/null ;;
    esac
  done
  sleep 3
}

# ----------------------------------------------------------------------------
# DEV-SERVER HOLD (Admin Update Center "Stop Dev Server", 2026-12-08).
# The Update Center API writes <deployment-root>/state/dev-server-hold.json
# with { "active": true, "reason": … } BEFORE killing :3002. While that flag
# is true this supervisor must NOT respawn the dev server (a release build
# needs the ~1 GB of headroom; OOM-killed builds observed at exit 137). The
# hold is released — active:false — when a deployment job's terminal OUTCOME
# is noted (success or failure) or an admin resumes manually; on that
# transition we respawn IMMEDIATELY (no 2-failure wait). If something DID
# start :3002 during a hold (e.g. a platform reboot's `bun run dev`), the
# hold is enforced: the pipeline is killed again.
# ----------------------------------------------------------------------------
DEPLOY_ROOT="${DEPLOYMENT_ROOT:-$PROJECT_DIR/../.nomofee-deployments}"
HOLD_FILE="$DEPLOY_ROOT/state/dev-server-hold.json"

hold_active() {
  [ -f "$HOLD_FILE" ] && grep -Eq '"active"[[:space:]]*:[[:space:]]*true' "$HOLD_FILE"
}

# Narrow kill for hold enforcement: only the long-lived dev-server members
# (never the transient ensure-* chain — killing the `bash -c "… && next dev …"
# wrapper cancels any pending chain steps by itself).
stop_dev_server_processes() {
  local pid cwd
  for pid in $(pgrep -f "next dev -H 127.0.0.1 -p" 2>/dev/null; pgrep -f "bun run dev" 2>/dev/null; pgrep -f "next-server" 2>/dev/null); do
    [ -d "/proc/$pid" ] || continue
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
    [ "$cwd" = "$PROJECT_DIR" ] || continue
    kill "$pid" 2>/dev/null
  done
  sleep 2
}

respawn_dev() {
  bash -c "cd '$PROJECT_DIR' && nohup bun run dev >> supervisor.log 2>&1 &"
  # G6.5 warmup: absorb the cold-compile window HERE, not in the user's
  # preview panel — probe "/" until 200, then warm the bootstrap APIs.
  bash scripts/warm-server.sh >> supervisor.log 2>&1 || true
}

fails=0
was_held=0
if hold_active; then
  was_held=1
  echo "[supervisor $(date -u +%FT%TZ)] dev-server hold ACTIVE at startup — :3002 stays down until the deployment outcome is noted (or manual resume)" >> supervisor.log
fi

# Initial sweep at startup — doubles as the boot health check and takes any
# cold-compile hit BEFORE user traffic can (see warm-server.sh rationale).
# Skipped while a hold is active (the dev server is deliberately down).
if [ "$was_held" -eq 0 ]; then
  warm_sweep
fi
last_warm=$(date +%s)

while true; do
  revive_watchdog

  # ---- dev-server hold gate ------------------------------------------
  if hold_active; then
    if [ "$was_held" -eq 0 ]; then
      echo "[supervisor $(date -u +%FT%TZ)] dev-server hold ACTIVE — suppressing :3002 until the deployment outcome is noted" >> supervisor.log
      was_held=1
    fi
    fails=0
    # Enforce: if anything started :3002 during the hold, stop it again.
    hcode=$(curl -s -m 8 -o /dev/null -w "%{http_code}" http://127.0.0.1:3002/ 2>/dev/null)
    if [ -n "$hcode" ] && [ "$hcode" != "000" ]; then
      echo "[supervisor $(date -u +%FT%TZ)] dev server answering (:${hcode}) during an active hold — enforcing the stop" >> supervisor.log
      stop_dev_server_processes
    fi
    sleep 10
    continue
  fi

  # Hold just RELEASED (deployment outcome noted / manual resume): bring
  # the dev server back IMMEDIATELY — no 2-failure wait — unless something
  # already did.
  if [ "$was_held" -eq 1 ]; then
    was_held=0
    rcode=$(curl -s -m 8 -o /dev/null -w "%{http_code}" http://127.0.0.1:3002/ 2>/dev/null)
    if [ "$rcode" = "200" ]; then
      echo "[supervisor $(date -u +%FT%TZ)] dev-server hold released — :3002 already answering" >> supervisor.log
    else
      echo "[supervisor $(date -u +%FT%TZ)] dev-server hold released — respawning dev server now" >> supervisor.log
      stop_dev_server_processes
      respawn_dev
      echo "[supervisor $(date -u +%FT%TZ)] post-hold respawn warmup complete" >> supervisor.log
      fails=0
      last_warm=$(date +%s)
      sleep 10
      continue
    fi
  fi
  # ---------------------------------------------------------------------

  now=$(date +%s)
  if [ $((now - last_warm)) -ge "$WARM_INTERVAL_SEC" ]; then
    warm_sweep
    last_warm=$now
  fi

  code=$(curl -s -m 8 -o /dev/null -w "%{http_code}" http://127.0.0.1:3002/ 2>/dev/null)
  if [ "$code" = "200" ]; then
    fails=0
  else
    fails=$((fails + 1))
    echo "[supervisor $(date -u +%FT%TZ)] health probe -> '${code:-none}' (failure $fails/2)" >> supervisor.log
    if [ "$fails" -ge 2 ]; then
      echo "[supervisor $(date -u +%FT%TZ)] dev server dead/hung — killing pipeline + respawning" >> supervisor.log
      kill_dev_pipeline
      respawn_dev
      echo "[supervisor $(date -u +%FT%TZ)] respawn warmup complete" >> supervisor.log
      fails=0
      last_warm=$(date +%s)
    fi
  fi
  sleep 10
done
