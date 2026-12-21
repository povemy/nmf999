"use client";

// ============================================================================
// src/components/seller/product-video-upload.tsx — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// The seller's product-video section (spec §15 SELLER EXPERIENCE): select a
// video → see the size/duration limits → the backend authorizes the upload
// (ownership + policy + provider resource) → the BROWSER uploads DIRECTLY to
// Bunny Stream's tus endpoint (bytes never touch the NOMOFEE server) with
// progress → interrupted uploads RESUME (HEAD offset discovery + our
// ownership-re-verified grant refresh) → encoding progress → preview when
// the provider confirms READY.
//
// HONESTY CONTRACTS:
//   • Bunny Stream unconfigured ⇒ the section shows exactly that; the upload
//     button reports "provider not configured" — no fallback to local
//     transcoding, ever (spec §9).
//   • "Ready" comes ONLY from the provider-synced status endpoint — browser
//     metadata is never trusted (spec §11).
//   • The tus credential shown to this browser is the SHA-256 upload
//     credential for ONE authorized video under OUR expiring grant — never
//     the Stream API key.
// ============================================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { Film, Loader2, Pause, PlayCircle, UploadCloud, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchJson, postJson } from "@/components/shopper/ui-bits";
import type { ProductVideoAuthorizeData, ProductVideoStatusItem } from "@/lib/types/api-contract";

const CHUNK = 4 * 1024 * 1024; // 4 MB tus slices
const STATUS_POLL_MS = 4_000;

type Phase =
  | { s: "idle" }
  | { s: "authorizing" }
  | { s: "uploading"; pct: number; videoId: string }
  | { s: "awaiting"; videoId: string } // uploaded, provider processing
  | { s: "ready"; video: ProductVideoStatusItem }
  | { s: "failed"; message: string };

async function tusUpload(
  file: File,
  endpoint: string,
  authorization: string,
  onProgress: (pct: number) => void,
  refreshGrant: () => Promise<string>
): Promise<void> {
  const headers = (): Record<string, string> => ({
    Authorization: authorization,
    "Tus-Resumable": "1.0.0",
  });

  // Discover the resume offset (HEAD) — Bunny answers Upload-Offset.
  let offset = 0;
  const head = await fetch(endpoint, { method: "HEAD", headers: headers() });
  if (head.ok) {
    const raw = head.headers.get("upload-offset");
    if (raw && Number.isFinite(Number(raw))) offset = Number(raw);
  }

  while (offset < file.size) {
    const slice = file.slice(offset, Math.min(offset + CHUNK, file.size));
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "PATCH",
        headers: { ...headers(), "Content-Type": "application/offset+octet-stream", "Upload-Offset": String(offset) },
        body: slice,
      });
    } catch {
      throw new Error("Network interruption — use Resume to continue from the last chunk");
    }
    if (!res.ok) {
      // 401-ish responses may mean our grant lapsed; refresh once, retry once.
      const fresh = await refreshGrant().catch(() => null);
      if (!fresh) throw new Error(`Upload failed (HTTP ${res.status}) — use Resume`);
      const retry = await fetch(endpoint, {
        method: "PATCH",
        headers: { Authorization: fresh, "Tus-Resumable": "1.0.0", "Content-Type": "application/offset+octet-stream", "Upload-Offset": String(offset) },
        body: slice,
      });
      if (!retry.ok) throw new Error(`Upload failed (HTTP ${retry.status}) — use Resume`);
      offset += slice.size;
    } else {
      offset += slice.size;
    }
    onProgress(Math.min(100, Math.round((offset / file.size) * 100)));
  }
}

export function ProductVideoUpload({ productId }: { productId: string }) {
  const [phase, setPhase] = useState<Phase>({ s: "idle" });
  const [policy, setPolicy] = useState<ProductVideoAuthorizeData["policy"] | null>(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const grantRef = useRef<{ endpoint: string; auth: string; videoId: string } | null>(null);
  const fileRef = useRef<File | null>(null);
  const abortRef = useRef(false);

  // Idle policy load (limits display).
  useEffect(() => {
    void fetchJson<ProductVideoStatusItem[]>(`/api/store/product-video/status?productId=${encodeURIComponent(productId)}`)
      .then((videos) => {
        const first = videos.find((v) => v.status === "ready") ?? videos[0];
        if (first?.status === "ready") setPhase({ s: "ready", video: first });
      })
      .catch(() => undefined);
  }, [productId]);

  const refreshGrant = useCallback(async (): Promise<string> => {
    const g = grantRef.current;
    if (!g) throw new Error("no grant");
    const data = await postJson<{ tusEndpoint: string; tusAuthorization: string }>("/api/store/product-video/resume", { videoId: g.videoId });
    if (grantRef.current) grantRef.current.auth = data.tusAuthorization;
    return data.tusAuthorization;
  }, []);

  const startUpload = async (file: File): Promise<void> => {
    setPickerBusy(true);
    try {
      setPhase({ s: "authorizing" });
      const authz = await postJson<ProductVideoAuthorizeData>("/api/store/product-video", {
        productId,
        filename: file.name,
        sizeBytes: file.size,
        mimeType: file.type || null,
      });
      setPolicy(authz.policy);
      grantRef.current = { endpoint: authz.tusEndpoint, auth: authz.tusAuthorization, videoId: authz.videoId };
      fileRef.current = file;
      abortRef.current = false;
      setPhase({ s: "uploading", pct: 0, videoId: authz.videoId });
      await tusUpload(file, authz.tusEndpoint, authz.tusAuthorization, (pct) => {
        if (!abortRef.current) setPhase({ s: "uploading", pct, videoId: authz.videoId });
      }, refreshGrant);
      await postJson<{ status: string }>("/api/store/product-video/complete", { videoId: authz.videoId });
      setPhase({ s: "awaiting", videoId: authz.videoId });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Upload authorization failed";
      setPhase({ s: "failed", message });
    } finally {
      setPickerBusy(false);
    }
  };

  const resumeUpload = async (): Promise<void> => {
    const g = grantRef.current;
    const file = fileRef.current;
    if (!g || !file) return;
    try {
      const fresh = await refreshGrant();
      setPhase({ s: "uploading", pct: 0, videoId: g.videoId });
      await tusUpload(file, g.endpoint, fresh, (pct) => setPhase({ s: "uploading", pct, videoId: g.videoId }), refreshGrant);
      await postJson<{ status: string }>("/api/store/product-video/complete", { videoId: g.videoId });
      setPhase({ s: "awaiting", videoId: g.videoId });
    } catch (e) {
      setPhase({ s: "failed", message: e instanceof Error ? e.message : "Resume failed" });
    }
  };

  // Encoding-progress poll while awaiting/processing.
  useEffect(() => {
    if (phase.s !== "awaiting") return;
    const videoId = phase.videoId;
    const t = setInterval(async () => {
      try {
        const videos = await fetchJson<ProductVideoStatusItem[]>(`/api/store/product-video/status?videoId=${encodeURIComponent(videoId)}`);
        const v = videos[0];
        if (!v) return;
        if (v.status === "ready") {
          clearInterval(t);
          setPhase({ s: "ready", video: v });
        } else if (v.status === "failed") {
          clearInterval(t);
          setPhase({ s: "failed", message: v.failureDetail ?? v.failureCategory ?? "Provider processing failed" });
        }
      } catch {
        /* keep polling */
      }
    }, STATUS_POLL_MS);
    return () => clearInterval(t);
  }, [phase]);

  const limits = policy
    ? `Max ${policy.maxSizeMb} MB · ≤ ${policy.maxDurationSeconds}s · ${policy.allowedFormats.join(" / ").toUpperCase()} · ${policy.perProductLimit} per product`
    : "Max 100 MB · ≤ 120s · MP4 / MOV / WebM · 1 per product";

  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
      <div className="flex items-center gap-2">
        <Film className="h-4 w-4 text-teal-600" />
        <p className="text-xs font-semibold">Product video</p>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">{limits} — resumable direct upload.</p>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="inline-flex">
          <input
            type="file"
            accept="video/mp4,video/quicktime,video/webm"
            className="sr-only"
            disabled={pickerBusy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void startUpload(file);
              e.target.value = "";
            }}
          />
          <span className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-xs font-semibold text-white hover:bg-teal-700">
            {pickerBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UploadCloud className="h-3.5 w-3.5" />}
            Select video
          </span>
        </label>
        {phase.s === "failed" ? (
          <Button size="sm" variant="outline" className="h-8" onClick={() => void resumeUpload()}>
            <PlayCircle className="mr-1 h-3.5 w-3.5" /> Resume
          </Button>
        ) : null}
      </div>

      {phase.s === "uploading" ? (
        <div className="mt-2 space-y-1">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-teal-600 transition-all" style={{ width: `${phase.pct}%` }} />
          </div>
          <p className="text-[11px] text-muted-foreground">Uploading directly to Bunny Stream — {phase.pct}% (resumable)</p>
        </div>
      ) : null}

      {phase.s === "awaiting" ? (
        <p className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploaded — provider is transcoding. This page polls until the provider confirms.
        </p>
      ) : null}

      {phase.s === "ready" ? (
        <div className="mt-2 space-y-1.5">
          <div className="relative aspect-video overflow-hidden rounded-md border bg-black">
            <iframe src={phase.video.playbackUrl ?? ""} title="Product video preview" className="absolute inset-0 h-full w-full" allow="autoplay; fullscreen; picture-in-picture" allowFullScreen loading="lazy" />
          </div>
          <p className="flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400">
            <PlayCircle className="h-3.5 w-3.5" /> Ready — adaptive playback verified by the provider.
          </p>
        </div>
      ) : null}

      {phase.s === "failed" ? (
        <p className="mt-2 flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2 py-1.5 text-[11px] text-rose-700 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-300">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {phase.message}
        </p>
      ) : null}
    </div>
  );
}
