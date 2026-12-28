import { NextRequest, NextResponse } from "next/server";
import { isValidHost, pcCves, PCMON_DEFAULT_PORT } from "@/lib/pcmonitor";
import { demoPcCves, isDemo } from "@/lib/demo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const host = req.nextUrl.searchParams.get("host")?.trim() ?? "";
  const port = Number(req.nextUrl.searchParams.get("port") ?? PCMON_DEFAULT_PORT);
  if (!isValidHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return NextResponse.json({ error: "invalid host or port" }, { status: 400 });
  }
  if (isDemo()) return NextResponse.json(demoPcCves());
  try {
    return NextResponse.json(await pcCves({ host, port }));
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
