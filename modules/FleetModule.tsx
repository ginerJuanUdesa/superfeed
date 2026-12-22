"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { loadSettings } from "@/lib/settings";
import type { ModuleDescriptor, ModuleProps } from "./types";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { ArrowClockwise } from "@phosphor-icons/react";
import { ActionButton, ModuleShell } from "@/components/ModuleShell";
import "./skins/fleet.css";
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

  return (
    <ModuleShell
      skin="flt"
      onRemove={() => onRemove(module.id)}
      actions={
        <ActionButton title="Probe now" onClick={() => void check()}>
          <ArrowClockwise size={15} />
        </ActionButton>
      }
    >
      {/* A cargo ship: one container per machine or service. */}
      <div className="flt-deck">
        {error && <p className="flt-note">{error}</p>}
        {empty && !error && <p className="flt-note">No cargo. Add servers or services in Settings, under Fleet.</p>}
        <ul>
          {targets.map((t, i) => (
            <li
              key={t.key}
              className="flt-box"
              data-state={t.state}
              style={{ "--paint": PAINT[i % PAINT.length] } as React.CSSProperties}
              title={`${t.address}\n${t.title}`}
            >
              <b>{t.label}</b>
              <span>
                <i style={{ background: DOT[t.state] }} />
                {t.state === "up" ? `${t.latencyMs} ms` : t.state === "down" ? "down" : "no answer"}
              </span>
              <small>{t.address}</small>
            </li>
          ))}
        </ul>
      </div>
      <footer className="flt-hull">
        <svg viewBox="0 0 300 74" preserveAspectRatio="none" aria-hidden="true">
          <path className="hull" d="M4 0H296L280 74H24Q12 40 4 0Z" />
          <path className="stripe" d="M4 0H296L294 8H5.5Z" />
        </svg>
        <p>
          <strong>{total > 0 ? `${totalUp}/${total}` : "–"}</strong>
          <span>{total === 0 ? (loading ? "checking" : "fleet") : totalUp === total ? "all afloat" : "afloat"}</span>
        </p>
        <svg className="waves" viewBox="0 0 300 26" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 9Q12.5 0 25 9T50 9T75 9T100 9T125 9T150 9T175 9T200 9T225 9T250 9T275 9T300 9V26H0Z" />
        </svg>
      </footer>
    </ModuleShell>
  );
}

/** Container paint, cycled. */
const PAINT = ["#c8502d", "#2a6f97", "#d9952b", "#3d7d5a", "#8c3b4a", "#51618f"];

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
