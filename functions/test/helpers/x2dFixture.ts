/**
 * Helpers for editing the captured X2D product page.
 *
 * The fixture is a trimmed capture of the real page (sold out, restock date
 * announced). Other situations are produced by changing individual fields of
 * that real data, so every scenario keeps the page's true structure — row
 * references, inline copies, JSON-LD — instead of a hand-written imitation.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const COMBO_ID = "764024199424598017";
export const SINGLE_ID = "764024199420403716";
export const BUNDLE_ID = "764024199424598021";

/** Row holding the Combo's pre-sale record in the capture. */
export const COMBO_PRESALE_ROW = "103";

export const CAPTURED = readFileSync(
  fileURLToPath(new URL("../fixtures/x2d-jp-combo-soldout.html", import.meta.url)),
  "utf8"
);

type Patch = Record<string, unknown>;

const PUSH = /<script[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\)\s*<\/script>\n?/g;

/**
 * Rewrites the one flight row whose JSON value satisfies `matches`.
 *
 * A row can straddle two data chunks, so the chunks are joined first and
 * written back as a single chunk — which is equally valid for the reader.
 */
function patchRows(
  html: string,
  matches: (rowId: string, value: Record<string, unknown>) => boolean,
  patch: Patch
): string {
  const payload = [...html.matchAll(PUSH)]
    .map((match) => JSON.parse(match[1]) as [number, unknown])
    .filter((chunk) => chunk[0] === 1 && typeof chunk[1] === "string")
    .map((chunk) => chunk[1] as string)
    .join("");

  let applied = 0;
  const lines = payload.split("\n").map((line) => {
    const row = line.match(/^([0-9a-f]+):(\{.*\})$/);
    if (!row) {
      return line;
    }
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(row[2]);
    } catch {
      return line;
    }
    if (!matches(row[1], value)) {
      return line;
    }
    applied++;
    return `${row[1]}:${JSON.stringify({ ...value, ...patch })}`;
  });
  if (applied !== 1) {
    throw new Error(`expected to patch exactly one row, patched ${applied}`);
  }

  let written = false;
  return html.replace(PUSH, () => {
    if (written) {
      return "";
    }
    written = true;
    // Escape "<" as the real page does, so data can never close the tag.
    const chunk = JSON.stringify([1, lines.join("\n")]).replace(/</g, "\\u003c");
    return `<script>self.__next_f.push(${chunk})</script>\n`;
  });
}

/** Changes fields of one SKU in the product's own SKU list. */
export function patchSku(html: string, skuId: string, patch: Patch): string {
  return patchRows(
    html,
    (_rowId, value) => value.id === skuId && "isSoldOut" in value,
    patch
  );
}

/** Changes fields of a row addressed by its id. */
export function patchRow(html: string, rowId: string, patch: Patch): string {
  return patchRows(html, (id) => id === rowId, patch);
}

/** Changes fields of the product row itself. */
export function patchProduct(html: string, patch: Patch): string {
  return patchRows(
    html,
    (_rowId, value) => value.seoCode === "x2d" && "productSkuList" in value,
    patch
  );
}

const JSON_LD = /(<script[^>]*type="application\/ld\+json"[^>]*>)([\s\S]*?)(<\/script>)/;

interface LdOffer {
  availability?: string;
  price?: number;
  priceCurrency?: string;
  url?: string;
}

/** Changes the JSON-LD offer of one variant. */
export function patchJsonLd(
  html: string,
  skuId: string,
  patch: LdOffer
): string {
  let applied = false;
  const result = html.replace(JSON_LD, (_whole, open: string, body: string, close: string) => {
    const data = JSON.parse(body) as {
      hasVariant: Array<{ sku: string; offers: LdOffer }>;
    };
    for (const variant of data.hasVariant) {
      if (variant.sku === skuId) {
        Object.assign(variant.offers, patch);
        applied = true;
      }
    }
    return `${open}${JSON.stringify(data)}${close}`;
  });
  if (!applied) {
    throw new Error(`no JSON-LD variant ${skuId}`);
  }
  return result;
}

export function removeJsonLd(html: string): string {
  return html.replace(JSON_LD, "");
}

const IN_STOCK = "https://schema.org/InStock";

/** The Combo in normal stock: add to cart is offered, no pre-sale record. */
export function comboInStock(html: string = CAPTURED, priceYen = 144_000): string {
  return patchJsonLd(
    patchSku(html, COMBO_ID, {
      isSoldOut: false,
      eta: null,
      productSkuPreSale: null,
      discountPrice: priceYen,
    }),
    COMBO_ID,
    { availability: IN_STOCK, price: priceYen }
  );
}

/** The Combo accepting pre-orders: buyable, with the announced ship date. */
export function comboPreorder(html: string = CAPTURED): string {
  return patchJsonLd(
    patchSku(html, COMBO_ID, { isSoldOut: false, eta: null }),
    COMBO_ID,
    { availability: IN_STOCK }
  );
}

/** A different configuration becomes buyable; the Combo stays as captured. */
export function onlySingleInStock(html: string = CAPTURED): string {
  return patchJsonLd(
    patchSku(html, SINGLE_ID, { isSoldOut: false, outOfStockMsg: "" }),
    SINGLE_ID,
    { availability: IN_STOCK }
  );
}
