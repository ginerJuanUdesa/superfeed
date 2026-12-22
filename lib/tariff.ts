import { getKV, setKV } from "./db";
import { CATEGORIES, type Category, type TariffData, type TariffPeriod } from "./tariffShared";

/**
 * Residential electricity prices for Edenor and Edesur, read from the
 * regulator (ENRE), which publishes one schedule per month as an HTML table
 * plus a JSON index of all of them, newest first.
 */
const BASE = "https://www.enre.gov.ar/web/tarifasd.nsf/todoscuadros";
const INDEX_URL = `${BASE}?ReadViewEntries&outputformat=JSON&Count=6`;
const KV_KEY = "pcmonitor_tariff_ar";
const TTL_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15_000;
const VAT = 0.21;
/** Enough for the current and previous month even if the newest is late. */
const PERIODS = 3;

async function get(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  if (!res.ok) throw new Error(`ENRE HTTP ${res.status}`);
  return new TextDecoder("latin1").decode(await res.arrayBuffer());
}

export function parseIndex(text: string): { id: string; month: string }[] {
  const re = /todoscuadros\/([0-9A-F]{32})\?opendocument[^]*?Cuadro Tarifario del (\d{2})-(\d{4})/gi;
  return [...text.matchAll(re)].map((m) => ({ id: m[1], month: `${m[3]}-${m[2]}` }));
}

/** Pull R1–R6 out of the "Tarifa 1 - R sin subsidio" block. Throws when the
 *  layout changes, so a wrong number never reaches the panel. */
export function parseSchedule(html: string): TariffPeriod {
  // The subsidized block repeats the same R1–R6 tables, so cut it off first.
  const block = /Tarifa\s+1\s*-\s*R\s+sin\s+subsidio([^]*?)Tarifa\s+1\s*-\s*R\s+con\s+subsidio/i.exec(html)?.[1];
  if (!block) throw new Error("ENRE schedule layout changed");
  const rows = [...block.matchAll(/<tr[^>]*>([^]*?)<\/tr>/gi)].map((r) =>
    [...r[1].matchAll(/<td[^>]*>([^]*?)<\/td>/gi)].map((c) =>
      c[1].replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim()
    )
  );
  const edenor: Partial<Record<Category, number>> = {};
  const edesur: Partial<Record<Category, number>> = {};
  let current: Category | null = null;
  for (const cells of rows) {
    const cat = CATEGORIES.find((c) => c.key === cells[0])?.key;
    if (cat) {
      if (cells[2] !== "EDENOR" || cells[3] !== "EDESUR") throw new Error("ENRE schedule columns changed");
      current = cat;
      continue;
    }
    if (current && /^Cargo Variable/i.test(cells[0] ?? "") && cells[1] === "$/kWh") {
      edenor[current] = Number(cells[2].replace(/,/g, ""));
      edesur[current] = Number(cells[3].replace(/,/g, ""));
      current = null;
    }
  }
  for (const { key } of CATEGORIES) {
    if (!(edenor[key]! > 0) || !(edesur[key]! > 0)) throw new Error(`ENRE schedule is missing ${key}`);
  }
  return { edenor, edesur } as TariffPeriod;
}

async function fetchTariff(): Promise<TariffData> {
  const entries = parseIndex(await get(INDEX_URL)).slice(0, PERIODS);
  if (entries.length === 0) throw new Error("ENRE index is empty");
  const parsed = await Promise.all(
    entries.map(async (e) => [e.month, parseSchedule(await get(`${BASE}/${e.id}?opendocument`))] as const)
  );
  return { currency: "ARS", periods: Object.fromEntries(parsed), vat: VAT, fetchedAt: new Date().toISOString() };
}

let inflight: Promise<TariffData> | null = null;
let failedAt = 0;

/** Cached for 12 h. If ENRE is down, the last good schedule keeps working. */
export async function getTariff(): Promise<TariffData> {
  const cached = getKV<TariffData>(KV_KEY);
  if (cached && Date.now() - Date.parse(cached.fetchedAt) < TTL_MS) return cached;
  if (cached && Date.now() - failedAt < RETRY_MS) return cached;
  inflight ??= fetchTariff()
    .then((data) => {
      setKV(KV_KEY, data);
      return data;
    })
    .finally(() => {
      inflight = null;
    });
  try {
    return await inflight;
  } catch (err) {
    failedAt = Date.now();
    console.error("[pcmonitor] tariff fetch failed:", err);
    if (cached) return cached;
    throw err;
  }
}
