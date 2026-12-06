"use client";
// Phase 10b — Seller SEO EDITOR: store-level defaults + per-product metadata with
// lock overrides (locked fields survive re-imports), validation warnings.
//
// PRODUCT METADATA PICKER REDESIGN (2026-12-06, seller feedback): the old
// "one tab per product" layout collapsed past a handful of listings — a
// vendor with thousands of products got an unusable tab strip. Replaced with
// a scalable master-detail pattern:
//   • tiny search field (server-side ?q= search — the catalog never ships to
//     the browser whole; works with tens of thousands of listings)
//   • one compact, virtual-window results list (30 rows searched / 100
//     recently-updated, scrollable, keyboard navigable ↑↓ Enter Esc)
//   • a single detail editor for the selected product (title + description +
//     counters + warnings + save/lock/unlock)
// Store-level defaults card is unchanged.
import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, LockOpen, Package, PackageSearch, Save, Search, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { apiGet, apiSend, runMutation, type SellerNav } from "./ui-bits";
import type { SeoBody, SeoData, SeoSaveData } from "@/lib/types/api-contract";

// Contract /api/store/seo product row (inline in SeoData.products).
type ProductSeo = SeoData["products"][number];

const CHAR_HINT = { title: 60, description: 155 };
/** House scrollbar treatment for long in-card lists (matches insights). */
const SCROLL_LIST =
  "overflow-y-auto pr-1 [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-border [&::-webkit-scrollbar-track]:bg-transparent";

/** Non-active listing → subtle status pill (active products show nothing). */
function statusPill(status: string): { label: string; cls: string } | null {
  switch (status) {
    case "pending_review":
      return { label: "in review", cls: "bg-amber-50 text-amber-700 border-amber-200/70" };
    case "rejected":
      return { label: "rejected", cls: "bg-rose-50 text-rose-600 border-rose-200/70" };
    case "draft":
      return { label: "draft", cls: "bg-slate-100 text-slate-500 border-slate-200/70" };
    case "active":
      return null;
    default:
      return { label: status.replace(/_/g, " "), cls: "bg-slate-100 text-slate-500 border-slate-200/70" };
  }
}

export default function SellerSeo({ onNavigate }: { onNavigate: (nav: SellerNav) => void }) {
  const [data, setData] = useState<SeoData | null>(null);
  const [failed, setFailed] = useState(false);
  const [storeForm, setStoreForm] = useState<{ seoTitle: string; seoDescription: string } | null>(null);

  // ---- product picker state ------------------------------------------------
  const [query, setQuery] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<ProductSeo | null>(null);
  const [form, setForm] = useState<{ seoTitle: string; seoDescription: string }>({ seoTitle: "", seoDescription: "" });
  const [highlight, setHighlight] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Debounce the search field (300 ms) — one request per pause, not per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const refresh = useCallback(
    async (q = "") => {
      try {
        const d = await apiGet<SeoData>(q ? `/api/store/seo?q=${encodeURIComponent(q)}` : "/api/store/seo");
        setData(d);
        setStoreForm((prev) => prev ?? { seoTitle: d.store.seoTitle ?? "", seoDescription: d.store.seoDescription ?? "" });
        setFailed(false);
      } catch {
        setFailed(true);
      }
    },
    [],
  );

  useEffect(() => {
     
    refresh();
  }, [refresh]);

  // Server-side search whenever the debounced query settles (skips the
  // initial mount — the base refresh above already ran).
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    apiGet<SeoData>(debouncedQ ? `/api/store/seo?q=${encodeURIComponent(debouncedQ)}` : "/api/store/seo", { signal: ctrl.signal })
      .then((d) => {
        setData(d);
        setHighlight(-1);
        setFailed(false);
      })
      .catch(() => undefined)
      .finally(() => setSearching(false));
    return () => ctrl.abort();
  }, [debouncedQ]);

  const selectProduct = useCallback((p: ProductSeo) => {
    setSelected(p);
    setForm({ seoTitle: p.seoTitle ?? "", seoDescription: p.seoDescription ?? "" });
  }, []);

  // Keep the highlighted row in view during keyboard navigation.
  useEffect(() => {
    if (highlight < 0 || !listRef.current) return;
    listRef.current.children[highlight]?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  const products = data?.products ?? [];
  const searchingList = searching && debouncedQ !== "";

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (products.length > 0) setHighlight((h) => Math.min(products.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === "Enter") {
      if (highlight >= 0 && products[highlight]) {
        e.preventDefault();
        selectProduct(products[highlight]);
      }
    } else if (e.key === "Escape") {
      setQuery("");
      inputRef.current?.blur();
    }
  };

  async function saveStore(lock?: boolean) {
    if (!storeForm) return;
    const ok = await runMutation(
      () =>
        apiSend<SeoSaveData>("PATCH", "/api/store/seo", {
          target: "store",
          seoTitle: storeForm.seoTitle,
          seoDescription: storeForm.seoDescription,
          ...(lock === true ? { lock: ["seoTitle", "seoDescription"] } : {}),
          ...(lock === false ? { unlock: ["seoTitle", "seoDescription"] } : {}),
        } satisfies SeoBody),
      "Store SEO saved"
    );
    if (ok) await refresh(debouncedQ);
  }

  async function saveProduct(p: ProductSeo, lock?: boolean) {
    const ok = await runMutation(
      () =>
        apiSend<SeoSaveData>("PATCH", "/api/store/seo", {
          target: "product",
          productId: p.id,
          seoTitle: form.seoTitle,
          seoDescription: form.seoDescription,
          ...(lock === true ? { lock: ["seoTitle", "seoDescription"] } : {}),
          ...(lock === false ? { unlock: ["seoTitle", "seoDescription"] } : {}),
        } satisfies SeoBody),
      `SEO saved for “${p.title.slice(0, 30)}”`
    );
    if (ok) {
      // Re-pull the current window so lock/warning badges stay truthful, and
      // refresh the selected row from the server response.
      try {
        const d = await apiGet<SeoData>(debouncedQ ? `/api/store/seo?q=${encodeURIComponent(debouncedQ)}` : "/api/store/seo");
        setData(d);
        const fresh = d.products.find((x) => x.id === p.id);
        if (fresh && selected?.id === p.id) {
          setSelected(fresh);
          setForm({ seoTitle: fresh.seoTitle ?? "", seoDescription: fresh.seoDescription ?? "" });
        }
      } catch {
        /* non-fatal — the save itself succeeded */
      }
    }
  }

  if (failed) {
    return (
      <div className="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Could not load SEO settings.</div>
    );
  }
  if (!data || !storeForm) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-64 rounded-xl" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border bg-card p-4 sm:p-5">
        <header className="pb-1">
          <h2 className="flex items-center gap-2 text-sm font-bold">
            <Search className="h-4 w-4 text-teal-700" /> SEO — store defaults
          </h2>
          <p className="text-xs text-muted-foreground">
            Used for the storefront home page, sitemap and social previews. Imported products get generated metadata automatically —
            edit any field to override it; lock it to protect it from future re-imports.
          </p>
        </header>
        <div className="mt-3 space-y-3">
          <div>
            <Label htmlFor="seo-store-title" className="text-xs">
              Store SEO title <span className={cn("ml-1 tabular-nums", storeForm.seoTitle.length > CHAR_HINT.title ? "text-rose-600" : "text-muted-foreground")}>{storeForm.seoTitle.length}/{CHAR_HINT.title}</span>
            </Label>
            <Input
              id="seo-store-title"
              value={storeForm.seoTitle}
              onChange={(e) => setStoreForm({ ...storeForm, seoTitle: e.target.value })}
              className="mt-1"
              maxLength={80}
            />
          </div>
          <div>
            <Label htmlFor="seo-store-desc" className="text-xs">
              Meta description <span className={cn("ml-1 tabular-nums", storeForm.seoDescription.length > CHAR_HINT.description ? "text-rose-600" : "text-muted-foreground")}>{storeForm.seoDescription.length}/{CHAR_HINT.description}</span>
            </Label>
            <Textarea
              id="seo-store-desc"
              value={storeForm.seoDescription}
              onChange={(e) => setStoreForm({ ...storeForm, seoDescription: e.target.value })}
              className="mt-1 min-h-[72px]"
              maxLength={200}
            />
          </div>
          {data.store.warnings.length > 0 ? (
            <ul className="space-y-1 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900">
              {data.store.warnings.map((w, i) => (
                <li key={i} className="flex gap-1.5">
                  <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {w}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => saveStore()} className="min-h-[40px] bg-brand-gradient-deep hover:brightness-110">
              <Save className="mr-1.5 h-4 w-4" /> Save store SEO
            </Button>
            <Button variant="outline" onClick={() => saveStore(true)} className="min-h-[40px]">
              <Lock className="mr-1.5 h-3.5 w-3.5" /> Save & lock
            </Button>
            {data.store.lockedFields.length > 0 ? (
              <>
                <Badge variant="outline" className="gap-1">
                  <Lock className="h-3 w-3" /> locked: {data.store.lockedFields.join(", ")}
                </Badge>
                <Button variant="ghost" size="sm" onClick={() => saveStore(false)} className="min-h-[36px]">
                  <LockOpen className="mr-1 h-3.5 w-3.5" /> Unlock
                </Button>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {/* ---- product metadata: searchable master-detail picker ---------------- */}
      <div className="rounded-xl border bg-card p-4 sm:p-5">
        <header className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <h2 className="text-sm font-bold">
            Product metadata{" "}
            <span className="font-normal text-muted-foreground">
              ({data.productsTotal.toLocaleString()} product{data.productsTotal === 1 ? "" : "s"})
            </span>
          </h2>
          <p className="text-[11px] text-muted-foreground">Search, pick a product, tune its search-preview text.</p>
        </header>

        {data.productsTotal === 0 ? (
          <p className="rounded-lg border border-dashed p-6 text-center text-xs text-muted-foreground">No products yet.</p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-5">
            {/* master — search + results window */}
            <div className="lg:col-span-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden="true" />
                <input
                  ref={inputRef}
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={onSearchKeyDown}
                  placeholder="Search products…"
                  aria-label="Search products by name or slug"
                  aria-controls="seo-product-list"
                  aria-expanded="true"
                  role="combobox"
                  autoComplete="off"
                  className="h-9 w-full rounded-full border border-slate-200/90 bg-slate-50/70 pl-9 pr-8 text-xs font-medium text-slate-800 placeholder:text-slate-400 focus:border-teal-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-500/25 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-100 dark:focus:bg-slate-800"
                />
                {query ? (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery("");
                      inputRef.current?.focus();
                    }}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-slate-600 dark:hover:bg-slate-700"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <p className="mt-2 px-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground" aria-live="polite">
                {searchingList
                  ? "Searching…"
                  : debouncedQ
                    ? `${products.length} match${products.length === 1 ? "" : "es"} for “${debouncedQ}”`
                    : `Recently updated${data.productsTotal > data.products.length ? ` · first ${data.products.length}` : ""}`}
              </p>

              <ul
                id="seo-product-list"
                ref={listRef}
                role="listbox"
                aria-label="Products"
                className={cn("mt-1.5 max-h-[380px] space-y-1 lg:max-h-[430px]", SCROLL_LIST)}
              >
                {products.map((p, i) => {
                  const pill = statusPill(p.status);
                  const isSelected = selected?.id === p.id;
                  return (
                    <li key={p.id} role="none">
                      <button
                        type="button"
                        role="option"
                        id={`seo-prod-${p.id}`}
                        aria-selected={isSelected}
                        onMouseEnter={() => setHighlight(i)}
                        onClick={() => selectProduct(p)}
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-xl border p-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500",
                          isSelected
                            ? "border-teal-300 bg-teal-50/80 dark:border-teal-600/60 dark:bg-teal-950/30"
                            : highlight === i
                              ? "border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/60"
                              : "border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/50",
                        )}
                      >
                        {p.image ? (
                          <img src={p.image} alt="" className="h-9 w-9 shrink-0 rounded-lg border border-slate-100 object-cover dark:border-slate-700" loading="lazy" />
                        ) : (
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-100 bg-slate-50 text-slate-300 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-500">
                            <Package className="h-4 w-4" aria-hidden="true" />
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-slate-800 dark:text-slate-100">{p.title}</span>
                            {p.lockedFields.length > 0 ? (
                              <Lock className="h-3 w-3 shrink-0 text-slate-400" aria-label="Locked" />
                            ) : null}
                            {p.warnings.length > 0 ? (
                              <TriangleAlert className="h-3 w-3 shrink-0 text-amber-500" aria-label="Has SEO warnings" />
                            ) : null}
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5">
                            <span className="truncate text-[10.5px] text-muted-foreground">/{p.slug}</span>
                            {pill ? (
                              <span className={cn("shrink-0 rounded-full border px-1.5 py-px text-[9px] font-bold", pill.cls)}>{pill.label}</span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
                {products.length === 0 && !searchingList ? (
                  <li className="rounded-xl border border-dashed p-5 text-center text-xs text-muted-foreground">
                    No products match “{debouncedQ}”.
                  </li>
                ) : null}
              </ul>
            </div>

            {/* detail — the selected product's editor */}
            <div className="lg:col-span-3">
              {selected ? (
                <div className="rounded-2xl border border-slate-200/80 bg-slate-50/50 p-4 dark:border-slate-700/60 dark:bg-slate-800/40">
                  <div className="flex items-center gap-3">
                    {selected.image ? (
                      <img src={selected.image} alt="" className="h-11 w-11 rounded-xl border border-slate-200 object-cover dark:border-slate-700" />
                    ) : (
                      <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-500">
                        <Package className="h-5 w-5" aria-hidden="true" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-bold text-slate-900 dark:text-slate-100">{selected.title}</p>
                      <p className="truncate text-[11px] text-muted-foreground">/{selected.slug}</p>
                    </div>
                    {selected.lockedFields.length > 0 ? (
                      <Badge variant="outline" className="gap-1 shrink-0">
                        <Lock className="h-3 w-3" /> protected from re-import
                      </Badge>
                    ) : null}
                  </div>

                  <div className="mt-4 space-y-3">
                    <div>
                      <Label htmlFor="seo-prod-title" className="text-xs">
                        SEO title{" "}
                        <span className={cn("ml-1 tabular-nums", form.seoTitle.length > CHAR_HINT.title ? "text-rose-600" : "text-muted-foreground")}>
                          {form.seoTitle.length}/{CHAR_HINT.title}
                        </span>
                      </Label>
                      <Input
                        id="seo-prod-title"
                        value={form.seoTitle}
                        onChange={(e) => setForm({ ...form, seoTitle: e.target.value })}
                        className="mt-1 bg-white dark:bg-slate-900"
                        maxLength={80}
                      />
                    </div>
                    <div>
                      <Label htmlFor="seo-prod-desc" className="text-xs">
                        Meta description{" "}
                        <span className={cn("ml-1 tabular-nums", form.seoDescription.length > CHAR_HINT.description ? "text-rose-600" : "text-muted-foreground")}>
                          {form.seoDescription.length}/{CHAR_HINT.description}
                        </span>
                      </Label>
                      <Textarea
                        id="seo-prod-desc"
                        value={form.seoDescription}
                        onChange={(e) => setForm({ ...form, seoDescription: e.target.value })}
                        className="mt-1 min-h-[72px] bg-white dark:bg-slate-900"
                        maxLength={200}
                      />
                    </div>
                    {selected.warnings.length > 0 ? (
                      <ul className="space-y-1 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                        {selected.warnings.map((w, i) => (
                          <li key={i} className="flex gap-1.5">
                            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {w}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button size="sm" onClick={() => saveProduct(selected)} className="min-h-[36px] bg-brand-gradient-deep hover:brightness-110">
                        <Save className="mr-1 h-3.5 w-3.5" /> Save
                      </Button>
                      {selected.lockedFields.length > 0 ? (
                        <Button variant="outline" size="sm" onClick={() => saveProduct(selected, false)} className="min-h-[36px]">
                          <LockOpen className="mr-1 h-3.5 w-3.5" /> Unlock
                        </Button>
                      ) : (
                        <Button variant="outline" size="sm" onClick={() => saveProduct(selected, true)} className="min-h-[36px]">
                          <Lock className="mr-1 h-3.5 w-3.5" /> Save & lock
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex h-full min-h-[280px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 p-8 text-center dark:border-slate-700/70">
                  <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-gradient-soft text-teal-600 dark:text-teal-300">
                    <PackageSearch className="h-6 w-6" aria-hidden="true" />
                  </span>
                  <p className="mt-3 text-sm font-bold text-slate-700 dark:text-slate-200">Pick a product to edit its metadata</p>
                  <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                    Search your catalog by name or slug — or select one from the recently updated list. Works the same with 20 or 20,000 listings.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <p className="pb-2 text-center text-[11px] text-muted-foreground">
        Technical SEO: /sitemap.xml lists published stores + active products automatically; private claim pages are noindex.
        {" "}
        <button type="button" onClick={() => onNavigate({ view: "imports" })} className="font-semibold text-teal-700 underline-offset-2 hover:underline">
          Back to imports
        </button>
      </p>
    </div>
  );
}
