import { describe, it, expect, vi } from "vitest";
import {
  bambuFetchUrl,
  bambuProductUrl,
  listBambuProduct,
  observeBambuBulk,
  observeBambuVariant,
} from "../src/lib/stockBambu.js";
import {
  parseRetryAfter,
  type BulkKnown,
  type ProductListing,
  type StockObservation,
  type VariantKnown,
} from "../src/lib/stockPage.js";
import {
  fetchProductListing,
  fetchStockObservation,
  resolveProductUrl,
} from "../src/lib/stockSites.js";
import {
  deref,
  extractFlightPayload,
  findObjects,
  isRecord,
  parseFlightRows,
} from "../src/lib/flight.js";
import {
  BUNDLE_ID,
  CAPTURED,
  COMBO_ID,
  COMBO_PRESALE_ROW,
  COMBO_TARGET,
  PLA_ITEM,
  PLA_MATTE,
  PLA_MATTE_URL,
  SINGLE_ID,
  SIX_FOR_35,
  X2D_ITEM,
  X2D_URL,
  comboInStock,
  comboPreorder,
  onlySingleInStock,
  patchJsonLd,
  patchProduct,
  patchRow,
  patchSku,
  removeJsonLd,
} from "./helpers/bambuFixture.js";

/** Reads the Combo from an X2D page, as the watch does. */
function parseX2dPage(
  html: string,
  requestedSkuId: string | null = COMBO_ID
): VariantKnown | Exclude<StockObservation, { kind: "known" }> {
  return observeBambuVariant(html, X2D_URL, COMBO_TARGET, requestedSkuId);
}

function known(observation: StockObservation): VariantKnown {
  if (observation.kind !== "known" || observation.target !== "variant") {
    throw new Error(`expected a known variant, got ${JSON.stringify(observation)}`);
  }
  return observation;
}

const DEEP_LINK = `https://jp.store.bambulab.com/products/x2d?id=${COMBO_ID}`;

describe("observeBambuVariant: the captured page (sold out, restock date announced)", () => {
  const observation = known(parseX2dPage(CAPTURED));

  it("identifies the Combo by its SKU id and reports its current name", () => {
    expect(observation.variantName).toBe("X2D AMS Combo");
    expect(observation.skuId).toBe(COMBO_ID);
    expect(observation.skuCode).toBe("X2D-GIFT2");
    expect(observation.warnings).toEqual([]);
  });

  it("reads it as sold out, with the announced restock date", () => {
    expect(observation.availability).toBe("sold_out");
    // 2026-12-10 00:59:59 JST: the store shows this as "12月10日".
    expect(observation.restockEtaMs).toBe(1796831999000);
    expect(observation.evidence).toEqual({
      isSoldOut: true,
      addFlag: true,
      preSale: "buyable",
      jsonLdAvailability: "OutOfStock",
    });
  });

  it("reads the Combo's own tax-inclusive price, not the product's lowest", () => {
    // The standalone printer is 108,000 and the bundle 180,000 on this page.
    expect(observation.priceYen).toBe(144_000);
    expect(observation.listPriceYen).toBe(165_000);
    expect(observation.taxIncluded).toBe(true);
  });

  it("is not fooled by another configuration that can be ordered", () => {
    // In the capture the 造形増量セット (X2D-GIFT3) is orderable while the
    // Combo is not: its "カートに追加" must not count.
    expect(CAPTURED).toContain("X2D-GIFT3");
    expect(observation.availability).toBe("sold_out");
  });

  it("uses the official variant link once the page confirms it selects the Combo", () => {
    expect(observation.link).toEqual({ url: DEEP_LINK, deepLink: true });
  });

  it("reads the store's shipping line", () => {
    expect(observation.shippingNote).toBe("日本国内倉庫から2～3営業日以内出荷");
  });
});

describe("observeBambuVariant: availability", () => {
  it("reports the Combo as orderable when only it can be bought", () => {
    // Bundle sold out as well, so the Combo is the only orderable SKU.
    const html = patchJsonLd(
      patchSku(comboInStock(), BUNDLE_ID, { isSoldOut: true }),
      BUNDLE_ID,
      { availability: "https://schema.org/OutOfStock" }
    );
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("orderable");
    expect(observation.priceYen).toBe(144_000);
    expect(observation.restockEtaMs).toBeNull();
    expect(observation.evidence.preSale).toBe("none");
  });

  it("keeps the Combo sold out when only the standalone printer is in stock", () => {
    const observation = known(parseX2dPage(onlySingleInStock()));
    expect(observation.skuId).toBe(COMBO_ID);
    expect(observation.availability).toBe("sold_out");
  });

  it("reports pre-orders that are accepted now, with label and ship date", () => {
    const observation = known(parseX2dPage(comboPreorder()));
    expect(observation.availability).toBe("preorder");
    expect(observation.preorderLabel).toBe("予約販売");
    expect(observation.shipEtdMs).toBe(1798473599000);
  });

  it("does not treat a notify-only pre-sale as orderable", () => {
    // Pre-sale record without the buy flag: the store shows 入荷時に通知.
    const html = patchRow(comboPreorder(), COMBO_PRESALE_ROW, { bugFlag: false });
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("not_on_sale");
    expect(observation.evidence.preSale).toBe("blocked");
  });

  it("does not treat a timed release as orderable", () => {
    const html = patchSku(comboInStock(), COMBO_ID, {
      addFlag: false,
      saleTime: "1796900000000",
    });
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("not_on_sale");
    expect(observation.saleStartMs).toBe(1796900000000);
  });

  it("stays sold out when only a restock date is announced", () => {
    const html = patchSku(CAPTURED, COMBO_ID, { eta: "1797000000000" });
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("sold_out");
    expect(observation.restockEtaMs).toBe(1797000000000);
  });
});

describe("observeBambuVariant: price", () => {
  it("reports a price above the limit as it is", () => {
    const observation = known(parseX2dPage(comboInStock(CAPTURED, 150_000)));
    expect(observation.availability).toBe("orderable");
    expect(observation.priceYen).toBe(150_000);
  });

  it("falls back to the list price when the discount is gone", () => {
    const html = patchJsonLd(
      patchSku(comboInStock(), COMBO_ID, { discountPrice: null }),
      COMBO_ID,
      { price: 165_000 }
    );
    const observation = known(parseX2dPage(html));
    expect(observation.priceYen).toBe(165_000);
    expect(observation.listPriceYen).toBeNull();
  });

  it("refuses to pick a price when the page's two sources disagree", () => {
    const html = patchJsonLd(comboInStock(), COMBO_ID, { price: 150_000 });
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("orderable");
    expect(observation.priceYen).toBeNull();
    expect(observation.warnings.join()).toContain("価格の表示が一致しません");
  });

  it("does not claim tax-inclusive when the page does not say so", () => {
    const html = patchProduct(comboInStock(), { priceDescriptionList: [] });
    expect(known(parseX2dPage(html)).taxIncluded).toBe(false);
  });
});

describe("observeBambuVariant: anything uncertain is unknown", () => {
  function reason(html: string): string {
    const observation = parseX2dPage(html);
    return observation.kind === "unknown" ? observation.reason : "known";
  }

  it("a page without product data (block page, challenge)", () => {
    expect(reason("<html><body>Just a moment...</body></html>")).toBe("no_data");
  });

  it("the configuration is no longer on the page", () => {
    const html = patchSku(CAPTURED, COMBO_ID, { id: "1" });
    expect(reason(html)).toBe("variant_not_matched");
  });

  it("two configurations carry the Combo's id", () => {
    const html = patchSku(CAPTURED, SINGLE_ID, { id: COMBO_ID });
    expect(reason(html)).toBe("variant_not_matched");
  });

  it("another region's store answered", () => {
    const html = patchProduct(CAPTURED, {
      seoUrlHandle: "https://us.store.bambulab.com/products/x2d",
    });
    expect(reason(html)).toBe("wrong_store");
  });

  it("prices are not in yen", () => {
    const html = patchJsonLd(CAPTURED, COMBO_ID, { priceCurrency: "USD" });
    expect(reason(html)).toBe("wrong_store");
  });

  it("the stock flag changed type", () => {
    const html = patchSku(CAPTURED, COMBO_ID, { isSoldOut: "false" });
    expect(reason(html)).toBe("schema_changed");
  });

  it("the SKU flags say orderable but JSON-LD says out of stock", () => {
    const html = patchSku(CAPTURED, COMBO_ID, { isSoldOut: false, eta: null });
    expect(reason(html)).toBe("sources_disagree");
  });

  it("the SKU flags say sold out but JSON-LD says in stock", () => {
    const html = patchJsonLd(CAPTURED, COMBO_ID, {
      availability: "https://schema.org/InStock",
    });
    expect(reason(html)).toBe("sources_disagree");
  });

  it("a referenced SKU row is missing", () => {
    const html = patchProduct(CAPTURED, { productSkuList: "$fffff" });
    expect(reason(html)).toBe("schema_changed");
  });
});

describe("observeBambuVariant: identity and link details", () => {
  it("still reports the Combo, with a warning, when it was renamed", () => {
    const html = patchRow(comboInStock(), "102", { propertyValue: "X2D Combo Plus" });
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("orderable");
    expect(observation.variantName).toBe("X2D Combo Plus");
    expect(observation.warnings).toEqual([
      "構成名が登録時（X2D AMS Combo）から変わっています（X2D Combo Plus）。構成を確認してください。",
    ]);
  });

  it("is not misled by another configuration taking over the Combo's name", () => {
    // The standalone printer is renamed to the Combo's name and is in stock.
    const html = patchRow(onlySingleInStock(), "109", { propertyValue: "X2D AMS Combo" });
    expect(known(parseX2dPage(html)).availability).toBe("sold_out");
  });

  it("still reports the Combo, with a warning, when only the SKU code changed", () => {
    const html = patchSku(comboInStock(), COMBO_ID, { skuCode: "X2D-NEW" });
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("orderable");
    expect(observation.warnings.join()).toContain("X2D-GIFT2");
    expect(observation.warnings.join()).toContain("X2D-NEW");
  });

  it("falls back to the plain product URL when the page was not requested with the Combo's id", () => {
    const observation = known(parseX2dPage(comboInStock(), null));
    expect(observation.link).toEqual({
      url: "https://jp.store.bambulab.com/products/x2d",
      deepLink: false,
    });
  });

  it("falls back when the store no longer publishes the variant link", () => {
    const html = patchJsonLd(comboInStock(), COMBO_ID, {
      url: "https://jp.store.bambulab.com/products/x2d",
    });
    expect(known(parseX2dPage(html)).link.deepLink).toBe(false);
  });

  it("falls back when the response has a different configuration selected", () => {
    const observation = known(parseX2dPage(comboInStock(), SINGLE_ID));
    expect(observation.link.deepLink).toBe(false);
  });

  it("works without JSON-LD, minus the cross-check and the variant link", () => {
    const html = removeJsonLd(
      patchSku(CAPTURED, COMBO_ID, {
        isSoldOut: false,
        eta: null,
        productSkuPreSale: null,
      })
    );
    const observation = known(parseX2dPage(html));
    expect(observation.availability).toBe("orderable");
    expect(observation.evidence.jsonLdAvailability).toBeNull();
    expect(observation.link.deepLink).toBe(false);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds", () => {
    expect(parseRetryAfter("120")).toBe(120_000);
  });

  it("reads an HTTP date", () => {
    const now = Date.parse("2026-12-09T00:00:00Z");
    expect(parseRetryAfter("Wed, 09 Dec 2026 00:05:00 GMT", now)).toBe(300_000);
  });

  it("caps an excessive value at one hour", () => {
    expect(parseRetryAfter("86400")).toBe(3_600_000);
  });

  it("ignores missing, past or malformed values", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter("0")).toBeUndefined();
  });
});

describe("fetchStockObservation", () => {
  function respond(body: string, init: ResponseInit = {}): typeof fetch {
    return vi.fn(async () => new Response(body, init)) as unknown as typeof fetch;
  }

  async function reasonOf(fetchImpl: typeof fetch): Promise<StockObservation> {
    return fetchStockObservation(X2D_ITEM, fetchImpl);
  }

  it("requests the Japan store's page with the Combo selected, without following redirects", async () => {
    const fetchImpl = respond(CAPTURED);
    const observation = await fetchStockObservation(X2D_ITEM, fetchImpl);

    expect(observation.kind).toBe("known");
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(bambuFetchUrl(X2D_URL, COMBO_TARGET));
    expect(url).toBe(
      `https://jp.store.bambulab.com/products/x2d?id=${COMBO_ID}&skr=yes`
    );
    expect(init.redirect).toBe("manual");
    expect(init.method ?? "GET").toBe("GET");
    // No cookies, no credentials, nothing identifying a person.
    const headers = init.headers as Record<string, string>;
    expect(Object.keys(headers).sort()).toEqual([
      "Accept",
      "Accept-Language",
      "User-Agent",
    ]);
    expect(headers["User-Agent"]).not.toMatch(/@/);
  });

  it("treats a rate limit as unknown and passes on Retry-After", async () => {
    const observation = await reasonOf(
      respond("slow down", { status: 429, headers: { "Retry-After": "300" } })
    );
    expect(observation).toMatchObject({
      kind: "unknown",
      reason: "rate_limited",
      httpStatus: 429,
      retryAfterMs: 300_000,
    });
  });

  it("treats an access block as unknown", async () => {
    expect(await reasonOf(respond("denied", { status: 403 }))).toMatchObject({
      kind: "unknown",
      reason: "blocked",
      httpStatus: 403,
    });
  });

  it("treats a challenge served with 200 as unknown", async () => {
    const observation = await reasonOf(
      respond("<html>Just a moment...</html>", {
        status: 200,
        headers: { "cf-mitigated": "challenge" },
      })
    );
    expect(observation).toMatchObject({ kind: "unknown", reason: "blocked" });
  });

  it("treats a redirect to another region as unknown", async () => {
    const observation = await reasonOf(
      respond("", {
        status: 302,
        headers: { Location: "https://us.store.bambulab.com/products/x2d" },
      })
    );
    expect(observation).toMatchObject({
      kind: "unknown",
      reason: "redirected",
      detail: "redirected to us.store.bambulab.com",
    });
  });

  it("treats a server error as unknown", async () => {
    expect(await reasonOf(respond("oops", { status: 503 }))).toMatchObject({
      kind: "unknown",
      reason: "http_error",
      httpStatus: 503,
    });
  });

  it("treats a timeout as unknown", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    }) as unknown as typeof fetch;
    expect(await reasonOf(fetchImpl)).toMatchObject({
      kind: "unknown",
      reason: "timeout",
    });
  });

  it("treats a network failure as unknown", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await reasonOf(fetchImpl)).toMatchObject({
      kind: "unknown",
      reason: "network",
    });
  });

  it("never reports a failed fetch as sold out or in stock", async () => {
    for (const status of [301, 403, 404, 429, 500, 502, 503]) {
      const observation = await reasonOf(respond("", { status }));
      expect(observation.kind).toBe("unknown");
    }
  });
});

describe("fetchStockObservation: what it will not request", () => {
  it("requests nothing for an item of an unknown site", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const observation = await fetchStockObservation(
      { ...X2D_ITEM, site: "somewhere-else" },
      fetchImpl
    );
    expect(observation).toMatchObject({ kind: "unknown", reason: "unsupported" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requests nothing when the stored URL is not the adapter's own", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    for (const url of [
      "https://example.com/products/x2d",
      "https://jp.store.bambulab.com/cart",
      "https://jp.store.bambulab.com/products/x2d?id=1",
    ]) {
      const observation = await fetchStockObservation({ ...X2D_ITEM, url }, fetchImpl);
      expect(observation).toMatchObject({ kind: "unknown", reason: "unsupported" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requests the plain product page for a quantity-discount item", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(PLA_MATTE)
    ) as unknown as typeof fetch;
    const observation = await fetchStockObservation(PLA_ITEM, fetchImpl);
    expect(vi.mocked(fetchImpl).mock.calls.map((call) => call[0])).toEqual([
      "https://jp.store.bambulab.com/products/pla-matte-filament?skr=yes",
    ]);
    expect(observation).toMatchObject({ kind: "known", target: "bulk", dealOn: true });
  });
});

describe("bambuProductUrl", () => {
  it("accepts product links of the Japan store and drops everything else from them", () => {
    for (const input of [
      "https://jp.store.bambulab.com/products/x2d",
      "https://jp.store.bambulab.com/products/x2d/",
      "https://jp.store.bambulab.com/products/x2d?id=764024199424598017",
      "https://jp.store.bambulab.com/products/X2D?utm_source=line#reviews",
      "https://jp.store.bambulab.com/ja/products/x2d",
      "  https://jp.store.bambulab.com/products/x2d  ",
    ]) {
      expect(bambuProductUrl(input)).toBe(X2D_URL);
    }
  });

  it("refuses anything that is not a product page of that store", () => {
    for (const input of [
      "http://jp.store.bambulab.com/products/x2d",
      "https://us.store.bambulab.com/products/x2d",
      "https://jp.store.bambulab.com.example.com/products/x2d",
      "https://example.com/?next=https://jp.store.bambulab.com/products/x2d",
      "https://jp.store.bambulab.com:8443/products/x2d",
      "https://jp.store.bambulab.com/collections/3d-printer",
      "https://jp.store.bambulab.com/products/x2d/reviews",
      "https://jp.store.bambulab.com/products/../cart",
      "https://169.254.169.254/products/x2d",
      "x2d",
      "",
    ]) {
      expect(bambuProductUrl(input)).toBeNull();
    }
  });

  it("is the only kind of link the watch recognises", () => {
    expect(resolveProductUrl(`${X2D_URL}?id=1`)).toMatchObject({
      url: X2D_URL,
      adapter: { id: "bambulab-jp" },
    });
    expect(resolveProductUrl("https://www.amazon.co.jp/dp/B000000000")).toBeNull();
  });
});

/* ------------------------------------------------------------------ *
 * Quantity discount
 * ------------------------------------------------------------------ */

interface SkuInfo {
  id: string;
  isSoldOut: boolean;
  /** Row ids of the discount tiers, by minimum quantity. */
  tierRows: Map<number, string>;
}

/** The SKUs of the PLA Matte capture, with where their tiers live. */
function plaSkus(html: string): SkuInfo[] {
  const rows = parseFlightRows(extractFlightPayload(html));
  return findObjects(
    rows,
    (candidate) => "isSoldOut" in candidate && "gradientDiscountSkus" in candidate
  ).map((sku) => {
    const tierRows = new Map<number, string>();
    const references = deref(rows, sku.gradientDiscountSkus);
    for (const reference of Array.isArray(references) ? references : []) {
      const tier = deref(rows, reference);
      if (isRecord(tier) && typeof reference === "string") {
        tierRows.set(tier.thresholdValue as number, reference.slice(1));
      }
    }
    return { id: sku.id as string, isSoldOut: sku.isSoldOut as boolean, tierRows };
  });
}

const PLA_SKUS = plaSkus(PLA_MATTE);
const ORDERABLE = PLA_SKUS.filter((sku) => !sku.isSoldOut);

function bulk(html: string, target = SIX_FOR_35): StockObservation {
  return observeBambuBulk(html, PLA_MATTE_URL, target);
}

describe("observeBambuBulk: the captured PLA Matte page", () => {
  const observation = bulk(PLA_MATTE) as BulkKnown;

  it("finds six at 35% off on everything that can be ordered", () => {
    expect(observation).toEqual({
      kind: "known",
      target: "bulk",
      dealOn: true,
      quantity: 6,
      minDiscountPercent: 35,
      totalSkus: 42,
      orderableSkus: 31,
      qualifyingSkus: 31,
      unitPrices: [
        { unitYen: 1560, listYen: 2400 },
        { unitYen: 1885, listYen: 2900 },
      ],
      mixable: true,
      link: { url: PLA_MATTE_URL },
      warnings: [],
    });
  });

  it("counts exactly 35% as 35%", () => {
    // 2,900 → 1,885 and 2,400 → 1,560 are both exactly 65% of the list price.
    for (const { unitYen, listYen } of observation.unitPrices) {
      expect(unitYen * 100).toBe(listYen * 65);
    }
    expect(bulk(PLA_MATTE, { ...SIX_FOR_35, minDiscountPercent: 36 })).toMatchObject({
      dealOn: false,
      qualifyingSkus: 0,
    });
  });

  it("judges whatever quantity and discount the item asks for", () => {
    // Ten or more are 45% off; five reach only the 4+ tier, 30%.
    expect(
      bulk(PLA_MATTE, { type: "bulk", quantity: 10, minDiscountPercent: 45 })
    ).toMatchObject({ dealOn: true });
    expect(
      bulk(PLA_MATTE, { type: "bulk", quantity: 5, minDiscountPercent: 35 })
    ).toMatchObject({ dealOn: false });
    expect(
      bulk(PLA_MATTE, { type: "bulk", quantity: 5, minDiscountPercent: 30 })
    ).toMatchObject({ dealOn: true });
  });

  it("the fixture is what the tests assume", () => {
    expect(PLA_SKUS).toHaveLength(42);
    expect(ORDERABLE).toHaveLength(31);
    expect([...ORDERABLE[0].tierRows.keys()].sort((a, b) => a - b)).toEqual([
      2, 4, 6, 10,
    ]);
  });
});

describe("observeBambuBulk: when the deal is not on", () => {
  it("is off when one orderable SKU is left out of the discount", () => {
    const html = patchSku(PLA_MATTE, ORDERABLE[0].id, { gradientDiscountSkus: null });
    expect(bulk(html)).toMatchObject({
      kind: "known",
      dealOn: false,
      orderableSkus: 31,
      qualifyingSkus: 30,
    });
  });

  it("does not count a discount that needs more than the wanted quantity", () => {
    const row = ORDERABLE[0].tierRows.get(6) as string;
    const html = patchRow(PLA_MATTE, row, { thresholdValue: 7 });
    // Six of that SKU now only reach the 4+ tier: 30% off.
    expect(bulk(html)).toMatchObject({ dealOn: false, qualifyingSkus: 30 });
  });

  it("does not count a discount smaller than wanted", () => {
    const row = ORDERABLE[0].tierRows.get(6) as string;
    const html = patchRow(PLA_MATTE, row, { gradientDiscountPrice: 1900 });
    expect(bulk(html)).toMatchObject({ dealOn: false, qualifyingSkus: 30 });
  });

  it("ignores what cannot be ordered: a sold-out SKU does not switch it off", () => {
    const html = patchSku(PLA_MATTE, ORDERABLE[0].id, {
      isSoldOut: true,
      gradientDiscountSkus: null,
    });
    expect(bulk(html)).toMatchObject({
      dealOn: true,
      orderableSkus: 30,
      qualifyingSkus: 30,
    });
  });

  it("is off when nothing can be ordered at all", () => {
    let html = PLA_MATTE;
    for (const sku of ORDERABLE) {
      html = patchSku(html, sku.id, { isSoldOut: true });
    }
    expect(bulk(html)).toMatchObject({
      dealOn: false,
      orderableSkus: 0,
      qualifyingSkus: 0,
    });
  });

  it("is off for a product without quantity discounts", () => {
    // The printer page: nothing orderable in the capture, and no tiers at all.
    const observation = observeBambuBulk(comboInStock(), X2D_URL, SIX_FOR_35);
    expect(observation).toMatchObject({ kind: "known", dealOn: false });
  });

  it("notices when the SKUs are no longer in one promotion", () => {
    const html = patchSku(PLA_MATTE, ORDERABLE[0].id, {
      gradientDiscountActivityId: "another-promotion",
    });
    expect(bulk(html)).toMatchObject({ dealOn: true, mixable: false });
  });
});

describe("observeBambuBulk: what it refuses to guess", () => {
  it("is unknown for a page without product data", () => {
    expect(bulk("<html><body>Just a moment...</body></html>")).toMatchObject({
      kind: "unknown",
      reason: "no_data",
    });
  });

  it("is unknown for another product's page", () => {
    expect(bulk(CAPTURED)).toMatchObject({
      kind: "unknown",
      reason: "product_not_found",
    });
  });

  it("is unknown for another country's store", () => {
    const html = PLA_MATTE.replaceAll(
      "https://jp.store.bambulab.com/",
      "https://us.store.bambulab.com/"
    );
    expect(bulk(html)).toMatchObject({ kind: "unknown", reason: "wrong_store" });
  });

  it("is unknown when a SKU or a tier changes shape", () => {
    expect(
      bulk(patchSku(PLA_MATTE, ORDERABLE[0].id, { isSoldOut: "no" }))
    ).toMatchObject({ kind: "unknown", reason: "schema_changed" });
    const row = ORDERABLE[0].tierRows.get(6) as string;
    expect(
      bulk(patchRow(PLA_MATTE, row, { gradientDiscountPrice: "1560" }))
    ).toMatchObject({ kind: "unknown", reason: "schema_changed" });
  });
});

/* ------------------------------------------------------------------ *
 * Listing (what a product page offers to watch)
 * ------------------------------------------------------------------ */

function listing(result: ProductListing | StockObservation): ProductListing {
  if ("kind" in result) {
    throw new Error(`expected a listing, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe("listBambuProduct", () => {
  it("lists the configurations of the printer, each with price and state", () => {
    const result = listing(listBambuProduct(CAPTURED, X2D_URL));
    expect(result).toMatchObject({
      site: "bambulab-jp",
      url: X2D_URL,
      title: "【感謝祭特価】Bambu Lab X2D",
      bulkTiers: [],
    });
    expect(result.variants).toEqual([
      {
        skuId: SINGLE_ID,
        name: "X2D",
        skuCode: "X2D-GIFT1",
        priceYen: 108_000,
        listPriceYen: expect.any(Number),
        availability: "sold_out",
      },
      {
        skuId: COMBO_ID,
        name: "X2D AMS Combo",
        skuCode: "X2D-GIFT2",
        priceYen: 144_000,
        listPriceYen: 165_000,
        availability: "sold_out",
      },
      {
        skuId: BUNDLE_ID,
        name: "X2D 造形増量セット",
        skuCode: "X2D-GIFT3",
        priceYen: 180_000,
        listPriceYen: expect.any(Number),
        availability: "preorder",
      },
    ]);
  });

  it("names multi-option configurations by all their options", () => {
    const result = listing(listBambuProduct(PLA_MATTE, PLA_MATTE_URL));
    expect(result.title).toBe("PLA マット");
    expect(result.variants).toHaveLength(42);
    expect(result.variants[0]).toMatchObject({
      name: expect.stringMatching(/^マットアイボリーホワイト \(11100\) \/ スプール(付き|無し) \/ 1kg$/),
      availability: "orderable",
    });
    expect(
      result.variants.filter((variant) => variant.availability === "orderable")
    ).toHaveLength(31);
  });

  it("offers the quantity discounts every SKU shares", () => {
    const result = listing(listBambuProduct(PLA_MATTE, PLA_MATTE_URL));
    expect(result.bulkTiers).toEqual([
      { quantity: 2, percent: 25 },
      { quantity: 4, percent: 30 },
      { quantity: 6, percent: 35 },
      { quantity: 10, percent: 45 },
    ]);
  });

  it("offers a tier at the smallest discount any SKU gets from it", () => {
    const row = ORDERABLE[0].tierRows.get(6) as string;
    const html = patchRow(PLA_MATTE, row, { gradientDiscountPrice: 1900 });
    const result = listing(listBambuProduct(html, PLA_MATTE_URL));
    expect(result.bulkTiers.find((tier) => tier.quantity === 6)?.percent).toBeLessThan(35);
  });

  it("what it lists is what the watch then reads", () => {
    const result = listing(listBambuProduct(comboPreorder(), X2D_URL));
    for (const variant of result.variants) {
      const observation = observeBambuVariant(
        // JSON-LD of the capture is only consistent for the patched Combo.
        removeJsonLd(comboPreorder()),
        X2D_URL,
        { type: "variant", skuId: variant.skuId, name: variant.name }
      );
      expect(observation).toMatchObject({
        kind: "known",
        availability: variant.availability,
        priceYen: variant.priceYen,
        warnings: [],
      });
    }
  });

  it("is unknown rather than partial when a SKU cannot be read", () => {
    expect(
      listBambuProduct(patchSku(CAPTURED, SINGLE_ID, { addFlag: "yes" }), X2D_URL)
    ).toMatchObject({ kind: "unknown", reason: "schema_changed" });
    expect(listBambuProduct(CAPTURED, PLA_MATTE_URL)).toMatchObject({
      kind: "unknown",
      reason: "product_not_found",
    });
  });
});

describe("fetchProductListing", () => {
  it("makes exactly one request, for the plain product page", async () => {
    const adapter = resolveProductUrl(X2D_URL)?.adapter;
    const fetchImpl = vi.fn(async () => new Response(CAPTURED)) as unknown as typeof fetch;
    const result = await fetchProductListing(adapter!, X2D_URL, fetchImpl);
    expect(vi.mocked(fetchImpl).mock.calls.map((call) => call[0])).toEqual([
      "https://jp.store.bambulab.com/products/x2d?skr=yes",
    ]);
    expect(listing(result).variants).toHaveLength(3);
  });

  it("reports a failed request as unknown and does not retry", async () => {
    const adapter = resolveProductUrl(X2D_URL)?.adapter;
    const fetchImpl = vi.fn(
      async () => new Response("", { status: 429, headers: { "retry-after": "120" } })
    ) as unknown as typeof fetch;
    expect(await fetchProductListing(adapter!, X2D_URL, fetchImpl)).toMatchObject({
      kind: "unknown",
      reason: "rate_limited",
      retryAfterMs: 120_000,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
