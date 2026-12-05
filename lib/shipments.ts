/**
 * Parcel tracking through the 17TRACK API (v2.2).
 *
 * 17TRACK aggregates thousands of carriers, including the Argentine ones
 * (Correo Argentino, OCA, Andreani, Via Cargo), behind one API. A number has
 * to be *registered* once — that is what spends quota — and from then on
 * 17TRACK polls the carrier itself every few hours; reading the result with
 * `gettrackinfo` is free. So the flow per refresh is: read everything, and
 * register only the numbers 17TRACK reports as unknown.
 */

import { isCorreoEcommerce, isCorreoPiece, trackCorreo } from "./correoArgentino";

const API = "https://api.17track.net/track/v2.2";
/** 17TRACK rejects calls with more than 40 numbers. */
const BATCH = 40;
/** 17TRACK only refreshes a number every 6–12 h; re-reading it more often
 *  than this just burns the 3 req/s rate limit. */
const CACHE_MS = 10 * 60 * 1000;

/** Carriers offered in the picker. `0` means "let 17TRACK detect it". Codes
 *  come from https://res.17track.net/asset/carrier/info/apicarrier.all.json */
export const CARRIERS: { code: number; name: string }[] = [
  { code: 0, name: "Auto-detect" },
  { code: 1121, name: "Correo Argentino" },
  { code: 100497, name: "Andreani" },
  { code: 100199, name: "OCA" },
  { code: 100535, name: "Via Cargo" },
];

const CORREO_ARGENTINO = 1121;

const CARRIER_NAME = new Map(CARRIERS.filter((c) => c.code).map((c) => [c.code, c.name]));

/** 17TRACK's main statuses, plus `Pending` for a number that was registered
 *  but has no carrier data yet. */
export type ShipmentStatus =
  | "Pending"
  | "NotFound"
  | "InfoReceived"
  | "InTransit"
  | "Expired"
  | "AvailableForPickup"
  | "OutForDelivery"
  | "DeliveryFailure"
  | "Delivered"
  | "Exception";

/** What the panel sends for each configured shipment. */
export interface ShipmentQuery {
  number: string;
  /** 17TRACK carrier code; 0 or missing = auto-detect. */
  carrier?: number;
}

export interface ShipmentEvent {
  /** ISO 8601, null when the carrier gave no usable time. */
  time: string | null;
  description: string;
  location: string;
}

export interface ShipmentResult {
  number: string;
  /** Carrier the panel asked for (0 = auto), echoed so it can match rows. */
  requestedCarrier: number;
  /** Carrier 17TRACK is actually tracking with, once known. */
  carrier: number | null;
  carrierName: string | null;
  status: ShipmentStatus;
  subStatus: string | null;
  /** Newest first. */
  events: ShipmentEvent[];
  /** Set when 17TRACK refused the number (bad format, carrier not detected…). */
  error?: string;
}

export interface ShipmentQuota {
  total: number;
  used: number;
  remaining: number;
}

/** Normalize a tracking number the way carriers print it: no spaces, upper case. */
export function normalizeNumber(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

/** Carrier implied by a number's format, or 0 when it doesn't say. 17TRACK
 *  can't auto-detect Correo Argentino's domestic e-commerce numbers (eleven
 *  digits, then a serial — e.g. 00010039085AE0005GCE801), so we tag those. */
export function guessCarrier(number: string): number {
  if (isCorreoEcommerce(number)) return CORREO_ARGENTINO;
  return 0;
}

/** 17TRACK's own format rule: 5–50 letters, digits or dashes. */
export function isValidNumber(n: string): boolean {
  return /^[A-Z0-9-]{5,50}$/.test(n);
}

/* ------------------------------------------------------------- API plumbing */

interface ApiError {
  code: number;
  message: string;
}

interface ApiRejected {
  number: string;
  carrier?: number;
  error: ApiError;
}

interface ApiEnvelope<A> {
  code: number;
  data?: { accepted?: A[]; rejected?: ApiRejected[]; errors?: ApiError[] } & Record<string, unknown>;
}

const NOT_REGISTERED = -18019902;
const ALREADY_REGISTERED = -18019901;
const NO_INFO_YET = -18019909;

/** Messages for the rejections a user can actually act on. */
const ERROR_TEXT: Record<number, string> = {
  [-18019903]: "Carrier not detected — pick it explicitly",
  [-18019907]: "17TRACK daily limit reached",
  [-18019908]: "17TRACK quota used up",
  [-18019910]: "Invalid carrier for this number",
  [-18010012]: "Invalid tracking number",
};

async function call<A>(key: string, endpoint: string, body: unknown): Promise<ApiEnvelope<A>> {
  const res = await fetch(`${API}/${endpoint}`, {
    method: "POST",
    headers: { "17token": key, "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (res.status === 401) throw new Error("17TRACK rejected the API key");
  if (res.status === 429) throw new Error("17TRACK rate limit hit, try again shortly");
  if (!res.ok) throw new Error(`17TRACK ${endpoint} failed: HTTP ${res.status}`);
  const json = (await res.json()) as ApiEnvelope<A>;
  const errors = json.data?.errors;
  if (errors?.length) throw new Error(`17TRACK ${endpoint}: ${errors[0].message}`);
  if (json.code !== 0) throw new Error(`17TRACK ${endpoint} failed (code ${json.code})`);
  return json;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function toApiItem(q: ShipmentQuery) {
  return q.carrier ? { number: q.number, carrier: q.carrier } : { number: q.number };
}

/* --------------------------------------------------- track_info → our shape */

interface RawEvent {
  time_iso?: string | null;
  time_utc?: string | null;
  description?: string | null;
  location?: string | null;
}

interface RawTrackInfo {
  latest_status?: { status?: string | null; sub_status?: string | null };
  tracking?: {
    providers?: {
      provider?: { key?: number; name?: string | null };
      events?: RawEvent[];
    }[];
  };
}

interface RawAccepted {
  number: string;
  carrier?: number;
  track_info?: RawTrackInfo;
}

const KNOWN_STATUSES = new Set<ShipmentStatus>([
  "NotFound",
  "InfoReceived",
  "InTransit",
  "Expired",
  "AvailableForPickup",
  "OutForDelivery",
  "DeliveryFailure",
  "Delivered",
  "Exception",
]);

function toEvent(e: RawEvent): ShipmentEvent {
  const time = e.time_iso || e.time_utc || null;
  return {
    time: time && !Number.isNaN(Date.parse(time)) ? time : null,
    description: (e.description ?? "").trim(),
    location: (e.location ?? "").trim(),
  };
}

/** 17TRACK lists one provider per leg, destination first. An international
 * parcel reads as "Poland Post → Correo Argentino"; a domestic one is just
 * the carrier's name. */
function carrierLabel(
  carrier: number | null,
  providers: { provider?: { key?: number; name?: string | null } }[]
): string | null {
  const names = providers
    .map((p) => (p.provider?.key && CARRIER_NAME.get(p.provider.key)) || p.provider?.name)
    .filter((n): n is string => !!n)
    .reverse();
  const legs = names.filter((n, i) => names.indexOf(n) === i);
  if (legs.length > 1) return legs.join(" → ");
  return (carrier && CARRIER_NAME.get(carrier)) || legs[0] || null;
}

function fromAccepted(a: RawAccepted, requested: number): ShipmentResult {
  const info = a.track_info ?? {};
  const providers = info.tracking?.providers ?? [];
  // A parcel handed between carriers lists one provider per leg; merge them
  // into a single newest-first timeline.
  const events = providers
    .flatMap((p) => p.events ?? [])
    .map(toEvent)
    .filter((e) => e.description)
    .sort((x, y) => (y.time ? Date.parse(y.time) : 0) - (x.time ? Date.parse(x.time) : 0));
  const raw = info.latest_status?.status as ShipmentStatus | undefined;
  const carrier = a.carrier ?? providers[0]?.provider?.key ?? null;
  return {
    number: a.number,
    requestedCarrier: requested,
    carrier,
    carrierName: carrierLabel(carrier, providers),
    status: raw && KNOWN_STATUSES.has(raw) ? raw : "NotFound",
    subStatus: info.latest_status?.sub_status ?? null,
    events,
  };
}

function pending(q: ShipmentQuery): ShipmentResult {
  return {
    number: q.number,
    requestedCarrier: q.carrier ?? 0,
    carrier: q.carrier || null,
    carrierName: (q.carrier && CARRIER_NAME.get(q.carrier)) || null,
    status: "Pending",
    subStatus: null,
    events: [],
  };
}

function failed(q: ShipmentQuery, err: ApiError): ShipmentResult {
  return { ...pending(q), status: "NotFound", error: ERROR_TEXT[err.code] ?? err.message };
}

async function fromCorreo(q: ShipmentQuery): Promise<ShipmentResult> {
  const base = { ...pending(q), carrier: CORREO_ARGENTINO, carrierName: "Correo Argentino" };
  try {
    const { status, events } = await trackCorreo(q.number);
    return { ...base, status, events };
  } catch {
    return { ...base, status: "NotFound", error: "Correo Argentino didn't answer, retrying later" };
  }
}

/* ------------------------------------------------------------------ cache */

const g = globalThis as unknown as {
  __sfShipCache?: Map<string, { at: number; result: ShipmentResult }>;
  __sfShipQuota?: Map<string, { at: number; quota: ShipmentQuota }>;
};
const cache = (g.__sfShipCache ??= new Map());
const quotaCache = (g.__sfShipQuota ??= new Map());

const cacheKey = (key: string, q: ShipmentQuery) => `${key}\u0000${q.number}\u0000${q.carrier ?? 0}`;

/* ----------------------------------------------------------------- public */

/** Point an already-registered number at a different carrier. Best effort:
 *  if 17TRACK refuses, the next read simply reports what it has. */
async function changeCarrier(key: string, number: string, carrier: number): Promise<void> {
  try {
    await call(key, "changecarrier", [{ number, carrier_new: carrier }]);
  } catch {
    // ignore: the following gettrackinfo surfaces the real state
  }
}

/** One read pass: `gettrackinfo` for every query, keyed by number. */
async function readInfo(
  key: string,
  queries: ShipmentQuery[]
): Promise<{ results: Map<string, ShipmentResult>; unregistered: ShipmentQuery[] }> {
  const results = new Map<string, ShipmentResult>();
  const unregistered: ShipmentQuery[] = [];
  const byNumber = new Map(queries.map((q) => [q.number, q]));
  for (const batch of chunks(queries, BATCH)) {
    const res = await call<RawAccepted>(key, "gettrackinfo", batch.map(toApiItem));
    for (const a of res.data?.accepted ?? []) {
      const q = byNumber.get(a.number);
      if (q) results.set(q.number, fromAccepted(a, q.carrier ?? 0));
    }
    for (const r of res.data?.rejected ?? []) {
      const q = byNumber.get(r.number);
      if (!q) continue;
      if (r.error.code === NOT_REGISTERED) unregistered.push(q);
      else if (r.error.code === NO_INFO_YET) results.set(q.number, pending(q));
      else results.set(q.number, failed(q, r.error));
    }
  }
  return { results, unregistered };
}

/**
 * Current status of every query. Numbers 17TRACK does not know yet are
 * registered first (one quota unit each). Results are cached per number for
 * a few minutes unless `force` is set.
 */
export async function trackShipments(
  key: string,
  queries: ShipmentQuery[],
  opts: { force?: boolean } = {}
): Promise<ShipmentResult[]> {
  const now = Date.now();
  const fresh = new Map<string, ShipmentResult>();
  const stale: ShipmentQuery[] = [];
  for (const q of queries) {
    const hit = cache.get(cacheKey(key, q));
    if (!opts.force && hit && now - hit.at < CACHE_MS) fresh.set(q.number, hit.result);
    else stale.push(q);
  }

  // Correo Argentino e-commerce numbers come straight from Correo: 17TRACK
  // registers them but never gets their events.
  const direct = stale.filter(
    (q) => isCorreoEcommerce(q.number) && (!q.carrier || q.carrier === CORREO_ARGENTINO)
  );
  for (const q of direct) {
    const r = await fromCorreo(q);
    fresh.set(q.number, r);
    if (!r.error) cache.set(cacheKey(key, q), { at: now, result: r });
  }
  const viaApi = stale.filter((q) => !direct.includes(q));

  if (viaApi.length) {
    const { results, unregistered } = await readInfo(key, viaApi);
    if (unregistered.length) {
      // Registering spends quota, so the cached readout is now stale.
      quotaCache.delete(key);
      const toRead: ShipmentQuery[] = [];
      for (const batch of chunks(unregistered, BATCH)) {
        const res = await call<{ number: string }>(key, "register", batch.map(toApiItem));
        for (const a of res.data?.accepted ?? []) {
          const q = batch.find((b) => b.number === a.number);
          if (q) toRead.push(q);
        }
        for (const r of res.data?.rejected ?? []) {
          const q = batch.find((b) => b.number === r.number);
          if (!q) continue;
          if (r.error.code === ALREADY_REGISTERED) {
            // Registered earlier under another carrier (or auto-detect): move
            // it to the one asked for. Free, and capped at 5 changes per number.
            if (q.carrier) await changeCarrier(key, q.number, q.carrier);
            toRead.push(q);
          } else results.set(q.number, failed(q, r.error));
        }
      }
      // A freshly registered number usually has no data for a few minutes;
      // read it once anyway in case 17TRACK already had it from another user.
      if (toRead.length) {
        const second = await readInfo(key, toRead);
        for (const [n, r] of second.results) results.set(n, r);
        for (const q of second.unregistered) results.set(q.number, pending(q));
      }
    }
    // Correo piece numbers that 17TRACK has nothing for: ask Correo itself.
    for (const q of viaApi) {
      const r = results.get(q.number);
      if (!r || r.events.length || !isCorreoPiece(q.number)) continue;
      if (q.carrier && q.carrier !== CORREO_ARGENTINO) continue;
      const own = await fromCorreo(q);
      if (own.events.length) results.set(q.number, own);
    }
    for (const q of viaApi) {
      const r = results.get(q.number) ?? pending(q);
      fresh.set(q.number, r);
      // Don't cache "just registered" so the next refresh looks again soon.
      if (r.status !== "Pending") cache.set(cacheKey(key, q), { at: now, result: r });
    }
  }

  return queries.map((q) => fresh.get(q.number) ?? pending(q));
}

/** Remaining 17TRACK registrations for this key. Never throws: a quota
 *  readout is nice to have, not worth failing the panel over. */
export async function fetchQuota(key: string): Promise<ShipmentQuota | null> {
  const hit = quotaCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.quota;
  try {
    const res = await call<never>(key, "getquota", []);
    const d = (res.data ?? {}) as Record<string, unknown>;
    const quota = {
      total: Number(d.quota_total ?? 0),
      used: Number(d.quota_used ?? 0),
      remaining: Number(d.quota_remain ?? 0),
    };
    quotaCache.set(key, { at: Date.now(), quota });
    return quota;
  } catch {
    return null;
  }
}
