"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { DotsThree, X } from "@phosphor-icons/react";

/**
 * The shared look of every list module: a plain top with a title and one big
 * number, then the module's own color from the curve down. Styles live in
 * globals.css under `.mod`; `tone` only picks a hue there.
 */
export type Tone = "gmail" | "calendar" | "github" | "hf" | "redmine" | "fleet" | "shipments" | "media";

/** The card's colors, for inline styles. They follow the tone and the theme. */
export const C = {
  bg: "var(--m-bg)",
  top: "var(--m-top)",
  line: "var(--m-line)",
  soft: "var(--m-soft)",
  text: "var(--m-ink)",
  muted: "var(--m-muted)",
  accent: "var(--m-accent)",
  danger: "var(--m-danger)",
} as const;

export function ModuleCard({
  tone,
  title,
  subtitle,
  stat,
  unit,
  statTitle,
  loading,
  divider,
  actions,
  onRemove,
  scrollRef,
  children,
}: {
  tone: Tone;
  title: string;
  subtitle?: ReactNode;
  /** The one number worth reading from across the room; null while unknown. */
  stat: number | string | null;
  unit: string;
  statTitle?: string;
  loading?: boolean;
  /** Drawn between the plain top and the colored body. */
  divider?: ReactNode;
  actions?: ReactNode;
  onRemove: () => void;
  scrollRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  return (
    <div className="panel mod group h-full w-full cursor-move" data-tone={tone}>
      <header className="mod-head">
        <div className="mod-title">
          <h3>{title}</h3>
          {loading && <span className="mod-loading">updating</span>}
        </div>
        {subtitle && <p className="mod-sub">{subtitle}</p>}
        <div className="mod-stat" title={statTitle}>
          <strong>{stat ?? "–"}</strong>
          <span>{unit}</span>
        </div>
        {divider ?? <div className="mod-gap" />}
      </header>
      <div ref={scrollRef} className="mod-body">
        {children}
      </div>
      <div className="mod-actions no-drag" onMouseDown={(e) => e.stopPropagation()}>
        {actions}
        <ActionButton title="Remove module" onClick={onRemove}>
          <X size={15} />
        </ActionButton>
      </div>
    </div>
  );
}

export function ActionButton({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {children}
    </button>
  );
}

/** The "⋯" button and its popover. Closes on any click outside. */
export function CardMenu({
  title,
  width = 200,
  children,
}: {
  title: string;
  width?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onClick);
    return () => window.removeEventListener("mousedown", onClick);
  }, [open]);

  return (
    <div ref={ref} className="relative no-drag">
      <ActionButton title={title} onClick={() => setOpen((o) => !o)}>
        <DotsThree size={18} weight="bold" />
      </ActionButton>
      {open && (
        <div
          className="mod-menu"
          style={{ width }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function MenuCheck({
  label,
  hint,
  checked,
  onChange,
  type = "checkbox",
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  type?: "checkbox" | "radio";
}) {
  return (
    <label className="mod-check">
      <input type={type} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
      {hint && <small>{hint}</small>}
    </label>
  );
}

/** Account picker shared by the Google modules. */
export function AccountChecks({
  configured,
  selected,
  onChange,
}: {
  configured: string[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  return (
    <>
      <h4>Accounts</h4>
      {configured.length === 0 && <p>None configured</p>}
      {configured.map((label) => (
        <MenuCheck
          key={label}
          label={label}
          checked={selected.includes(label)}
          onChange={(on) => onChange(on ? [...selected, label] : selected.filter((l) => l !== label))}
        />
      ))}
    </>
  );
}

export function Notice({ children, danger }: { children: ReactNode; danger?: boolean }) {
  return <div className={danger ? "mod-notice mod-notice-danger" : "mod-notice"}>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="mod-empty">{children}</p>;
}

export function SectionTitle({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <h4 className="mod-section">
      {children}
      {count !== undefined && <span>{count}</span>}
    </h4>
  );
}

/** Last row of an endless list: seeing it loads the next page. */
export function LoadMore({ ref, loading }: { ref: RefObject<HTMLDivElement | null>; loading: boolean }) {
  return (
    <div ref={ref} className="mod-more">
      {loading ? "loading more" : ""}
    </div>
  );
}

const CURVE_POINTS = 72;
/** How far one item spreads along the curve, as a share of its width. */
const CURVE_SPREAD = 0.035;

/**
 * How the items spread over time, as a curve from `from` to `to`. It is both a
 * small chart and the edge where the module's color starts.
 */
export function ActivityCurve({
  times,
  from,
  to,
  title,
}: {
  times: number[];
  from: number;
  to: number;
  title: string;
}) {
  const at = to > from ? times.map((t) => (t - from) / (to - from)).filter((x) => x >= 0 && x <= 1) : [];
  // Each item is a small bump; stacked, they make a smooth hill per busy spell.
  const heights = Array.from({ length: CURVE_POINTS }, (_, i) => {
    const x = i / (CURVE_POINTS - 1);
    return at.reduce((sum, t) => sum + Math.exp(-(((x - t) / CURVE_SPREAD) ** 2) / 2), 0);
  });
  const top = Math.max(...heights) || 1;
  // A floor of 4 keeps the edge visible where nothing happened.
  const line = heights
    .map((v, i) => `${i ? "L" : "M"}${((i / (CURVE_POINTS - 1)) * 100).toFixed(2)} ${(24 - (v / top) * 22).toFixed(2)}`)
    .join("");
  return (
    <div className="mod-curve" title={title}>
      <svg viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
        <path className="fill" d={`${line}V28H0Z`} />
        <path className="line" d={line} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

/** Curve for a feed already on screen: from its oldest item until now. */
export function FeedCurve({ dates, noun, now }: { dates: string[]; noun: string; now: number }) {
  const times = dates.map((d) => Date.parse(d)).filter((t) => t > 0);
  const oldest = times.length ? Math.min(...times) : now;
  const since = new Date(oldest).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return <ActivityCurve times={times} from={oldest} to={now} title={`${noun} since ${since}`} />;
}
