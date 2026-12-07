#!/usr/bin/env node
/**
 * Checks every outgoing message against LINE's validation endpoint.
 *
 * Flex payloads are only truly validated by LINE's server, and a rejected one
 * surfaces to the user as 「エラーが発生しました」 — or, for a push, as silence.
 * This sends nothing: /message/validate/push checks the payload and returns.
 *
 * Usage:
 *   npm --prefix functions run build
 *   LINE_CHANNEL_ACCESS_TOKEN="$(firebase functions:secrets:access LINE_CHANNEL_ACCESS_TOKEN)" \
 *     node scripts/validate-messages.mjs
 */

import { readdir, stat } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VALIDATE_URL = "https://api.line.me/v2/bot/message/validate/push";

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
if (!token) {
  console.error(
    "LINE_CHANNEL_ACCESS_TOKEN is not set.\n" +
      'Try: LINE_CHANNEL_ACCESS_TOKEN="$(firebase functions:secrets:access LINE_CHANNEL_ACCESS_TOKEN)" \\\n' +
      "       node scripts/validate-messages.mjs"
  );
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const sourceDir = resolve(here, "../functions/src");
const buildPath = resolve(here, "../functions/lib/lib/messages.js");

/** Most recent mtime under a directory, in epoch ms. */
async function newestMtime(dir) {
  let newest = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const mtime = entry.isDirectory()
      ? await newestMtime(path)
      : (await stat(path)).mtimeMs;
    newest = Math.max(newest, mtime);
  }
  return newest;
}

let built;
try {
  built = await stat(buildPath);
} catch {
  console.error(
    `${buildPath} does not exist. Run: npm --prefix functions run build`
  );
  process.exit(1);
}

// Validating a stale build is the exact false pass this script exists to
// prevent, so refuse rather than warn.
if ((await newestMtime(sourceDir)) > built.mtimeMs) {
  console.error(
    "functions/src is newer than the build; this would validate the previous\n" +
      "code. Run: npm --prefix functions run build"
  );
  process.exit(1);
}

let messages;
try {
  messages = await import(pathToFileURL(buildPath).href);
} catch (err) {
  console.error(`Cannot load ${buildPath}:`);
  console.error(err);
  process.exit(1);
}

// The stock-watch messages live in their own module of the same build.
const stock = await import(
  pathToFileURL(resolve(here, "../functions/lib/lib/stockMessages.js")).href
);

const X2D_URL = "https://jp.store.bambulab.com/products/x2d";
const PLA_URL = "https://jp.store.bambulab.com/products/pla-matte-filament";
const stockCheckedAt = Date.parse("2026-12-10T03:12:00+09:00");

/** Watch items, as stored in stockItems/{id}. */
const comboItem = (overrides = {}) => ({
  id: "1",
  site: "bambulab-jp",
  url: X2D_URL,
  productName: "【感謝祭特価】Bambu Lab X2D",
  label: "X2D AMS Combo",
  target: {
    type: "variant",
    skuId: "764024199424598017",
    name: "X2D AMS Combo",
    skuCode: "X2D-GIFT2",
  },
  maxPriceYen: 144000,
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});
const bulkItem = (overrides = {}) => ({
  id: "2",
  site: "bambulab-jp",
  url: PLA_URL,
  productName: "PLA マット",
  label: "PLA マット",
  target: { type: "bulk", quantity: 6, minDiscountPercent: 35 },
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

/** A reading of one configuration, as a site adapter produces it. */
const variantObservation = (overrides = {}) => ({
  kind: "known",
  target: "variant",
  availability: "orderable",
  skuId: "764024199424598017",
  skuCode: "X2D-GIFT2",
  variantName: "X2D AMS Combo",
  priceYen: 144000,
  listPriceYen: 165000,
  taxIncluded: true,
  restockEtaMs: null,
  shipEtdMs: null,
  saleStartMs: null,
  preorderLabel: null,
  shippingNote: "日本国内倉庫から2～3営業日以内出荷",
  link: { url: `${X2D_URL}?id=764024199424598017`, deepLink: true },
  warnings: [],
  evidence: {
    isSoldOut: false,
    addFlag: true,
    preSale: "none",
    jsonLdAvailability: "InStock",
  },
  ...overrides,
});

/** A reading of a quantity discount. */
const bulkObservation = (overrides = {}) => ({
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
  link: { url: PLA_URL },
  warnings: [],
  ...overrides,
});

const soldOutState = {
  checkedAt: stockCheckedAt,
  lastOutcome: "sold_out",
  lastKnown: {
    at: stockCheckedAt,
    status: "sold_out",
    priceYen: 144000,
    restockEtaMs: 1796831999000,
  },
};

const stockSites = [{ label: "Bambu Lab 日本公式ストア", example: X2D_URL }];

/** A product page's offer, as a site adapter lists it. */
const listing = (variantCount, bulkTiers) => ({
  site: "bambulab-jp",
  url: PLA_URL,
  title: "PLA マット",
  variants: Array.from({ length: variantCount }, (_, index) => ({
    skuId: String(45285577523492 + index),
    name: `マットチャコール (111${String(index).padStart(2, "0")}) / スプール付き / 1kg`,
    skuCode: `A01-D${index}-1.75-1000-SPL`,
    priceYen: 2900,
    listPriceYen: null,
    availability: ["orderable", "sold_out", "preorder", "not_on_sale"][index % 4],
  })),
  bulkTiers,
});

const slot = (time, marker, seats) => ({ time, marker, seats });

const status = {
  enabled: true,
  intervalMinutes: 5,
  nightPause: true,
  targetDates: ["2026-08-24", "2026-08-25"],
  availableSlots: ["2026-08-24 12:00", "2026-08-24 21:00"],
  checkedAtText: "8/23 11:00",
  lastNotifiedAtText: "8/23 10:15",
};

const manyDates = Array.from(
  { length: 14 },
  (_, index) => `2026-09-${String(index + 1).padStart(2, "0")}`
);

/**
 * One entry per builder, plus every branch that changes the payload shape:
 * empty lists, carousel vs single bubble, on/off state, and the truncation
 * paths, which add an extra "ほか N 件" component that nothing else exercises.
 */
const CASES = {
  "welcome (stopped)": messages.welcomeMessage(false),
  "welcome (running)": messages.welcomeMessage(true),
  help: messages.helpMessage(false),
  status: messages.statusMessage(status),
  "status (all dates)": messages.statusMessage({
    ...status,
    targetDates: [],
    enabled: false,
  }),
  "status (never checked)": messages.statusMessage({
    ...status,
    checkedAtText: undefined,
    lastNotifiedAtText: undefined,
  }),
  "delete picker": messages.deletePickerMessage([
    "2026-08-24",
    "2026-08-25",
  ]),
  "delete picker (truncated)": messages.deletePickerMessage(manyDates),
  "status (truncated dates)": messages.statusMessage({
    ...status,
    targetDates: manyDates,
  }),
  "monitoring stopped": messages.monitoringStoppedMessage(["2026-08-22"]),
  "monitoring stopped (no dates)": messages.monitoringStoppedMessage([]),
  "monitoring stopped (truncated)":
    messages.monitoringStoppedMessage(manyDates),
  "availability (one day)": messages.availabilityNotification([
    {
      date: "2026-08-24",
      slots: [slot("12:00", "●", "5人"), slot("17:00", "▲", "1人")],
    },
  ]),
  "availability (carousel)": messages.availabilityNotification([
    { date: "2026-08-24", slots: [slot("12:00", "●", "5人")] },
    { date: "2026-08-25", slots: [slot("13:00", "▲", "2人")] },
  ]),
  "availability (truncated slots)": messages.availabilityNotification([
    {
      date: "2026-08-24",
      slots: Array.from({ length: 10 }, (_, index) =>
        slot(`${12 + index}:00`, "●", "3人")
      ),
    },
  ]),
  "availability (capped carousel)": messages.availabilityNotification(
    manyDates.map((date) => ({ date, slots: [slot("12:00", "●", "4人")] }))
  ),
  "text reply": messages.textReply("テスト", true),
  "stock notification": stock.stockNotification(
    comboItem(),
    variantObservation(),
    stockCheckedAt
  ),
  "stock notification (over budget)": stock.stockNotification(
    comboItem(),
    variantObservation({ priceYen: 150000 }),
    stockCheckedAt
  ),
  "stock notification (no price limit)": stock.stockNotification(
    comboItem({ maxPriceYen: undefined }),
    variantObservation(),
    stockCheckedAt
  ),
  "stock notification (pre-order)": stock.stockNotification(
    comboItem(),
    variantObservation({
      availability: "preorder",
      preorderLabel: "予約販売",
      shipEtdMs: 1798473599000,
    }),
    stockCheckedAt
  ),
  "stock notification (plain link, warnings, price unclear)":
    stock.stockNotification(
      comboItem(),
      variantObservation({
        priceYen: null,
        skuCode: null,
        shippingNote: null,
        link: { url: X2D_URL, deepLink: false },
        warnings: [
          "SKUが登録時の X2D-GIFT2 と異なります（記載なし）。構成を確認してください。",
        ],
      }),
      stockCheckedAt
    ),
  "stock notification (price drop)": stock.stockNotification(
    comboItem(),
    variantObservation(),
    stockCheckedAt,
    { reason: "price_drop" }
  ),
  "stock notification (reminder, acknowledge button)": stock.stockNotification(
    comboItem({ remind: true }),
    variantObservation(),
    stockCheckedAt,
    { reason: "reminder", reminderNumber: 2 }
  ),
  "stock notification (quantity discount)": stock.stockNotification(
    bulkItem(),
    bulkObservation(),
    stockCheckedAt
  ),
  "stock test card (sold out)": stock.stockNotification(
    comboItem(),
    variantObservation({ availability: "sold_out", restockEtaMs: 1796831999000 }),
    stockCheckedAt,
    { test: true }
  ),
  "stock test card (discount off)": stock.stockNotification(
    bulkItem(),
    bulkObservation({ dealOn: false, qualifyingSkus: 0, unitPrices: [] }),
    stockCheckedAt,
    { test: true }
  ),
  "stock item card (running)": stock.stockItemMessage(
    comboItem({
      intervalMinutes: 2,
      remind: true,
      deadlineMs: Date.parse("2026-12-11T00:00:00+09:00"),
    }),
    soldOutState,
    stockCheckedAt
  ),
  "stock item card (never checked, stopped, no limit)": stock.stockItemMessage(
    comboItem({ enabled: false, maxPriceYen: undefined }),
    null,
    stockCheckedAt
  ),
  "stock item card (no limit, price known)": stock.stockItemMessage(
    comboItem({ maxPriceYen: undefined }),
    soldOutState,
    stockCheckedAt
  ),
  "stock item card (unknown)": stock.stockItemMessage(
    comboItem(),
    {
      ...soldOutState,
      nextCheckAt: stockCheckedAt + 8 * 60000,
      lastOutcome: "unknown",
      lastDetail: "blocked: access was refused (HTTP 403)",
      failureStreak: 3,
      pending: {},
    },
    stockCheckedAt
  ),
  "stock item card (after the deadline)": stock.stockItemMessage(
    comboItem({
      enabled: false,
      endedReason: "deadline",
      deadlineMs: Date.parse("2026-12-11T00:00:00+09:00"),
    }),
    soldOutState,
    Date.parse("2026-12-11T00:05:00+09:00")
  ),
  "stock item card (quantity discount)": stock.stockItemMessage(
    bulkItem(),
    {
      checkedAt: stockCheckedAt,
      lastOutcome: "deal_on",
      lastNotifiedAt: stockCheckedAt,
      lastKnown: {
        at: stockCheckedAt,
        status: "deal_on",
        priceYen: null,
        restockEtaMs: null,
        bulk: {
          totalSkus: 42,
          orderableSkus: 31,
          qualifyingSkus: 31,
          unitPrices: [{ unitYen: 1560, listYen: 2400 }],
          mixable: true,
        },
      },
    },
    stockCheckedAt
  ),
  "stock list (empty)": stock.stockListMessage([], stockCheckedAt, stockSites),
  "stock list (carousel, full)": stock.stockListMessage(
    Array.from({ length: 5 }, (_, index) => ({
      item:
        index % 2 === 0
          ? comboItem({ id: String(index + 1) })
          : bulkItem({ id: String(index + 1) }),
      state: index === 0 ? soldOutState : null,
    })),
    stockCheckedAt,
    stockSites
  ),
  "stock listing (few configurations)": stock.stockListingMessage(listing(3, [])),
  "stock listing (truncated, quantity discounts)": stock.stockListingMessage(
    listing(42, [
      { quantity: 2, percent: 25 },
      { quantity: 4, percent: 30 },
      { quantity: 6, percent: 35 },
      { quantity: 10, percent: 45 },
    ])
  ),
  "stock listing (no match)": stock.stockListingMessage(listing(3, []), "H2D"),
  "stock how-to": stock.stockTextReply(stock.stockHowToText(stockSites)),
  "stock restock date changed": stock.stockEtaChangeMessage(
    comboItem(),
    1796831999000,
    1796745599000,
    stockCheckedAt
  ),
  "stock degraded": stock.stockDegradedMessage(
    comboItem(),
    "blocked: access was refused (HTTP 403)",
    stockCheckedAt
  ),
};

let failures = 0;

for (const [name, message] of Object.entries(CASES)) {
  const response = await fetch(VALIDATE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ messages: [message] }),
  });

  if (response.ok) {
    console.log(`ok    ${name}`);
    continue;
  }

  failures++;
  console.log(`FAIL  ${name}  ${response.status}  ${await response.text()}`);
}

console.log(
  failures === 0
    ? `\nAll ${Object.keys(CASES).length} payloads accepted by LINE.`
    : `\n${failures} payload(s) rejected.`
);
process.exit(failures === 0 ? 0 : 1);
