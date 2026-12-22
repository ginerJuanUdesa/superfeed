import { NextRequest, NextResponse } from "next/server";
import {
  checkPc,
  isValidHost,
  PCMON_DEFAULT_PORT,
  PCMON_DEFAULT_TZ,
  type PcTarget,
} from "@/lib/pcmonitor";
import { isDemo, demoPcMonitor } from "@/lib/demo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PCS = 32;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { pcs?: Partial<PcTarget>[]; tz?: string };
    const targets: PcTarget[] = (Array.isArray(body.pcs) ? body.pcs : [])
      .filter((p) => p && typeof p.host === "string" && isValidHost(p.host.trim()))
      .slice(0, MAX_PCS)
      .map((p) => ({
        host: p.host!.trim(),
        port:
          typeof p.port === "number" && Number.isInteger(p.port) && p.port > 0 && p.port < 65536
            ? p.port
            : PCMON_DEFAULT_PORT,
      }));
    if (isDemo()) return NextResponse.json({ results: demoPcMonitor(targets) });
    let tz = typeof body.tz === "string" && body.tz ? body.tz : PCMON_DEFAULT_TZ;
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
    } catch {
      tz = PCMON_DEFAULT_TZ;
    }
    const results = await Promise.all(targets.map((t) => checkPc(t, tz)));
    return NextResponse.json({ results });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
