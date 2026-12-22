// Safe to import from client components (no Node built-ins).

/** Port the PC Monitor agent (agent/pcmon_agent.py) listens on by default. */
export const PCMON_DEFAULT_PORT = 9183;
/** Calendar months are cut in this zone unless the panel asks for another. */
export const PCMON_DEFAULT_TZ = "America/Argentina/Buenos_Aires";

/** Hosts are typed by the user and fetched server-side, so keep them to a
 *  bare IP or hostname — no scheme, path or credentials smuggled into the URL. */
export function isValidHost(host: string): boolean {
  return /^[A-Za-z0-9.-]{1,253}$/.test(host) || /^[0-9A-Fa-f:]{2,39}$/.test(host);
}
