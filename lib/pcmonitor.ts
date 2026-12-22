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
  power?: PcPower;
  energy?: PcEnergy;
  error?: string;
  checkedAt: string;
}

interface AgentPayload extends PcSpecs {
  agent: string;
  uptimeS: number | null;
  power: PcPower;
  energy: PcEnergy;
}

function agentUrl({ host, port }: PcTarget, tz: string): string {
  const h = host.includes(":") ? `[${host}]` : host;
  return `http://${h}:${port}/v1?tz=${encodeURIComponent(tz)}`;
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
    return {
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
      power: data.power,
      energy: data.energy,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    // No agent: fall back to the Fleet module's "does anything answer" sweep
    // so a machine without the agent still reads as on or off.
    const probe = await probeServer({ label: target.host, host: target.host });
    return {
      ...base,
      status: probe.up ? "no-agent" : "offline",
      latencyMs: probe.latencyMs,
      error: (err as Error).message,
      checkedAt: new Date().toISOString(),
    };
  }
}
