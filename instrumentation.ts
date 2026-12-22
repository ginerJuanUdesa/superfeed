// Server-side background scheduler.
//
// `register()` is called once per Next.js server instance on boot. We use it to
// keep the HF feed current WITHOUT anyone opening the app — a hosted, always-on
// server should keep pulling on its own. Each tick only asks Hugging Face for
// the accounts that are due (see syncHF), so most ticks cost a few requests.

const SYNC_INTERVAL_MS = 5 * 60 * 1000;
const INITIAL_DELAY_MS = 20 * 1000; // let the server settle after boot

export async function register() {
  // Next calls register() in every runtime; the sync needs Node (sqlite + fetch).
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Guard against a double start (dev HMR, repeated register calls).
  const g = globalThis as unknown as { __sfSweepStarted?: boolean };
  if (g.__sfSweepStarted) return;
  g.__sfSweepStarted = true;

  const { syncHF } = await import("./lib/hf");

  const tick = () => syncHF().catch((err) => console.error("[hf] background sync failed:", err));

  setTimeout(tick, INITIAL_DELAY_MS);
  setInterval(tick, SYNC_INTERVAL_MS);
}
