// ============================================================================
// seller-performance-event.ts — idempotent SellerPerformanceEvent writer.
// ----------------------------------------------------------------------------
// WHY THIS EXISTS (2026-12-30, "Supabase error log floods with duplicate key
// value violates unique constraint SellerPerformanceEvent_orderId_type_key"):
// the cron rails used `db.sellerPerformanceEvent.create()` inside try/catch
// where the @@unique([orderId, type]) constraint WAS the dedupe mechanism —
// every re-sweep of an already-recorded violation raised a P2002 that the
// route swallowed, BUT Postgres still logs every constraint violation as an
// ERROR in the database log (the Supabase dashboard). The app-side console
// silence (lib/db.ts log filter) did not touch the server-side flood.
//
// THE FIX — INSERT … ON CONFLICT ("orderId","type") DO NOTHING: the exact
// same idempotent semantics (a duplicate is silently not inserted), but the
// database never RAISES anything, so the Postgres error log stays clean.
// The return value preserves the routes' counting contract:
//   true  → a NEW event was recorded (count it),
//   false → it already existed (or the insert was skipped) — do not count.
//
// Column facts (prisma/schema.prisma, verified against the DDL):
//   • id has NO database-side default (cuid() is generated client-side) —
//     supplied here as a random UUID (the column is a plain TEXT primary
//     key; nothing in the app validates the cuid shape).
//   • createdAt/evidenceJson have database defaults; orderId, orderNumber
//     and delayMinutes are nullable; type is a plain string (no enum cast).
//
// Failure contract: mirrors the previous create()+catch form — this helper
// THROWS on unexpected failures (FK violation, connection loss) and the
// call sites keep their existing catch, so the old swallow-all behavior is
// byte-identical. Duplicate detection itself never throws.
// ============================================================================
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";

export interface SellerPerformanceEventData {
  sellerId: string;
  storeId: string;
  /** order_not_acknowledged | late_collection | missed_fulfilment_protection | … */
  type: string;
  orderId: string | null;
  orderNumber?: string | null;
  /** late_collection only: minutes past the ladder clock when collection
   *  finally happened (NULL while still uncollected). */
  delayMinutes?: number | null;
  /** Pre-stringified JSON evidence (the routes build it with toJson). */
  evidenceJson?: string;
}

/**
 * Record a SellerPerformanceEvent exactly once per (orderId, type).
 * Returns true when a NEW row was inserted, false when it already existed.
 * Never raises the unique-violation error — ON CONFLICT DO NOTHING — so the
 * Supabase/Postgres error log no longer sees the dedupe attempts at all.
 */
export async function recordSellerPerformanceEvent(data: SellerPerformanceEventData): Promise<boolean> {
  const count = await db.$executeRaw`
    INSERT INTO "SellerPerformanceEvent"
      ("id", "sellerId", "storeId", "type", "orderId", "orderNumber", "delayMinutes", "evidenceJson")
    VALUES
      (
        ${randomUUID()},
        ${data.sellerId},
        ${data.storeId},
        ${data.type},
        ${data.orderId},
        ${data.orderNumber ?? null},
        ${data.delayMinutes ?? null},
        ${data.evidenceJson ?? "{}"}
      )
    ON CONFLICT ("orderId", "type") DO NOTHING`;
  return count > 0;
}
