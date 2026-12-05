"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { useIsDark } from "@/lib/useIsDark";
import { SETTINGS_CHANGED_EVENT } from "@/lib/clientState";
import {
  CARRIERS,
  isValidNumber,
  normalizeNumber,
  type ShipmentQuota,
  type ShipmentResult,
  type ShipmentStatus,
} from "@/lib/shipments";

// 17TRACK itself only re-polls a carrier every 6–12 h, so anything faster
// than this would just re-read the same data.
const REFRESH_MS = 30 * 60 * 1000;
const PENDING_RETRY_MS = 45_000;

/** A shipment the user added to this panel. Lives in the module config. */
interface Shipment {
  id: string;
  label: string;
  number: string;
  /** 17TRACK carrier code, 0 = auto-detect. */
  carrier: number;
}

/** Kraft-cardboard palette: a kraft header with a parcel-tape stripe under
 *  it. Light = the list on white, like a label stuck on the box; dark = the
 *  same box in shadow. */
const S_LIGHT = {
  bg: "#ffffff",
  headerBg: "#ead9bf",
  border: "#dcc6a5",
  rowBorder: "#efe4d4",
  rowHover: "#faf4ea",
  text: "#3a2817",
  textMuted: "#6f5538",
  textFaint: "#9c8263",
  accent: "#a8642c",
  error: "#b42318",
  tape: "#d9826f",
  formBg: "#efe2cd",
};
const S_DARK = {
  bg: "#241a10",
  headerBg: "#33251a",
  border: "#4b3826",
  rowBorder: "#4b3826",
  rowHover: "#2c2014",
  text: "#f3e6d1",
  textMuted: "#cdb08a",
  textFaint: "#9a7f5f",
  accent: "#e0a95f",
  error: "#f87171",
  tape: "#d4786a",
  formBg: "#2a1e13",
};
type Palette = typeof S_LIGHT;

/** Label + color per status. Colors read the same in both themes. */
const STATUS: Record<ShipmentStatus, { label: string; color: string }> = {
  Pending: { label: "Waiting for carrier", color: "#9ca3af" },
  NotFound: { label: "Not found yet", color: "#9ca3af" },
  InfoReceived: { label: "Label created", color: "#a78bfa" },
  InTransit: { label: "In transit", color: "#3b82f6" },
  AvailableForPickup: { label: "Ready for pickup", color: "#f59e0b" },
  OutForDelivery: { label: "Out for delivery", color: "#06b6d4" },
  Delivered: { label: "Delivered", color: "#22c55e" },
  DeliveryFailure: { label: "Delivery failed", color: "#ef4444" },
  Exception: { label: "Problem", color: "#ef4444" },
  Expired: { label: "No updates", color: "#9ca3af" },
};

/** Delivered parcels sink to the bottom; everything else keeps the user's order. */
const isDone = (r?: ShipmentResult) => r?.status === "Delivered";

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!then) return "";
  const now = new Date();
  const d = new Date(then);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(undefined, { day: "2-digit", month: "short" });
  }
  return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "2-digit" });
}

function carrierName(code: number): string {
  return CARRIERS.find((c) => c.code === code)?.name ?? `carrier ${code}`;
}

export default function ShipmentsModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const P = useIsDark() ? S_DARK : S_LIGHT;
  const shipments = useMemo(
    () => (module.config.shipments as Shipment[] | undefined) ?? [],
    [module.config.shipments]
  );
  const [apiKey, setApiKey] = useState(() => loadSettings().track17Key);
  const [results, setResults] = useState<Map<string, ShipmentResult>>(new Map());
  const [quota, setQuota] = useState<ShipmentQuota | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (force = false) => {
      if (!apiKey || shipments.length === 0) {
        setError(null);
        return;
      }
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/shipments/track", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            key: apiKey,
            force,
            shipments: shipments.map((s) => ({ number: s.number, carrier: s.carrier })),
          }),
          signal: ctrl.signal,
        });
        const data = (await res.json().catch(() => ({}))) as {
          results?: ShipmentResult[];
          quota?: ShipmentQuota | null;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        setResults(new Map((data.results ?? []).map((r) => [r.number, r])));
        setQuota(data.quota ?? null);
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setError((err as Error).message);
        return false;
      } finally {
        if (abortRef.current === ctrl) setLoading(false);
      }
    },
    [apiKey, shipments]
  );

  useAutoRefresh(load, { intervalMs: REFRESH_MS, errorMs: 60_000 });

  // A freshly registered number stays Pending until 17TRACK finishes its
  // first lookup, which usually takes under a minute. Poll until it resolves
  // instead of waiting for the regular refresh.
  const hasPending = useMemo(
    () => [...results.values()].some((r) => r.status === "Pending"),
    [results]
  );
  useEffect(() => {
    if (!hasPending) return;
    const t = setTimeout(() => void load(), PENDING_RETRY_MS);
    return () => clearTimeout(t);
  }, [hasPending, results, load]);

  useEffect(() => {
    const onChange = () => setApiKey(loadSettings().track17Key);
    window.addEventListener(SETTINGS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, onChange);
  }, []);

  // Adding/removing a shipment or changing the key re-tracks right away.
  // The first render is covered by useAutoRefresh's initial load.
  const initialRef = useRef(true);
  useEffect(() => {
    if (initialRef.current) {
      initialRef.current = false;
      return;
    }
    void load();
  }, [load]);

  const save = (next: Shipment[]) => onUpdateConfig(module.id, { ...module.config, shipments: next });

  const addShipment = (s: Omit<Shipment, "id">) => {
    save([...shipments, { ...s, id: `s_${Date.now().toString(36)}` }]);
    setAdding(false);
  };

  const removeShipment = (id: string) => {
    if (expanded === id) setExpanded(null);
    save(shipments.filter((s) => s.id !== id));
  };

  const setCarrier = (id: string, carrier: number) =>
    save(shipments.map((s) => (s.id === id ? { ...s, carrier } : s)));

  const ordered = useMemo(() => {
    const open = shipments.filter((s) => !isDone(results.get(s.number)));
    const done = shipments.filter((s) => isDone(results.get(s.number)));
    return [...open, ...done];
  }, [shipments, results]);

  const delivered = shipments.filter((s) => isDone(results.get(s.number))).length;
  const meta =
    shipments.length === 0
      ? "none"
      : delivered
      ? `${shipments.length - delivered} active · ${delivered} delivered`
      : `${shipments.length} active`;

  return (
    <div
      className="panel group h-full w-full cursor-move flex flex-col"
      style={{ background: P.bg, border: `1px solid ${P.border}` }}
    >
      <div
        className="panel-header shrink-0"
        style={{
          background: P.headerBg,
          // Parcel-tape stripe across the bottom of the header.
          borderBottom: `3px solid ${P.tape}`,
          color: P.textMuted,
        }}
      >
        <span className="panel-header-tag shrink-0" style={{ color: P.text }}>
          {module.title || "Shipments"}
        </span>
        <span className="panel-header-meta mono truncate min-w-0" style={{ color: P.textFaint }}>
          {meta}
        </span>
        {/* Fades out on hover so the action buttons don't sit on top of it. */}
        <span
          className="panel-header-meta mono ml-auto transition-opacity group-hover:opacity-0"
          style={{ color: loading ? P.accent : P.textFaint }}
          title={quota ? `17TRACK: ${quota.used} of ${quota.total} registrations used` : undefined}
        >
          {loading
            ? "tracking"
            : quota
            ? `${quota.remaining} left`
            : ""}
        </span>
      </div>

      <div className="relative flex-1 min-h-0 overflow-y-auto" style={{ background: P.bg }}>
        {error && (
          <div
            className="m-3 px-3 py-2 text-xs rounded-md"
            style={{ color: P.error, background: `${P.error}18`, border: `1px solid ${P.error}44` }}
          >
            {error}
          </div>
        )}
        {apiKey && shipments.length === 0 && !adding && (
          <div className="px-3 pt-3 text-center text-xs" style={{ color: P.textFaint }}>
            No shipments yet. Hover and press + to add one.
          </div>
        )}

        <ul>
          {ordered.map((s) => (
            <ShipmentRow
              key={s.id}
              shipment={s}
              result={results.get(s.number)}
              open={expanded === s.id}
              onToggle={() => setExpanded((cur) => (cur === s.id ? null : s.id))}
              onRemove={() => removeShipment(s.id)}
              onCarrierChange={(carrier) => setCarrier(s.id, carrier)}
              P={P}
            />
          ))}
        </ul>

        {adding && (
          <AddForm
            existing={shipments.map((s) => s.number)}
            onAdd={addShipment}
            onCancel={() => setAdding(false)}
            P={P}
          />
        )}
      </div>

      <div className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 transition-opacity z-10 flex items-center gap-1">
        <IconButton title="Add shipment" onClick={() => setAdding((a) => !a)} P={P} className="text-lg">
          +
        </IconButton>
        <IconButton title="Refresh now" onClick={() => void load(true)} P={P} className="text-xs">
          ↻
        </IconButton>
        <IconButton title="Remove module" onClick={() => onRemove(module.id)} P={P} className="text-lg">
          ×
        </IconButton>
      </div>
    </div>
  );
}

function IconButton({
  title,
  onClick,
  P,
  className,
  children,
}: {
  title: string;
  onClick: () => void;
  P: Palette;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onMouseDown={(e) => e.stopPropagation()}
      className={`no-drag w-7 h-7 flex items-center justify-center rounded-md transition-colors leading-none ${className ?? ""}`}
      style={{ color: P.textMuted }}
      title={title}
    >
      {children}
    </button>
  );
}

function ShipmentRow({
  shipment,
  result,
  open,
  onToggle,
  onRemove,
  onCarrierChange,
  P,
}: {
  shipment: Shipment;
  result?: ShipmentResult;
  open: boolean;
  onToggle: () => void;
  onRemove: () => void;
  onCarrierChange: (carrier: number) => void;
  P: Palette;
}) {
  const st = STATUS[result?.status ?? "Pending"];
  const latest = result?.events[0];
  const carrier =
    result?.carrierName ?? (shipment.carrier ? carrierName(shipment.carrier) : "detecting carrier");
  const done = result?.status === "Delivered";
  const detail = result?.error
    ? result.error
    : latest
    ? [latest.description, latest.location].filter(Boolean).join(" — ")
    : result
    ? "No events yet. Carriers can take a day to publish the first scan."
    : "";

  return (
    <li style={{ borderBottom: `1px solid ${P.rowBorder}`, opacity: done ? 0.6 : 1 }}>
      <div
        role="button"
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        className="no-drag group/row relative px-3 py-2 cursor-pointer min-w-0 transition-colors hover:bg-[var(--row-hover)]"
        style={{ "--row-hover": P.rowHover } as React.CSSProperties}
        title={open ? "Hide history" : "Show history"}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: st.color }} />
          <span className="text-[13px] font-semibold truncate flex-1" style={{ color: P.text }}>
            {shipment.label || shipment.number}
          </span>
          {/* Slides left on hover to make room for the remove button, so at
              rest the pill lines up with the time below it. */}
          <span
            className="text-[11px] font-medium px-1.5 py-0.5 rounded shrink-0 transition-[margin] group-hover/row:mr-6"
            style={{ color: st.color, background: `${st.color}1f` }}
          >
            {st.label}
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            onMouseDown={(e) => e.stopPropagation()}
            className="no-drag absolute right-2 top-2 w-5 h-5 flex items-center justify-center rounded opacity-0 group-hover/row:opacity-100 transition-opacity text-base leading-none"
            style={{ color: P.textFaint }}
            title="Remove shipment"
          >
            ×
          </button>
        </div>
        <div className="flex items-center gap-2 mt-0.5 pl-3.5 min-w-0 text-[11px]">
          <span className="mono truncate" style={{ color: P.textFaint }}>
            {carrier} · {shipment.number}
          </span>
          {latest?.time && (
            <span className="mono shrink-0 ml-auto tabular-nums" style={{ color: P.textFaint }}>
              {relativeTime(latest.time)}
            </span>
          )}
        </div>
        {detail && (
          <div
            className={`mt-0.5 pl-3.5 text-[12px] ${open ? "" : "truncate"}`}
            style={{ color: result?.error ? P.error : P.textMuted }}
          >
            {detail}
          </div>
        )}
      </div>

      {/* When 17TRACK refused the number (usually: carrier not detected),
          let the user pick the carrier right here instead of re-adding it. */}
      {result?.error && (
        <div className="no-drag flex items-center gap-2 px-3 pb-2 pl-6 text-[12px]" onMouseDown={(e) => e.stopPropagation()}>
          <span style={{ color: P.textMuted }}>Carrier:</span>
          <select
            className="rounded px-1.5 py-0.5 text-[12px] cursor-pointer"
            style={{ background: P.bg, color: P.text, border: `1px solid ${P.border}` }}
            value={shipment.carrier}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => onCarrierChange(Number(e.target.value))}
          >
            {CARRIERS.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {open && result && result.events.length > 1 && (
        <ol className="pb-2 pl-6 pr-3">
          {result.events.slice(1).map((ev, i) => (
            <li key={i} className="flex gap-2 py-1 text-[12px] min-w-0" style={{ borderTop: `1px dashed ${P.rowBorder}` }}>
              <span className="mono shrink-0 tabular-nums w-14" style={{ color: P.textFaint }}>
                {ev.time ? relativeTime(ev.time) : ""}
              </span>
              <span className="min-w-0" style={{ color: P.textMuted }}>
                {ev.description}
                {ev.location && <span style={{ color: P.textFaint }}> — {ev.location}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function AddForm({
  existing,
  onAdd,
  onCancel,
  P,
}: {
  existing: string[];
  onAdd: (s: Omit<Shipment, "id">) => void;
  onCancel: () => void;
  P: Palette;
}) {
  const [label, setLabel] = useState("");
  const [number, setNumber] = useState("");
  const [carrier, setCarrier] = useState(0);
  const normalized = normalizeNumber(number);
  const duplicate = existing.includes(normalized);
  const valid = isValidNumber(normalized) && !duplicate;
  const inputStyle = { background: P.bg, borderColor: P.border, color: P.text };

  const submit = () => {
    if (!valid) return;
    onAdd({ label: label.trim(), number: normalized, carrier });
  };

  return (
    <form
      className="no-drag m-3 p-3 rounded-md flex flex-col gap-2"
      style={
        {
          border: `1px dashed ${P.border}`,
          background: P.formBg,
          // Kraft-colored focus ring instead of the app's blue one.
          "--accent": P.accent,
          "--accent-dim": `${P.accent}33`,
        } as React.CSSProperties
      }
      onMouseDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <input
        autoFocus
        className="field-input"
        style={inputStyle}
        placeholder="What is it? (e.g. sneakers)"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
      />
      <input
        className="field-input mono"
        style={inputStyle}
        placeholder="Tracking number"
        value={number}
        onChange={(e) => setNumber(e.target.value)}
        spellCheck={false}
        autoComplete="off"
      />
      <select
        className="field-input"
        style={inputStyle}
        value={carrier}
        onChange={(e) => setCarrier(Number(e.target.value))}
      >
        {CARRIERS.map((c) => (
          <option key={c.code} value={c.code}>
            {c.name}
          </option>
        ))}
      </select>
      {duplicate && (
        <span className="text-[11px]" style={{ color: P.error }}>
          Already in this panel.
        </span>
      )}
      <div className="flex gap-2 justify-end">
        <button
          type="button"
          onClick={onCancel}
          className="btn btn-ghost h-8 text-xs"
          style={{ borderColor: P.border, color: P.textMuted }}
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!valid}
          className="btn btn-primary h-8 text-xs"
          style={{ background: P.accent, color: P.bg }}
        >
          Track
        </button>
      </div>
      <span className="text-[11px]" style={{ color: P.textFaint }}>
        Adding a new number uses 1 unit of 17TRACK quota.
      </span>
    </form>
  );
}

function ShipmentsRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/shipments.png" alt="Shipments" width={26} height={26} className="pointer-events-none" draggable={false} />;
}

export const shipmentsModule: ModuleDescriptor = {
  type: "shipments",
  label: "Shipment tracking",
  defaultTitle: "Shipments",
  defaultConfig: () => ({ shipments: [] }),
  RailIcon: ShipmentsRailIcon,
  Component: ShipmentsModule,
};
