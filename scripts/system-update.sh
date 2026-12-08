#!/bin/bash
# system-update.sh — DETACHED deployment runner entry (Admin Update Center).
# ----------------------------------------------------------------------------
# Spawned by POST /api/admin/updates/install (src/lib/update-center/deploy.ts)
# with {detached: true} — this wrapper execs a NEW SESSION (setsid) so the
# deployment SURVIVES the main Next.js application restarting (task §4-C:
# the runner must never be a child of the web process).
#
# Usage:   bash scripts/system-update.sh <jobId>
# Output:  appended to <deployment-root>/logs/<jobId>.log (0600)
#
# The wrapper does NOTHING except detach + log + exec the orchestrator:
#   bun scripts/update-deploy-runner.ts <jobId>
# All deployment logic (stages, backup, activation, health verification,
# automatic rollback) lives in the TypeScript orchestrator — no shell
# logic to inject here. The job id is validated AGAIN inside the runner
# (^[a-z0-9-]+$ pattern) and never interpolated into a shell command.
# ----------------------------------------------------------------------------
set -u
JOB_ID="${1:-}"
if [ -z "$JOB_ID" ]; then
  echo "[system-update.sh] FATAL: no job id argument" >&2
  exit 1
fi
if ! printf '%s' "$JOB_ID" | grep -Eq '^job-[a-z0-9-]+$'; then
  echo "[system-update.sh] FATAL: malformed job id" >&2
  exit 1
fi

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export NMF_PROJECT_ROOT="$PROJECT_ROOT"

# Deployment root resolution mirrors src/lib/update-center/config.ts defaults.
# readlink -f NORMALIZES (".." segments panic Turbopack's distDirRoot check —
# see the note in config.ts); -m needs no existing target.
DEPLOYMENT_ROOT="${DEPLOYMENT_ROOT:-$(readlink -m "$PROJECT_ROOT/../.nomofee-deployments")}"
LOG_DIR="$DEPLOYMENT_ROOT/logs"
mkdir -p "$LOG_DIR" 2>/dev/null || true
chmod 700 "$DEPLOYMENT_ROOT" "$LOG_DIR" 2>/dev/null || true
LOG_FILE="$LOG_DIR/$JOB_ID.log"

# New session (survives the spawning process), own process group, log append.
exec setsid bash -c "
  cd '$PROJECT_ROOT' &&
  exec bun scripts/update-deploy-runner.ts '$JOB_ID'
" >> "$LOG_FILE" 2>&1
