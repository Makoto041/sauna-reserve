#!/usr/bin/env node
/**
 * Runs the X2D Combo stock check once against the live store and prints the
 * result. Sends nothing to LINE and writes nothing to Firestore.
 *
 * Use it to confirm, from wherever you run it, that the product page can be
 * fetched and that the Combo is still identified — e.g. after a store redesign,
 * or when the `X2D` status in LINE keeps saying 「不明」.
 *
 * Usage:
 *   npm --prefix functions run build
 *   node scripts/x2d/check.mjs
 *   node scripts/x2d/check.mjs --from saved-page.html      # interpret a saved page
 *   node scripts/x2d/check.mjs --save-fixture out.html     # write a trimmed capture
 *   node scripts/x2d/check.mjs --filament                  # the PLA Matte bulk-discount check instead
 *
 * Each run is one request to the store. Do not loop it.
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const filament = process.argv.includes("--filament");
const buildPath = resolve(
  here,
  `../../functions/lib/lib/${filament ? "x2dFilament" : "x2dPage"}.js`
);

let lib;
try {
  const loaded = await import(pathToFileURL(buildPath).href);
  // The same three things for either page: where, how to read, how to fetch.
  lib = filament
    ? {
        url: loaded.FILAMENT_FETCH_URL,
        pageUrl: loaded.FILAMENT_TARGET.productUrl,
        seoCode: loaded.FILAMENT_TARGET.seoCode,
        parse: loaded.parseFilamentPage,
        fetchObservation: loaded.fetchFilamentObservation,
      }
    : {
        url: loaded.X2D_FETCH_URL,
        pageUrl: loaded.X2D_TARGET.productUrl,
        seoCode: loaded.X2D_TARGET.seoCode,
        parse: loaded.parseX2dPage,
        fetchObservation: loaded.fetchX2dObservation,
      };
} catch {
  console.error(
    `Cannot load ${buildPath}.\nRun: npm --prefix functions run build`
  );
  process.exit(1);
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

const PUSH = /<script[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\)\s*<\/script>/g;
const JSON_LD = /<script[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/g;

/**
 * Cuts a ~1.3 MB page down to the part the check reads: the JSON-LD block and
 * the run of data chunks that defines the product and its SKUs. The chunks
 * are kept verbatim and contiguous, so the result is real page data, not a
 * hand-written imitation.
 */
function trimForFixture(html) {
  const chunks = [...html.matchAll(PUSH)].map((match) => match[0]);
  const relevant = chunks
    .map((chunk, index) => ({ chunk, index }))
    .filter(
      ({ chunk }) =>
        chunk.length < 20_000 &&
        (chunk.includes(`\\"seoCode\\":\\"${lib.seoCode}\\"`) ||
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
    `<!-- Trimmed capture of ${lib.pageUrl}`,
    "     (scripts/x2d/check.mjs --save-fixture). Data chunks are verbatim. -->",
    '<html lang="ja"><head><meta charset="utf-8"></head><body>',
    ...jsonLd,
    ...chunks.slice(first, last + 1),
    "</body></html>",
    "",
  ].join("\n");
}

const from = option("--from");
const saveFixture = option("--save-fixture");

let html;
let observation;
if (from) {
  html = await readFile(from, "utf8");
  observation = lib.parse(html);
} else {
  console.error(`GET ${lib.url}`);
  // Capture the body on the way through so it can be saved as a fixture.
  observation = await lib.fetchObservation(async (url, init) => {
    const response = await fetch(url, init);
    console.error(
      `HTTP ${response.status}  locale=${response.headers.get("x-request-locale") ?? "?"}`
    );
    if (!response.ok) {
      return response;
    }
    html = await response.text();
    return new Response(html, {
      status: response.status,
      headers: response.headers,
    });
  });
}

console.log(JSON.stringify(observation, null, 2));

if (saveFixture) {
  if (!html) {
    console.error("No page body to save.");
    process.exit(1);
  }
  const trimmed = trimForFixture(html);
  const check = lib.parse(trimmed);
  if (JSON.stringify(check) !== JSON.stringify(observation)) {
    console.error("The trimmed page reads differently from the full one; not saved.");
    process.exit(1);
  }
  await writeFile(saveFixture, trimmed);
  console.error(`Saved ${trimmed.length} bytes to ${saveFixture}`);
}

process.exit(observation.kind === "known" ? 0 : 2);
