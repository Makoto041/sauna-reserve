/**
 * Site adapter for the Bambu Lab Japan store (jp.store.bambulab.com).
 *
 * What a product page offers, and what is trusted (verified against live pages
 * on 2026-12-07 JST; see README "入荷監視"):
 *
 * - The page embeds the product's own SKU list (`productSkuList`). Each SKU
 *   carries its configuration name, price, the flags the storefront's buy
 *   button is rendered from and, for consumables, a quantity-discount table
 *   (`gradientDiscountSkus`). That list is the source of truth here.
 * - The same page also embeds JSON-LD (`ProductGroup.hasVariant`) with a price,
 *   an availability and an official per-variant URL for every SKU. It is used
 *   only to cross-check, and to obtain the variant-selected link.
 *
 * What is deliberately *not* read: any "from" price of the product as a whole,
 * and any button text. The page renders "カートに追加" for accessories,
 * bundles and recommendations too — and, on phones, for the product itself
 * even while it is sold out — so button text says nothing about one SKU.
 *
 * Everything here is pure: HTML in, listing or observation out.
 */

import type { StockTarget } from "../types/index.js";
import {
  deref,
  extractFlightPayload,
  findObjects,
  isRecord,
  parseFlightRows,
  type FlightRows,
} from "./flight.js";
import {
  unknown,
  type BulkKnown,
  type ListedVariant,
  type ProductListing,
  type SiteAdapter,
  type StockObservation,
  type StockUnknown,
  type VariantAvailability,
  type VariantKnown,
} from "./stockPage.js";

export const BAMBU_JP = {
  id: "bambulab-jp",
  label: "Bambu Lab 日本公式ストア",
  origin: "https://jp.store.bambulab.com",
  host: "jp.store.bambulab.com",
} as const;

/** How configuration names made of several options are joined. */
const NAME_SEPARATOR = " / ";

/**
 * The canonical product URL for a link to the store, or null when the link is
 * not a product page of the Japan store. Query strings (a selected variant,
 * tracking parameters) are dropped.
 */
export function bambuProductUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== BAMBU_JP.host || url.port) {
    return null;
  }
  const match = url.pathname.match(
    /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?products\/([a-z0-9][a-z0-9-]{0,99})\/?$/i
  );
  return match ? `${BAMBU_JP.origin}/products/${match[1].toLowerCase()}` : null;
}

function seoCodeOf(productUrl: string): string {
  return productUrl.slice(productUrl.lastIndexOf("/") + 1);
}

/**
 * `skr=yes` is the store's own "stay on this regional store" switch (its
 * region picker and internal links add it). Without it the edge redirects by
 * the caller's IP country, and a cloud egress address is not reliably Japanese.
 * `id` asks for the page with that configuration selected.
 */
export function bambuFetchUrl(productUrl: string, target?: StockTarget): string {
  return target?.type === "variant"
    ? `${productUrl}?id=${encodeURIComponent(target.skuId)}&skr=yes`
    : `${productUrl}?skr=yes`;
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
 * Product and SKU reading
 * ------------------------------------------------------------------ */

interface ProductData {
  rows: FlightRows;
  /** Every copy of the product the page carries (it can appear twice). */
  copies: Record<string, unknown>[];
  seoCode: string;
}

/** Finds the product the page is about — not a recommendation or accessory. */
function readProduct(html: string, productUrl: string): ProductData | StockUnknown {
  const seoCode = seoCodeOf(productUrl);
  const payload = extractFlightPayload(html);
  if (payload.length === 0) {
    return unknown("no_data", "the page carries no embedded product data");
  }
  const rows = parseFlightRows(payload);
  const copies = findObjects(
    rows,
    (candidate) =>
      candidate.seoCode === seoCode &&
      "productSkuList" in candidate &&
      typeof candidate.id === "string"
  );
  if (copies.length === 0) {
    return unknown("product_not_found", `no product with seoCode ${seoCode}`);
  }
  if (new Set(copies.map((copy) => copy.id)).size > 1) {
    return unknown("product_not_found", `more than one product claims ${seoCode}`);
  }
  // It has to be the Japanese store: the same handle exists on other regions.
  for (const copy of copies) {
    const handle = copy.seoUrlHandle;
    if (typeof handle !== "string" || !handle.startsWith(`${BAMBU_JP.origin}/`)) {
      return unknown("wrong_store", "the page is not the Japan store's");
    }
  }
  return { rows, copies, seoCode };
}

interface SkuReading {
  id: string;
  code: string | null;
  /** Option values in the page's order, e.g. ["マットチャコール", "スプール付き", "1kg"]. */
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

interface SkuState {
  availability: VariantAvailability;
  isSoldOut: boolean;
  addFlag: boolean;
  preSale: Record<string, unknown> | null;
  restockEtaMs: number | null;
  saleStartMs: number | null;
  shipEtdMs: number | null;
  /** List price. */
  price: number;
  /** What is charged now. */
  currentPrice: number;
}

/**
 * Reads the flags the buy button is rendered from.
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
 * @returns The state, or a description of what could not be read
 */
function readSkuState(
  rows: FlightRows,
  sku: Record<string, unknown>
): SkuState | string {
  if (typeof sku.isSoldOut !== "boolean" || typeof sku.addFlag !== "boolean") {
    return "isSoldOut/addFlag are not booleans";
  }
  const preSaleValue = deref(rows, sku.productSkuPreSale);
  let preSale: Record<string, unknown> | null = null;
  if (preSaleValue !== null && preSaleValue !== undefined) {
    if (!isRecord(preSaleValue) || typeof preSaleValue.bugFlag !== "boolean") {
      return "productSkuPreSale is unreadable";
    }
    preSale = preSaleValue;
  } else if (sku.productSkuPreSale !== null) {
    return "productSkuPreSale is unreadable";
  }
  const restockEtaMs = readEpochMs(sku.eta);
  const saleStartMs = readEpochMs(sku.saleTime);
  const shipEtdMs = preSale ? readEpochMs(preSale.hitEtd) : null;
  if (
    restockEtaMs === undefined ||
    saleStartMs === undefined ||
    shipEtdMs === undefined
  ) {
    return "a date field is unreadable";
  }
  if (!isPrice(sku.price)) {
    return "the SKU has no readable price";
  }
  if (sku.discountPrice !== null && !isPrice(sku.discountPrice)) {
    return "the SKU's discount price is unreadable";
  }

  let availability: VariantAvailability;
  if (!sku.addFlag) {
    availability = "not_on_sale";
  } else if (sku.isSoldOut) {
    availability = "sold_out";
  } else if (preSale && !preSale.bugFlag) {
    availability = "not_on_sale";
  } else {
    availability = preSale ? "preorder" : "orderable";
  }
  return {
    availability,
    isSoldOut: sku.isSoldOut,
    addFlag: sku.addFlag,
    preSale,
    restockEtaMs,
    saleStartMs,
    shipEtdMs,
    price: sku.price,
    currentPrice: sku.discountPrice ?? sku.price,
  };
}

/** Quantity-discount tiers of one SKU, or a description of what is unreadable. */
function readTiers(
  rows: FlightRows,
  sku: Record<string, unknown>
): Array<{ quantity: number; unitYen: number }> | string {
  const tiers = deref(rows, sku.gradientDiscountSkus);
  if (tiers === null || tiers === undefined) {
    return [];
  }
  if (!Array.isArray(tiers)) {
    return "the tier table is unreadable";
  }
  const result: Array<{ quantity: number; unitYen: number }> = [];
  for (const item of tiers) {
    const tier = deref(rows, item);
    if (
      !isRecord(tier) ||
      !isPrice(tier.gradientDiscountPrice) ||
      typeof tier.thresholdValue !== "number" ||
      !Number.isFinite(tier.thresholdValue)
    ) {
      return "a discount tier is unreadable";
    }
    result.push({
      quantity: tier.thresholdValue,
      unitYen: tier.gradientDiscountPrice,
    });
  }
  return result;
}

/** The SKU ids the server rendered as "currently selected" for this product. */
function readSelectedSkuIds(rows: FlightRows, seoCode: string): Set<string> {
  const selected = new Set<string>();
  const providers = findObjects(
    rows,
    (candidate) =>
      isRecord(candidate.productPromotion) &&
      candidate.productPromotion.seoCode === seoCode &&
      "productSku" in candidate
  );
  for (const provider of providers) {
    const sku = deref(rows, provider.productSku);
    selected.add(isRecord(sku) && typeof sku.id === "string" ? sku.id : "?");
  }
  const tags = findObjects(
    rows,
    (candidate) =>
      candidate.seoCode === seoCode && typeof candidate.skuId === "string"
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
 * Page → observation: one configuration
 * ------------------------------------------------------------------ */

/**
 * Reads the state of one configuration, identified by its SKU id.
 *
 * @param requestedSkuId - The `id` the page was requested with, if any. The
 *   variant-selected link is offered only when it is this configuration's.
 */
export function observeBambuVariant(
  html: string,
  productUrl: string,
  target: Extract<StockTarget, { type: "variant" }>,
  requestedSkuId: string | null = target.skuId
): VariantKnown | StockUnknown {
  const data = readProduct(html, productUrl);
  if ("kind" in data) {
    return data;
  }
  const { rows, copies, seoCode } = data;

  // Exactly one SKU must be the wanted one, in every copy of the product.
  let found: SkuReading | null = null;
  let fingerprint: string | null = null;
  for (const copy of copies) {
    const skus = readSkuList(rows, copy);
    if (typeof skus === "string") {
      return unknown("schema_changed", skus);
    }
    const matches = skus.filter((sku) => sku.id === target.skuId);
    if (matches.length !== 1) {
      const seen = skus
        .map((sku) => sku.names.join(NAME_SEPARATOR))
        .slice(0, 8)
        .join(", ");
      return unknown(
        "variant_not_matched",
        `${matches.length} configurations with id ${target.skuId} ("${target.name}"; found: ${seen})`
      );
    }
    const raw = matches[0].raw;
    const print = JSON.stringify([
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
        "the page lists the configuration twice with different states"
      );
    }
    fingerprint = print;
    found = matches[0];
  }
  if (found === null) {
    return unknown("product_not_found", `no product with seoCode ${seoCode}`);
  }
  const sku = found;
  const product = copies[0];

  const state = readSkuState(rows, sku.raw);
  if (typeof state === "string") {
    return unknown("schema_changed", state);
  }
  const { availability, preSale } = state;
  const listPriceYen = state.currentPrice < state.price ? state.price : null;
  const warnings: string[] = [];

  // Price and availability: what the SKU says, corroborated by JSON-LD.
  const variants = readJsonLdVariants(html);
  const ld = variants?.find((variant) => variant.sku === sku.id) ?? null;
  if (ld?.currency && ld.currency !== "JPY") {
    return unknown("wrong_store", `prices are in ${ld.currency}, not JPY`);
  }
  const orderable = availability === "orderable" || availability === "preorder";
  if (ld?.availability) {
    if (orderable && LD_NOT_ORDERABLE.has(ld.availability)) {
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
  let priceYen: number | null = state.currentPrice;
  if (
    ld?.price !== null &&
    ld?.price !== undefined &&
    ld.price !== state.currentPrice
  ) {
    priceYen = null;
    warnings.push(
      `価格の表示が一致しません（${state.currentPrice.toLocaleString("ja-JP")}円 / ${ld.price.toLocaleString("ja-JP")}円）。ページで確認してください。`
    );
  }

  // The id is what was registered; a renamed or re-coded SKU is still that
  // SKU, but worth a second look before paying.
  const variantName = sku.names.join(NAME_SEPARATOR);
  if (normalizeName(variantName) !== normalizeName(target.name)) {
    warnings.push(
      `構成名が登録時（${target.name}）から変わっています（${variantName}）。構成を確認してください。`
    );
  }
  if (target.skuCode && sku.code !== target.skuCode) {
    warnings.push(
      `SKUが登録時の ${target.skuCode} と異なります（${sku.code ?? "記載なし"}）。構成を確認してください。`
    );
  }

  // Tax label and shipping line, as stated on the page.
  const priceNotes = deref(rows, product.priceDescriptionList);
  const taxIncluded =
    Array.isArray(priceNotes) &&
    priceNotes.some((note) => typeof note === "string" && note.includes("税込"));

  // The variant-selected link is used only when the store publishes it for
  // this SKU *and* this very response, requested with that id, came back with
  // the configuration selected.
  const deepUrl = `${productUrl}?id=${sku.id}`;
  const selected = readSelectedSkuIds(rows, seoCode);
  const deepLink =
    ld?.url === deepUrl &&
    requestedSkuId === sku.id &&
    selected.size === 1 &&
    selected.has(sku.id);

  return {
    kind: "known",
    target: "variant",
    availability,
    skuId: sku.id,
    skuCode: sku.code,
    variantName,
    priceYen,
    listPriceYen,
    taxIncluded,
    restockEtaMs: state.restockEtaMs,
    shipEtdMs: state.shipEtdMs,
    saleStartMs: state.saleStartMs,
    preorderLabel:
      preSale && typeof preSale.cta === "string" && preSale.cta.length > 0
        ? preSale.cta
        : null,
    shippingNote: readShippingNote(product.orderInfo),
    link: { url: deepLink ? deepUrl : productUrl, deepLink },
    warnings,
    evidence: {
      isSoldOut: state.isSoldOut,
      addFlag: state.addFlag,
      preSale: preSale ? (preSale.bugFlag ? "buyable" : "blocked") : "none",
      jsonLdAvailability: ld?.availability ?? null,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Page → observation: quantity discount
 * ------------------------------------------------------------------ */

/**
 * Answers "do `quantity` units get at least `minDiscountPercent` off right
 * now?" for the product as a whole.
 *
 * The store attaches a quantity-tier table to every SKU of a consumable: a
 * unit price per minimum quantity, shared by one promotion so variants can be
 * mixed. A SKU qualifies when the best tier reachable with `quantity` units
 * prices a unit at or below (100 − percent)% of its list price. The deal is
 * "on" when nothing that can be ordered is left out.
 */
export function observeBambuBulk(
  html: string,
  productUrl: string,
  target: Extract<StockTarget, { type: "bulk" }>
): BulkKnown | StockUnknown {
  const data = readProduct(html, productUrl);
  if ("kind" in data) {
    return data;
  }
  const { rows, copies } = data;
  const skus = readSkuList(rows, copies[0]);
  if (typeof skus === "string") {
    return unknown("schema_changed", skus);
  }

  let orderableSkus = 0;
  let qualifyingSkus = 0;
  const promotions = new Set<string>();
  const prices = new Map<string, { unitYen: number; listYen: number }>();

  for (const sku of skus) {
    const state = readSkuState(rows, sku.raw);
    if (typeof state === "string") {
      return unknown("schema_changed", state);
    }
    if (state.availability !== "orderable" && state.availability !== "preorder") {
      continue;
    }
    orderableSkus++;

    const tiers = readTiers(rows, sku.raw);
    if (typeof tiers === "string") {
      return unknown("schema_changed", tiers);
    }
    // Best unit price reachable with the wanted quantity.
    let unitYen = state.currentPrice;
    for (const tier of tiers) {
      if (tier.quantity <= target.quantity) {
        unitYen = Math.min(unitYen, tier.unitYen);
      }
    }
    // Integer arithmetic: 1,885 / 2,900 is exactly 65%, and must count.
    if (unitYen * 100 > state.price * (100 - target.minDiscountPercent)) {
      continue;
    }
    qualifyingSkus++;
    prices.set(`${unitYen}/${state.price}`, { unitYen, listYen: state.price });
    promotions.add(String(sku.raw.gradientDiscountActivityId ?? "none"));
  }

  return {
    kind: "known",
    target: "bulk",
    // Nothing that can be ordered is left out of the discount.
    dealOn: orderableSkus > 0 && qualifyingSkus === orderableSkus,
    quantity: target.quantity,
    minDiscountPercent: target.minDiscountPercent,
    totalSkus: skus.length,
    orderableSkus,
    qualifyingSkus,
    unitPrices: [...prices.values()].sort((a, b) => a.unitYen - b.unitYen),
    mixable: promotions.size === 1 && !promotions.has("none"),
    link: { url: productUrl },
    warnings: [],
  };
}

/* ------------------------------------------------------------------ *
 * Page → listing (what can be watched)
 * ------------------------------------------------------------------ */

/** Lists a product's configurations and quantity discounts. */
export function listBambuProduct(
  html: string,
  productUrl: string
): ProductListing | StockUnknown {
  const data = readProduct(html, productUrl);
  if ("kind" in data) {
    return data;
  }
  const { rows, copies } = data;
  const product = copies[0];
  const skus = readSkuList(rows, product);
  if (typeof skus === "string") {
    return unknown("schema_changed", skus);
  }

  const variants: ListedVariant[] = [];
  /** quantity → smallest discount among the SKUs that have that tier. */
  const tierPercent = new Map<number, number>();
  const tierCount = new Map<number, number>();
  let tieredSkus = 0;

  for (const sku of skus) {
    const state = readSkuState(rows, sku.raw);
    if (typeof state === "string") {
      return unknown("schema_changed", state);
    }
    variants.push({
      skuId: sku.id,
      name: sku.names.join(NAME_SEPARATOR),
      skuCode: sku.code,
      priceYen: state.currentPrice,
      listPriceYen: state.currentPrice < state.price ? state.price : null,
      availability: state.availability,
    });

    const tiers = readTiers(rows, sku.raw);
    if (typeof tiers === "string") {
      return unknown("schema_changed", tiers);
    }
    if (tiers.length > 0) {
      tieredSkus++;
    }
    for (const tier of tiers) {
      const percent = Math.floor(((state.price - tier.unitYen) * 100) / state.price);
      tierPercent.set(
        tier.quantity,
        Math.min(tierPercent.get(tier.quantity) ?? 100, percent)
      );
      tierCount.set(tier.quantity, (tierCount.get(tier.quantity) ?? 0) + 1);
    }
  }

  return {
    site: BAMBU_JP.id,
    url: productUrl,
    title: typeof product.name === "string" && product.name ? product.name : data.seoCode,
    variants,
    // Only tiers every discounted SKU shares; a positive discount only.
    bulkTiers: [...tierPercent.entries()]
      .filter(([quantity, percent]) => tierCount.get(quantity) === tieredSkus && percent > 0)
      .map(([quantity, percent]) => ({ quantity, percent }))
      .sort((a, b) => a.quantity - b.quantity),
  };
}

/* ------------------------------------------------------------------ *
 * Adapter
 * ------------------------------------------------------------------ */

export const bambuJpAdapter: SiteAdapter = {
  id: BAMBU_JP.id,
  label: BAMBU_JP.label,
  example: `${BAMBU_JP.origin}/products/x2d`,
  productUrl: bambuProductUrl,
  fetchUrl: bambuFetchUrl,
  list: listBambuProduct,
  observe(html, subject): StockObservation {
    return subject.target.type === "variant"
      ? observeBambuVariant(html, subject.url, subject.target)
      : observeBambuBulk(html, subject.url, subject.target);
  },
};
