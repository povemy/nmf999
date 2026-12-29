#!/bin/bash
# preview-supervisor.sh — PHASE 6.4 (master preview-stability task).
# ----------------------------------------------------------------------------
# DEV-SANDBOX ONLY keepalive for the PRODUCTION PREVIEW server on
# 127.0.0.1:3000 (what the platform gateway routes the IDE preview to).
#
# Behaviour (mirrors the proven dev-supervisor.sh pattern):
#   • Single-flight: pidfile /tmp/sm-preview-supervisor.pid with pid-reuse-safe
#     liveness check (a second invocation stands down if one is alive).
#   • Health probe every 10 s: GET http://127.0.0.1:3000/api/sf/app-config with
#     a 5 s timeout. TWO consecutive failures (20 s) before acting — a cold
#     compile moment or transient blip never triggers a respawn.
#   • Respawn: kill any wedged-but-listening server on :3000 (post-incident
#     fix — see kill_wedged_preview_server below), then `bun run
#     scripts/start-preview.ts` (port-checked, single-flight, and — since the
#     2026-11-19 incident — rebuilds a gutted standalone build before
#     spawning). Restarting reuses .next-preview unless it was stripped by a
#     platform reboot, in which case it rebuilds (~1 min).
#   • Rapid-fail backoff: if the freshly respawned server dies again within
#     120 s, count a rapid-fail cycle. After 3 rapid-fails, log FATAL (loud,
#     visible in preview.log — never an infinite silent respawn loop) and
#     fall back to one respawn attempt per 10 minutes while still probing.
#   • `stop` subcommand: kills the supervisor + the preview server (by
#     pidfile, pid-reuse-safe) — used by `bun run preview:stop`.
#
# Never run in production. Never touches the dev server (:3002), the chat hub
# (:3003), the scheduler (:3005) or any mini-service process.
# Portable project root: no GNU readlink -f (macOS lacks it) — cd+pwd instead.
cd "$(cd "$(dirname "$0")/.." && pwd)" || exit 1

LOCK=/tmp/sm-preview-supervisor.pid
SRV_PID=/tmp/sm-preview.pid
PREVIEW_PORT="${SM_PREVIEW_PORT:-3000}"
PROBE_URL="http://127.0.0.1:${PREVIEW_PORT}/api/sf/app-config"
LOG=preview.log

pid_is_alive_as() {
  # $1 pid, $2 marker string that must appear in the process command line.
  # Linux: /proc/<pid>/cmdline; macOS/other: `ps -p <pid> -o command=`.
  local pid="$1" marker="$2" cmdline
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline=$(tr "\0" " " < "/proc/$pid/cmdline" 2>/dev/null)
  if [ -z "$cmdline" ]; then
    cmdline=$(ps -p "$pid" -o command= 2>/dev/null)
  fi
  case "$cmdline" in
    *"$marker"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Pid of the process LISTENING on $1 (a port). Linux: ss; macOS: lsof.
port_owner_pid() {
  local port="$1" pid
  pid=$(ss -ltnp 2>/dev/null | grep ":$port " | sed -n 's/.*pid=\([0-9]*\),.*/\1/p' | head -1)
  if [ -z "$pid" ] && command -v lsof >/dev/null 2>&1; then
    pid=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1)
  fi
  printf '%s' "$pid"
}

# True when the target process' ENVIRONMENT carries name=value (Linux reads
# /proc/<pid>/environ; macOS: `ps eww` appends the environment to the command
# line for same-user processes — values are split on spaces, exact KEY match).
port_pid_has_env() {
  local pid="$1" name="$2" value="$3"
  [ -n "$pid" ] || return 1
  tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -q "^${name}=${value}$" && return 0
  ps eww -p "$pid" -o command= 2>/dev/null | tr ' ' '\n' | grep -q "^${name}=${value}$" && return 0
  return 1
}

log() { echo "[preview-supervisor $(date -u +%FT%TZ)] $*" >> "$LOG"; }

# Kill a wedged-but-listening preview server so start-preview can replace
# (and, since the 2026-11-19 incident, REBUILD) it. Post-incident fix for the
# no-op respawn loop: the old flow refused to double-start while the port
# answered, so a server that was alive-but-500ing-every-DB-route never got
# replaced (probe fails → respawn → "port already answering" → repeat
# forever). Identity is verified TWICE before killing: the pid must be alive
# as a next-server AND its environment must carry PORT=3000 (the dev tier is
# also titled "next-server" but runs on :3002 — pid reuse can never trick us
# into killing it).
kill_wedged_preview_server() {
  local pid=""
  if [ -f "$SRV_PID" ]; then
    pid=$(cat "$SRV_PID" 2>/dev/null)
    pid_is_alive_as "$pid" "next-server" || pid=""
  fi
  if [ -z "$pid" ]; then
    # pidfile stale/absent — find whoever owns the preview listener.
    pid=$(port_owner_pid "$PREVIEW_PORT")
  fi
  [ -n "$pid" ] || return 1
  port_pid_has_env "$pid" PORT "$PREVIEW_PORT" || return 1
  kill "$pid" 2>/dev/null
  log "killed wedged preview server (pid $pid) so the respawn can replace it"
  for _ in 1 2 3 4 5; do
    ss -ltn 2>/dev/null | grep -q ":$PREVIEW_PORT " || return 0
    sleep 1
  done
  kill -9 "$pid" 2>/dev/null
  sleep 1
  ss -ltn 2>/dev/null | grep -q ":$PREVIEW_PORT " && log "WARN: :$PREVIEW_PORT still held after SIGKILL (pid $pid) — respawn may skip"
  return 0
}

if [ "$1" = "stop" ]; then
  if [ -f "$LOCK" ]; then
    old=$(cat "$LOCK" 2>/dev/null)
    if pid_is_alive_as "$old" "preview-supervisor"; then
      kill "$old" 2>/dev/null
      log "supervisor stopped (pid $old)"
    fi
    rm -f "$LOCK"
  fi
  if [ -f "$SRV_PID" ]; then
    old=$(cat "$SRV_PID" 2>/dev/null)
    if pid_is_alive_as "$old" "next-server"; then
      kill "$old" 2>/dev/null
      log "preview server stopped (pid $old)"
    fi
    rm -f "$SRV_PID"
  fi
  echo "preview stack stopped (best-effort; verify with: ss -tlnp | grep :3000)"
  exit 0
fi

if [ "$1" = "status" ]; then
  sup="dead"
  srv="dead"
  [ -f "$LOCK" ] && pid_is_alive_as "$(cat "$LOCK" 2>/dev/null)" "preview-supervisor" && sup="alive (pid $(cat "$LOCK"))"
  [ -f "$SRV_PID" ] && pid_is_alive_as "$(cat "$SRV_PID" 2>/dev/null)" "next-server" && srv="alive (pid $(cat "$SRV_PID"))"
  probe="not answering"
  curl -sf --connect-timeout 3 --max-time 5 "$PROBE_URL" > /dev/null 2>&1 && probe="answering 200"
  echo "supervisor: $sup | preview server: $srv | probe http://127.0.0.1:3000: $probe"
  exit 0
fi

# --- single-flight gate -------------------------------------------------------
if [ -f "$LOCK" ]; then
  old=$(cat "$LOCK" 2>/dev/null)
  if pid_is_alive_as "$old" "preview-supervisor"; then
    log "instance $old already alive — standing down"
    exit 0
  fi
fi
echo $$ > "$LOCK"
log "started (pid $$ — 10s probe, 2-failure respawn, rapid-fail backoff mode)"

fail_streak=0
rapid_fails=0
last_respawn_at=0

while true; do
  if curl -sf --connect-timeout 3 --max-time 5 "$PROBE_URL" > /dev/null 2>&1; then
    fail_streak=0
    sleep 10
    continue
  fi
  fail_streak=$((fail_streak + 1))
  if [ "$fail_streak" -lt 2 ]; then
    sleep 10
    continue
  fi

  now=$(date +%s)
  since_respawn=$((now - last_respawn_at))

  # Rapid-fail circuit: 3 quick deaths → FATAL + 10-minute cooldown pacing.
  if [ "$rapid_fails" -ge 3 ] && [ "$since_respawn" -lt 600 ]; then
    log "FATAL state: preview server died ${rapid_fails}x rapidly — build or env is broken; pacing respawns to 1/10min (see preview.log crash traces; fix = bun run build:preview + preview:stop/start)"
    sleep 60
    fail_streak=0
    continue
  fi

  log "probe failed twice — respawning production preview server"
  kill_wedged_preview_server || true
  bun run scripts/start-preview.ts >> "$LOG" 2>&1
  if [ $? -ne 0 ]; then
    log "respawn reported startup failure (missing build or instant crash)"
  fi
  last_respawn_at=$now
  if [ "$since_respawn" -lt 120 ]; then
    rapid_fails=$((rapid_fails + 1))
  else
    rapid_fails=0 # a death after 2+ quiet minutes is a fresh incident, not a loop
  fi
  fail_streak=0
  sleep 10
done
