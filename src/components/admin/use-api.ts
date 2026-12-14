"use client";
// Data fetching helpers for the admin command centre.
// Requests carry the session via cookie AND Authorization Bearer header
// (localStorage bridge) so auth works even where cookies are unavailable.
import { useCallback, useEffect, useRef, useState } from "react";
import { authHeaders } from "@/lib/session-client";
import { apiUrl } from "@/lib/config/runtime-config";
import { signalSessionExpired } from "@/lib/session-events";
import type { ApiPageMeta } from "@/lib/types/api-contract";

/** Pagination metadata — now aliased to the centralized contract type
 *  (src/lib/types/api-contract.ts) so UI and API share one source of truth. */
export type ApiMeta = ApiPageMeta;

type EnvelopeBody = { data?: unknown; meta?: ApiMeta; error?: { code?: string; message?: string; details?: unknown } };

async function parseBody(res: Response): Promise<EnvelopeBody> {
  try {
    return (await res.json()) as EnvelopeBody;
  } catch {
    return {};
  }
}

/** Audit SLOW-014 / ERR: thrown API failures used to be flattened to a bare
 *  `new Error(message)`, discarding the envelope's `code` and `details` — so a
 *  KNOWN lock state (403 MFA_ENROLLMENT_REQUIRED, enforced centrally by
 *  requireAdmin → mfaEnrollmentGate on every gated /api/admin/* route) was
 *  indistinguishable from any generic load failure downstream. ApiError is a
 *  plain Error subclass — every existing `e instanceof Error ? e.message : …`
 *  consumer, toast description and String(e) rendering keeps working exactly
 *  as before — but it additionally carries the envelope metadata so callers
 *  can branch on it, e.g.
 *  `e instanceof ApiError && e.code === "MFA_ENROLLMENT_REQUIRED"`. */
export class ApiError extends Error {
  /** Envelope error code (e.g. "MFA_ENROLLMENT_REQUIRED", "UNAUTHORIZED"). */
  readonly code?: string;
  /** Envelope error `details` (route-specific shape — intentionally `unknown`). */
  readonly details?: unknown;
  constructor(message: string, code?: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = details;
  }
}

/** Build the error thrown for a non-OK envelope. Message semantics are
 *  unchanged (envelope message, else "Request failed (status)"); only the
 *  code/details metadata is now preserved instead of being dropped
 *  (SLOW-014). */
function bodyError(body: EnvelopeBody, status: number): ApiError {
  return new ApiError(body.error?.message || `Request failed (${status})`, body.error?.code, body.error?.details);
}

/** A 401 means the admin session is gone/invalid — surface it so app-root can
 *  re-check identity and the login gate takes over immediately (instead of
 *  leaving a zombie command centre behind). Throttled in the emitter. */
function noteUnauthorized(status: number): void {
  if (status === 401) signalSessionExpired();
}

/** GET with the standard envelope; throws ApiError (Error subclass — same
 *  message as before, plus the envelope's code/details) on failure. */
export async function apiGet<T>(url: string): Promise<{ data: T; meta?: ApiMeta }> {
  const res = await fetch(apiUrl(url), { cache: "no-store", headers: authHeaders() });
  const body = await parseBody(res);
  if (!res.ok) {
    noteUnauthorized(res.status);
    throw bodyError(body, res.status);
  }
  return { data: (body.data ?? null) as T, meta: body.meta };
}

/** POST / PATCH / PUT / DELETE with JSON body; resolves with envelope data.
 *  `extraHeaders` carries per-request headers — e.g. the Idempotency-Key the
 *  wallet-adjust route dedups on (2026-12-14: the API guard existed since the
 *  X-4 fix but the UI never sent it — replay protection is only real when the
 *  client provides the key). */
export async function apiSend<T = unknown>(
  url: string,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method,
    cache: "no-store",
    headers: {
      ...authHeaders(),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(extraHeaders ?? {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const parsed = await parseBody(res);
  if (!res.ok) {
    noteUnauthorized(res.status);
    throw bodyError(parsed, res.status);
  }
  return (parsed.data ?? null) as T;
}

/**
 * useApi — fetch a JSON endpoint with cache:"no-store".
 * Returns { data, meta, error, errorCode, loading, refetch }. `refetch` is silent (keeps current data).
 * When `url` changes, previous data is cleared and a skeleton-friendly loading pass runs.
 *
 * `error` deliberately stays a plain string (the thrown error's message) so
 * every existing render site — `{error}`, `String(error)`, ErrorState's
 * `message` prop — keeps working byte-identically (mfa-card.tsx renders the
 * hook's error directly as a React child, so it must remain a string).
 * `errorCode` is the additive, lossless companion added for SLOW-014: the
 * envelope's error code (e.g. "MFA_ENROLLMENT_REQUIRED") while a request is
 * failing, so callers can tell a known lock state from a generic failure
 * without holding on to the thrown ApiError object.
 */
export function useApi<T>(url: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [meta, setMeta] = useState<ApiMeta | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(url));
  const seq = useRef(0);
  const lastUrl = useRef<string | null>(null);

  const refetch = useCallback(async () => {
    if (!url) return;
    const id = ++seq.current;
    try {
      const body = await apiGet<T>(url);
      if (seq.current !== id) return;
      setData(body.data);
      setMeta(body.meta);
      setError(null);
      setErrorCode(null);
    } catch (e) {
      if (seq.current !== id) return;
      setError(e instanceof Error ? e.message : "Request failed");
      setErrorCode(e instanceof ApiError ? (e.code ?? null) : null);
    } finally {
      if (seq.current === id) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    if (lastUrl.current !== url) {
      lastUrl.current = url;
      seq.current += 1;
      setData(null);
      setMeta(undefined);
      setError(null);
      setErrorCode(null);
      setLoading(Boolean(url));
    }
    if (!url) return;
    void refetch();
  }, [refetch, url]);

  return { data, meta, error, errorCode, loading, refetch };
}

/** Debounce a fast-changing value (used for search boxes and the live simulator). */
export function useDebounced<T>(value: T, delayMs = 400): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}

/** Safe JSON parse with fallback (schema JSON columns are stored as TEXT strings). */
export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
