"use client";
// OrderStatusTracker — animated 5-stage order progress (seller feedback
// 2026-12-06): the Order status card used to be plain text (chip + hint); it
// now leads with a multi-color inline-SVG illustration that animates for the
// CURRENT stage, plus a 5-node progress rail (Pending → Paid → Processing →
// In transit → Delivered).
//
// SELF-CONTAINED BY DESIGN (no external URLs / CDNs / icon fonts / animation
// libraries): five hand-built SVG illustrations + pure CSS @keyframes that
// this component injects itself —
//   stage 1  Pending payment … alarm clock, hands rotating at real speeds
//            (hour 26s, minute 9s, second hand ticking via steps(12))
//   stage 2  Paid ………………… credit card floating with a light-sweep shimmer
//            + a gold coin bobbing in counter-phase
//   stage 3  Processing ………… cardboard parcel, top flaps swinging open with
//            the box hopping in sync
//   stage 4  In transit ………… delivery truck bobbing on spinning spoked
//            wheels, staggered speed lines + a road scrolling left
//   stage 5  Delivered ………… map pin, checkmark popping in with overshoot
//            then gently beating, sonar pulse ring expanding out
//
// FULL STATUS REGISTRY — every order status the platform emits is mapped
// (stage 0-4 + tone + animate flag) so this component can be dropped into any
// surface later (shopper track-order page, admin order drawer, emails…) with
// zero changes. Unknown statuses fall back to a safe neutral mapping.
//
// SVG animation note: CSS transform-origin on SVG elements defaults to the
// viewport origin, so every rotating part sets `transform-box: view-box` +
// an explicit viewBox-pixel origin (e.g. "32px 32px") — exact at any size.
import { useId, type ComponentType } from "react";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------- svg stages

type StageSvgProps = { animate: boolean; uid?: string };

/** Shared wrapper: viewBox 0 0 64 64, illustrative role for screen readers. */
function SvgFrame({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <svg viewBox="0 0 64 64" role="img" aria-label={label} className="h-full w-full">
      {children}
    </svg>
  );
}

/** Stage 1 — Pending payment: alarm clock with rotating hands. */
function ClockSvg({ animate }: StageSvgProps) {
  const vb = { transformBox: "view-box", transformOrigin: "32px 32px" } as const;
  return (
    <SvgFrame label="Pending payment — clock illustration">
      {/* alarm bells + feet */}
      <circle cx="15.5" cy="10.5" r="4" fill="#fbbf24" stroke="#d97706" strokeWidth="2" />
      <circle cx="48.5" cy="10.5" r="4" fill="#fbbf24" stroke="#d97706" strokeWidth="2" />
      <line x1="17.5" y1="50" x2="13.5" y2="55.5" stroke="#d97706" strokeWidth="2.5" strokeLinecap="round" />
      <line x1="46.5" y1="50" x2="50.5" y2="55.5" stroke="#d97706" strokeWidth="2.5" strokeLinecap="round" />
      {/* face + ticks */}
      <circle cx="32" cy="32" r="20.5" fill="#ffffff" stroke="#0d9488" strokeWidth="4.5" />
      <g stroke="#94a3b8" strokeWidth="2.5" strokeLinecap="round">
        <line x1="32" y1="13.5" x2="32" y2="17" />
        <line x1="50.5" y1="32" x2="47" y2="32" />
        <line x1="32" y1="50.5" x2="32" y2="47" />
        <line x1="13.5" y1="32" x2="17" y2="32" />
      </g>
      <g stroke="#cbd5e1" strokeWidth="2" strokeLinecap="round">
        <line x1="45.1" y1="18.9" x2="43.7" y2="20.3" />
        <line x1="45.1" y1="45.1" x2="43.7" y2="43.7" />
        <line x1="18.9" y1="45.1" x2="20.3" y2="43.7" />
        <line x1="18.9" y1="18.9" x2="20.3" y2="20.3" />
      </g>
      {/* hands — frozen (no animation class) when the clock is stopped,
          e.g. payment_expired / cancelled */}
      <g className={animate ? "nmf-clock-hour" : undefined} style={vb}>
        <line x1="32" y1="32" x2="24" y2="26.5" stroke="#334155" strokeWidth="3.8" strokeLinecap="round" />
      </g>
      <g className={animate ? "nmf-clock-minute" : undefined} style={vb}>
        <line x1="32" y1="32" x2="42.5" y2="24" stroke="#0f766e" strokeWidth="2.8" strokeLinecap="round" />
      </g>
      <g className={animate ? "nmf-clock-second" : undefined} style={vb}>
        <line x1="32" y1="36.5" x2="32" y2="16.5" stroke="#f59e0b" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <circle cx="32" cy="32" r="3" fill="#0f172a" />
      <circle cx="32" cy="32" r="1" fill="#ffffff" />
    </SvgFrame>
  );
}

/** Stage 2 — Paid: floating credit card with a shimmer sweep + bobbing coin. */
function CardSvg({ animate, uid }: StageSvgProps) {
  const clip = `nmf-card-clip-${uid ?? "x"}`;
  const grad = `nmf-card-grad-${uid ?? "x"}`;
  return (
    <SvgFrame label="Paid — card illustration">
      <defs>
        <clipPath id={clip}>
          <rect x="8" y="19" width="48" height="31" rx="5.5" />
        </clipPath>
        <linearGradient id={grad} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#2dd4bf" />
          <stop offset="1" stopColor="#0f766e" />
        </linearGradient>
      </defs>
      {/* gold coin peeking behind the card, bobbing opposite the card */}
      <g className={animate ? "nmf-coin-bob" : undefined} style={{ transformBox: "fill-box", transformOrigin: "center" }}>
        <circle cx="51.5" cy="14.5" r="7" fill="#fcd34d" stroke="#d97706" strokeWidth="2" />
        <circle cx="51.5" cy="14.5" r="3.8" fill="none" stroke="#b45309" strokeWidth="1.6" />
        <line x1="51.5" y1="12" x2="51.5" y2="17" stroke="#b45309" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <g className={animate ? "nmf-card-float" : undefined} style={{ transformBox: "fill-box", transformOrigin: "center" }}>
        <rect x="8" y="19" width="48" height="31" rx="5.5" fill={`url(#${grad})`} stroke="#115e59" strokeWidth="1.5" />
        <rect x="8" y="27.5" width="48" height="7" fill="#134e4a" />
        <rect x="14" y="39" width="9.5" height="7.5" rx="1.8" fill="#fbbf24" stroke="#b45309" strokeWidth="1.2" />
        <g stroke="#f0fdfa" strokeWidth="1.8" strokeLinecap="round" fill="none">
          <path d="M45 40.2 a3.4 3.4 0 0 1 0 5.6" />
          <path d="M47.6 38.4 a6 6 0 0 1 0 9.2" />
        </g>
        <rect x="27.5" y="40.8" width="10.5" height="2.6" rx="1.3" fill="#ffffff" opacity="0.85" />
        <rect x="27.5" y="45.2" width="7" height="2.2" rx="1.1" fill="#ffffff" opacity="0.55" />
        {/* shimmer band sweeping across, clipped to the card */}
        <g clipPath={`url(#${clip})`}>
          <rect
            className={animate ? "nmf-shimmer" : undefined}
            x="-10"
            y="14"
            width="11"
            height="44"
            fill="#ffffff"
            opacity="0.45"
          />
        </g>
      </g>
    </SvgFrame>
  );
}

/** Stage 3 — Processing: cardboard parcel, flaps swinging open, box hopping. */
function BoxSvg({ animate }: StageSvgProps) {
  const vb = (x: string, y: string) => ({ transformBox: "view-box", transformOrigin: `${x} ${y}` }) as const;
  return (
    <SvgFrame label="Processing — parcel illustration">
      <ellipse cx="32" cy="55" rx="16" ry="2.6" fill="#e2e8f0" />
      <g className={animate ? "nmf-box-hop" : undefined} style={{ transformBox: "fill-box", transformOrigin: "center" }}>
        {/* dark opening behind the flaps */}
        <rect x="13" y="28.5" width="38" height="5" rx="1.5" fill="#8a5a2b" />
        {/* box body + tape + label */}
        <rect x="13" y="31" width="38" height="22.5" rx="1.5" fill="#e8b473" stroke="#b45309" strokeWidth="1.6" />
        <rect x="29.5" y="31" width="5" height="22.5" fill="#14b8a6" opacity="0.9" />
        <rect x="17.5" y="38.5" width="8.5" height="7.5" rx="1" fill="#ffffff" stroke="#cbd5e1" strokeWidth="1" />
        <line x1="19" y1="41" x2="24" y2="41" stroke="#94a3b8" strokeWidth="1.2" strokeLinecap="round" />
        <line x1="19" y1="43.5" x2="22.5" y2="43.5" stroke="#94a3b8" strokeWidth="1.2" strokeLinecap="round" />
        {/* top flaps, hinged on the box's outer top corners */}
        <g className={animate ? "nmf-flap-l" : undefined} style={vb("13px", "31px")}>
          <rect x="13" y="22" width="18.5" height="9.5" rx="1.2" fill="#d69a52" stroke="#b45309" strokeWidth="1.6" />
        </g>
        <g className={animate ? "nmf-flap-r" : undefined} style={vb("51px", "31px")}>
          <rect x="32.5" y="22" width="18.5" height="9.5" rx="1.2" fill="#d69a52" stroke="#b45309" strokeWidth="1.6" />
        </g>
      </g>
    </SvgFrame>
  );
}

/** Stage 4 — In transit: truck bobbing on spinning wheels, speed lines, road. */
function TruckSvg({ animate }: StageSvgProps) {
  const wheel = (cx: number) => (
    <g
      className={animate ? "nmf-wheel" : undefined}
      style={{ transformBox: "view-box", transformOrigin: `${cx}px 45px` }}
    >
      <circle cx={cx} cy="45" r="6.6" fill="#1e293b" />
      <circle cx={cx} cy="45" r="3.2" fill="#94a3b8" />
      <line x1={cx} y1="41.6" x2={cx} y2="48.4" stroke="#475569" strokeWidth="1.8" strokeLinecap="round" />
      <line x1={cx - 3.4} y1="45" x2={cx + 3.4} y2="45" stroke="#475569" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx={cx} cy="45" r="1" fill="#1e293b" />
    </g>
  );
  return (
    <SvgFrame label="In transit — delivery truck illustration">
      {/* speed lines trailing the moving truck */}
      <g stroke="#94a3b8" strokeWidth="2.6" strokeLinecap="round">
        <line className={animate ? "nmf-speed-1" : undefined} x1="3.5" y1="22.5" x2="11.5" y2="22.5" />
        <line className={animate ? "nmf-speed-2" : undefined} x1="1" y1="30" x2="12.5" y2="30" />
        <line className={animate ? "nmf-speed-3" : undefined} x1="4.5" y1="37.5" x2="10.5" y2="37.5" />
      </g>
      <g className={animate ? "nmf-truck-bob" : undefined} style={{ transformBox: "fill-box", transformOrigin: "center" }}>
        {/* cargo box */}
        <rect x="10.5" y="16.5" width="27" height="22.5" rx="2.2" fill="#14b8a6" stroke="#0f766e" strokeWidth="1.6" />
        <rect x="14.5" y="20.5" width="19" height="6.5" rx="1.2" fill="#ccfbf1" />
        <line x1="14.5" y1="31.5" x2="33.5" y2="31.5" stroke="#0f766e" strokeWidth="1.4" opacity="0.45" />
        {/* cab */}
        <path d="M37.5 39 V25.5 q0-3 3-3 h4.6 l8.4 7.4 V39 Z" fill="#0891b2" stroke="#155e75" strokeWidth="1.6" />
        <path d="M41 25.8 h3.9 l5.3 5 h-9.2 Z" fill="#e0f2fe" stroke="#155e75" strokeWidth="1.1" />
        <circle cx="52.4" cy="35.2" r="1.8" fill="#fbbf24" />
        {wheel(19)}
        {wheel(46)}
      </g>
      {/* road scrolling under the (fixed-frame) truck */}
      <line
        className={animate ? "nmf-road" : undefined}
        x1="5"
        y1="56"
        x2="59"
        y2="56"
        stroke="#cbd5e1"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeDasharray="5.5 7.5"
      />
    </SvgFrame>
  );
}

/** Stage 5 — Delivered: pin with popping, gently beating checkmark + pulse. */
function PinSvg({ animate, uid }: StageSvgProps) {
  const grad = `nmf-pin-grad-${uid ?? "x"}`;
  return (
    <SvgFrame label="Delivered — location pin illustration">
      <defs>
        <linearGradient id={grad} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#34d399" />
          <stop offset="1" stopColor="#059669" />
        </linearGradient>
      </defs>
      <ellipse cx="32" cy="56" rx="11.5" ry="2.6" fill="#e2e8f0" />
      {/* sonar pulse ring */}
      <circle
        className={animate ? "nmf-pulse" : undefined}
        cx="32"
        cy="23"
        r="12.5"
        fill="none"
        stroke="#34d399"
        strokeWidth="2.2"
        style={{ transformBox: "fill-box", transformOrigin: "center" }}
      />
      <path
        d="M32 52.5 C 32 52.5 15 33.5 15 23 A 17 17 0 1 1 49 23 C 49 33.5 32 52.5 32 52.5 Z"
        fill={`url(#${grad})`}
        stroke="#065f46"
        strokeWidth="1.6"
      />
      <circle cx="32" cy="23" r="10.6" fill="#ffffff" />
      <g
        className={animate ? "nmf-check" : undefined}
        style={{ transformBox: "fill-box", transformOrigin: "center" }}
      >
        <path
          d="M26.8 23.4 l4 4 L38.3 19.6"
          fill="none"
          stroke="#0d9488"
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </SvgFrame>
  );
}

// ---------------------------------------------------------------- registry

type StageKey = "pending_payment" | "paid" | "processing" | "in_transit" | "delivered";

const STAGES: { key: StageKey; label: string; Icon: ComponentType<StageSvgProps> }[] = [
  { key: "pending_payment", label: "Pending", Icon: ClockSvg },
  { key: "paid", label: "Paid", Icon: CardSvg },
  { key: "processing", label: "Processing", Icon: BoxSvg },
  { key: "in_transit", label: "In transit", Icon: TruckSvg },
  { key: "delivered", label: "Delivered", Icon: PinSvg },
];

export type TrackerTone = "good" | "warn" | "bad" | "neutral";

export interface OrderTrackerInfo {
  /** Index into the 5 canonical stages (0-4). */
  stage: number;
  tone: TrackerTone;
  /** Whether the hero illustration plays its CSS animation (frozen for
   *  terminal states — a stopped clock on payment_expired reads nicely). */
  animate: boolean;
  /** Human caption for the exact status (sr-only + hero title). */
  label: string;
}

/** EVERY order status the platform can emit, mapped for the tracker so any
 *  portal surface can reuse this component without touching it again. */
export const ORDER_STATUS_TRACKER: Record<string, OrderTrackerInfo> = {
  payment_pending:    { stage: 0, tone: "neutral", animate: true,  label: "Pending payment" },
  payment_expired:    { stage: 0, tone: "bad",     animate: false, label: "Payment expired" },
  paid:               { stage: 1, tone: "good",    animate: true,  label: "Paid" },
  processing:         { stage: 2, tone: "good",    animate: true,  label: "Processing" },
  shipped:            { stage: 3, tone: "good",    animate: true,  label: "In transit" },
  delivered:          { stage: 4, tone: "good",    animate: true,  label: "Delivered" },
  received:           { stage: 4, tone: "good",    animate: true,  label: "Delivered" },
  completed:          { stage: 4, tone: "good",    animate: true,  label: "Completed" },
  refunding:          { stage: 1, tone: "warn",    animate: true,  label: "Refunding" },
  partially_refunded: { stage: 1, tone: "warn",    animate: true,  label: "Partly refunded" },
  refunded:           { stage: 1, tone: "warn",    animate: false, label: "Refunded" },
  cancelled:          { stage: 0, tone: "bad",     animate: false, label: "Cancelled" },
  closed:             { stage: 4, tone: "neutral", animate: false, label: "Closed" },
};

export function trackerInfoFor(status: string | null | undefined): OrderTrackerInfo {
  const key = (status ?? "").toLowerCase();
  return ORDER_STATUS_TRACKER[key] ?? {
    stage: 0,
    tone: "neutral",
    animate: false,
    label: key.replace(/_/g, " ") || "unknown",
  };
}

const TONES: Record<TrackerTone, { fill: string; ring: string; label: string; heroBg: string }> = {
  good:    { fill: "bg-emerald-500", ring: "ring-emerald-500/70",   label: "text-emerald-700", heroBg: "bg-emerald-500/10" },
  warn:    { fill: "bg-amber-500",   ring: "ring-amber-500/70",     label: "text-amber-700",   heroBg: "bg-amber-500/10" },
  bad:     { fill: "bg-rose-500",    ring: "ring-rose-500/70",      label: "text-rose-700",    heroBg: "bg-rose-500/10" },
  neutral: { fill: "bg-slate-400",   ring: "ring-slate-400/70",     label: "text-slate-600",   heroBg: "bg-slate-400/10" },
};

// ---------------------------------------------------------------- keyframes

/** Injected once per instance; identical rules are harmless when several
 *  trackers share a page (e.g. a future order-list usage). Scoped .nmf-*
 *  class names + prefers-reduced-motion guard. */
const TRACKER_CSS = `
.nmf-clock-hour{animation:nmf-rot 26s linear infinite}
.nmf-clock-minute{animation:nmf-rot 9s linear infinite}
.nmf-clock-second{animation:nmf-rot 12s steps(12) infinite}
.nmf-card-float{animation:nmf-float 2.6s ease-in-out infinite}
.nmf-coin-bob{animation:nmf-float 2.6s ease-in-out -1.3s infinite reverse}
.nmf-shimmer{animation:nmf-shimmer 2.6s ease-in-out infinite}
.nmf-flap-l{animation:nmf-flap-l 1.7s ease-in-out infinite}
.nmf-flap-r{animation:nmf-flap-r 1.7s ease-in-out .14s infinite}
.nmf-box-hop{animation:nmf-hop 1.7s ease-in-out infinite}
.nmf-wheel{animation:nmf-rot 1.1s linear infinite}
.nmf-truck-bob{animation:nmf-bob 1s ease-in-out infinite}
.nmf-speed-1{animation:nmf-speed 1s linear infinite}
.nmf-speed-2{animation:nmf-speed 1s linear .2s infinite}
.nmf-speed-3{animation:nmf-speed 1s linear .4s infinite}
.nmf-road{animation:nmf-road .8s linear infinite}
.nmf-check{animation:nmf-pop .55s cubic-bezier(.34,1.56,.64,1) both,nmf-beat 2.4s ease-in-out .55s infinite}
.nmf-pulse{animation:nmf-pulse 2.4s ease-out infinite}
@keyframes nmf-rot{to{transform:rotate(360deg)}}
@keyframes nmf-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-2.5px)}}
@keyframes nmf-shimmer{from{transform:translateX(-12px) skewX(-18deg)}to{transform:translateX(84px) skewX(-18deg)}}
@keyframes nmf-flap-l{0%,100%{transform:rotate(0)}50%{transform:rotate(-30deg)}}
@keyframes nmf-flap-r{0%,100%{transform:rotate(0)}50%{transform:rotate(30deg)}}
@keyframes nmf-hop{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}
@keyframes nmf-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-1.6px)}}
@keyframes nmf-speed{0%{transform:translateX(3px);opacity:.15}50%{opacity:.85}100%{transform:translateX(-9px);opacity:.15}}
@keyframes nmf-road{to{stroke-dashoffset:26}}
@keyframes nmf-pop{0%{transform:scale(0)}70%{transform:scale(1.18)}100%{transform:scale(1)}}
@keyframes nmf-beat{0%,100%{transform:scale(1)}50%{transform:scale(1.08)}}
@keyframes nmf-pulse{0%{transform:scale(.85);opacity:.75}100%{transform:scale(1.9);opacity:0}}
@media (prefers-reduced-motion:reduce){.nmf-tracker,.nmf-tracker *{animation:none!important}}
`;

// ---------------------------------------------------------------- component

export default function OrderStatusTracker({ status, className }: { status: string | null | undefined; className?: string }) {
  // Stable per-instance suffix for SVG <defs> ids (clip path / gradients) so
  // several trackers can coexist on one page without id collisions.
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const info = trackerInfoFor(status);
  const tone = TONES[info.tone];
  const Active = STAGES[Math.min(info.stage, STAGES.length - 1)].Icon;
  const fillPct = (Math.min(info.stage, 4) / 4) * 80; // track spans 10%..90%

  return (
    <div className={cn("nmf-tracker", className)}>
      <style>{TRACKER_CSS}</style>
      <p className="sr-only">
        Order progress: {info.label.toLowerCase()}, stage {Math.min(info.stage, 4) + 1} of 5.
      </p>

      {/* hero — the current stage's animated illustration */}
      <div className="flex justify-center" aria-hidden="true">
        <div
          className={cn("flex h-28 w-28 items-center justify-center rounded-2xl", tone.heroBg)}
          title={`${info.label} illustration`}
        >
          <div className="h-24 w-24">
            <Active animate={info.animate} uid={`${uid}hero`} />
          </div>
        </div>
      </div>

      {/* rail — 5 stages, filled up to the current one; the connecting track
          runs between the first and last node centers (10%..90%) */}
      <div className="relative mt-3" aria-hidden="true">
        <div className="absolute inset-x-[10%] top-[14.5px] h-[3px] rounded-full bg-muted" />
        <div
          className={cn("absolute left-[10%] top-[14.5px] h-[3px] rounded-full transition-[width] duration-500", tone.fill)}
          style={{ width: `${fillPct}%` }}
        />
        <div className="relative grid grid-cols-5 gap-0.5">
          {STAGES.map((s, i) => (
            <div key={s.key} className="flex min-w-0 flex-col items-center gap-1">
              <div className={cn("flex h-8 w-8 items-center justify-center rounded-full", i === info.stage ? cn("bg-background ring-2", tone.ring) : "")}>
                <div className={cn("h-6 w-6", i > info.stage ? "opacity-45 grayscale-[70%]" : "")}>
                  <s.Icon animate={false} uid={`${uid}r${i}`} />
                </div>
              </div>
              <span
                className={cn(
                  // text-[9px]: "Processing" (the longest label) needs ~53px
                  // at 10px and the grid cell gives ~52px — 9px fits all five
                  // labels without the truncate ellipsis kicking in.
                  "max-w-full truncate text-[9px] leading-tight",
                  i < info.stage ? "font-medium text-muted-foreground" : i === info.stage ? cn("font-semibold", tone.label) : "text-muted-foreground/60",
                )}
              >
                {s.label}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
