"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { ArrowClockwise } from "@phosphor-icons/react";
import { ActionButton, C, Empty, ModuleCard, Notice, SectionTitle } from "@/components/ModuleCard";
import { SETTINGS_CHANGED_EVENT } from "@/lib/clientState";
import type { FleetProbeResult, FleetServerResult } from "@/lib/fleet";

// Fleet probes are cheap (a TCP SYN each). Polling faster than this just adds
// noise; slower makes an "is my server down" glance stale.
const REFRESH_MS = 20 * 1000;

/** Three colors:
 *  green  = up
 *  red    = down — host answered but the specific service isn't accepting
 *           (the machine is alive; something is wrong with THIS service)
 *  yellow = unreachable — nothing answered at all (network path is broken,
 *           or the host is off — we can't tell from here) */
const DOT = { up: "#22c55e", down: "#ef4444", unreachable: "#eab308" };

export default function FleetModule({ module, onRemove }: ModuleProps) {
  // Read from the settings cache on every render (cheap: an in-memory map).
  // A settings edit dispatches SETTINGS_CHANGED_EVENT, which triggers a
  // re-render below and re-probes immediately — no wait for the next tick.
  const initial = loadSettings();
  const [endpoints, setEndpoints] = useState(initial.fleetEndpoints ?? []);
  const [servers, setServers] = useState(initial.fleetServers ?? []);
  const [serviceResults, setServiceResults] = useState<FleetProbeResult[] | null>(null);
  const [serverResults, setServerResults] = useState<FleetServerResult[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const check = useCallback(async () => {
    if (endpoints.length === 0 && servers.length === 0) {
      setServiceResults([]);
      setServerResults([]);
      setError(null);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/fleet/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoints, servers }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        results: FleetProbeResult[];
        servers: FleetServerResult[];
      };
      setServiceResults(data.results);
      setServerResults(data.servers);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      return false;
    } finally {
      setLoading(false);
    }
  }, [endpoints, servers]);

  useAutoRefresh(check, { intervalMs: REFRESH_MS });

  // React to Settings → Save immediately: refresh the local lists and kick
  // a probe so the module reflects the new endpoints/servers without a
  // page reload.
  useEffect(() => {
    const onChange = () => {
      const s = loadSettings();
      setEndpoints(s.fleetEndpoints ?? []);
      setServers(s.fleetServers ?? []);
    };
    window.addEventListener(SETTINGS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, onChange);
  }, []);

  // Re-probe when the endpoint/server lists change. Skip the very first
  // render — useAutoRefresh already fires the initial probe, and we don't
  // want two racing calls on mount.
  const initialRef = useRef(true);
  useEffect(() => {
    if (initialRef.current) {
      initialRef.current = false;
      return;
    }
    void check();
  }, [check]);

  const svcUp = serviceResults?.filter((r) => r.status === "up").length ?? 0;
  const srvUp = serverResults?.filter((r) => r.up).length ?? 0;
  const totalUp = svcUp + srvUp;
  const total = (serviceResults?.length ?? 0) + (serverResults?.length ?? 0);
  const empty = endpoints.length === 0 && servers.length === 0;

  const targets: Target[] = [
    ...(serverResults ?? []).map((r): Target => ({
      key: `s-${r.label}-${r.host}`,
      label: r.label,
      address: r.host,
      state: r.up ? "up" : "unreachable",
      latencyMs: r.latencyMs,
      title: r.up
        ? r.openPorts.length > 0
          ? `Up, ports open: ${r.openPorts.join(", ")}`
          : "Up: the host answered but every probed port is closed"
        : "Unreachable: no probed port answered in time",
    })),
    ...(serviceResults ?? []).map((r): Target => ({
      key: `e-${r.label}-${r.host}-${r.port}`,
      label: r.label,
      address: `${r.host}:${r.port}`,
      state: r.status,
      latencyMs: r.latencyMs,
      title:
        r.status === "up"
          ? `Reachable in ${r.latencyMs} ms`
          : `${r.status === "down" ? `The host answered but port ${r.port} is closed` : "No answer"}${r.error ? `: ${r.error}` : ""}`,
    })),
  ];
  const serverCount = serverResults?.length ?? 0;
  const failing = total - totalUp;

  return (
    <ModuleCard
      tone="fleet"
      title="Fleet"
      subtitle={empty ? "No targets" : total === 0 ? "Checking" : failing === 0 ? "Everything answers" : `${failing} not answering`}
      stat={total > 0 ? totalUp : null}
      unit={total > 0 ? `of ${total} up` : "up"}
      loading={loading && total === 0}
      divider={
        <div className="mod-blocks">
          {targets.map((t) => (
            <i key={t.key} style={{ background: DOT[t.state] }} title={`${t.label}: ${t.title}`} />
          ))}
        </div>
      }
      onRemove={() => onRemove(module.id)}
      actions={
        <ActionButton title="Probe now" onClick={() => void check()}>
          <ArrowClockwise size={15} />
        </ActionButton>
      }
    >
      {error && <Notice danger>{error}</Notice>}
      {empty && !error && <Empty>No servers or services configured. Open Settings, then Fleet.</Empty>}
      {serverCount > 0 && (
        <>
          <SectionTitle count={serverCount}>Servers</SectionTitle>
          <TargetList targets={targets.slice(0, serverCount)} />
        </>
      )}
      {targets.length > serverCount && (
        <>
          <SectionTitle count={targets.length - serverCount}>Services</SectionTitle>
          <TargetList targets={targets.slice(serverCount)} />
        </>
      )}
    </ModuleCard>
  );
}

/** A server or a service, reduced to what a row shows. A server is never
 *  "down": silence can also be a broken route, so it reads as unreachable. */
interface Target {
  key: string;
  label: string;
  address: string;
  state: keyof typeof DOT;
  latencyMs: number | null;
  title: string;
}

function TargetList({ targets }: { targets: Target[] }) {
  return (
    <ul className="mod-list">
      {targets.map((t) => (
        <li key={t.key} className={t.state === "up" ? "mod-row" : "mod-row mod-tile"} title={t.title}>
          <div className="mod-line">
            <i className="mod-dot" style={{ background: DOT[t.state] }} />
            <span className="mod-strong truncate flex-1">{t.label}</span>
            <span className="tabular-nums" style={{ color: t.state === "up" ? C.muted : C.text }}>
              {t.state === "up" ? `${t.latencyMs} ms` : t.state}
            </span>
          </div>
          <div className="mod-text truncate mono" style={{ paddingLeft: 16 }}>
            {t.address}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Inline "server rack" glyph for the Fleet rail tile — no external asset. */
function FleetRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/fleet.svg" alt="Fleet" width={28} height={28} className="pointer-events-none" draggable={false} />;
}

export const fleetModule: ModuleDescriptor = {
  type: "fleet",
  label: "Fleet status",
  defaultTitle: "Fleet",
  RailIcon: FleetRailIcon,
  Component: FleetModule,
};
