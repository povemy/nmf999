// ============================================================================
// mini-services/image-worker — PHASE 2C DEDICATED IMAGE-WORKER (2026-12-22).
// ----------------------------------------------------------------------------
// The ONLY process that executes image-processing jobs (spec §6): a durable,
// database-backed queue (MediaProcessingJob) worked by this independent
// always-on service — NEVER the Next.js request path, NEVER the 30-second
// scheduler callback. If this worker is down, uploads continue normally and
// jobs wait queued — nothing is lost or falsely marked processed (uploads
// record processingStatus "pending" exactly so the job can resume later).
//
// PROCESS CONTRACT (spec §6/§18):
//   • Concurrency 1 by default (settings media.image_processing.concurrency;
//     raising requires measured benchmark evidence on the production VPS).
//   • Lease-based claims: a crashed worker's lease expires and the job is
//     reclaimable (lease recovery). Heartbeats extend the lease while an
//     image is being processed.
//   • Retry with cap: attempts ≥ maxAttempts (3) ⇒ "dead" (dead-letter) —
//     a terminal failure is a LOUD ActivityLog system event, never silence.
//   • The pipeline itself is bounded: pixel ceilings, sharp concurrency 1,
//     no disk cache (zero temp files) — see image-processor.ts.
//
// HEALTH/STATUS RAIL: GET / on the fixed port 3006 returns the honest worker
// status (workerId, heartbeat age, queue depth, in-flight job, cumulative
// counters). The admin Image Processing tab reads the same facts through the
// app's processing status endpoint (queue stats from the DB) — this rail is
// the direct operational view for ops.
//
// IMPORT LATTICE: this service imports the SHARED application pipeline by
// relative path (src/lib/media/processing/worker-runtime). Bun resolves
// node_modules up the tree from the importer (sharp, @prisma/client come
// from the project root), and the entry tsconfig maps the "@/" alias onto
// ../../src — worker and app share ONE implementation (never a copy).
// ENV: --env-file=../../.env in the dev script (bun only auto-loads ./.env
// from the service cwd).
// ============================================================================

// ENV LATTICE: the shared storage seam resolves the local uploads root from
// process.cwd() (the app's project root). THIS process's cwd is the service
// directory — so UPLOADS_DIR is pinned (only when unset — a deployment that
// deliberately sets an absolute UPLOADS_DIR keeps it) from import.meta BEFORE
// the shared modules are evaluated, and the pipeline is imported dynamically
// AFTER the pin. Bun loads ../../.env via the dev script's --env-file flag.
process.env.UPLOADS_DIR ??= new URL("../../public/uploads", import.meta.url).pathname;

const { runNextJob } = await import("../../src/lib/media/processing/worker-runtime");
const { processingQueueStats, loadProcessingConfig } = await import("../../src/lib/media/processing/image-jobs");

// Ambient typing for the Bun global the runtime actually provides (the
// service runs under `bun`, never under node). Declared manually so this
// service's typecheck stays decoupled from bun-types' bundled undici clash
// with next/server types in the shared src chain.
declare const Bun: {
  serve(config: { port: number; hostname?: string; fetch(request: Request): Response | Promise<Response> }): {
    stop(force?: boolean): void;
  };
};

// PORTABLE (2026-12-29): port env-overridable (default unchanged) so hosts
// with a collision can move the rail without editing the service.
const PORT = Number(process.env.IMAGE_WORKER_PORT ?? 3006);
const POLL_MS = 2_000;
const HEARTBEAT_MS = 15_000;

const workerId = `imgw-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const counters = { claimed: 0, processed: 0, failed: 0, skipped: 0, errors: 0 };
const state = { startedAt: Date.now(), lastTickAt: null as number | null, inFlightJob: null as string | null, lastError: null as string | null };

async function tick(): Promise<void> {
  state.lastTickAt = Date.now();
  const cfg = await loadProcessingConfig();
  if (!cfg.enabled) return; // master switch off — poll, do nothing
  const concurrency = Math.max(1, Math.min(4, cfg.concurrency));
  for (let i = 0; i < concurrency; i++) {
    const outcome = await runNextJob(workerId, HEARTBEAT_MS);
    if (outcome.kind === "idle") break;
    counters.claimed += 1;
    if (outcome.kind === "done") counters.processed += 1;
    if (outcome.kind === "failed") counters.failed += 1;
    if (outcome.kind === "skipped") counters.skipped += 1;
    if (outcome.kind === "error") {
      counters.errors += 1;
      state.lastError = outcome.message.slice(0, 200);
    }
  }
}

const server = Bun.serve({
  port: PORT,
  // LOOPBACK-ONLY (2026-12-29): the health rail is for the co-located app
  // and ops — never the network (the other mini-services already bind this
  // way). Previously bound to all interfaces.
  hostname: "127.0.0.1",
  fetch(req): Response | Promise<Response> {
    if (req.method !== "GET" || new URL(req.url).pathname !== "/") {
      return new Response("not found", { status: 404 });
    }
    // The health rail NEVER exposes secrets, job payloads or storage keys —
    // counters, the worker id, heartbeat ages and the queue depth only.
    const body = {
      ok: true,
      worker: {
        id: workerId,
        uptimeMs: Date.now() - state.startedAt,
        lastTickAgeMs: state.lastTickAt ? Date.now() - state.lastTickAt : null,
        pollMs: POLL_MS,
        heartbeatMs: HEARTBEAT_MS,
        counters,
        lastError: state.lastError,
      },
      queue: undefined as Awaited<ReturnType<typeof processingQueueStats>> | undefined,
    };
    return processingQueueStats()
      .then((q) => {
        body.queue = q;
        return Response.json(body);
      })
      .catch((e: unknown) => {
        body.queue = undefined;
        body.worker.lastError = e instanceof Error ? e.message.slice(0, 200) : "queue stats failed";
        return Response.json(body);
      });
  },
});
console.log(`[image-worker] health rail on :${PORT} (worker ${workerId}) — polling every ${POLL_MS}ms`);

let stopping = false;
const loop = async (): Promise<void> => {
  while (!stopping) {
    try {
      await tick();
    } catch (e) {
      state.lastError = e instanceof Error ? e.message.slice(0, 200) : "tick crashed";
      console.error(`[image-worker] tick failed: ${state.lastError}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
};
void loop();

const shutdown = (): void => {
  stopping = true;
  setTimeout(() => {
    void server.stop(true);
    process.exit(0);
  }, 300);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
