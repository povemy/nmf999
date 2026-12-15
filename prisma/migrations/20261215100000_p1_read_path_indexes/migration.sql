-- P1 read-path indexes (performance Part 1, 2026-12-15) — workload-justified:
--   ProductImage(productId): 62,556 seq scans / 1 idx scan in the stats window
--     (every product card/detail render loads its images; previously pkey-only).
--   OrderStatusHistory(orderId, createdAt): 4,622 seq scans / 3 idx scans
--     (every order-detail view fetches history by orderId, ordered by createdAt).
-- Non-destructive, no data rewrite; tables are 31 / 1,561 rows so the index
-- build is sub-second and takes no meaningful lock. Plain CREATE INDEX (not
-- CONCURRENTLY) is safe at this size; a production-scale rebuild should use
-- CREATE INDEX CONCURRENTLY out-of-band instead.
CREATE INDEX "ProductImage_productId_idx" ON "ProductImage"("productId");
CREATE INDEX "OrderStatusHistory_orderId_createdAt_idx" ON "OrderStatusHistory"("orderId", "createdAt");
