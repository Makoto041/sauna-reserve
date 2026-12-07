#!/usr/bin/env node
/**
 * Reads one product page the way the stock watch does and prints the result.
 * Sends nothing to LINE and writes nothing to Firestore.
 *
 * Use it to confirm, from wherever you run it, that a product page can be
 * fetched and understood — e.g. before registering something new, after a
 * store redesign, or when an item's card in LINE keeps saying 「不明」.
 *
 * Usage:
 *   npm --prefix functions run build
 *   node scripts/stock/check.mjs <URL>                    # what the page offers
 *   node scripts/stock/check.mjs <URL> <SKU ID>           # one configuration
 *   node scripts/stock/check.mjs <URL> --bulk 6 35        # "6 or more: 35% off"
 *   node scripts/stock/check.mjs <URL> ... --from saved-page.html
 *   node scripts/stock/check.mjs <URL> ... --save-fixture out.html
 *
 * Each run is one request to the store. Do not loop it.
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const libDir = resolve(here, "../../functions/lib/lib");

let sites;
let page;
try {
  sites = await import(pathToFileURL(resolve(libDir, "stockSites.js")).href);
  page = await import(pathToFileURL(resolve(libDir, "stockPage.js")).href);
} catch {
  console.error(`Cannot load ${libDir}.\nRun: npm --prefix functions run build`);
  process.exit(1);
}

const VALUE_OPTIONS = { "--from": 1, "--save-fixture": 1, "--bulk": 2 };
const options = {};
const positional = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (Object.hasOwn(VALUE_OPTIONS, arg)) {
    options[arg] = process.argv.slice(i + 1, i + 1 + VALUE_OPTIONS[arg]);
    i += VALUE_OPTIONS[arg];
  } else {
    positional.push(arg);
  }
}

function usage(problem) {
  console.error(
    `${problem}\n\nUsage: node scripts/stock/check.mjs <URL> [<SKU ID> | --bulk <数量> <割引率>] [--from file] [--save-fixture file]\n` +
      `Supported: ${sites.SITE_ADAPTERS.map((adapter) => `${adapter.label} (${adapter.example})`).join(", ")}`
  );
  process.exit(1);
}

const [input, skuId] = positional;
if (!input) {
  usage("No product URL given.");
}
const product = sites.resolveProductUrl(input);
if (!product) {
  usage(`Not a product URL of a supported store: ${input}`);
}
const { adapter, url } = product;

let bulk = null;
if (options["--bulk"]) {
  const [quantity, percent] = options["--bulk"].map((value) => parseInt(value, 10));
  if (!(quantity >= 2) || !(percent >= 1 && percent <= 95)) {
    usage("--bulk needs a quantity (2 or more) and a discount in percent (1-95).");
  }
  bulk = { type: "bulk", quantity, minDiscountPercent: percent };
}

/** What to ask the page for; a configuration's name is read from the page. */
function interpret(html) {
  if (bulk) {
    return adapter.observe(html, { url, target: bulk });
  }
  const listing = adapter.list(html, url);
  if (!skuId || "kind" in listing) {
    return listing;
  }
  const variant = listing.variants.find((candidate) => candidate.skuId === skuId);
  if (!variant) {
    return page.unknown(
      "variant_not_matched",
      `no configuration with id ${skuId}; the page has: ${listing.variants
        .map((candidate) => `${candidate.skuId} (${candidate.name})`)
        .join(", ")}`
    );
  }
  return adapter.observe(html, {
    url,
    target: {
      type: "variant",
      skuId,
      name: variant.name,
      skuCode: variant.skuCode,
    },
  });
}

const PUSH = /<script[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\)\s*<\/script>/g;
const JSON_LD = /<script[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/g;

/**
 * Cuts a ~1.3 MB page down to the part the check reads: the JSON-LD block and
 * the run of data chunks that defines the product and its SKUs. The chunks
 * are kept verbatim and contiguous, so the result is real page data, not a
 * hand-written imitation. Written for the Bambu Lab store's page format.
 */
function trimForFixture(html) {
  const seoCode = url.slice(url.lastIndexOf("/") + 1);
  const chunks = [...html.matchAll(PUSH)].map((match) => match[0]);
  const relevant = chunks
    .map((chunk, index) => ({ chunk, index }))
    .filter(
      ({ chunk }) =>
        chunk.length < 20_000 &&
        (chunk.includes(`\\"seoCode\\":\\"${seoCode}\\"`) ||
          chunk.includes("productSkuPropertyList"))
    )
    .map(({ index }) => index);
  if (relevant.length === 0) {
    throw new Error("no product data chunks found; nothing to save");
  }
  // Start a little early: a SKU's rows can begin in the chunk before the one
  // that carries its property list.
  const first = Math.max(0, Math.min(...relevant) - 3);
  const last = Math.max(...relevant);
  const jsonLd = [...html.matchAll(JSON_LD)].map((match) => match[0]);
  return [
    "<!DOCTYPE html>",
    `<!-- Trimmed capture of ${url}`,
    "     (scripts/stock/check.mjs --save-fixture). Data chunks are verbatim. -->",
    '<html lang="ja"><head><meta charset="utf-8"></head><body>',
    ...jsonLd,
    ...chunks.slice(first, last + 1),
    "</body></html>",
    "",
  ].join("\n");
}

const from = options["--from"]?.[0];
const saveFixture = options["--save-fixture"]?.[0];

let html;
let result;
if (from) {
  html = await readFile(from, "utf8");
  result = interpret(html);
} else {
  const target = bulk ?? (skuId ? { type: "variant", skuId, name: "" } : undefined);
  const fetchUrl = adapter.fetchUrl(url, target);
  console.error(`GET ${fetchUrl}`);
  const fetched = await page.fetchStoreHtml(fetchUrl, async (requestUrl, init) => {
    const response = await fetch(requestUrl, init);
    console.error(
      `HTTP ${response.status}  locale=${response.headers.get("x-request-locale") ?? "?"}`
    );
    return response;
  });
  if ("kind" in fetched) {
    result = fetched;
  } else {
    html = fetched.html;
    try {
      result = interpret(html);
    } catch (err) {
      result = page.unknown("schema_changed", err instanceof Error ? err.message : String(err));
    }
  }
}

console.log(JSON.stringify(result, null, 2));

if (saveFixture) {
  if (!html) {
    console.error("No page body to save.");
    process.exit(1);
  }
  const trimmed = trimForFixture(html);
  if (JSON.stringify(interpret(trimmed)) !== JSON.stringify(result)) {
    console.error("The trimmed page reads differently from the full one; not saved.");
    process.exit(1);
  }
  await writeFile(saveFixture, trimmed);
  console.error(`Saved ${trimmed.length} bytes to ${saveFixture}`);
}

// A listing has no `kind`; an observation is fine when it is `known`.
process.exit(!("kind" in result) || result.kind === "known" ? 0 : 2);
