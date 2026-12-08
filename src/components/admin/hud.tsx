"use client";
// ============================================================================
// hud.tsx — the "SYSTEM HEALTH STATUS" HUD console kit (Admin Update Center).
//
// Design reference (operator-supplied, 2026-12-09): a futuristic, angled,
// segmented sci-fi/cyberpunk dashboard — dark navy console panel floating on
// the platform's light page, cyan circuit-trace trim, chamfered/trapezoid
// plates, corner-bracket framing, glowing metrics. This module owns the
// visual language so update-center.tsx owns only data + behaviour:
//
//   HudConsole     outer dark panel (corner brackets, scanline sheen, glow)
//   HudHeader      segmented trim strip + nav tabs + angular title banner
//   HudTab         parallelogram tab chip (italic lean, active glow)
//   HudTitleBanner center trapezoid plate (wider top, chamfered ends, glow)
//   HudPanel       bordered section with brighter corner brackets
//   HudCard        KPI tile (corner ticks, centered metric)
//   HudButton      chamfered action button (cyan / danger / success tones)
//   HudBadge       small chamfered status pill
//   HudDot         glowing status dot
//   HudGauge       donut ring + label/value (MEM / NODES / ROOM)
//   HudChart       multi-series smooth line chart (live latency history)
//   hudTable       class tokens for the deployment-history table
//
// Fonts: Rajdhani (--font-hud) for labels/values/tabs, Orbitron
// (--font-hud-display) for the title banner — both loaded in app/layout.tsx.
//
// NOTE: clip-path clips box-shadow — clipped elements use filter:
// drop-shadow (which follows the clipped silhouette) for their glow.
// ============================================================================
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------- palette */

export const HUD = {
  cyan: "#3fc6f0",
  cyanBright: "#6fdcff",
  green: "#4ce87a",
  amber: "#f5a623",
  red: "#ff5d5d",
  blue: "#4db8ff",
  yellow: "#e8d24a",
  orange: "#f59e3c",
  teal: "#35c4d8",
  text: "#dfeaf2",
  label: "#9fc3d8",
  dim: "#7a99ad",
} as const;

/** Tailwind font-family shorthand for the HUD faces. */
const F_HUD = "font-[family-name:var(--font-hud)]";
const F_DISPLAY = "font-[family-name:var(--font-hud-display)]";

/* --------------------------------------------------------- corner brackets */

/** Brighter "L" brackets at the four corners — camera-viewfinder framing. */
function CornerBrackets({
  size = "md",
  bright = false,
}: {
  size?: "sm" | "md";
  bright?: boolean;
}) {
  const len = size === "sm" ? "h-2 w-2" : "h-3 w-3.5";
  const bw = size === "sm" ? "border-t border-l" : "border-t-2 border-l-2";
  const tone = bright
    ? "border-[#7fe3ff]"
    : "border-[#3fc6f0]";
  return (
    <>
      <span aria-hidden className={`pointer-events-none absolute -left-px -top-px ${len} ${bw} ${tone}`} />
      <span aria-hidden className={`pointer-events-none absolute -right-px -top-px ${len} ${bw} ${tone} border-l-0 border-r-2`} />
      <span aria-hidden className={`pointer-events-none absolute -bottom-px -left-px ${len} ${bw} ${tone} border-t-0 border-b-2`} />
      <span aria-hidden className={`pointer-events-none absolute -bottom-px -right-px ${len} ${bw} ${tone} border-l-0 border-r-2 border-t-0 border-b-2`} />
    </>
  );
}

/* ------------------------------------------------------------- console */

/** The outer dark console panel — one glowing "screen" on the light page. */
export function HudConsole({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-[4px] border border-[#22557a]/70",
        "bg-[linear-gradient(180deg,#0a1b2e_0%,#0b2033_50%,#0a1c2e_100%)]",
        "shadow-[0_0_44px_rgba(38,140,200,0.20),0_24px_60px_-18px_rgba(8,22,38,0.65)]",
        className
      )}
    >
      {/* corner brackets (outermost framing) */}
      <span aria-hidden className="pointer-events-none absolute left-0 top-0 z-20 h-4 w-6 border-l-2 border-t-2 border-[#5bd6ff]" />
      <span aria-hidden className="pointer-events-none absolute right-0 top-0 z-20 h-4 w-6 border-r-2 border-t-2 border-[#5bd6ff]" />
      <span aria-hidden className="pointer-events-none absolute bottom-0 left-0 z-20 h-4 w-6 border-b-2 border-l-2 border-[#5bd6ff]" />
      <span aria-hidden className="pointer-events-none absolute bottom-0 right-0 z-20 h-4 w-6 border-b-2 border-r-2 border-[#5bd6ff]" />
      {/* faint scanline sheen (CRT texture) */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 z-10 opacity-[0.045] [background:repeating-linear-gradient(0deg,transparent_0_3px,rgba(159,227,255,0.55)_3px_4px)]"
      />
      <div className="relative z-0">{children}</div>
    </div>
  );
}

/* ----------------------------------------------------------- title banner */

/** Center trapezoid plate — top edge wider than bottom, chamfered ends,
 *  cyan gradient fill, node dots where the connector bus meets the cuts. */
export function HudTitleBanner({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "relative px-1 py-0.5",
        "bg-[linear-gradient(180deg,#2e8fc4_0%,#1d5f8c_28%,#123c5e_100%)]",
        "[clip-path:polygon(0_0,100%_0,calc(100%-13px)_100%,13px_100%)]",
        "[filter:drop-shadow(0_0_10px_rgba(63,198,240,0.55))]",
        className
      )}
    >
      <div
        className={cn(
          "bg-[linear-gradient(180deg,#16405f_0%,#0c2843_60%,#0a2137_100%)] px-4 py-1.5 sm:px-6",
          "[clip-path:polygon(0_0,100%_0,calc(100%-12.5px)_100%,12.5px_100%)]"
        )}
      >
        <span
          className={cn(
            F_DISPLAY,
            "block whitespace-nowrap text-center text-[12px] font-bold tracking-[0.2em] text-[#c9f1ff] sm:text-[14px]",
            "[text-shadow:0_0_14px_rgba(111,220,255,0.75)]"
          )}
        >
          {children}
        </span>
      </div>
      {/* connector bus nodes at the angled cuts */}
      <span aria-hidden className="absolute left-[6px] top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-[#9fe9ff] shadow-[0_0_8px_rgba(111,220,255,0.9)]" />
      <span aria-hidden className="absolute right-[6px] top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-[#9fe9ff] shadow-[0_0_8px_rgba(111,220,255,0.9)]" />
    </div>
  );
}

/* ------------------------------------------------------------------- tab */

/** Parallelogram tab chip (italic lean); the label is counter-skewed. */
export function HudTab({
  active,
  alert,
  onClick,
  children,
}: {
  active: boolean;
  /** Pulsing activity dot (deployments tab while a job runs). */
  alert?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "group relative -skew-x-[14deg] border px-3 py-1.5 transition-all duration-200 outline-none",
        "focus-visible:ring-2 focus-visible:ring-[#6fdcff]/70",
        active
          ? "border-[#6fdcff] bg-[linear-gradient(180deg,#14395c_0%,#0f2c48_100%)] [filter:drop-shadow(0_0_8px_rgba(63,198,240,0.45))]"
          : "border-[#2a6488]/70 bg-[#0c1f33]/80 hover:border-[#4fb3dd] hover:bg-[#10293f]"
      )}
    >
      <span
        className={cn(
          F_HUD,
          "flex skew-x-[14deg] items-center gap-1.5 whitespace-nowrap text-[10.5px] font-semibold tracking-[0.14em]",
          active ? "text-[#eaf7ff]" : "text-[#8fb6cc] group-hover:text-[#c4e4f5]"
        )}
      >
        {alert ? (
          <span aria-hidden className="relative flex h-1.5 w-1.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#f5a623] opacity-75" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[#f5a623]" />
          </span>
        ) : null}
        {children}
      </span>
      {/* active tab: glowing bottom-edge accent */}
      {active ? (
        <span
          aria-hidden
          className="absolute inset-x-2 bottom-0 h-px bg-[#6fdcff] shadow-[0_0_8px_rgba(111,220,255,0.9)]"
        />
      ) : null}
    </button>
  );
}

/* --------------------------------------------------------------- header */

/** The segmented trim strip: layered hairlines, circuit-trace elbows at both
 *  ends, tick marks — with nav tabs left/right and the title banner center.
 *  The hairlines run full width BEHIND the tabs/plate (they "weave"), which
 *  is exactly the reference design's behaviour. */
export function HudHeader({
  tabs,
  banner,
  active,
  onTabChange,
}: {
  /** tab ids/labels in display order: [left…, right…] */
  tabs: { id: string; label: string; alert?: boolean }[];
  banner: string;
  active: string;
  onTabChange: (id: string) => void;
}) {
  // layout: first half left of the banner, second half right (photo: 2 + 2)
  const mid = Math.ceil(tabs.length / 2);
  const left = tabs.slice(0, mid);
  const right = tabs.slice(mid);
  return (
    <div className="relative">
      <svg
        aria-hidden
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 1200 72"
        preserveAspectRatio="none"
      >
        {/* line 1 — brightest, full width (weaves behind tabs/plate) */}
        <line x1="0" y1="7" x2="1200" y2="7" stroke="#6fdcff" strokeWidth="1.4" opacity="0.85" vectorEffect="non-scaling-stroke" />
        {/* line 2 — dimmer */}
        <line x1="0" y1="16" x2="1200" y2="16" stroke="#3fc6f0" strokeWidth="1" opacity="0.4" vectorEffect="non-scaling-stroke" />
        {/* far-left circuit elbow: horizontal → 45° jog → drop → shorter run */}
        <path d="M0 7 H64 L74 17 V28 H92 V36" fill="none" stroke="#5fd2f8" strokeWidth="1.4" opacity="0.9" vectorEffect="non-scaling-stroke" />
        <path d="M0 36 H40 L48 44 V52 H66" fill="none" stroke="#3fc6f0" strokeWidth="1.2" opacity="0.7" vectorEffect="non-scaling-stroke" />
        {/* far-right mirrored */}
        <path d="M1200 7 H1136 L1126 17 V28 H1108 V36" fill="none" stroke="#5fd2f8" strokeWidth="1.4" opacity="0.9" vectorEffect="non-scaling-stroke" />
        <path d="M1200 36 H1160 L1152 44 V52 H1134" fill="none" stroke="#3fc6f0" strokeWidth="1.2" opacity="0.7" vectorEffect="non-scaling-stroke" />
        {/* tick field — small ticks across the strip (covered by tabs/plate
            where they overlap → natural "clusters in the gaps") */}
        {Array.from({ length: 19 }, (_, i) => 80 + i * 58).map((x) => (
          <line key={x} x1={x} y1="22" x2={x} y2="27" stroke="#3fc6f0" strokeWidth="1" opacity="0.4" vectorEffect="non-scaling-stroke" />
        ))}
        {/* accent ticks at the elbow ends */}
        <line x1="100" y1="20" x2="100" y2="31" stroke="#9fe9ff" strokeWidth="2" opacity="0.9" vectorEffect="non-scaling-stroke" />
        <line x1="1100" y1="20" x2="1100" y2="31" stroke="#9fe9ff" strokeWidth="2" opacity="0.9" vectorEffect="non-scaling-stroke" />
      </svg>

      <div className="relative flex flex-wrap items-center justify-center gap-x-2 gap-y-2.5 px-3 pb-3.5 pt-5 sm:px-5 lg:flex-nowrap">
        <div className="order-2 flex shrink-0 items-center gap-1.5 lg:order-1">
          {left.map((t, i) => (
            <span key={t.id} className="flex items-center gap-1.5">
              {i > 0 ? <HudBusLink /> : null}
              <HudTab active={active === t.id} alert={t.alert} onClick={() => onTabChange(t.id)}>
                {t.label}
              </HudTab>
            </span>
          ))}
        </div>
        <span className="order-2 flex shrink-0 items-center gap-1.5 lg:order-2" aria-hidden>
          <HudBusLink always />
          <HudTitleBanner className="order-1 w-full sm:w-auto">{banner}</HudTitleBanner>
          <HudBusLink always />
        </span>
        <div className="order-3 flex shrink-0 items-center gap-1.5">
          {right.map((t, i) => (
            <span key={t.id} className="flex items-center gap-1.5">
              {i > 0 ? <HudBusLink /> : null}
              <HudTab active={active === t.id} alert={t.alert} onClick={() => onTabChange(t.id)}>
                {t.label}
              </HudTab>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Short horizontal bus segment connecting tabs (hidden when the row wraps). */
function HudBusLink({ always }: { always?: boolean }) {
  const vis = always ? "block" : "hidden lg:block";
  return (
    <>
      <span aria-hidden className={`h-px w-3 bg-[#3fc6f0]/55 ${vis}`} />
      <span aria-hidden className={`h-1 w-1 rounded-full bg-[#3fc6f0]/70 ${vis}`} />
    </>
  );
}

/* --------------------------------------------------------------- panel */

/** Bordered content section with a small caps label header. */
export function HudPanel({
  label,
  actions,
  children,
  className,
  bodyClassName,
}: {
  label: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section
      className={cn(
        "relative border border-[#1b4a66]/75 bg-[#0e2238]/55 shadow-[0_0_18px_rgba(63,198,240,0.07)]",
        className
      )}
    >
      <CornerBrackets size="sm" />
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1a3350]/80 px-3.5 py-2">
        <h3 className={cn(F_HUD, "text-[11px] font-semibold uppercase tracking-[0.24em] text-[#9fc3d8]")}>
          {label}
        </h3>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </header>
      <div className={cn("p-3.5", bodyClassName)}>{children}</div>
    </section>
  );
}

/* ---------------------------------------------------------------- card */

/** KPI tile — thin border, brighter corner ticks, centered metric. */
export function HudCard({
  label,
  value,
  tone = "cyan",
  lines,
  className,
}: {
  label: string;
  value: ReactNode;
  /** value color: green | blue | amber | red | cyan */
  tone?: "green" | "blue" | "amber" | "red" | "cyan";
  /** sub-stat lines under the big value */
  lines?: ReactNode[];
  className?: string;
}) {
  const toneText = {
    green: "text-[#4ce87a] [text-shadow:0_0_12px_rgba(76,232,122,0.4)]",
    blue: "text-[#4db8ff] [text-shadow:0_0_12px_rgba(77,184,255,0.4)]",
    amber: "text-[#f5a623] [text-shadow:0_0_12px_rgba(245,166,35,0.4)]",
    red: "text-[#ff5d5d] [text-shadow:0_0_12px_rgba(255,93,93,0.45)]",
    cyan: "text-[#6fdcff] [text-shadow:0_0_12px_rgba(111,220,255,0.4)]",
  }[tone];
  return (
    <div
      className={cn(
        "relative border border-[#1b4a66]/70 bg-[linear-gradient(180deg,#0d2135_0%,#0b1d2f_100%)] px-3 py-3 text-center",
        "shadow-[inset_0_1px_0_rgba(111,220,255,0.08),0_0_14px_rgba(63,198,240,0.05)]",
        className
      )}
    >
      {/* brighter corner ticks */}
      <span aria-hidden className="absolute left-0 top-0 h-1.5 w-1.5 border-l border-t border-[#5bd6ff]/90" />
      <span aria-hidden className="absolute right-0 top-0 h-1.5 w-1.5 border-r border-t border-[#5bd6ff]/90" />
      <span aria-hidden className="absolute bottom-0 left-0 h-1.5 w-1.5 border-b border-l border-[#5bd6ff]/90" />
      <span aria-hidden className="absolute bottom-0 right-0 h-1.5 w-1.5 border-b border-r border-[#5bd6ff]/90" />
      <p className={cn(F_HUD, "min-h-[26px] text-[10px] font-semibold uppercase leading-tight tracking-[0.16em] text-[#9fc3d8]")}>
        {label}
      </p>
      <p className={cn(F_HUD, "mt-1.5 text-[24px] font-bold leading-none sm:text-[26px]", toneText)}>{value}</p>
      <div className="mt-2 min-h-[30px] space-y-0.5">
        {(lines ?? []).map((l, i) => (
          <p key={i} className={cn(F_HUD, "min-h-[13px] text-[10.5px] leading-tight text-[#96b6cc]")}>
            {l}
          </p>
        ))}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- button */

type HudButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "danger" | "success" | "ghost";
  size?: "sm" | "md";
};

/** Chamfered action button (top-left + bottom-right cuts) following the HUD
 *  design. Variants: default (cyan outline), primary (cyan fill + glow),
 *  danger (red outline), success (green outline), ghost (dim). */
export function HudButton({ variant = "default", size = "md", className, children, ...rest }: HudButtonProps) {
  const clip = "[clip-path:polygon(9px_0,100%_0,100%_calc(100%-9px),calc(100%-9px)_100%,0_100%,0_9px)]";
  const sizes = size === "sm" ? "h-7 px-3 text-[10.5px]" : "h-9 px-4 text-[11.5px]";
  const skins: Record<string, string> = {
    default:
      "border border-[#3fa9d6]/80 bg-[#0e2a41]/90 text-[#bfe7fa] hover:border-[#6fdcff] hover:bg-[#12405f] hover:text-[#eaf7ff] [filter:drop-shadow(0_0_6px_rgba(63,198,240,0.25))] hover:[filter:drop-shadow(0_0_10px_rgba(63,198,240,0.5))]",
    primary:
      "border border-[#7fe3ff] bg-[linear-gradient(180deg,#1d7ab0_0%,#14597f_100%)] text-white [filter:drop-shadow(0_0_10px_rgba(63,198,240,0.55))] hover:bg-[linear-gradient(180deg,#2b90cb_0%,#1a6b9a_100%)]",
    danger:
      "border border-[#ff5d5d]/80 bg-[#2a1114]/85 text-[#ffb3b3] hover:border-[#ff8080] hover:bg-[#3a161b] [filter:drop-shadow(0_0_6px_rgba(255,93,93,0.3))] hover:[filter:drop-shadow(0_0_10px_rgba(255,93,93,0.5))]",
    success:
      "border border-[#4ce87a]/80 bg-[#0d2517]/85 text-[#b8f5cd] hover:border-[#7bf5a2] hover:bg-[#123420] [filter:drop-shadow(0_0_6px_rgba(76,232,122,0.3))]",
    ghost: "border border-transparent bg-transparent text-[#7a99ad] hover:border-[#2a6488]/60 hover:text-[#c4e4f5]",
  };
  return (
    <button
      type="button"
      {...rest}
      className={cn(
        F_HUD,
        "inline-flex select-none items-center justify-center gap-1.5 font-semibold uppercase tracking-[0.14em]",
        "transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[#6fdcff]/70",
        "disabled:cursor-not-allowed disabled:opacity-45 disabled:[filter:none]",
        clip,
        sizes,
        skins[variant],
        className
      )}
    >
      {children}
    </button>
  );
}

/* --------------------------------------------------------------- badge */

/** Small chamfered status pill. */
export function HudBadge({
  tone = "cyan",
  children,
  className,
}: {
  tone?: "cyan" | "green" | "amber" | "red" | "dim";
  children: ReactNode;
  className?: string;
}) {
  const skins: Record<string, string> = {
    cyan: "border-[#3fc6f0]/70 text-[#8fdcff] bg-[#0d2a41]/70",
    green: "border-[#4ce87a]/70 text-[#8df2ac] bg-[#0c271a]/70",
    amber: "border-[#f5a623]/70 text-[#ffd28a] bg-[#2a1e0b]/70",
    red: "border-[#ff5d5d]/70 text-[#ffadad] bg-[#2a1013]/70",
    dim: "border-[#4a6c84]/60 text-[#9fc3d8] bg-[#0d1f31]/60",
  };
  return (
    <span
      className={cn(
        F_HUD,
        "inline-flex items-center gap-1 border px-2 py-0.5 text-[9.5px] font-semibold uppercase tracking-[0.16em]",
        "[clip-path:polygon(5px_0,100%_0,100%_calc(100%-5px),calc(100%-5px)_100%,0_100%,0_5px)]",
        skins[tone],
        className
      )}
    >
      {children}
    </span>
  );
}

/* ----------------------------------------------------------------- dot */

/** Glowing status dot. */
export function HudDot({ tone = "green", pulse }: { tone?: "green" | "amber" | "red" | "cyan" | "dim"; pulse?: boolean }) {
  const colors: Record<string, string> = {
    green: "bg-[#4ce87a] shadow-[0_0_8px_rgba(76,232,122,0.9)]",
    amber: "bg-[#f5a623] shadow-[0_0_8px_rgba(245,166,35,0.9)]",
    red: "bg-[#ff5d5d] shadow-[0_0_8px_rgba(255,93,93,0.9)]",
    cyan: "bg-[#6fdcff] shadow-[0_0_8px_rgba(111,220,255,0.9)]",
    dim: "bg-[#5c7d94]",
  };
  return (
    <span className="relative flex h-2 w-2 shrink-0" aria-hidden>
      {pulse ? <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-60", colors[tone])} /> : null}
      <span className={cn("relative inline-flex h-2 w-2 rounded-full", colors[tone])} />
    </span>
  );
}

/* --------------------------------------------------------------- gauge */

/** Donut ring gauge (arc starts at top, small gap), label + value at right. */
export function HudGauge({
  label,
  value,
  suffix = "%",
  color = HUD.teal,
  max = 100,
}: {
  label: string;
  /** numeric value (displayed rounded) */
  value: number;
  suffix?: string;
  color?: string;
  max?: number;
}) {
  const size = 46;
  const stroke = 5;
  const r = (size - stroke) / 2 - 1;
  const c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, Number.isFinite(value) ? value / max : 0));
  const shown = Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
  return (
    <div className="flex items-center gap-3">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${label}: ${shown}${suffix}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#1a3350" strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="butt"
          strokeDasharray={`${Math.max(0, frac * c - 2)} ${c}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{ filter: `drop-shadow(0 0 4px ${color}88)` }}
        />
      </svg>
      <p className={cn(F_HUD, "text-[14px] font-bold leading-tight text-[#eaf7ff]")}>
        <span className="text-[#9fc3d8]">{label}: </span>
        {shown}
        {suffix}
      </p>
    </div>
  );
}

/* --------------------------------------------------------------- chart */

export interface HudSeries {
  label: string;
  color: string;
  /** null = gap (service offline / not measured) */
  values: (number | null)[];
}

/** Catmull-Rom → cubic Bézier smooth path over pixel points. */
function smoothPath(pts: [number, number][]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0][0]} ${pts[0][1]}`;
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

/** Multi-series smooth line chart with gridlines, y/x labels and a compact
 *  legend. All values share one x timeline (labels[] length === series
 *  values length). */
export function HudChart({
  series,
  xLabels,
  unit = "ms",
  height = 190,
  collectHint,
}: {
  series: HudSeries[];
  /** x-axis tick labels, one per point (may contain "" to skip) */
  xLabels: string[];
  unit?: string;
  height?: number;
  /** hint shown while fewer than 2 samples exist */
  collectHint?: string;
}) {
  const W = 640;
  const H = height;
  const padL = 42;
  const padR = 10;
  const padT = 10;
  const padB = 22;
  const n = Math.max(1, xLabels.length);

  // y scale from data (nice ceiling)
  let maxV = 0;
  for (const s of series) for (const v of s.values) if (v != null && v > maxV) maxV = v;
  const ceil = maxV <= 10 ? 10 : maxV <= 25 ? 25 : maxV <= 50 ? 50 : maxV <= 100 ? 100 : maxV <= 250 ? 250 : Math.ceil(maxV / 500) * 500;
  const x = (i: number) => padL + (i / Math.max(1, n - 1)) * (W - padL - padR);
  const y = (v: number) => padT + (1 - Math.min(v, ceil) / ceil) * (H - padT - padB);

  const gridY = [0, 0.25, 0.5, 0.75, 1];
  const xTickIdx = xLabels.map((_, i) => i).filter((i) => xLabels[i] !== "" && i > 0);
  const sparse = n < 2;

  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-label={`Service response chart, ${unit}, ${n} live samples`}
      >
        {/* gridlines + y labels */}
        {gridY.map((g) => {
          const gy = padT + g * (H - padT - padB);
          const val = Math.round(ceil * (1 - g));
          return (
            <g key={g}>
              <line x1={padL} y1={gy} x2={W - padR} y2={gy} stroke="#24486b" strokeWidth="1" strokeDasharray={g === 1 ? "" : "3 4"} opacity="0.75" />
              <text x={padL - 6} y={gy + 3.5} textAnchor="end" fontSize="9.5" fill="#8fb0c5" fontFamily="var(--font-hud)">
                {val}
              </text>
            </g>
          );
        })}
        {/* x labels */}
        {xTickIdx.map((i) => (
          <text key={i} x={x(i)} y={H - 7} textAnchor="middle" fontSize="9.5" fill="#7a99ad" fontFamily="var(--font-hud)">
            {xLabels[i]}
          </text>
        ))}
        {/* series (split at nulls → gap segments) */}
        {series.map((s) => {
          const segs: [number, number][][] = [];
          let cur: [number, number][] = [];
          s.values.forEach((v, i) => {
            if (v == null) {
              if (cur.length) segs.push(cur);
              cur = [];
            } else {
              cur.push([x(i), y(v)]);
            }
          });
          if (cur.length) segs.push(cur);
          const baseY = H - padB;
          return (
            <g key={s.label}>
              {/* soft area glow beneath the line (reference-design detail) */}
              {segs.map((seg, si) =>
                seg.length > 1 ? (
                  <path
                    key={`a${si}`}
                    d={`${smoothPath(seg)} L ${seg[seg.length - 1][0].toFixed(1)} ${baseY} L ${seg[0][0].toFixed(1)} ${baseY} Z`}
                    fill={s.color}
                    opacity="0.06"
                  />
                ) : null
              )}
              {segs.map((seg, si) => (
                <path
                  key={si}
                  d={smoothPath(seg)}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ filter: `drop-shadow(0 0 4px ${s.color}66)` }}
                />
              ))}
              {/* endpoint dot on the freshest sample */}
              {segs.length > 0 && segs[segs.length - 1].length > 0 ? (
                <circle
                  cx={segs[segs.length - 1][segs[segs.length - 1].length - 1][0]}
                  cy={segs[segs.length - 1][segs[segs.length - 1].length - 1][1]}
                  r="2.6"
                  fill={s.color}
                  style={{ filter: `drop-shadow(0 0 5px ${s.color})` }}
                />
              ) : null}
            </g>
          );
        })}
        {/* unit label */}
        <text x={padL - 6} y={padT - 2} textAnchor="end" fontSize="9" fill="#5c7d94" fontFamily="var(--font-hud)">
          {unit}
        </text>
        {/* sparse-state overlay — acquiring telemetry (reads intentional) */}
        {n < 2 ? (
          <g>
            <rect
              x={padL + 4}
              y={padT + 4}
              width={W - padL - padR - 8}
              height={H - padT - padB - 8}
              fill="rgba(8,20,34,0.55)"
              stroke="#1b4a66"
              strokeDasharray="4 4"
            />
            <text
              x={(padL + W - padR) / 2}
              y={(padT + H - padB) / 2 - 4}
              textAnchor="middle"
              fontSize="11"
              fill="#8fdcff"
              fontFamily="var(--font-hud)"
              letterSpacing="2"
            >
              ACQUIRING LIVE TELEMETRY
            </text>
            <text
              x={(padL + W - padR) / 2}
              y={(padT + H - padB) / 2 + 12}
              textAnchor="middle"
              fontSize="9.5"
              fill="#7a99ad"
              fontFamily="var(--font-hud)"
              letterSpacing="1"
            >
              1 SAMPLE · CURVE BUILDS AT THE 15 S PROBE CADENCE
            </text>
          </g>
        ) : null}
      </svg>
      {/* legend */}
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
        {series.map((s) => (
          <span key={s.label} className={cn(F_HUD, "flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[#9fc3d8]")}>
            <span aria-hidden className="h-0.5 w-4 rounded-full" style={{ background: s.color, boxShadow: `0 0 6px ${s.color}` }} />
            {s.label}
          </span>
        ))}
      </div>
      {collectHint && n < 2 ? (
        <p className={cn(F_HUD, "mt-1.5 text-[10.5px] tracking-[0.08em] text-[#7a99ad]")}>{collectHint}</p>
      ) : null}
    </div>
  );
}

/* --------------------------------------------------------------- table */

/** Class tokens for HUD tables (deployment history). */
export const hudTable = {
  table: "w-full border-collapse text-left",
  th: cn(F_HUD, "bg-[#1c3a55]/85 px-3 py-2 text-[9.5px] font-semibold uppercase tracking-[0.18em] text-[#9fc3d8]"),
  td: cn(F_HUD, "border-b border-[#1a3350]/70 px-3 py-2.5 align-middle text-[11.5px] font-medium text-[#dfeaf2]"),
  tdDim: cn(F_HUD, "border-b border-[#1a3350]/70 px-3 py-2.5 align-middle text-[11px] text-[#7a99ad]"),
};

/* ------------------------------------------------------------ key-value */

/** One line of the console status strip / detail rows. */
export function HudKV({ k, v, tone = "text-[#eaf7ff]" }: { k: string; v: ReactNode; tone?: string }) {
  return (
    <span className={cn(F_HUD, "inline-flex items-baseline gap-1.5 text-[10.5px] tracking-[0.08em]")}>
      <span className="uppercase text-[#7a99ad]">{k}</span>
      <span className={cn("font-semibold", tone)}>{v}</span>
    </span>
  );
}

export { F_HUD, F_DISPLAY };
