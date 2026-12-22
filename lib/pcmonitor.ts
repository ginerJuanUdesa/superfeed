import { getKV, setKV } from "./db";
import { probeServer } from "./fleet";

export { PCMON_DEFAULT_PORT, PCMON_DEFAULT_TZ, isValidHost } from "./pcmonitorShared";

const AGENT_TIMEOUT_MS = 3000;

export interface PcTarget {
  host: string;
  port: number;
}

export interface PcSpecs {
  hostname: string;
  os: string;
  kernel: string;
  cpu: { model: string; cores: number; threads: number };
  memoryBytes: number | null;
  gpus: { name: string; memoryBytes: number | null }[];
  disks: { mount: string; totalBytes: number; freeBytes: number }[];
}

export interface PcPower {
  /** Sum of every source, null until the agent's first full sample. */
  watts: number | null;
  sources: { name: string; watts: number }[];
  /** Average watts over the last hour, oldest first. */
  history?: number[];
  historyStepS?: number;
  /** "cpu+gpu" is measured; "estimate" is derived from CPU load on machines
   *  without power sensors. */
  scope: "cpu+gpu" | "estimate";
  sampledAt: string | null;
}

export interface PcEnergy {
  month: string;
  monthKwh: number;
  prevMonth: string;
  prevMonthKwh: number;
  todayKwh: number;
  /** First hour the agent has data for; months before it are incomplete. */
  trackingSince: string | null;
  tz: string;
}

export interface PcPorts {
  /** Published to the internet through a tunnel. `port` is the local one. */
  internet: { port: number | null; via: string; url: string | null; listening: boolean }[];
  /** TCP ports listening on the network; a firewall may still block some. */
  network: { port: number; process: string | null }[];
}

/**
 *  - "online"   → the agent answered: full specs and power.
 *  - "no-agent" → the machine answered on a common port, but no agent.
 *  - "offline"  → nothing answered before the timeout.
 */
export type PcStatus = "online" | "no-agent" | "offline";

export interface PcResult {
  host: string;
  port: number;
  status: PcStatus;
  latencyMs: number | null;
  specs?: PcSpecs;
  uptimeS?: number | null;
  ports?: PcPorts | null;
  power?: PcPower;
  energy?: PcEnergy;
  /** When `specs` and `energy` were read, if the agent isn't answering now. */
  lastSeenAt?: string;
  error?: string;
  checkedAt: string;
}

interface AgentPayload extends PcSpecs {
  agent: string;
  uptimeS: number | null;
  ports?: PcPorts | null;
  power: PcPower;
  energy: PcEnergy;
}

function agentUrl({ host, port }: PcTarget, tz: string): string {
  const h = host.includes(":") ? `[${host}]` : host;
  return `http://${h}:${port}/v1?tz=${encodeURIComponent(tz)}`;
}

type LastSeen = Pick<PcResult, "specs" | "energy"> & { at: string };
const lastKey = (t: PcTarget) => `pcmonitor_last:${t.host}:${t.port}`;
const SAVE_EVERY_MS = 60_000;
const savedAt = new Map<string, number>();

/** Keep the latest reading, so a machine that is off still shows what it
 *  used this month. */
function remember(target: PcTarget, r: PcResult) {
  const key = lastKey(target);
  if (Date.now() - (savedAt.get(key) ?? 0) < SAVE_EVERY_MS) return;
  savedAt.set(key, Date.now());
  setKV(key, { specs: r.specs, energy: r.energy, at: r.checkedAt } satisfies LastSeen);
}

export async function checkPc(target: PcTarget, tz: string): Promise<PcResult> {
  const started = performance.now();
  const base = { host: target.host, port: target.port };
  try {
    const res = await fetch(agentUrl(target, tz), {
      signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`agent HTTP ${res.status}`);
    const data = (await res.json()) as AgentPayload;
    if (data.agent !== "pcmon") throw new Error("not a PC Monitor agent");
    const result: PcResult = {
      ...base,
      status: "online",
      latencyMs: Math.round(performance.now() - started),
      specs: {
        hostname: data.hostname,
        os: data.os,
        kernel: data.kernel,
        cpu: data.cpu,
        memoryBytes: data.memoryBytes,
        gpus: data.gpus ?? [],
        disks: data.disks ?? [],
      },
      uptimeS: data.uptimeS,
      ports: data.ports,
      power: data.power,
      energy: data.energy,
      checkedAt: new Date().toISOString(),
    };
    remember(target, result);
    return result;
  } catch (err) {
    // No agent: fall back to the Fleet module's "does anything answer" sweep
    // so a machine without the agent still reads as on or off.
    const last = getKV<LastSeen>(lastKey(target));
    const probe = await probeServer({ label: target.host, host: target.host });
    return {
      ...base,
      status: probe.up ? "no-agent" : "offline",
      latencyMs: probe.latencyMs,
      specs: last?.specs,
      energy: last?.energy,
      lastSeenAt: last?.at,
      error: (err as Error).message,
      checkedAt: new Date().toISOString(),
    };
  }
}
