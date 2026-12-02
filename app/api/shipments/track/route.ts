import { NextRequest, NextResponse } from "next/server";
import {
  fetchQuota,
  guessCarrier,
  isValidNumber,
  normalizeNumber,
  trackShipments,
  type ShipmentQuery,
} from "@/lib/shipments";
import { isDemo, demoShipments } from "@/lib/demo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  key?: string;
  shipments?: { number?: unknown; carrier?: unknown }[];
  force?: boolean;
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Body;
    const seen = new Set<string>();
    const queries: ShipmentQuery[] = [];
    for (const s of Array.isArray(body.shipments) ? body.shipments : []) {
      const number = typeof s?.number === "string" ? normalizeNumber(s.number) : "";
      if (!isValidNumber(number) || seen.has(number)) continue;
      seen.add(number);
      const explicit = typeof s.carrier === "number" && s.carrier > 0 ? Math.floor(s.carrier) : 0;
      const carrier = explicit || guessCarrier(number);
      queries.push({ number, carrier });
    }

    if (isDemo()) return NextResponse.json(demoShipments(queries));

    const key = body.key?.trim();
    if (!key) {
      return NextResponse.json({ error: "Missing 17TRACK API key." }, { status: 400 });
    }
    if (queries.length === 0) return NextResponse.json({ results: [], quota: await fetchQuota(key) });

    // Sequential on purpose: tracking may register numbers, and the quota
    // read afterwards should already reflect that.
    const results = await trackShipments(key, queries, { force: body.force === true });
    const quota = await fetchQuota(key);
    return NextResponse.json({ results, quota });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
