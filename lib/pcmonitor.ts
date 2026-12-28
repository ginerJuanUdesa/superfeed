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

export interface CveCounts {
  total: number;
  /** Has a fix, and is being attacked, likely to be soon, or serious in
   *  something others can reach. Missing from agents that predate it. */
  urgent?: number;
  /** In CISA's catalog of vulnerabilities attackers are using. */
  exploited: number;
  critical: number;
  high: number;
  /** "waiting" is missing from agents that predate it. */
  fixes: Record<Exclude<CveFix, "waiting">, number> & { waiting?: number };
}

/**
 *  - "reboot" → the fixed kernel is installed but not running yet.
 *  - "update" → apt would install the fix today.
 *  - "held"   → the repository has it, but a pin or hold blocks it.
 *  - "waiting" → the flawed library has a fix, but whoever publishes the
 *               program hasn't released a version with it.
 *  - "pro"    → only in Ubuntu Pro.
 *  - "none"   → no update is known to fix it; the package may not even be
 *               affected, the distribution hasn't settled it.
 */
export type CveFix = "reboot" | "update" | "held" | "waiting" | "pro" | "none";

export interface PcCves {
  scannedAt?: string;
  distro?: "ubuntu" | "debian";
  kernel?: (CveCounts & { running: string; installed: string }) | null;
  software?: CveCounts & { packages: number };
  /** Images of running containers. Missing without Docker. Here "update"
   *  means the image has to be pulled or rebuilt. */
  containers?: (CveCounts & { images: number; failed: number }) | null;
  /** Programs from other apt repositories with a newer version waiting. */
  outdated?: number;
  /** Libraries of running programs the distribution doesn't maintain: Python
   *  environments, Node projects and Go programs. "update" means the program
   *  or its dependencies have to be updated. */
  programs?: (CveCounts & { scanned: number; failed: number }) | null;
  /** Why the last scan failed; the rest is from the one before. */
  error: string | null;
}

export interface Cve {
  id: string;
  severity: "critical" | "high" | "medium" | "low" | "negligible" | "unknown";
  exploited: boolean;
  urgent?: boolean;
  /** EPSS: chance of being attacked in the next 30 days. Null below 1%. */
  epss?: number | null;
  fix: CveFix;
  fixedIn: string | null;
  summary: string;
}

export interface CveImage extends CveCounts {
  image: string;
  containers: string[];
  exposed?: boolean;
  error: string | null;
  cves: Cve[];
}

export interface CveProgram extends CveCounts {
  name: string;
  path: string;
  /** Others on the network or the internet can reach it. */
  exposed: boolean;
  error: string | null;
  cves: Cve[];
}

export interface CvePackage extends CveCounts {
  package: string;
  kernel: boolean;
  /** Loaded by something others on the network or the internet can reach. */
  exposed?: boolean;
  version: string;
  /** Newer version apt would install. */
  available: string | null;
  /** The most serious ones; `total` counts them all. */
  cves: Cve[];
}

export interface PcCveReport extends Omit<PcCves, "containers" | "outdated" | "programs"> {
  /** Most urgent first, capped by the agent. */
  packages: CvePackage[];
  // Missing from agents that predate them.
  containers?: (CveCounts & { images: CveImage[] }) | null;
  programs?: (CveCounts & { programs: CveProgram[] }) | null;
  outdated?: { package: string; version: string; available: string; from: string }[];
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
  cves?: PcCves | null;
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
  cves?: PcCves | null;
  power: PcPower;
  energy: PcEnergy;
}

function agentUrl({ host, port }: PcTarget, path: string): string {
  const h = host.includes(":") ? `[${host}]` : host;
  return `http://${h}:${port}${path}`;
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
    const res = await fetch(agentUrl(target, `/v1?tz=${encodeURIComponent(tz)}`), {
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
      cves: data.cves,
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

/** The package by package list, too long to send with every reading. */
export async function pcCves(target: PcTarget): Promise<PcCveReport> {
  const res = await fetch(agentUrl(target, "/v1/cves"), {
    signal: AbortSignal.timeout(AGENT_TIMEOUT_MS * 3),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`agent HTTP ${res.status}`);
  const data = (await res.json()) as { agent: string; error: string | null; report: PcCveReport | null };
  if (data.agent !== "pcmon") throw new Error("not a PC Monitor agent");
  if (!data.report) throw new Error(data.error ?? "the first scan hasn't finished");
  return { ...data.report, error: data.error };
}
