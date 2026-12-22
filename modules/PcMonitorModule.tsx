"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { useIsDark } from "@/lib/useIsDark";
import type { PcResult, PcStatus } from "@/lib/pcmonitor";
import { PCMON_DEFAULT_PORT, PCMON_DEFAULT_TZ, isValidHost } from "@/lib/pcmonitorShared";
import {
  CATEGORIES,
  DISTRIBUTORS,
  pricePerKwh,
  type Category,
  type Distributor,
  type TariffData,
} from "@/lib/tariffShared";

// The agent samples every 10 s; refreshing a bit slower keeps the live
// wattage moving without hammering anything.
const REFRESH_MS = 15 * 1000;
/** The server caches the tariff for 12 h; this only picks up a new month. */
const TARIFF_REFRESH_MS = 60 * 60 * 1000;
const DEFAULT_DISTRIBUTOR: Distributor = "edenor";
const DEFAULT_CATEGORY: Category = "R4";
const DISTRIBUTOR_NAME: Record<Distributor, string> = { edenor: "Edenor", edesur: "Edesur" };

const pesos = new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 0 });

/** Cost of some energy used in a given "YYYY-MM"; null without a tariff. */
type CostOf = (month: string, kwh: number) => string | null;

/** A machine the user added to this panel. Lives in the module config. */
interface Pc {
  id: string;
  label: string;
  host: string;
  port: number;
}

/** Electricity-meter palette: graphite case, amber readout. */
const M_LIGHT = {
  bg: "#ffffff",
  headerBg: "#f3f4f6",
  border: "#e2e4e8",
  rowBorder: "#eef0f3",
  rowHover: "#f8f9fb",
  sectionBg: "#f8f9fb",
  text: "#16181d",
  textMuted: "#5d6470",
  textFaint: "#979dab",
  accent: "#c2410c",
  stripe: "#f59e0b",
  error: "#b42318",
};
const M_DARK = {
  bg: "#101216",
  headerBg: "#171a20",
  border: "#262a33",
  rowBorder: "#20242c",
  rowHover: "#151820",
  sectionBg: "#13161c",
  text: "#e6e8ee",
  textMuted: "#a0a8b8",
  textFaint: "#687083",
  accent: "#fbbf24",
  stripe: "#f59e0b",
  error: "#f87171",
};
type Palette = typeof M_LIGHT;

const STATUS: Record<PcStatus | "checking", { label: string; color: string }> = {
  online: { label: "On", color: "#22c55e" },
  "no-agent": { label: "On · no agent", color: "#22c55e" },
  offline: { label: "Off", color: "#9ca3af" },
  checking: { label: "Checking", color: "#9ca3af" },
};

const targetKey = (host: string, port: number) => `${host}:${port}`;

function fmtBytes(n: number | null | undefined): string {
  if (!n) return "?";
  const gib = n / 2 ** 30;
  if (gib >= 1000) return `${(gib / 1024).toFixed(1)} TB`;
  return `${Math.round(gib)} GB`;
}

function fmtKwh(kwh: number): string {
  return kwh < 10 ? kwh.toFixed(2) : kwh < 100 ? kwh.toFixed(1) : Math.round(kwh).toString();
}

function fmtUptime(s: number | null | undefined): string {
  if (!s) return "";
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  if (d) return `${d}d ${h}h`;
  const m = Math.floor((s % 3_600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

/** "2026-12" → "December" in the viewer's language. */
function monthName(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  if (!y || !m) return ym;
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });
}

/** Trim vendor noise so the CPU fits on the summary line. */
function shortCpu(model: string): string {
  return model
    .replace(/\((R|TM)\)/gi, "")
    .replace(/\b(CPU|Processor)\b/gi, "")
    .replace(/\d+-Core/gi, "")
    .replace(/@.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function shortGpu(name: string): string {
  return name.replace(/^NVIDIA\s+/i, "").replace(/^GeForce\s+/i, "").trim();
}

/** "2× RTX 3090" instead of the same name twice. */
function gpuSummary(gpus: { name: string }[]): string {
  const counts = new Map<string, number>();
  for (const g of gpus) counts.set(shortGpu(g.name), (counts.get(shortGpu(g.name)) ?? 0) + 1);
  return [...counts].map(([n, c]) => (c > 1 ? `${c}× ${n}` : n)).join(" + ");
}

export default function PcMonitorModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const P = useIsDark() ? M_DARK : M_LIGHT;
  const pcs = useMemo(() => (module.config.pcs as Pc[] | undefined) ?? [], [module.config.pcs]);
  const distributor = DISTRIBUTORS.find((d) => d === module.config.distributor) ?? DEFAULT_DISTRIBUTOR;
  const category = CATEGORIES.find((c) => c.key === module.config.category)?.key ?? DEFAULT_CATEGORY;
  const tz = typeof module.config.tz === "string" ? module.config.tz : PCMON_DEFAULT_TZ;

  const [results, setResults] = useState<Map<string, PcResult>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [tariff, setTariff] = useState<TariffData | null>(null);
  const loadTariff = useCallback(async () => {
    try {
      const res = await fetch("/api/pcmonitor/tariff");
      if (!res.ok) return false;
      setTariff((await res.json()) as TariffData);
    } catch {
      return false;
    }
  }, []);
  useAutoRefresh(loadTariff, { intervalMs: TARIFF_REFRESH_MS, errorMs: 60_000 });

  const costOf = useCallback<CostOf>(
    (month, kwh) => {
      const price = tariff && pricePerKwh(tariff, month, distributor, category);
      return price ? pesos.format(kwh * price) : null;
    },
    [tariff, distributor, category]
  );

  const load = useCallback(async () => {
    if (pcs.length === 0) {
      setError(null);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/pcmonitor/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tz, pcs: pcs.map((p) => ({ host: p.host, port: p.port })) }),
        signal: ctrl.signal,
      });
      const data = (await res.json().catch(() => ({}))) as { results?: PcResult[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setResults(new Map((data.results ?? []).map((r) => [targetKey(r.host, r.port), r])));
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      return false;
    } finally {
      if (abortRef.current === ctrl) setLoading(false);
    }
  }, [pcs, tz]);

  useAutoRefresh(load, { intervalMs: REFRESH_MS, errorMs: 30_000 });

  // Adding or removing a PC re-checks right away; the first render is
  // covered by useAutoRefresh's initial load.
  const initialRef = useRef(true);
  useEffect(() => {
    if (initialRef.current) {
      initialRef.current = false;
      return;
    }
    void load();
  }, [load]);

  const save = (patch: Record<string, unknown>) => onUpdateConfig(module.id, { ...module.config, ...patch });

  const addPc = (pc: Omit<Pc, "id">) => {
    save({ pcs: [...pcs, { ...pc, id: `pc_${Date.now().toString(36)}` }] });
    setAdding(false);
  };

  const removePc = (id: string) => {
    if (expanded === id) setExpanded(null);
    save({ pcs: pcs.filter((p) => p.id !== id) });
  };

  const resultFor = (p: Pc) => results.get(targetKey(p.host, p.port));
  const live = pcs.map(resultFor).filter((r): r is PcResult => !!r);
  const on = live.filter((r) => r.status !== "offline").length;
  const totalWatts = live.reduce((s, r) => s + (r.power?.watts ?? 0), 0);
  const metered = live.filter((r) => r.energy);
  const monthKwh = metered.reduce((s, r) => s + (r.energy?.monthKwh ?? 0), 0);
  const month = metered[0]?.energy?.month;

  const meta = pcs.length === 0 ? "none" : results.size === 0 ? `${pcs.length} PCs` : `${on} on · ${pcs.length - on} off`;

  return (
    <div
      className="panel group h-full w-full cursor-move flex flex-col"
      style={{ background: P.bg, border: `1px solid ${P.border}` }}
    >
      <div
        className="panel-header shrink-0"
        style={{ background: P.headerBg, borderBottom: `2px solid ${P.stripe}`, color: P.textMuted }}
      >
        <span className="panel-header-tag shrink-0" style={{ color: P.text }}>
          {module.title || "PC Monitor"}
        </span>
        <span className="panel-header-meta mono truncate min-w-0" style={{ color: P.textFaint }}>
          {meta}
        </span>
        <span
          className="panel-header-meta mono ml-auto tabular-nums transition-opacity group-hover:opacity-0"
          style={{ color: loading && results.size === 0 ? P.textFaint : P.accent }}
          title="Live CPU + GPU draw across every PC"
        >
          {results.size === 0 ? (loading ? "checking" : "") : totalWatts ? `${Math.round(totalWatts)} W` : ""}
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
        {pcs.length === 0 && !adding && (
          <div className="px-3 pt-3 text-center text-xs" style={{ color: P.textFaint }}>
            No PCs yet. Hover and press + to add one by IP.
          </div>
        )}

        <ul>
          {pcs.map((pc) => (
            <PcRow
              key={pc.id}
              pc={pc}
              result={resultFor(pc)}
              open={expanded === pc.id}
              onToggle={() => setExpanded((cur) => (cur === pc.id ? null : pc.id))}
              onRemove={() => removePc(pc.id)}
              costOf={costOf}
              P={P}
            />
          ))}
        </ul>

        {adding && (
          <AddForm
            existing={pcs.map((p) => targetKey(p.host, p.port))}
            onAdd={addPc}
            onCancel={() => setAdding(false)}
            P={P}
          />
        )}
      </div>

      {pcs.length > 0 && (
        <Footer
          month={month}
          monthKwh={metered.length ? monthKwh : null}
          distributor={distributor}
          category={category}
          costOf={costOf}
          onChange={save}
          P={P}
        />
      )}

      <div className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 transition-opacity z-10 flex items-center gap-1">
        <IconButton title="Add PC" onClick={() => setAdding((a) => !a)} P={P} className="text-lg">
          +
        </IconButton>
        <IconButton title="Refresh now" onClick={() => void load()} P={P} className="text-xs">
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

function PcRow({
  pc,
  result,
  open,
  onToggle,
  onRemove,
  costOf,
  P,
}: {
  pc: Pc;
  result?: PcResult;
  open: boolean;
  onToggle: () => void;
  onRemove: () => void;
  costOf: CostOf;
  P: Palette;
}) {
  const st = STATUS[result?.status ?? "checking"];
  const specs = result?.specs;
  const energy = result?.energy;
  const watts = result?.power?.watts;
  const estimated = result?.power?.scope === "estimate";
  const name = pc.label || specs?.hostname || pc.host;
  const hostLine = [pc.port === PCMON_DEFAULT_PORT ? pc.host : `${pc.host}:${pc.port}`, specs && pc.label && specs.hostname !== pc.label ? specs.hostname : null]
    .filter(Boolean)
    .join(" · ");
  const hardware = specs
    ? [shortCpu(specs.cpu.model), `${fmtBytes(specs.memoryBytes)} RAM`, specs.gpus.length ? gpuSummary(specs.gpus) : null]
        .filter(Boolean)
        .join(" · ")
    : null;

  return (
    <li style={{ borderBottom: `1px solid ${P.rowBorder}`, opacity: result?.status === "offline" ? 0.7 : 1 }}>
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
        title={open ? "Hide details" : "Show details"}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: st.color }} />
          <span className="text-[13px] font-semibold truncate flex-1" style={{ color: P.text }}>
            {name}
          </span>
          {/* Slides left on hover to make room for the remove button. */}
          <span className="shrink-0 transition-[margin] group-hover/row:mr-6">
            {typeof watts === "number" ? (
              <span
                className="mono text-[13px] font-semibold tabular-nums"
                style={{ color: P.accent }}
                title={estimated ? "Estimated from CPU load: this machine has no power sensor" : undefined}
              >
                {estimated ? `~${watts.toFixed(1)}` : Math.round(watts)} W
              </span>
            ) : (
              <span
                className="text-[11px] font-medium px-1.5 py-0.5 rounded"
                style={{ color: st.color, background: `${st.color}1f` }}
              >
                {st.label}
              </span>
            )}
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            onMouseDown={(e) => e.stopPropagation()}
            className="no-drag absolute right-2 top-2 w-5 h-5 flex items-center justify-center rounded opacity-0 group-hover/row:opacity-100 transition-opacity text-base leading-none"
            style={{ color: P.textFaint }}
            title="Remove PC"
          >
            ×
          </button>
        </div>

        <div className="mt-0.5 pl-3.5 text-[11px] mono truncate" style={{ color: P.textFaint }}>
          {hostLine}
        </div>
        {hardware && (
          <div className={`mt-0.5 pl-3.5 text-[12px] ${open ? "" : "truncate"}`} style={{ color: P.textMuted }}>
            {hardware}
          </div>
        )}
        {energy && (
          <div className="mt-1 pl-3.5 flex items-baseline gap-1.5 text-[12px] min-w-0">
            <span className="shrink-0 capitalize" style={{ color: P.textFaint }}>
              {monthName(energy.month)}
            </span>
            <span className="mono tabular-nums shrink-0" style={{ color: P.text }}>
              {fmtKwh(energy.monthKwh)} kWh
            </span>
            <span className="mono tabular-nums ml-auto shrink-0 font-semibold" style={{ color: P.text }}>
              {costOf(energy.month, energy.monthKwh)}
            </span>
          </div>
        )}
        {result?.status === "no-agent" && (
          <div className="mt-0.5 pl-3.5 text-[12px]" style={{ color: P.textMuted }}>
            Install the agent for specs and power (agent/install.sh).
          </div>
        )}
        {result?.status === "offline" && (
          <div className="mt-0.5 pl-3.5 text-[12px]" style={{ color: P.textMuted }}>
            Nothing answered. It may be off or unreachable from the server.
          </div>
        )}
      </div>

      {open && result?.status === "online" && specs && (
        <Details result={result} costOf={costOf} P={P} />
      )}
    </li>
  );
}

function Details({
  result,
  costOf,
  P,
}: {
  result: PcResult;
  costOf: CostOf;
  P: Palette;
}) {
  const specs = result.specs!;
  const energy = result.energy;
  const sources = result.power?.sources ?? [];
  // A month the agent wasn't running for all of is an undercount; say so.
  const since = energy?.trackingSince ? new Date(energy.trackingSince) : null;
  const sinceMonth = since
    ? since.toLocaleDateString("en-CA", { timeZone: energy!.tz, year: "numeric", month: "2-digit" })
    : null;
  const partial = (ym: string) => !!sinceMonth && sinceMonth >= ym;
  const sinceLabel = since?.toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: energy!.tz });

  const rows: [string, string][] = [
    ["OS", specs.os],
    ["Kernel", specs.kernel],
    ["Uptime", fmtUptime(result.uptimeS)],
    ["CPU", `${specs.cpu.model} · ${specs.cpu.cores}c/${specs.cpu.threads}t`],
    ["RAM", fmtBytes(specs.memoryBytes)],
    ...specs.gpus.map((g, i): [string, string] => [
      specs.gpus.length > 1 ? `GPU ${i}` : "GPU",
      g.memoryBytes ? `${g.name} · ${fmtBytes(g.memoryBytes)}` : g.name,
    ]),
    ...specs.disks.map((d): [string, string] => [
      "Disk",
      `${d.mount} · ${fmtBytes(d.freeBytes)} free of ${fmtBytes(d.totalBytes)}`,
    ]),
  ];

  return (
    <div className="mx-3 mb-2 px-3 py-2 rounded-md text-[12px]" style={{ background: P.sectionBg, border: `1px solid ${P.rowBorder}` }}>
      <dl className="grid gap-x-3 gap-y-0.5" style={{ gridTemplateColumns: "auto 1fr" }}>
        {rows
          .filter(([, v]) => v)
          .map(([k, v], i) => (
            <div key={i} className="contents">
              <dt style={{ color: P.textFaint }}>{k}</dt>
              <dd className="min-w-0 break-words" style={{ color: P.textMuted }}>
                {v}
              </dd>
            </div>
          ))}
      </dl>

      {sources.length > 0 && (
        <div className="mt-2 pt-2" style={{ borderTop: `1px dashed ${P.rowBorder}` }}>
          <div className="mb-0.5" style={{ color: P.textFaint }}>
            {result.power?.scope === "estimate" ? "Power now (estimated from CPU load)" : "Power now"}
          </div>
          {sources.map((s) => (
            <div key={s.name} className="flex mono tabular-nums" style={{ color: P.textMuted }}>
              <span>{s.name}</span>
              <span className="ml-auto">{s.watts.toFixed(s.watts < 10 ? 1 : 0)} W</span>
            </div>
          ))}
        </div>
      )}

      {energy && (
        <div className="mt-2 pt-2" style={{ borderTop: `1px dashed ${P.rowBorder}` }}>
          {[
            ["Today", energy.todayKwh, false, energy.month],
            [monthName(energy.month), energy.monthKwh, partial(energy.month), energy.month],
            [monthName(energy.prevMonth), energy.prevMonthKwh, partial(energy.prevMonth), energy.prevMonth],
          ].map(([label, kwh, isPartial, ym]) => (
            <div key={label as string} className="flex gap-2 mono tabular-nums" style={{ color: P.textMuted }}>
              <span className="capitalize">
                {label as string}
                {isPartial ? "*" : ""}
              </span>
              <span className="ml-auto">{fmtKwh(kwh as number)} kWh</span>
              <span className="w-20 text-right" style={{ color: P.text }}>
                {costOf(ym as string, kwh as number)}
              </span>
            </div>
          ))}
          {sinceLabel && partial(energy.month) && (
            <div className="mt-1 text-[11px]" style={{ color: P.textFaint }}>
              * Measured since {sinceLabel}, when the agent started.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Footer({
  month,
  monthKwh,
  distributor,
  category,
  costOf,
  onChange,
  P,
}: {
  month?: string;
  monthKwh: number | null;
  distributor: Distributor;
  category: Category;
  costOf: CostOf;
  onChange: (patch: { distributor?: Distributor; category?: Category }) => void;
  P: Palette;
}) {
  const unit = month ? costOf(month, 1) : null;
  const total = month && monthKwh !== null ? costOf(month, monthKwh) : null;
  const selectStyle = { background: P.headerBg, color: P.textMuted };

  return (
    <div
      className="no-drag shrink-0 px-3 py-1.5 flex items-center gap-1.5 text-[11px] min-w-0"
      style={{ borderTop: `1px solid ${P.border}`, background: P.headerBg, color: P.textFaint }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <select
        className="cursor-pointer shrink-0"
        style={selectStyle}
        value={distributor}
        onChange={(e) => onChange({ distributor: e.target.value as Distributor })}
        aria-label="Electricity distributor"
      >
        {DISTRIBUTORS.map((d) => (
          <option key={d} value={d}>
            {DISTRIBUTOR_NAME[d]}
          </option>
        ))}
      </select>
      <select
        className="cursor-pointer shrink-0 w-12"
        style={selectStyle}
        value={category}
        onChange={(e) => onChange({ category: e.target.value as Category })}
        aria-label="Tariff category"
        title="Your category is on the electricity bill"
      >
        {CATEGORIES.map((c) => (
          <option key={c.key} value={c.key} title={c.range}>
            {c.key}
          </option>
        ))}
      </select>
      <span
        className="mono tabular-nums truncate"
        title="ENRE's current unsubsidized price plus 21% VAT. Local taxes and the fixed charge aren't included. Covers CPU and GPU only, the parts with power sensors."
      >
        {unit ? `${unit}/kWh` : month ? "no tariff" : ""}
      </span>
      {month && total && (
        <span className="ml-auto shrink-0 mono tabular-nums" style={{ color: P.text }}>
          <span className="capitalize" style={{ color: P.textFaint }}>
            {monthName(month)}
          </span>{" "}
          {total}
        </span>
      )}
    </div>
  );
}

function AddForm({
  existing,
  onAdd,
  onCancel,
  P,
}: {
  existing: string[];
  onAdd: (pc: Omit<Pc, "id">) => void;
  onCancel: () => void;
  P: Palette;
}) {
  const [label, setLabel] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const h = host.trim();
  const portNum = port.trim() ? Number(port) : PCMON_DEFAULT_PORT;
  const portOk = Number.isInteger(portNum) && portNum > 0 && portNum < 65536;
  const duplicate = existing.includes(targetKey(h, portNum));
  const valid = isValidHost(h) && portOk && !duplicate;
  const inputStyle = { background: P.bg, borderColor: P.border, color: P.text };

  return (
    <form
      className="no-drag m-3 p-3 rounded-md flex flex-col gap-2"
      style={
        {
          border: `1px dashed ${P.border}`,
          background: P.sectionBg,
          "--accent": P.accent,
          "--accent-dim": `${P.accent}33`,
        } as React.CSSProperties
      }
      onMouseDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onAdd({ label: label.trim(), host: h, port: portNum });
      }}
    >
      <input
        autoFocus
        className="field-input mono"
        style={inputStyle}
        placeholder="IP or hostname"
        value={host}
        onChange={(e) => setHost(e.target.value)}
        spellCheck={false}
        autoComplete="off"
      />
      <div className="flex gap-2">
        <input
          className="field-input flex-1 min-w-0"
          style={inputStyle}
          placeholder="Name (optional)"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <input
          className="field-input mono w-20"
          style={inputStyle}
          placeholder={String(PCMON_DEFAULT_PORT)}
          inputMode="numeric"
          value={port}
          onChange={(e) => setPort(e.target.value)}
          aria-label="Agent port"
          title="Agent port"
        />
      </div>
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
          Add
        </button>
      </div>
    </form>
  );
}

function PcMonitorRailIcon() {
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" className="pointer-events-none" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="12" rx="1.5" />
      <path d="M9 20h6M12 16v4" />
      <path d="M12.8 6.8 10.4 10.4h3.2l-2.4 3.6" />
    </svg>
  );
}

export const pcMonitorModule: ModuleDescriptor = {
  type: "pcmonitor",
  label: "PC monitor",
  defaultTitle: "PC Monitor",
  defaultConfig: () => ({ pcs: [], distributor: DEFAULT_DISTRIBUTOR, category: DEFAULT_CATEGORY }),
  RailIcon: PcMonitorRailIcon,
  Component: PcMonitorModule,
};
