"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, GearSix, Globe, GraphicsCard, HardDrive, Memory, Plugs, X } from "@phosphor-icons/react";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import type { PcResult } from "@/lib/pcmonitor";
import { CveList, CveRows } from "./PcCves";
import { PCMON_DEFAULT_PORT, PCMON_DEFAULT_TZ, isValidHost } from "@/lib/pcmonitorShared";
import {
  CATEGORIES,
  DISTRIBUTORS,
  pricePerKwh,
  type Category,
  type Distributor,
  type TariffData,
} from "@/lib/tariffShared";

// One machine per panel. The look lives in globals.css under `.pcm`.

// The agent samples every 10 s; refreshing a bit slower keeps the live
// wattage moving without hammering anything.
const REFRESH_MS = 15 * 1000;
/** The server caches the tariff for 12 h; this only picks up a new month. */
const TARIFF_REFRESH_MS = 60 * 60 * 1000;
const DISTRIBUTOR_NAME: Record<Distributor, string> = { edenor: "Edenor", edesur: "Edesur" };

const pesos = new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 0 });

/** Cost of some energy used in a given "YYYY-MM"; null without a tariff. */
type CostOf = (month: string, kwh: number) => string | null;

interface PcConfig {
  host: string;
  port: number;
  label: string;
  distributor: Distributor;
  category: Category;
}

function readConfig(c: Record<string, unknown>): PcConfig {
  return {
    host: typeof c.host === "string" ? c.host : "",
    port: typeof c.port === "number" ? c.port : PCMON_DEFAULT_PORT,
    label: typeof c.label === "string" ? c.label : "",
    distributor: DISTRIBUTORS.find((d) => d === c.distributor) ?? "edenor",
    category: CATEGORIES.find((k) => k.key === c.category)?.key ?? "R4",
  };
}

/** Disks are sold in decimal units. */
function fmtDisk(n: number): string {
  return n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : `${Math.round(n / 1e9)} GB`;
}

/** The OS reports a bit less than what's installed; round up to the size of
 *  the sticks. */
function fmtRam(n: number | null | undefined): string {
  if (!n) return "?";
  const gib = n / 2 ** 30;
  return `${gib <= 1 ? 1 : Math.ceil(gib / 2) * 2} GB`;
}

function fmtKwh(kwh: number): string {
  return `${kwh < 10 ? kwh.toFixed(2) : kwh < 100 ? kwh.toFixed(1) : Math.round(kwh)} kWh`;
}

function fmtUptime(s: number | null | undefined): string {
  if (!s) return "";
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  if (d) return `up ${d}d ${h}h`;
  return h ? `up ${h}h` : `up ${Math.floor(s / 60)}m`;
}

/** "2026-12" → "December" in the viewer's language. */
function monthName(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });
}

/** Trim vendor noise so the name fits its tile. */
function shortCpu(model: string): string {
  return model
    .replace(/\((R|TM)\)/gi, "")
    .replace(/^(AMD|Intel)\b/i, "")
    .replace(/\b(CPU|Processor)\b/gi, "")
    .replace(/\d+-Core/gi, "")
    .replace(/@.*$/, "")
    .replace(/ (with|w\/) .*Graphics$/i, "")
    .replace(/\bModel (\w) Plus Rev.*$/, "$1+")
    .replace(/\s+/g, " ")
    .trim();
}

/** "2× RTX 3090" instead of the same name twice. */
function gpuSummary(gpus: { name: string }[]): string {
  const counts = new Map<string, number>();
  for (const g of gpus) {
    const n = g.name.replace(/^NVIDIA\s+/i, "").replace(/^GeForce\s+/i, "").trim();
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  return [...counts].map(([n, c]) => (c > 1 ? `${c}× ${n}` : n)).join(" + ");
}

/** "Open: 22, 80, 443", or how many when they wouldn't fit in a small tile. */
function portList(kind: string, ports: (number | null)[]): string {
  const known = ports.filter((p) => p !== null);
  return known.length === ports.length && known.length <= 3 ? `${kind}: ${known.join(", ")}` : `${ports.length} ${kind.toLowerCase()} ports`;
}

export default function PcMonitorModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const config = useMemo(() => readConfig(module.config), [module.config]);
  const { host, port, distributor, category } = config;
  const [reading, setReading] = useState<PcResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tariff, setTariff] = useState<TariffData | null>(null);
  const [editing, setEditing] = useState(false);
  const [showCves, setShowCves] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // Never show the previous machine's numbers after the address changes.
  const result = reading?.host === host && reading.port === port ? reading : null;

  const load = useCallback(async () => {
    if (!host) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch("/api/pcmonitor/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tz: PCMON_DEFAULT_TZ, pcs: [{ host, port }] }),
        signal: ctrl.signal,
      });
      const data = (await res.json().catch(() => ({}))) as { results?: PcResult[]; error?: string };
      if (!res.ok || !data.results?.[0]) throw new Error(data.error ?? `HTTP ${res.status}`);
      setReading(data.results[0]);
      setError(null);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      return false;
    }
  }, [host, port]);
  useAutoRefresh(load, { intervalMs: REFRESH_MS, errorMs: 30_000 });

  // A new address loads right away; the first render is covered by
  // useAutoRefresh's initial load.
  const initialRef = useRef(true);
  useEffect(() => {
    if (initialRef.current) {
      initialRef.current = false;
      return;
    }
    void load();
  }, [load]);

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

  const showForm = editing || !host;

  return (
    <div className="panel pcm group h-full w-full cursor-move">
      {showForm ? (
        <SetupForm
          config={config}
          onSave={(next) => {
            onUpdateConfig(module.id, { ...module.config, ...next });
            setEditing(false);
          }}
          onCancel={host ? () => setEditing(false) : undefined}
        />
      ) : showCves ? (
        <CveList
          key={`${host}:${port}`}
          name={config.label || result?.specs?.hostname || host}
          host={host}
          port={port}
          onClose={() => setShowCves(false)}
        />
      ) : (
        <PcCard
          label={config.label}
          host={host}
          result={result}
          error={error}
          costOf={costOf}
          onOpenCves={() => setShowCves(true)}
        />
      )}

      <div className="pcm-actions no-drag" onMouseDown={(e) => e.stopPropagation()}>
        {host && (
          <button type="button" onClick={() => setEditing((v) => !v)} title="Settings" aria-label="Settings">
            <GearSix size={15} />
          </button>
        )}
        <button type="button" onClick={() => onRemove(module.id)} title="Remove module" aria-label="Remove module">
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

/** Everything the panel shows about one machine. Pure: no state, no fetching. */
export function PcCard({
  label,
  host,
  result,
  error,
  costOf,
  onOpenCves,
}: {
  label: string;
  host: string;
  result: PcResult | null;
  error: string | null;
  costOf: CostOf;
  onOpenCves: () => void;
}) {
  const specs = result?.specs;
  const power = result?.power;
  const energy = result?.energy;
  const ports = result?.ports;
  const status = result?.status;
  const watts = power?.watts;
  const estimated = power?.scope === "estimate";
  const history = power?.history ?? [];
  const root = specs?.disks.find((d) => d.mount === "/") ?? specs?.disks[0];

  // A month the agent didn't see from day one is an undercount; say so.
  const since = energy?.trackingSince ? new Date(energy.trackingSince) : null;
  const sinceMonth = since?.toLocaleDateString("en-CA", { timeZone: energy!.tz, year: "numeric", month: "2-digit" });
  const partial = !!energy && sinceMonth === energy.month;
  const sinceLabel = since?.toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: energy!.tz });

  const subtitle =
    status === "online"
      ? [specs?.os.replace(/ LTS$/, "").replace(/ GNU\/Linux/, ""), fmtUptime(result?.uptimeS)].filter(Boolean).join(", ")
      : host;

  return (
    <div className="pcm-card" data-status={status ?? "checking"}>
      <header className="pcm-head">
        <div>
          <h3>{label || specs?.hostname || host}</h3>
          <span className="pcm-status">{!status ? "Checking" : status === "offline" ? "Off" : "On"}</span>
        </div>
        <p>{subtitle}</p>
      </header>

      <section className="pcm-power">
        {status === "online" && (
          <>
            <div className="pcm-watts">
              <strong>
                {estimated && typeof watts === "number" ? "~" : ""}
                {typeof watts !== "number" ? "–" : watts < 10 ? watts.toFixed(1) : Math.round(watts)}
              </strong>
              <span>W</span>
              <small>{estimated ? "estimated from CPU load" : specs?.gpus.length ? "CPU + GPU right now" : "CPU right now"}</small>
            </div>
            <PowerChart values={history} stepS={power?.historyStepS ?? 30} />
          </>
        )}
        {status === "no-agent" && (
          <div className="pcm-note">
            <strong>On</strong>
            <p>
              The agent isn’t answering. Run <code>agent/install.sh</code> on it to see specs and power.
            </p>
          </div>
        )}
        {status === "offline" && (
          <div className="pcm-note">
            <strong>Off</strong>
            <p>
              {result?.lastSeenAt
                ? `Last seen ${new Date(result.lastSeenAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}.`
                : "Nothing answered. It may also be unreachable from superfeed."}
            </p>
          </div>
        )}
        {!status && error && <div className="pcm-note"><p>Couldn’t check it: {error}</p></div>}
      </section>

      {energy && (
        <section className="pcm-energy">
          <div>
            <span className="pcm-label">
              {monthName(energy.month)}
              {partial && <em> since {sinceLabel}</em>}
            </span>
            <p>
              <strong>{costOf(energy.month, energy.monthKwh) ?? "–"}</strong>
              <small>{fmtKwh(energy.monthKwh)}</small>
            </p>
          </div>
          {status === "online" && (
            <div className="pcm-today">
              <span className="pcm-label">Today</span>
              <p>
                <strong>{costOf(energy.month, energy.todayKwh) ?? "–"}</strong>
                <small>{fmtKwh(energy.todayKwh)}</small>
              </p>
            </div>
          )}
        </section>
      )}

      {specs && (
        <ul className="pcm-specs">
          <li title={`${specs.cpu.model}, ${specs.cpu.cores} cores, ${specs.cpu.threads} threads`}>
            <Cpu size={16} />
            <span>{shortCpu(specs.cpu.model)}</span>
          </li>
          {specs.gpus.length > 0 && (
            <li title={specs.gpus.map((g) => `${g.name}, ${fmtRam(g.memoryBytes)}`).join("\n")}>
              <GraphicsCard size={16} />
              <span>{gpuSummary(specs.gpus)}</span>
            </li>
          )}
          {!!specs.memoryBytes && (
            <li title="Memory">
              <Memory size={16} />
              <span>{fmtRam(specs.memoryBytes)} RAM</span>
            </li>
          )}
          {root && (
            <li title={specs.disks.map((d) => `${d.mount}: ${fmtDisk(d.freeBytes)} free of ${fmtDisk(d.totalBytes)}`).join("\n")}>
              <HardDrive size={16} />
              <span>
                {fmtDisk(root.freeBytes)} free<em> of {fmtDisk(root.totalBytes)}</em>
              </span>
            </li>
          )}
        </ul>
      )}

      {(!!ports?.internet.length || !!ports?.network.length || result?.cves) && (
        <ul className="pcm-specs pcm-extra">
          {!!ports?.internet.length && (
            <li
              title={[
                ...ports.internet.map(
                  (p) => `${p.url ?? "Configured in Cloudflare"}, ${p.via}${p.listening ? "" : ", nothing listening behind it"}`
                ),
                "Open to the internet through a tunnel. Router port forwards can't be seen from the PC.",
              ].join("\n")}
            >
              <Globe size={16} />
              <span>{portList("Public", ports.internet.map((p) => p.port))}</span>
            </li>
          )}
          {!!ports?.network.length && (
            <li
              title={[
                ...ports.network.map((p) => `${p.port} ${p.process ?? ""}`),
                "TCP, listening on your network. A firewall may still block some.",
              ].join("\n")}
            >
              <Plugs size={16} />
              <span>{portList("Open", ports.network.map((p) => p.port))}</span>
            </li>
          )}
          {result?.cves && <CveRows cves={result.cves} onOpen={onOpenCves} />}
        </ul>
      )}
    </div>
  );
}

/** Watts over the last hour, from zero so the height means something. */
function PowerChart({ values, stepS }: { values: number[]; stepS: number }) {
  if (values.length < 2) return <div className="pcm-chart" />;
  const top = Math.max(...values) * 1.15 || 1;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(2)},${(40 - (v / top) * 40).toFixed(2)}`);
  const minutes = Math.round((values.length * stepS) / 60);
  return (
    <div className="pcm-chart" title={`Peak ${Math.round(Math.max(...values))} W`}>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
        <polygon points={`0,40 ${pts.join(" ")} 100,40`} />
        <polyline points={pts.join(" ")} vectorEffect="non-scaling-stroke" />
      </svg>
      <span>{minutes >= 60 ? "last hour" : `last ${Math.max(minutes, 1)} min`}</span>
    </div>
  );
}

function SetupForm({
  config,
  onSave,
  onCancel,
}: {
  config: PcConfig;
  onSave: (next: PcConfig) => void;
  onCancel?: () => void;
}) {
  const [label, setLabel] = useState(config.label);
  const [address, setAddress] = useState(
    config.host && config.port !== PCMON_DEFAULT_PORT ? `${config.host}:${config.port}` : config.host
  );
  const [distributor, setDistributor] = useState(config.distributor);
  const [category, setCategory] = useState(config.category);
  // "host" or "host:port"; an IPv6 address has more than one colon.
  const [, h, p] = /^([^:]+):(\d{1,5})$/.exec(address.trim()) ?? [null, address.trim(), null];
  const host = h ?? "";
  const port = p ? Number(p) : PCMON_DEFAULT_PORT;
  const valid = isValidHost(host) && port > 0 && port < 65536;

  return (
    <form
      className="pcm-form no-drag"
      onMouseDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onSave({ host, port, label: label.trim(), distributor, category });
      }}
    >
      <h3>{config.host ? "Settings" : "Which PC?"}</h3>
      <label>
        IP or hostname
        <input
          autoFocus
          className="mono"
          placeholder="100.64.0.1"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      <label>
        Name (optional)
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Uses its hostname" />
      </label>
      <div className="pcm-row">
        <label>
          Electricity company
          <select value={distributor} onChange={(e) => setDistributor(e.target.value as Distributor)}>
            {DISTRIBUTORS.map((d) => (
              <option key={d} value={d}>
                {DISTRIBUTOR_NAME[d]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Category on your bill
          <select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
            {CATEGORIES.map((c) => (
              <option key={c.key} value={c.key}>
                {c.key}, {c.range}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p>Prices update monthly from ENRE and include 21% VAT, not local taxes or the fixed charge.</p>
      <div className="pcm-buttons">
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" disabled={!valid}>
          {config.host ? "Save" : "Monitor it"}
        </button>
      </div>
    </form>
  );
}

function PcMonitorRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/pcmonitor.svg" alt="PC Monitor" width={28} height={28} className="pointer-events-none" draggable={false} />;
}

export const pcMonitorModule: ModuleDescriptor = {
  type: "pcmonitor",
  label: "PC monitor",
  defaultTitle: "PC Monitor",
  RailIcon: PcMonitorRailIcon,
  Component: PcMonitorModule,
};
