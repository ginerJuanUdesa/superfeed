import { NextResponse } from "next/server";
import { getTariff } from "@/lib/tariff";
import { isDemo, demoTariff } from "@/lib/demo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  if (isDemo()) return NextResponse.json(demoTariff());
  try {
    return NextResponse.json(await getTariff());
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
