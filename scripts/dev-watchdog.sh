#!/bin/bash
# dev-watchdog.sh — DEV-SANDBOX ONLY supervisor-of-the-supervisor (G6.6).
# ----------------------------------------------------------------------------
# Keeps scripts/dev-supervisor.sh alive: checks its pidfile every 30 s and
# respawns the supervisor whenever it is missing or dead (pid-reuse-safe: the
# pid's command line must still mention dev-supervisor).
#
# MUTUAL MONITORING PAIR — the supervisor reciprocally revives THIS watchdog
# every cycle (10 s). Consequence: killing either process ALONE is
# self-healing within one cycle (<= 30 s). Only a simultaneous kill of both,
# or a machine reboot, escapes — and that is covered by the hourly platform
# keepalive cron (outer belt) that respawns this watchdog.
#
# Division of labour (single responsibility, no races):
#   THIS script    — only watches the watcher (the supervisor's liveness).
#   dev-supervisor — all server health probing, dev-server respawn + warmup,
#                    keep-warm sweeps, and reviving this watchdog.
#
# Single-flight via pid lockfile (same proven pattern as the supervisor).
# Launch pattern: `bash -c 'cd <project> && nohup bash
# scripts/dev-watchdog.sh >> supervisor.log 2>&1 &'`. Never run in production.
#
# PORTABLE (2026-12-29): project root from the script's own location, and a
# sandbox gate — on non-sandbox hosts (local Mac / VPS) this sandbox-only
# watchdog stands down silently. SM_PREVIEW_STACK=1 forces, =0 forbids.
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
  echo "[watchdog $(date -u +%FT%TZ)] non-sandbox host — standing down" >> supervisor.log
  exit 0
fi

LOCK=/tmp/sm-dev-watchdog.pid
if [ -f "$LOCK" ]; then
  old=$(cat "$LOCK" 2>/dev/null)
  if [ -n "$old" ] && [ "$old" != "$$" ] && kill -0 "$old" 2>/dev/null; then
    echo "[watchdog $(date -u +%FT%TZ)] instance $old already alive — standing down" >> supervisor.log
    exit 0
  fi
fi
echo $$ > "$LOCK"
echo "[watchdog $(date -u +%FT%TZ)] started (pid $$ — supervisor monitor)" >> supervisor.log

SUP=/tmp/sm-dev-supervisor.pid

# Is $1 a live process whose command line mentions $2? (pid-reuse-safe liveness)
pid_is_alive_as() {
  local pid="$1" marker="$2" cmdline
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline=$(tr "\0" " " < "/proc/$pid/cmdline" 2>/dev/null)
  if [ -z "$cmdline" ]; then
    # No /proc (macOS) — ask ps for the command line.
    cmdline=$(ps -p "$pid" -o command= 2>/dev/null)
  fi
  case "$cmdline" in
    *"$marker"*) return 0 ;;
    *) return 1 ;;
  esac
}

while true; do
  sp=""
  [ -f "$SUP" ] && sp=$(cat "$SUP" 2>/dev/null)
  if ! pid_is_alive_as "$sp" "dev-supervisor"; then
    echo "[watchdog $(date -u +%FT%TZ)] supervisor missing/dead — respawning" >> supervisor.log
    bash -c "cd '$PROJECT_DIR' && nohup bash scripts/dev-supervisor.sh >> supervisor.log 2>&1 &"
    sleep 15 # let the fresh supervisor take its lock before re-checking
  fi
  sleep 30
done
