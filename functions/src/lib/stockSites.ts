/**
 * The sites the stock watch can read, and the two operations built on them:
 * list what a product page offers, and observe one watch item.
 *
 * Adding a site means writing a SiteAdapter (see stockPage.ts) and listing it
 * here. Nothing else in the watch knows which store it is talking to.
 */

import { bambuJpAdapter } from "./stockBambu.js";
import {
  fetchStoreHtml,
  unknown,
  type ProductListing,
  type SiteAdapter,
  type StockObservation,
  type StockSubject,
  type StockUnknown,
} from "./stockPage.js";

export const SITE_ADAPTERS: readonly SiteAdapter[] = [bambuJpAdapter];

export function adapterById(id: string): SiteAdapter | null {
  return SITE_ADAPTERS.find((adapter) => adapter.id === id) ?? null;
}

/**
 * Recognises a product link.
 *
 * Only links an adapter claims are ever requested: the bot does not fetch
 * arbitrary URLs it is sent.
 */
export function resolveProductUrl(
  input: string
): { adapter: SiteAdapter; url: string } | null {
  for (const adapter of SITE_ADAPTERS) {
    const url = adapter.productUrl(input);
    if (url) {
      return { adapter, url };
    }
  }
  return null;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Fetches a product page and lists what can be watched on it. Never throws.
 *
 * @param fetchImpl - Injectable for tests
 */
export async function fetchProductListing(
  adapter: SiteAdapter,
  url: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<ProductListing | StockUnknown> {
  const page = await fetchStoreHtml(adapter.fetchUrl(url), fetchImpl, now);
  if ("kind" in page) {
    return page;
  }
  try {
    return adapter.list(page.html, url);
  } catch (err) {
    return unknown("schema_changed", describeError(err));
  }
}

/**
 * Fetches the page of one watch item and interprets it. One request; never
 * throws.
 *
 * @param fetchImpl - Injectable for tests
 */
export async function fetchStockObservation(
  item: StockSubject & { site: string },
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<StockObservation> {
  const adapter = adapterById(item.site);
  // The stored URL is re-checked: only an adapter's own pages are requested.
  if (!adapter || adapter.productUrl(item.url) !== item.url) {
    return unknown("unsupported", `no adapter for ${item.site}`);
  }
  const page = await fetchStoreHtml(
    adapter.fetchUrl(item.url, item.target),
    fetchImpl,
    now
  );
  if ("kind" in page) {
    return page;
  }
  try {
    return adapter.observe(page.html, item);
  } catch (err) {
    return unknown("schema_changed", describeError(err));
  }
}
