import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  deref,
  extractFlightPayload,
  findObjects,
  isRecord,
  parseFlightRows,
} from "../src/lib/flight.js";
import {
  FILAMENT_FETCH_URL,
  FILAMENT_TARGET,
  fetchFilamentObservation,
  parseFilamentPage,
  type FilamentKnown,
} from "../src/lib/x2dFilament.js";
import { CAPTURED as X2D_PAGE, patchRow, patchSku } from "./helpers/x2dFixture.js";

/**
 * A trimmed capture of the real PLA Matte page on 2026-12-07 JST: 42 SKUs,
 * 31 of them orderable, every one in the same quantity-discount promotion
 * (2+ 25%, 4+ 30%, 6+ 35%, 10+ 45%).
 */
const CAPTURED = readFileSync(
  fileURLToPath(new URL("./fixtures/pla-matte-jp-deal-on.html", import.meta.url)),
  "utf8"
);

interface SkuInfo {
  id: string;
  isSoldOut: boolean;
  /** Row ids of the discount tiers, by minimum quantity. */
  tierRows: Map<number, string>;
}

/** The SKUs of the capture, with where their tiers live. */
function skus(html: string): SkuInfo[] {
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

const SKUS = skus(CAPTURED);
const ORDERABLE = SKUS.filter((sku) => !sku.isSoldOut);

describe("parseFilamentPage: the captured page", () => {
  const observation = parseFilamentPage(CAPTURED) as FilamentKnown;

  it("finds six rolls at 35% off on everything that can be ordered", () => {
    expect(observation).toEqual({
      kind: "known",
      dealOn: true,
      totalSkus: 42,
      orderableSkus: 31,
      qualifyingSkus: 31,
      qualifyingColors: 25,
      unitPrices: [
        { unitYen: 1560, listYen: 2400 },
        { unitYen: 1885, listYen: 2900 },
      ],
      mixable: true,
    });
  });

  it("counts exactly 35% as 35%", () => {
    // 2,900 → 1,885 and 2,400 → 1,560 are both exactly 65% of the list price.
    for (const { unitYen, listYen } of observation.unitPrices) {
      expect(unitYen * 100).toBe(listYen * 65);
    }
    expect(FILAMENT_TARGET).toMatchObject({ quantity: 6, minDiscountPercent: 35 });
  });

  it("the fixture is what the test assumes", () => {
    expect(SKUS).toHaveLength(42);
    expect(ORDERABLE).toHaveLength(31);
    expect([...ORDERABLE[0].tierRows.keys()].sort((a, b) => a - b)).toEqual([
      2, 4, 6, 10,
    ]);
  });
});

describe("parseFilamentPage: when the deal is not on", () => {
  it("is off when one orderable colour is left out of the discount", () => {
    const html = patchSku(CAPTURED, ORDERABLE[0].id, { gradientDiscountSkus: null });
    expect(parseFilamentPage(html)).toMatchObject({
      kind: "known",
      dealOn: false,
      orderableSkus: 31,
      qualifyingSkus: 30,
    });
  });

  it("does not count a discount that needs more than six rolls", () => {
    const row = ORDERABLE[0].tierRows.get(6) as string;
    const html = patchRow(CAPTURED, row, { thresholdValue: 7 });
    // Six rolls of that SKU now only reach the 4+ tier: 30% off.
    expect(parseFilamentPage(html)).toMatchObject({
      dealOn: false,
      qualifyingSkus: 30,
    });
  });

  it("does not count a discount smaller than 35%", () => {
    const row = ORDERABLE[0].tierRows.get(6) as string;
    const html = patchRow(CAPTURED, row, { gradientDiscountPrice: 1900 });
    expect(parseFilamentPage(html)).toMatchObject({
      dealOn: false,
      qualifyingSkus: 30,
    });
  });

  it("ignores what cannot be ordered: a sold-out colour does not switch it off", () => {
    const html = patchSku(CAPTURED, ORDERABLE[0].id, {
      isSoldOut: true,
      gradientDiscountSkus: null,
    });
    expect(parseFilamentPage(html)).toMatchObject({
      dealOn: true,
      orderableSkus: 30,
      qualifyingSkus: 30,
    });
  });

  it("is off when nothing can be ordered at all", () => {
    let html = CAPTURED;
    for (const sku of ORDERABLE) {
      html = patchSku(html, sku.id, { isSoldOut: true });
    }
    expect(parseFilamentPage(html)).toMatchObject({
      dealOn: false,
      orderableSkus: 0,
      qualifyingSkus: 0,
    });
  });

  it("notices when the SKUs are no longer in one promotion", () => {
    const html = patchSku(CAPTURED, ORDERABLE[0].id, {
      gradientDiscountActivityId: "another-promotion",
    });
    expect(parseFilamentPage(html)).toMatchObject({ dealOn: true, mixable: false });
  });
});

describe("parseFilamentPage: what it refuses to guess", () => {
  it("is unknown for a page without product data", () => {
    expect(parseFilamentPage("<html><body>Just a moment...</body></html>")).toMatchObject({
      kind: "unknown",
      reason: "no_data",
    });
  });

  it("is unknown for another product's page", () => {
    expect(parseFilamentPage(X2D_PAGE)).toMatchObject({
      kind: "unknown",
      reason: "product_not_found",
    });
  });

  it("is unknown for another country's store", () => {
    const html = CAPTURED.replaceAll(
      "https://jp.store.bambulab.com/",
      "https://us.store.bambulab.com/"
    );
    expect(parseFilamentPage(html)).toMatchObject({
      kind: "unknown",
      reason: "wrong_store",
    });
  });

  it("is unknown when a SKU or a tier changes shape", () => {
    expect(
      parseFilamentPage(patchSku(CAPTURED, ORDERABLE[0].id, { isSoldOut: "no" }))
    ).toMatchObject({ kind: "unknown", reason: "schema_changed" });
    const row = ORDERABLE[0].tierRows.get(6) as string;
    expect(
      parseFilamentPage(patchRow(CAPTURED, row, { gradientDiscountPrice: "1560" }))
    ).toMatchObject({ kind: "unknown", reason: "schema_changed" });
  });
});

describe("fetchFilamentObservation", () => {
  it("makes exactly one request, to the Japan store's own page", async () => {
    const requested: string[] = [];
    const observation = await fetchFilamentObservation(async (input) => {
      requested.push(String(input));
      return new Response(CAPTURED, { status: 200 });
    });
    expect(requested).toEqual([FILAMENT_FETCH_URL]);
    expect(FILAMENT_FETCH_URL).toBe(
      "https://jp.store.bambulab.com/products/pla-matte-filament?skr=yes"
    );
    expect(observation).toMatchObject({ kind: "known", dealOn: true });
  });

  it("reports a rate limit as unknown and does not retry", async () => {
    let calls = 0;
    const observation = await fetchFilamentObservation(async () => {
      calls++;
      return new Response("", { status: 429, headers: { "retry-after": "120" } });
    });
    expect(calls).toBe(1);
    expect(observation).toMatchObject({
      kind: "unknown",
      reason: "rate_limited",
      retryAfterMs: 120_000,
    });
  });

  it("reports a network failure as unknown", async () => {
    const observation = await fetchFilamentObservation(async () => {
      throw new TypeError("fetch failed");
    });
    expect(observation).toMatchObject({ kind: "unknown", reason: "network" });
  });
});
