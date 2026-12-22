"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { ArrowClockwise, Plus, X } from "@phosphor-icons/react";
import { ActionButton, C, Empty, ModuleCard, Notice } from "@/components/ModuleCard";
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
  const details = [
    delivered && `${delivered} delivered`,
    quota && `${quota.remaining} lookups left`,
  ].filter(Boolean);

  return (
    <ModuleCard
      tone="shipments"
      title={module.title || "Shipments"}
      subtitle={details.join(", ") || "Parcel tracking"}
      stat={active}
      unit={active === 1 ? "on the way" : "on their way"}
      loading={loading}
      // Parcel tape across the edge of the box.
      divider={<div className="mod-tape" />}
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
      {error && <Notice danger>{error}</Notice>}
      {!apiKey && <Empty>Add your 17TRACK key in Settings to track parcels.</Empty>}
      {adding && (
        <AddForm existing={shipments.map((s) => s.number)} onAdd={addShipment} onCancel={() => setAdding(false)} />
      )}
      {apiKey && shipments.length === 0 && !adding && <Empty>No shipments yet. Press + to add one.</Empty>}
      <ul className="mod-list mod-list-tiles">
        {ordered.map((s) => (
          <ShipmentRow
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
    </ModuleCard>
  );
}

function ShipmentRow({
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
    <li className={done ? "mod-row group/row" : "mod-row mod-tile group/row"}>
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
        <div className="mod-line">
          <i className="mod-dot" style={{ background: st.color }} />
          <span className="truncate flex-1">
            <b>{st.label}</b>
          </span>
          {latest?.time && <time>{relativeTime(latest.time)}</time>}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            onMouseDown={(e) => e.stopPropagation()}
            className="mod-row-x"
            title="Remove shipment"
            aria-label="Remove shipment"
          >
            <X size={12} />
          </button>
        </div>
        <div className="mod-strong truncate">{shipment.label || shipment.number}</div>
        {detail && (
          <div className={open ? "mod-text mod-text-full" : "mod-text"} style={result?.error ? { color: C.danger } : undefined}>
            {detail}
          </div>
        )}
        <div className="mod-line mod-foot">
          <span className="truncate">
            {carrier}, <span className="mono">{shipment.number}</span>
          </span>
        </div>
      </div>

      {/* When 17TRACK refused the number (usually: carrier not detected),
          let the user pick the carrier right here instead of re-adding it. */}
      {result?.error && (
        <label className="no-drag mod-field" onMouseDown={(e) => e.stopPropagation()}>
          Carrier
          <CarrierSelect value={shipment.carrier} onChange={onCarrierChange} />
        </label>
      )}

      {open && result && result.events.length > 1 && (
        <ol className="mod-history">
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
      className="no-drag mod-form"
      onMouseDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label className="mod-field">
        What is it?
        <input autoFocus placeholder="Sneakers" value={label} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label className="mod-field">
        Tracking number
        <input
          className="mono"
          value={number}
          onChange={(e) => setNumber(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      <label className="mod-field">
        Carrier
        <CarrierSelect value={carrier} onChange={setCarrier} />
      </label>
      <p style={duplicate ? { color: C.danger } : undefined}>
        {duplicate ? "Already in this panel." : "A new number uses 1 of your 17TRACK lookups."}
      </p>
      <div className="mod-buttons">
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
