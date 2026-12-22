// Safe to import from client components (no Node built-ins).

export const DISTRIBUTORS = ["edenor", "edesur"] as const;
export type Distributor = (typeof DISTRIBUTORS)[number];

/** Residential categories, by the household's monthly consumption. */
export const CATEGORIES = [
  { key: "R1", range: "up to 150 kWh" },
  { key: "R2", range: "151–400 kWh" },
  { key: "R3", range: "401–500 kWh" },
  { key: "R4", range: "501–600 kWh" },
  { key: "R5", range: "601–700 kWh" },
  { key: "R6", range: "over 700 kWh" },
] as const;
export type Category = (typeof CATEGORIES)[number]["key"];

/** Pesos per kWh before tax, unsubsidized residential tariff (T1-R). */
export type TariffPeriod = Record<Distributor, Record<Category, number>>;

export interface TariffData {
  currency: "ARS";
  /** "YYYY-MM" → prices in force that month. */
  periods: Record<string, TariffPeriod>;
  /** VAT on residential electricity. Municipal and provincial charges vary
   *  by district and aren't in the schedule, so they aren't included. */
  vat: number;
  fetchedAt: string;
}

/** Price per kWh with VAT for a month. A month without its own schedule uses
 *  the latest one before it, which is what stays in force. */
export function pricePerKwh(
  data: TariffData,
  month: string,
  distributor: Distributor,
  category: Category
): number | null {
  const key = Object.keys(data.periods)
    .filter((p) => p <= month)
    .sort()
    .pop();
  return key ? data.periods[key][distributor][category] * (1 + data.vat) : null;
}
