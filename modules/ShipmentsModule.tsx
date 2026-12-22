"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { ArrowClockwise, ArrowFatLineUp, Plus, Umbrella, Wine, X } from "@phosphor-icons/react";
import { ActionButton, ModuleShell } from "@/components/ModuleShell";
import "./skins/shipments.css";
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

/** Label per status, and how far along the route it is (0 to 3). A stopped
 *  parcel stays where it got stuck. */
const STATUS: Record<ShipmentStatus, { label: string; step: number; trouble?: boolean }> = {
  Pending: { label: "Waiting for carrier", step: 0 },
  NotFound: { label: "Not found yet", step: 0 },
  InfoReceived: { label: "Label created", step: 0 },
  InTransit: { label: "In transit", step: 1 },
  AvailableForPickup: { label: "Ready for pickup", step: 2 },
  OutForDelivery: { label: "Out for delivery", step: 2 },
  Delivered: { label: "Delivered", step: 3 },
  DeliveryFailure: { label: "Delivery failed", step: 2, trouble: true },
  Exception: { label: "Problem", step: 1, trouble: true },
  Expired: { label: "No updates", step: 1, trouble: true },
};
const ROUTE = ["Label", "Transit", "Close by", "Home"];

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
  const active = shipments.length - delivered;

  return (
    <ModuleShell
      skin="shp"
      onRemove={() => onRemove(module.id)}
      actions={
        <>
          <ActionButton title="Add shipment" onClick={() => setAdding((a) => !a)}>
            <Plus size={15} />
          </ActionButton>
          <ActionButton title="Refresh now" onClick={() => void load(true)}>
            <ArrowClockwise size={15} />
          </ActionButton>
        </>
      }
    >
      {/* The top of a cardboard box, printed and taped shut. */}
      <header className="shp-lid" title={quota ? `17TRACK: ${quota.remaining} of ${quota.total} lookups left` : undefined}>
        <h3>
          <strong>{active}</strong> {loading ? "tracking" : "on the way"}
        </h3>
        <div className="shp-marks" aria-hidden="true">
          <Wine size={24} weight="fill" />
          <Umbrella size={24} weight="fill" />
          <ArrowFatLineUp size={24} weight="fill" />
        </div>
      </header>

      <div className="shp-labels">
        {error && <p className="shp-note">{error}</p>}
        {!apiKey && <p className="shp-note">Add your 17TRACK key in Settings to track parcels.</p>}
        {adding && (
          <AddForm existing={shipments.map((s) => s.number)} onAdd={addShipment} onCancel={() => setAdding(false)} />
        )}
        {apiKey && shipments.length === 0 && !adding && <p className="shp-note">Empty box. Press + to add a shipment.</p>}
        <ul>
          {ordered.map((s) => (
            <ShippingLabel
              key={s.id}
              shipment={s}
              result={results.get(s.number)}
              open={expanded === s.id}
              onToggle={() => setExpanded((cur) => (cur === s.id ? null : s.id))}
              onRemove={() => removeShipment(s.id)}
              onCarrierChange={(carrier) => setCarrier(s.id, carrier)}
            />
          ))}
        </ul>
      </div>
    </ModuleShell>
  );
}

/** Bar widths drawn from the tracking number, so each label has its own. Only
 *  for looks: it doesn't scan. */
function Barcode({ number }: { number: string }) {
  let x = 0;
  const bars = [...number].flatMap((c) => {
    const n = c.charCodeAt(0);
    return [1 + (n % 3), 1 + ((n >> 2) % 3)].map((w) => {
      const bar = { x, w };
      x += w + 1 + ((n + w) % 2);
      return bar;
    });
  });
  return (
    <svg className="shp-barcode" viewBox={`0 0 ${x || 1} 10`} preserveAspectRatio="none" aria-hidden="true">
      {bars.map((b) => (
        <rect key={b.x} x={b.x} width={b.w} height={10} />
      ))}
    </svg>
  );
}

function ShippingLabel({
  shipment,
  result,
  open,
  onToggle,
  onRemove,
  onCarrierChange,
}: {
  shipment: Shipment;
  result?: ShipmentResult;
  open: boolean;
  onToggle: () => void;
  onRemove: () => void;
  onCarrierChange: (carrier: number) => void;
}) {
  const st = STATUS[result?.status ?? "Pending"];
  const latest = result?.events[0];
  const carrier =
    result?.carrierName ?? (shipment.carrier ? carrierName(shipment.carrier) : "detecting carrier");
  const done = result?.status === "Delivered";
  const detail = result?.error
    ? result.error
    : latest
    ? [latest.description, latest.location].filter(Boolean).join(", ")
    : result
    ? "No events yet. Carriers can take a day to publish the first scan."
    : "";

  return (
    <li className="shp-label" data-done={done || undefined} data-trouble={st.trouble || undefined}>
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
        className="no-drag cursor-pointer"
        title={open ? "Hide history" : "Show history"}
      >
        <div className="shp-to">
          <h4>{shipment.label || shipment.number}</h4>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            onMouseDown={(e) => e.stopPropagation()}
            title="Remove shipment"
            aria-label="Remove shipment"
          >
            <X size={12} weight="bold" />
          </button>
        </div>
        <ol className="shp-route" aria-label={st.label}>
          {ROUTE.map((stop, i) => (
            <li key={stop} data-on={i <= st.step || undefined} data-here={i === st.step || undefined} title={stop} />
          ))}
        </ol>
        <div className="shp-status">
          <b>{st.label}</b>
          {latest?.time && <time>{relativeTime(latest.time)}</time>}
        </div>
        {detail && <p style={open ? { display: "block" } : undefined}>{detail}</p>}
        <Barcode number={shipment.number} />
        <div className="shp-number">
          <span>{shipment.number}</span>
          <span>{carrier}</span>
        </div>
      </div>

      {/* When 17TRACK refused the number (usually: carrier not detected),
          let the user pick the carrier right here instead of re-adding it. */}
      {result?.error && (
        <label className="no-drag shell-field" onMouseDown={(e) => e.stopPropagation()}>
          Carrier
          <CarrierSelect value={shipment.carrier} onChange={onCarrierChange} />
        </label>
      )}

      {open && result && result.events.length > 1 && (
        <ol className="shp-history">
          {result.events.slice(1).map((ev, i) => (
            <li key={i}>
              <time>{ev.time ? relativeTime(ev.time) : ""}</time>
              <span>{[ev.description, ev.location].filter(Boolean).join(", ")}</span>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function CarrierSelect({ value, onChange }: { value: number; onChange: (carrier: number) => void }) {
  return (
    <select value={value} onClick={(e) => e.stopPropagation()} onChange={(e) => onChange(Number(e.target.value))}>
      {CARRIERS.map((c) => (
        <option key={c.code} value={c.code}>
          {c.name}
        </option>
      ))}
    </select>
  );
}

function AddForm({
  existing,
  onAdd,
  onCancel,
}: {
  existing: string[];
  onAdd: (s: Omit<Shipment, "id">) => void;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState("");
  const [number, setNumber] = useState("");
  const [carrier, setCarrier] = useState(0);
  const normalized = normalizeNumber(number);
  const duplicate = existing.includes(normalized);
  const valid = isValidNumber(normalized) && !duplicate;

  const submit = () => {
    if (!valid) return;
    onAdd({ label: label.trim(), number: normalized, carrier });
  };

  return (
    <form
      className="no-drag shp-form"
      onMouseDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label className="shell-field">
        What is it?
        <input autoFocus placeholder="Sneakers" value={label} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label className="shell-field">
        Tracking number
        <input
          className="mono"
          value={number}
          onChange={(e) => setNumber(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      <label className="shell-field">
        Carrier
        <CarrierSelect value={carrier} onChange={setCarrier} />
      </label>
      <p>
        {duplicate ? "Already in this panel." : "A new number uses 1 of your 17TRACK lookups."}
      </p>
      <div className="shell-buttons">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" disabled={!valid}>
          Track it
        </button>
      </div>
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
