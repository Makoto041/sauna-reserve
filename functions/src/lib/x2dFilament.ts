/**
 * Reads the bulk-discount state of PLA Matte filament from the Bambu Lab Japan
 * store, to answer one question: "do six rolls get 35% off right now?"
 *
 * The store attaches a quantity-tier table (`gradientDiscountSkus`) to every
 * filament SKU: a unit price per minimum quantity, shared by one promotion so
 * colours can be mixed. On 2026-12-07 JST all 42 PLA Matte SKUs (25 colours,
 * with and without spool) carried:
 *
 *   2+ rolls 25% off · 4+ 30% off · 6+ 35% off · 10+ 45% off
 *
 * This is secondary information shown next to the printer restock, so the page
 * is fetched rarely (see FILAMENT_CHECK_INTERVAL_MS in x2dWatch.ts). As with
 * the printer, anything that cannot be read with certainty is "unknown".
 */

import {
  deref,
  extractFlightPayload,
  findObjects,
  isRecord,
  parseFlightRows,
} from "./flight.js";
import { fetchStoreHtml, unknown, type X2dUnknown } from "./x2dPage.js";

export const FILAMENT_TARGET = {
  name: "PLA Matte",
  productUrl: "https://jp.store.bambulab.com/products/pla-matte-filament",
  origin: "https://jp.store.bambulab.com",
  seoCode: "pla-matte-filament",
  /** "6本で…" */
  quantity: 6,
  /** "…35%オフ" */
  minDiscountPercent: 35,
} as const;

export const FILAMENT_FETCH_URL = `${FILAMENT_TARGET.productUrl}?skr=yes`;

export interface FilamentKnown {
  kind: "known";
  /** True when every orderable SKU gets the wanted discount at the wanted quantity. */
  dealOn: boolean;
  totalSkus: number;
  /** SKUs that can be ordered now. */
  orderableSkus: number;
  /** Orderable SKUs that get at least the wanted discount at the wanted quantity. */
  qualifyingSkus: number;
  /** Distinct colours among the qualifying SKUs. */
  qualifyingColors: number;
  /**
   * Unit prices at the wanted quantity among qualifying SKUs, cheapest first,
   * e.g. [{ unitYen: 1560, listYen: 2400 }, { unitYen: 1885, listYen: 2900 }].
   */
  unitPrices: Array<{ unitYen: number; listYen: number }>;
  /** Whether all the SKUs share one promotion, i.e. colours can be mixed. */
  mixable: boolean;
}

export type FilamentObservation = FilamentKnown | X2dUnknown;

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Interprets the PLA Matte product page.
 *
 * A SKU qualifies when the best tier reachable with `quantity` rolls prices a
 * roll at or below (100 − minDiscountPercent)% of its list price.
 */
export function parseFilamentPage(html: string): FilamentObservation {
  const payload = extractFlightPayload(html);
  if (payload.length === 0) {
    return unknown("no_data", "the page carries no embedded product data");
  }
  const rows = parseFlightRows(payload);
  const candidates = findObjects(
    rows,
    (candidate) =>
      candidate.seoCode === FILAMENT_TARGET.seoCode &&
      "productSkuList" in candidate &&
      typeof candidate.id === "string"
  );
  if (candidates.length === 0) {
    return unknown("product_not_found", "no product with that seoCode");
  }
  if (new Set(candidates.map((candidate) => candidate.id)).size > 1) {
    return unknown("product_not_found", "more than one product matches");
  }
  const product = candidates[0];
  const handle = product.seoUrlHandle;
  if (
    typeof handle !== "string" ||
    !handle.startsWith(`${FILAMENT_TARGET.origin}/`)
  ) {
    return unknown("wrong_store", "the page is not the Japan store's");
  }

  const list = deref(rows, product.productSkuList);
  if (!Array.isArray(list) || list.length === 0) {
    return unknown("schema_changed", "productSkuList is missing or empty");
  }

  let orderableSkus = 0;
  let qualifyingSkus = 0;
  const colors = new Set<string>();
  const promotions = new Set<string>();
  const prices = new Map<string, { unitYen: number; listYen: number }>();

  for (const entry of list) {
    const sku = deref(rows, entry);
    if (
      !isRecord(sku) ||
      typeof sku.isSoldOut !== "boolean" ||
      typeof sku.addFlag !== "boolean" ||
      !isPrice(sku.price)
    ) {
      return unknown("schema_changed", "a SKU entry could not be read");
    }
    if (sku.discountPrice !== null && !isPrice(sku.discountPrice)) {
      return unknown("schema_changed", "a discount price is unreadable");
    }
    const preSale = deref(rows, sku.productSkuPreSale);
    const blockedPreSale = isRecord(preSale) && preSale.bugFlag !== true;
    if (sku.isSoldOut || !sku.addFlag || blockedPreSale) {
      continue;
    }
    orderableSkus++;

    // Best unit price reachable with the wanted quantity.
    let unitYen: number = sku.discountPrice ?? sku.price;
    const tiers = deref(rows, sku.gradientDiscountSkus);
    if (tiers !== null && tiers !== undefined) {
      if (!Array.isArray(tiers)) {
        return unknown("schema_changed", "the tier table is unreadable");
      }
      for (const item of tiers) {
        const tier = deref(rows, item);
        if (
          !isRecord(tier) ||
          !isPrice(tier.gradientDiscountPrice) ||
          typeof tier.thresholdValue !== "number"
        ) {
          return unknown("schema_changed", "a discount tier is unreadable");
        }
        if (tier.thresholdValue <= FILAMENT_TARGET.quantity) {
          unitYen = Math.min(unitYen, tier.gradientDiscountPrice);
        }
      }
    }
    // Integer arithmetic: 1,885 / 2,900 is exactly 65%, and must count.
    if (unitYen * 100 > sku.price * (100 - FILAMENT_TARGET.minDiscountPercent)) {
      continue;
    }
    qualifyingSkus++;
    prices.set(`${unitYen}/${sku.price}`, { unitYen, listYen: sku.price });
    promotions.add(String(sku.gradientDiscountActivityId ?? "none"));

    const properties = deref(rows, sku.productSkuPropertyList);
    if (Array.isArray(properties)) {
      const first = deref(rows, properties[0]);
      if (isRecord(first) && typeof first.propertyValue === "string") {
        colors.add(first.propertyValue);
      }
    }
  }

  return {
    kind: "known",
    // "All colours": nothing that can be ordered is left out of the discount.
    dealOn: orderableSkus > 0 && qualifyingSkus === orderableSkus,
    totalSkus: list.length,
    orderableSkus,
    qualifyingSkus,
    qualifyingColors: colors.size,
    unitPrices: [...prices.values()].sort((a, b) => a.unitYen - b.unitYen),
    mixable: promotions.size === 1 && !promotions.has("none"),
  };
}

/**
 * Fetches the PLA Matte page and interprets it. Never throws.
 *
 * @param fetchImpl - Injectable for tests
 */
export async function fetchFilamentObservation(
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<FilamentObservation> {
  const page = await fetchStoreHtml(FILAMENT_FETCH_URL, fetchImpl, now);
  if ("kind" in page) {
    return page;
  }
  try {
    return parseFilamentPage(page.html);
  } catch (err) {
    return unknown(
      "schema_changed",
      err instanceof Error ? err.message : String(err)
    );
  }
}
