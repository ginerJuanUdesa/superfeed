/**
 * Correo Argentino's own tracking, for the parcels 17TRACK can't see.
 *
 * 17TRACK accepts domestic e-commerce numbers (eleven digits, then a serial —
 * e.g. 00010039085AE0005GCE801) and the piece numbers printed on their labels
 * (e.g. HC581703500AR) but often gets no events for them. Correo's tracking
 * forms post to a public endpoint that answers with an HTML table, so we read
 * it directly: the e-commerce form for the long numbers, the domestic one for
 * piece numbers.
 */

import type { ShipmentEvent, ShipmentStatus } from "./shipments";

const ENDPOINT = "https://www.correoargentino.com.ar/sites/all/modules/custom/ca_forms/api/wsFacade.php";
const FORM = "https://www.correoargentino.com.ar/formularios/e-commerce";
const TIMEOUT_MS = 15_000;

/** A Correo Argentino e-commerce number: twenty-three letters and digits,
 *  a run of ten or more digits and then a letter (00010039085AE0005GCE801,
 *  00009171224A8LM3L3IC101, 0001335246533A31LI2C401). */
export function isCorreoEcommerce(number: string): boolean {
  return /^(?=[0-9A-Z]{23}$)\d{10,}[A-Z]/.test(number);
}

/** A Correo Argentino piece number: two letters, nine digits, "AR". */
export function isCorreoPiece(number: string): boolean {
  return /^[A-Z]{2}\d{9}AR$/.test(number);
}

export interface CorreoResult {
  status: ShipmentStatus;
  /** Newest first. */
  events: ShipmentEvent[];
  /** The piece number Correo prints on the label (e.g. HC-581703500-AR). */
  piece: string | null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => ENTITIES[e])
    .replace(/\s+/g, " ")
    .trim();
}

/** "INGRESO AL CORREO" → "Ingreso al correo". */
function sentence(s: string): string {
  const lower = s.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

// Not "la", "las", "los": they start town names (La Plata, Las Heras).
const LOWER = new Set(["de", "del", "y"]);

/** "TAFI VIEJO" → "Tafi Viejo", "CTP S.M.DE TUCUMAN" → "CTP S.M. de Tucuman". */
function place(s: string): string {
  return s
    .replace(/\.(?=\p{L}{2})/gu, ". ")
    .split(/\s+/)
    .map((w, i, words) => {
      if (/^(\p{L}\.)+$/u.test(w) || !/[AEIOUÁÉÍÓÚ]/i.test(w)) return w.toUpperCase(); // S.M., CTP
      const lower = w.toLowerCase();
      if (i > 0 && LOWER.has(lower)) return lower;
      if (/^\p{L}{1,3}$/u.test(w) && /^\d+$/.test(words[i + 1] ?? "")) return w.toUpperCase(); // UP 17
      return lower.replace(/(^|-)\p{L}/gu, (m) => m.toUpperCase());
    })
    .join(" ");
}

/** "02-12-2026 12:11", Argentina time (UTC-3, no DST) → ISO 8601. */
function isoTime(s: string): string | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const [, d, mo, y, h, mi] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:00-03:00`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

function statusOf(latest: string, events: number): ShipmentStatus {
  const s = latest.toUpperCase();
  if (/NO ENTREGAD|NO SE ENTREG|DEVOLUCI|DEVUELT|RECHAZ|AUSENTE|DIRECCION INCORRECTA/.test(s)) return "DeliveryFailure";
  if (/ENTREGAD|ENTREGA EN DOMICILIO|ENTREGA EFECTIVA/.test(s)) return "Delivered";
  if (/DISPONIBLE|PARA RETIRAR|EN ESPERA DE RETIRO|ARRIBO A SUCURSAL/.test(s)) return "AvailableForPickup";
  if (/DISTRIBUCI|EN REPARTO|SALIDA A REPARTO/.test(s)) return "OutForDelivery";
  if (events === 1 && /PREIMPOSICION/.test(s)) return "InfoReceived";
  return "InTransit";
}

/** Parse the form's HTML answer. Exported for testing. */
export function parseCorreoEcommerce(html: string): CorreoResult {
  const piece = /pieza:\s*<span[^>]*>([^<]+)</i.exec(html)?.[1]?.trim() || null;
  const events: ShipmentEvent[] = [];
  for (const row of html.split(/<tr>/i).slice(1)) {
    const cell = (title: string) =>
      text(new RegExp(`data-title="${title}:"[^>]*>([\\s\\S]*?)</td>`, "i").exec(row)?.[1] ?? "");
    const when = cell("Fecha");
    const history = cell("Historia");
    if (!when && !history) continue;
    const estado = cell("Estado");
    events.push({
      time: isoTime(when),
      // "INTENTO DE ENTREGA" + "ENTREGADO" → "Intento de entrega: entregado"
      description: sentence([history, estado].filter(Boolean).join(": ")),
      location: place(cell("Planta")),
    });
  }
  events.sort((a, b) => (b.time ? Date.parse(b.time) : 0) - (a.time ? Date.parse(a.time) : 0));
  if (events.length === 0) return { status: "NotFound", events, piece };
  return { status: statusOf(events[0].description, events.length), events, piece };
}

/** Track an e-commerce number or a piece number; anything else is NotFound. */
export async function trackCorreo(number: string): Promise<CorreoResult> {
  let form: Record<string, string>;
  if (isCorreoEcommerce(number)) form = { action: "ecommerce", id: number };
  else if (isCorreoPiece(number))
    form = { action: "ondnc", producto: number.slice(0, 2), id: number.slice(2, 11), pais: "AR" };
  else return { status: "NotFound", events: [], piece: null };
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      "x-requested-with": "XMLHttpRequest",
      referer: FORM,
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    },
    body: new URLSearchParams(form).toString(),
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Correo Argentino answered HTTP ${res.status}`);
  return parseCorreoEcommerce(await res.text());
}
