import { describe, it, expect, vi } from "vitest";
import {
  X2D_FETCH_URL,
  X2D_TARGET,
  fetchX2dObservation,
  parseRetryAfter,
  parseX2dPage,
  type X2dKnown,
  type X2dObservation,
} from "../src/lib/x2dPage.js";
import {
  BUNDLE_ID,
  CAPTURED,
  COMBO_ID,
  COMBO_PRESALE_ROW,
  SINGLE_ID,
  comboInStock,
  comboPreorder,
  onlySingleInStock,
  patchJsonLd,
  patchProduct,
  patchRow,
  patchSku,
  removeJsonLd,
} from "./helpers/x2dFixture.js";

function known(observation: X2dObservation): X2dKnown {
  if (observation.kind !== "known") {
    throw new Error(`expected a known observation, got ${JSON.stringify(observation)}`);
  }
  return observation;
}

const DEEP_LINK = `https://jp.store.bambulab.com/products/x2d?id=${COMBO_ID}`;

describe("parseX2dPage: the captured page (sold out, restock date announced)", () => {
  const observation = known(parseX2dPage(CAPTURED));

  it("identifies the Combo by its configuration name", () => {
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

describe("parseX2dPage: availability", () => {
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

describe("parseX2dPage: price", () => {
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

describe("parseX2dPage: anything uncertain is unknown", () => {
  function reason(html: string): string {
    const observation = parseX2dPage(html);
    return observation.kind === "unknown" ? observation.reason : "known";
  }

  it("a page without product data (block page, challenge)", () => {
    expect(reason("<html><body>Just a moment...</body></html>")).toBe("no_data");
  });

  it("the configuration was renamed", () => {
    const html = patchRow(CAPTURED, "102", { propertyValue: "X2D Combo Plus" });
    expect(reason(html)).toBe("variant_not_matched");
  });

  it("two configurations carry the Combo's name", () => {
    const html = patchRow(CAPTURED, "109", { propertyValue: "X2D AMS Combo" });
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

describe("parseX2dPage: identity and link details", () => {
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

describe("fetchX2dObservation", () => {
  function respond(body: string, init: ResponseInit = {}): typeof fetch {
    return vi.fn(async () => new Response(body, init)) as unknown as typeof fetch;
  }

  async function reasonOf(fetchImpl: typeof fetch): Promise<X2dObservation> {
    return fetchX2dObservation(fetchImpl);
  }

  it("requests the Japan store's page with the Combo selected, without following redirects", async () => {
    const fetchImpl = respond(CAPTURED);
    const observation = await fetchX2dObservation(fetchImpl);

    expect(observation.kind).toBe("known");
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(X2D_FETCH_URL);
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

describe("X2D_TARGET", () => {
  it("stops at the end of the sale: 2026-12-10 23:59 JST inclusive", () => {
    expect(new Date(X2D_TARGET.deadlineMs).toISOString()).toBe(
      "2026-12-10T15:00:00.000Z"
    );
  });
});
