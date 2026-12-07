/**
 * Site-independent part of the stock watch: what an observation of a product
 * page looks like, what a site adapter has to provide, and the one function
 * that talks to a store.
 *
 * A watch item waits for one of two things on a product page:
 *
 * - "variant": one configuration of the product becomes orderable
 * - "bulk":    a quantity discount applies to everything that can be ordered
 *
 * How a page is read is the adapter's business (see stockBambu.ts). Whatever
 * the site, anything that cannot be read with certainty yields
 * `kind: "unknown"`, and callers must not treat unknown as either state.
 */

import type { StockTarget } from "../types/index.js";

const USER_AGENT = "sauna-reserve-restock-watch/1.0 (personal restock notifier)";
const REQUEST_TIMEOUT_MS = 15_000;
/** A product page is about 1.5 MB. Anything far beyond that is not the page. */
const MAX_BODY_CHARS = 8_000_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;

export type VariantAvailability =
  /** In stock: add to cart / buy now is offered. */
  | "orderable"
  /** Orders are accepted now for later shipment (pre-order / backorder). */
  | "preorder"
  /** Sold out. May carry a restock date; ordering is not possible. */
  | "sold_out"
  /** Listed but not open for orders (timed release, or notify-only pre-sale). */
  | "not_on_sale";

/** A definite reading of one configuration. */
export interface VariantKnown {
  kind: "known";
  target: "variant";
  availability: VariantAvailability;
  skuId: string;
  skuCode: string | null;
  /** The configuration's name as the page shows it now. */
  variantName: string;
  /** Current price. Null when the page's two sources disagree. */
  priceYen: number | null;
  /** Pre-discount price, when one is shown. */
  listPriceYen: number | null;
  /** Whether the page labels its prices as tax-inclusive. */
  taxIncluded: boolean;
  /** Sold out: the restock date the page announces. */
  restockEtaMs: number | null;
  /** Pre-order: the ship date the page announces. */
  shipEtdMs: number | null;
  /** Timed release: when sales open. */
  saleStartMs: number | null;
  /** Pre-order: the label on the store's buy button (e.g. "予約販売"). */
  preorderLabel: string | null;
  /** The store's general shipping line, when it states one. */
  shippingNote: string | null;
  link: {
    url: string;
    /** True when `url` is the store's own link with this configuration selected. */
    deepLink: boolean;
  };
  /** Things the reader should double-check, in Japanese. */
  warnings: string[];
  /** Raw inputs of the decision, for logs. */
  evidence: {
    isSoldOut: boolean;
    addFlag: boolean;
    preSale: "none" | "buyable" | "blocked";
    jsonLdAvailability: string | null;
  };
}

/** A definite reading of a quantity discount. */
export interface BulkKnown {
  kind: "known";
  target: "bulk";
  /** True when every orderable SKU gets the wanted discount at the wanted quantity. */
  dealOn: boolean;
  quantity: number;
  minDiscountPercent: number;
  totalSkus: number;
  /** SKUs that can be ordered now. */
  orderableSkus: number;
  /** Orderable SKUs that get at least the wanted discount at the wanted quantity. */
  qualifyingSkus: number;
  /**
   * Unit prices at the wanted quantity among qualifying SKUs, cheapest first,
   * e.g. [{ unitYen: 1560, listYen: 2400 }, { unitYen: 1885, listYen: 2900 }].
   */
  unitPrices: Array<{ unitYen: number; listYen: number }>;
  /** Whether the SKUs share one promotion, i.e. variants can be mixed. */
  mixable: boolean;
  link: { url: string };
  warnings: string[];
}

export type StockKnown = VariantKnown | BulkKnown;

export type StockUnknownReason =
  | "network"
  | "timeout"
  | "rate_limited"
  | "blocked"
  | "redirected"
  | "http_error"
  | "no_data"
  | "wrong_store"
  | "product_not_found"
  | "variant_not_matched"
  | "schema_changed"
  | "sources_disagree"
  | "unsupported";

export interface StockUnknown {
  kind: "unknown";
  reason: StockUnknownReason;
  detail: string;
  httpStatus?: number;
  /** Server-requested pause before the next attempt. */
  retryAfterMs?: number;
}

export type StockObservation = StockKnown | StockUnknown;

export function unknown(
  reason: StockUnknownReason,
  detail: string,
  extra: Partial<StockUnknown> = {}
): StockUnknown {
  return { kind: "unknown", reason, detail, ...extra };
}

/** One configuration of a product, as offered for registration. */
export interface ListedVariant {
  skuId: string;
  name: string;
  skuCode: string | null;
  priceYen: number;
  listPriceYen: number | null;
  availability: VariantAvailability;
}

/** What a product page offers to watch. Shown when the user sends its URL. */
export interface ProductListing {
  site: string;
  url: string;
  title: string;
  variants: ListedVariant[];
  /**
   * Quantity discounts that apply to every SKU that has any, as
   * "N or more → at least P% off".
   */
  bulkTiers: Array<{ quantity: number; percent: number }>;
}

/** The part of a watch item an adapter needs. */
export interface StockSubject {
  url: string;
  target: StockTarget;
}

/**
 * Everything site-specific. Adapters are pure: they turn a URL into the URL
 * to request, and a response body into a listing or an observation.
 */
export interface SiteAdapter {
  /** Stored on the item, e.g. "bambulab-jp". */
  id: string;
  /** Shown to the user, e.g. "Bambu Lab 日本公式ストア". */
  label: string;
  /** An example of a URL it accepts, for the help text. */
  example: string;
  /** The canonical product URL for what the user sent, or null if not ours. */
  productUrl(input: string): string | null;
  /** The URL to request for a listing (no target) or for one item. */
  fetchUrl(url: string, target?: StockTarget): string;
  list(html: string, url: string): ProductListing | StockUnknown;
  observe(html: string, subject: StockSubject): StockObservation;
}

/** Parses Retry-After (seconds or an HTTP date) into a bounded delay. */
export function parseRetryAfter(
  header: string | null,
  now: number = Date.now()
): number | undefined {
  if (!header) {
    return undefined;
  }
  const trimmed = header.trim();
  const delay = /^\d+$/.test(trimmed)
    ? Number(trimmed) * 1000
    : Date.parse(trimmed) - now;
  if (!Number.isFinite(delay) || delay <= 0) {
    return undefined;
  }
  return Math.min(delay, MAX_RETRY_AFTER_MS);
}

/**
 * Fetches one store page. Never throws: every failure comes back as an
 * `unknown` observation with the reason attached.
 *
 * One request, no retry, no redirect following, a hard timeout. Pacing is the
 * caller's job (see stockWatch.ts): this function must stay cheap for the store.
 *
 * @param fetchImpl - Injectable for tests
 */
export async function fetchStoreHtml(
  url: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<{ html: string } | StockUnknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html",
        "Accept-Language": "ja",
      },
      // A redirect means the edge is sending us to another region's store.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return name === "TimeoutError" || name === "AbortError"
      ? unknown("timeout", `no response within ${REQUEST_TIMEOUT_MS} ms`)
      : unknown("network", err instanceof Error ? err.message : String(err));
  }

  const status = response.status;
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now);
  if (status >= 300 && status < 400) {
    let host = "an unknown location";
    try {
      host = new URL(response.headers.get("location") ?? "").host;
    } catch {
      // Keep the placeholder.
    }
    return unknown("redirected", `redirected to ${host}`, {
      httpStatus: status,
    });
  }
  if (status === 429) {
    return unknown("rate_limited", "the store answered 429", {
      httpStatus: status,
      retryAfterMs,
    });
  }
  if (status === 403 || response.headers.get("cf-mitigated")) {
    return unknown("blocked", `access was refused (HTTP ${status})`, {
      httpStatus: status,
      retryAfterMs,
    });
  }
  if (!response.ok) {
    return unknown("http_error", `HTTP ${status}`, {
      httpStatus: status,
      retryAfterMs,
    });
  }

  let html: string;
  try {
    html = await response.text();
  } catch (err) {
    return unknown("network", err instanceof Error ? err.message : String(err));
  }
  if (html.length > MAX_BODY_CHARS) {
    return unknown("no_data", "the response is far larger than the page");
  }
  return { html };
}
