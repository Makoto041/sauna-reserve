/**
 * Reads the stock state of one configuration — the X2D AMS Combo — from the
 * Bambu Lab Japan store's product page.
 *
 * What the page offers, and what is trusted (verified against the live page on
 * 2026-12-07 JST; see README "X2D Combo 再入荷通知"):
 *
 * - The page embeds the product's own SKU list (`productSkuList`). Each SKU
 *   carries its configuration name, price and the flags the storefront's buy
 *   button is rendered from. That list is the source of truth here.
 * - The same page also embeds JSON-LD (`ProductGroup.hasVariant`) with a price,
 *   an availability and an official per-variant URL for every SKU. It is used
 *   only to cross-check, and to obtain the variant-selected link.
 *
 * What is deliberately *not* read: any "from" price of the product as a whole,
 * and any button text. The page renders "カートに追加" for accessories,
 * bundles and recommendations too, so button text says nothing about the Combo.
 *
 * Anything that cannot be read with certainty yields `kind: "unknown"`. The
 * caller must not treat unknown as either in stock or sold out.
 */

import {
  deref,
  extractFlightPayload,
  findObjects,
  isRecord,
  parseFlightRows,
  type FlightRows,
} from "./flight.js";

/** The one thing being monitored. Values marked "observed" come from the live page. */
export const X2D_TARGET = {
  productUrl: "https://jp.store.bambulab.com/products/x2d",
  origin: "https://jp.store.bambulab.com",
  seoCode: "x2d",
  /** Configuration name shown under "タイプ". This is what identifies the SKU. */
  variantName: "X2D AMS Combo",
  /** Observed SKU code of that configuration. Informational: a mismatch warns. */
  referenceSkuCode: "X2D-GIFT2",
  /** Observed SKU id. Only used to request the page with the Combo selected. */
  referenceSkuId: "764024199424598017",
  maxPriceYen: 144_000,
  /** Monitoring ends when the sale does: through 2026-12-10 23:59 JST. */
  deadlineMs: Date.parse("2026-12-11T00:00:00+09:00"),
} as const;

/**
 * `skr=yes` is the store's own "stay on this regional store" switch (its
 * region picker and internal links add it). Without it the edge redirects by
 * the caller's IP country, and a cloud egress address is not reliably Japanese.
 */
export const X2D_FETCH_URL =
  `${X2D_TARGET.productUrl}?id=${X2D_TARGET.referenceSkuId}&skr=yes`;

const USER_AGENT = "sauna-reserve-restock-watch/1.0 (personal restock notifier)";
const REQUEST_TIMEOUT_MS = 15_000;
/** The page is about 1.3 MB. Anything far beyond that is not the page. */
const MAX_BODY_CHARS = 8_000_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;

export type X2dAvailability =
  /** In stock: add to cart / buy now is offered. */
  | "orderable"
  /** Orders are accepted now for later shipment (pre-order / backorder). */
  | "preorder"
  /** Sold out. May carry a restock date; ordering is not possible. */
  | "sold_out"
  /** Listed but not open for orders (timed release, or notify-only pre-sale). */
  | "not_on_sale";

export interface X2dKnown {
  kind: "known";
  availability: X2dAvailability;
  skuId: string;
  skuCode: string | null;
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
    /** True when `url` is the official variant link and was seen to select the Combo. */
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

export type X2dUnknownReason =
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
  | "sources_disagree";

export interface X2dUnknown {
  kind: "unknown";
  reason: X2dUnknownReason;
  detail: string;
  httpStatus?: number;
  /** Server-requested pause before the next attempt. */
  retryAfterMs?: number;
}

export type X2dObservation = X2dKnown | X2dUnknown;

export function unknown(
  reason: X2dUnknownReason,
  detail: string,
  extra: Partial<X2dUnknown> = {}
): X2dUnknown {
  return { kind: "unknown", reason, detail, ...extra };
}

/** Case-, width- and spacing-insensitive form used to compare names. */
function normalizeName(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Reads an epoch-millisecond field that arrives as a number or digit string. */
function readEpochMs(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "" || value === "0") {
    return null;
  }
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isFinite(numeric)) {
    return undefined; // Present but unreadable.
  }
  return numeric > 0 ? numeric : null;
}

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/* ------------------------------------------------------------------ *
 * JSON-LD
 * ------------------------------------------------------------------ */

interface JsonLdVariant {
  sku: string;
  availability: string | null;
  price: number | null;
  currency: string | null;
  url: string | null;
}

const JSON_LD_PATTERN =
  /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;

/** Variants listed by the page's ProductGroup JSON-LD, or null when absent. */
export function readJsonLdVariants(html: string): JsonLdVariant[] | null {
  for (const match of html.matchAll(JSON_LD_PATTERN)) {
    let data: unknown;
    try {
      data = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (
      !isRecord(data) ||
      data["@type"] !== "ProductGroup" ||
      !Array.isArray(data.hasVariant)
    ) {
      continue;
    }
    const variants: JsonLdVariant[] = [];
    for (const entry of data.hasVariant) {
      if (!isRecord(entry) || !isRecord(entry.offers)) {
        continue;
      }
      const offers = entry.offers;
      const availability =
        typeof offers.availability === "string"
          ? (offers.availability.split("/").pop() ?? null)
          : null;
      variants.push({
        sku: String(entry.sku ?? ""),
        availability,
        price: isPrice(offers.price) ? offers.price : null,
        currency:
          typeof offers.priceCurrency === "string"
            ? offers.priceCurrency
            : null,
        url: typeof offers.url === "string" ? offers.url : null,
      });
    }
    return variants;
  }
  return null;
}

const LD_ORDERABLE = new Set([
  "InStock",
  "PreOrder",
  "PreSale",
  "BackOrder",
  "LimitedAvailability",
  "OnlineOnly",
]);
const LD_NOT_ORDERABLE = new Set(["OutOfStock", "SoldOut", "Discontinued"]);

/* ------------------------------------------------------------------ *
 * SKU reading
 * ------------------------------------------------------------------ */

interface SkuReading {
  id: string;
  code: string | null;
  names: string[];
  raw: Record<string, unknown>;
}

function readSkuList(
  rows: FlightRows,
  product: Record<string, unknown>
): SkuReading[] | string {
  const list = deref(rows, product.productSkuList);
  if (!Array.isArray(list) || list.length === 0) {
    return "productSkuList is missing or empty";
  }
  const skus: SkuReading[] = [];
  for (const entry of list) {
    const sku = deref(rows, entry);
    if (!isRecord(sku) || typeof sku.id !== "string") {
      return "a SKU entry could not be read";
    }
    const properties = deref(rows, sku.productSkuPropertyList);
    if (!Array.isArray(properties)) {
      return `SKU ${sku.id} has no readable configuration name`;
    }
    const names: string[] = [];
    for (const item of properties) {
      const property = deref(rows, item);
      if (!isRecord(property) || typeof property.propertyValue !== "string") {
        return `SKU ${sku.id} has an unreadable configuration name`;
      }
      names.push(property.propertyValue);
    }
    skus.push({
      id: sku.id,
      code: typeof sku.skuCode === "string" ? sku.skuCode : null,
      names,
      raw: sku,
    });
  }
  return skus;
}

/** The SKU ids the server rendered as "currently selected" for this product. */
function readSelectedSkuIds(rows: FlightRows): Set<string> {
  const selected = new Set<string>();
  const providers = findObjects(
    rows,
    (candidate) =>
      isRecord(candidate.productPromotion) &&
      candidate.productPromotion.seoCode === X2D_TARGET.seoCode &&
      "productSku" in candidate
  );
  for (const provider of providers) {
    const sku = deref(rows, provider.productSku);
    selected.add(isRecord(sku) && typeof sku.id === "string" ? sku.id : "?");
  }
  const tags = findObjects(
    rows,
    (candidate) =>
      candidate.seoCode === X2D_TARGET.seoCode &&
      typeof candidate.skuId === "string"
  );
  for (const tag of tags) {
    selected.add(tag.skuId as string);
  }
  return selected;
}

/** Pulls the store's "ships within N days" line out of the order-info HTML. */
function readShippingNote(orderInfo: unknown): string | null {
  if (typeof orderInfo !== "string") {
    return null;
  }
  const text = orderInfo
    .replace(/<[^>]+>/g, "\n")
    .replace(/&nbsp;/g, " ")
    .split("\n")
    .map((line) => line.replace(/[（(]\s*$/, "").trim())
    .find((line) => line.includes("出荷"));
  if (!text) {
    return null;
  }
  // "…出荷（配送規約は" → keep the statement, drop the dangling link lead-in.
  const cut = text.search(/[（(]/);
  const note = (cut > 0 ? text.slice(0, cut) : text).trim();
  return note.length > 0 && note.length <= 60 ? note : null;
}

/* ------------------------------------------------------------------ *
 * Page → observation
 * ------------------------------------------------------------------ */

/**
 * Interprets a product page.
 *
 * The availability rule mirrors the storefront's own buy-button logic (read
 * from its client bundle), in the same order:
 *
 * 1. `addFlag` false            → timed release, "入荷時に通知" only
 * 2. `isSoldOut` true           → disabled button (restock date / 売り切れ)
 * 3. pre-sale without `bugFlag` → notify-only pre-sale, cannot be ordered
 * 4. otherwise                  → カートに追加 / 今すぐ購入; with a pre-sale
 *                                 record the buy button is the pre-order one
 *
 * @param html - Response body
 * @param requestedSkuId - The `id` the page was requested with, if any
 */
export function parseX2dPage(
  html: string,
  requestedSkuId: string | null = X2D_TARGET.referenceSkuId
): X2dObservation {
  const payload = extractFlightPayload(html);
  if (payload.length === 0) {
    return unknown("no_data", "the page carries no embedded product data");
  }
  const rows = parseFlightRows(payload);

  // 1. The product itself (not a recommendation, accessory or bundle).
  const candidates = findObjects(
    rows,
    (candidate) =>
      candidate.seoCode === X2D_TARGET.seoCode &&
      "productSkuList" in candidate &&
      typeof candidate.id === "string"
  );
  if (candidates.length === 0) {
    return unknown("product_not_found", "no product with seoCode x2d");
  }
  if (new Set(candidates.map((candidate) => candidate.id)).size > 1) {
    return unknown("product_not_found", "more than one product claims x2d");
  }

  // 2. It has to be the Japanese store: same handle exists on other regions.
  for (const product of candidates) {
    const handle = product.seoUrlHandle;
    if (
      typeof handle !== "string" ||
      !handle.startsWith(`${X2D_TARGET.origin}/`)
    ) {
      return unknown("wrong_store", "the page is not the Japan store's");
    }
  }

  // 3. Exactly one SKU must be the Combo, in every copy of the product.
  let target: SkuReading | null = null;
  let fingerprint: string | null = null;
  for (const product of candidates) {
    const skus = readSkuList(rows, product);
    if (typeof skus === "string") {
      return unknown("schema_changed", skus);
    }
    const wanted = normalizeName(X2D_TARGET.variantName);
    const matches = skus.filter((sku) =>
      sku.names.some((name) => normalizeName(name) === wanted)
    );
    if (matches.length !== 1) {
      const seen = skus.map((sku) => sku.names.join("/")).join(", ");
      return unknown(
        "variant_not_matched",
        `${matches.length} configurations named "${X2D_TARGET.variantName}" (found: ${seen})`
      );
    }
    const raw = matches[0].raw;
    const print = JSON.stringify([
      matches[0].id,
      raw.isSoldOut,
      raw.addFlag,
      raw.price,
      raw.discountPrice,
      raw.eta,
      deref(rows, raw.productSkuPreSale) ?? "unresolved",
    ]);
    if (fingerprint !== null && fingerprint !== print) {
      return unknown(
        "sources_disagree",
        "the page lists the Combo twice with different states"
      );
    }
    fingerprint = print;
    target = matches[0];
  }
  if (target === null) {
    return unknown("product_not_found", "no product with seoCode x2d");
  }
  const sku = target.raw;
  const product = candidates[0];

  // 4. The flags the buy button is rendered from.
  if (typeof sku.isSoldOut !== "boolean" || typeof sku.addFlag !== "boolean") {
    return unknown("schema_changed", "isSoldOut/addFlag are not booleans");
  }
  const preSaleValue = deref(rows, sku.productSkuPreSale);
  let preSale: Record<string, unknown> | null = null;
  if (preSaleValue !== null && preSaleValue !== undefined) {
    if (!isRecord(preSaleValue) || typeof preSaleValue.bugFlag !== "boolean") {
      return unknown("schema_changed", "productSkuPreSale is unreadable");
    }
    preSale = preSaleValue;
  } else if (sku.productSkuPreSale !== null) {
    return unknown("schema_changed", "productSkuPreSale is unreadable");
  }
  const restockEtaMs = readEpochMs(sku.eta);
  const saleStartMs = readEpochMs(sku.saleTime);
  const shipEtdMs = preSale ? readEpochMs(preSale.hitEtd) : null;
  if (
    restockEtaMs === undefined ||
    saleStartMs === undefined ||
    shipEtdMs === undefined
  ) {
    return unknown("schema_changed", "a date field is unreadable");
  }

  let availability: X2dAvailability;
  if (!sku.addFlag) {
    availability = "not_on_sale";
  } else if (sku.isSoldOut) {
    availability = "sold_out";
  } else if (preSale && !preSale.bugFlag) {
    availability = "not_on_sale";
  } else {
    availability = preSale ? "preorder" : "orderable";
  }

  // 5. Price: what the SKU says, corroborated by JSON-LD.
  if (!isPrice(sku.price)) {
    return unknown("schema_changed", "the SKU has no readable price");
  }
  if (sku.discountPrice !== null && !isPrice(sku.discountPrice)) {
    return unknown("schema_changed", "the SKU's discount price is unreadable");
  }
  const skuPrice = sku.discountPrice ?? sku.price;
  const listPriceYen = skuPrice < sku.price ? sku.price : null;
  const warnings: string[] = [];

  const variants = readJsonLdVariants(html);
  const ld = variants?.find((variant) => variant.sku === target.id) ?? null;
  if (ld?.currency && ld.currency !== "JPY") {
    return unknown("wrong_store", `prices are in ${ld.currency}, not JPY`);
  }
  const isOrderable =
    availability === "orderable" || availability === "preorder";
  if (ld?.availability) {
    if (isOrderable && LD_NOT_ORDERABLE.has(ld.availability)) {
      return unknown(
        "sources_disagree",
        `SKU flags say orderable but JSON-LD says ${ld.availability}`
      );
    }
    if (availability === "sold_out" && LD_ORDERABLE.has(ld.availability)) {
      return unknown(
        "sources_disagree",
        `SKU flags say sold out but JSON-LD says ${ld.availability}`
      );
    }
  }
  let priceYen: number | null = skuPrice;
  if (ld?.price !== null && ld?.price !== undefined && ld.price !== skuPrice) {
    priceYen = null;
    warnings.push(
      `価格の表示が一致しません（${skuPrice.toLocaleString("ja-JP")}円 / ${ld.price.toLocaleString("ja-JP")}円）。ページで確認してください。`
    );
  }

  if (target.code !== X2D_TARGET.referenceSkuCode) {
    warnings.push(
      `SKUが参考値 ${X2D_TARGET.referenceSkuCode} と異なります（${target.code ?? "記載なし"}）。構成を確認してください。`
    );
  }

  // 6. Tax label and shipping line, as stated on the page.
  const priceNotes = deref(rows, product.priceDescriptionList);
  const taxIncluded =
    Array.isArray(priceNotes) &&
    priceNotes.some((note) => typeof note === "string" && note.includes("税込"));

  // 7. The variant-selected link is used only when the store publishes it for
  //    this SKU *and* this very response, requested with that id, came back
  //    with the Combo selected.
  const deepUrl = `${X2D_TARGET.productUrl}?id=${target.id}`;
  const selected = readSelectedSkuIds(rows);
  const deepLink =
    ld?.url === deepUrl &&
    requestedSkuId === target.id &&
    selected.size === 1 &&
    selected.has(target.id);

  return {
    kind: "known",
    availability,
    skuId: target.id,
    skuCode: target.code,
    variantName: X2D_TARGET.variantName,
    priceYen,
    listPriceYen,
    taxIncluded,
    restockEtaMs,
    shipEtdMs,
    saleStartMs,
    preorderLabel:
      preSale && typeof preSale.cta === "string" && preSale.cta.length > 0
        ? preSale.cta
        : null,
    shippingNote: readShippingNote(product.orderInfo),
    link: { url: deepLink ? deepUrl : X2D_TARGET.productUrl, deepLink },
    warnings,
    evidence: {
      isSoldOut: sku.isSoldOut,
      addFlag: sku.addFlag,
      preSale: preSale ? (preSale.bugFlag ? "buyable" : "blocked") : "none",
      jsonLdAvailability: ld?.availability ?? null,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Fetch
 * ------------------------------------------------------------------ */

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
 * caller's job (see x2dWatch.ts): this function must stay cheap for the store.
 *
 * @param fetchImpl - Injectable for tests
 */
export async function fetchStoreHtml(
  url: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<{ html: string } | X2dUnknown> {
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

/**
 * Fetches the X2D product page and interprets it. Never throws.
 *
 * @param fetchImpl - Injectable for tests
 */
export async function fetchX2dObservation(
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<X2dObservation> {
  const page = await fetchStoreHtml(X2D_FETCH_URL, fetchImpl, now);
  if ("kind" in page) {
    return page;
  }
  try {
    return parseX2dPage(page.html);
  } catch (err) {
    return unknown(
      "schema_changed",
      err instanceof Error ? err.message : String(err)
    );
  }
}
