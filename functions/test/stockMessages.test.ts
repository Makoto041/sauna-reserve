import { describe, it, expect } from "vitest";
import type {
  FlexBubble,
  FlexComponent,
  LineAction,
  LineFlexMessage,
  LineMessage,
  StockItemDoc,
  StockStateDoc,
} from "../src/types/index.js";
import {
  MAX_LISTED_VARIANTS,
  describeObservation,
  externalBrowserUrl,
  stockDegradedMessage,
  stockEtaChangeMessage,
  stockHeadline,
  stockHowToText,
  stockItemMessage,
  stockListMessage,
  stockListingMessage,
  stockNotification,
  stockQuickReply,
} from "../src/lib/stockMessages.js";
import {
  listBambuProduct,
  observeBambuBulk,
  observeBambuVariant,
} from "../src/lib/stockBambu.js";
import type {
  BulkKnown,
  ProductListing,
  VariantKnown,
} from "../src/lib/stockPage.js";
import { MAX_STOCK_ITEMS } from "../src/lib/stockWatch.js";
import {
  CAPTURED,
  COMBO_ID,
  COMBO_TARGET,
  PLA_ITEM,
  PLA_MATTE,
  PLA_MATTE_URL,
  SIX_FOR_35,
  X2D_ITEM,
  X2D_URL,
  comboInStock,
  comboPreorder,
  patchJsonLd,
  patchProduct,
  patchSku,
} from "./helpers/bambuFixture.js";

/** 2026-12-10 03:12 JST */
const CHECKED_AT = Date.parse("2026-12-10T03:12:00+09:00");
const DEEP_LINK = `${X2D_URL}?id=${COMBO_ID}`;
const SITES = [
  { label: "Bambu Lab 日本公式ストア", example: X2D_URL },
];

const variant = (html: string, requested: string | null = COMBO_ID) =>
  observeBambuVariant(html, X2D_URL, COMBO_TARGET, requested) as VariantKnown;

const IN_STOCK = variant(comboInStock());
const OVER_BUDGET = variant(comboInStock(CAPTURED, 150_000));
const PREORDER = variant(comboPreorder());
const SOLD_OUT = variant(CAPTURED);
const NO_DEEP_LINK = variant(comboInStock(), null);
const PRICE_UNCLEAR = variant(
  patchJsonLd(comboInStock(), COMBO_ID, { price: 150_000 })
);
/** PLA Matte as read on 2026-12-07. */
const DEAL_ON = observeBambuBulk(PLA_MATTE, PLA_MATTE_URL, SIX_FOR_35) as BulkKnown;
const DEAL_OFF: BulkKnown = { ...DEAL_ON, dealOn: false, qualifyingSkus: 0, unitPrices: [] };

/** The same Combo, watched whatever it costs. */
const NO_LIMIT: StockItemDoc = { ...X2D_ITEM, maxPriceYen: undefined };
const REMINDING: StockItemDoc = { ...X2D_ITEM, remind: true };

const X2D_LISTING = listBambuProduct(CAPTURED, X2D_URL) as ProductListing;
const PLA_LISTING = listBambuProduct(PLA_MATTE, PLA_MATTE_URL) as ProductListing;

function bubbles(message: LineFlexMessage): FlexBubble[] {
  return message.contents.type === "bubble"
    ? [message.contents]
    : message.contents.contents;
}

function components(message: LineFlexMessage): FlexComponent[] {
  const found: FlexComponent[] = [];
  const visit = (component: FlexComponent): void => {
    found.push(component);
    if (component.type === "box") {
      component.contents.forEach(visit);
    }
  };
  for (const bubble of bubbles(message)) {
    for (const part of [bubble.header, bubble.body, bubble.footer]) {
      if (part) {
        visit(part);
      }
    }
  }
  return found;
}

function allText(message: LineFlexMessage): string {
  return components(message)
    .flatMap((component) => (component.type === "text" ? [component.text] : []))
    .join("\n");
}

function actions(message: LineFlexMessage): LineAction[] {
  return components(message).flatMap((component) =>
    (component.type === "button" || component.type === "text") && component.action
      ? [component.action]
      : []
  );
}

/** What tapping each message button sends, by label. */
function commands(message: LineFlexMessage): Record<string, string> {
  return Object.fromEntries(
    actions(message).flatMap((action) =>
      action.type === "message" ? [[action.label ?? "", action.text]] : []
    )
  );
}

function asFlex(message: LineMessage): LineFlexMessage {
  if (message.type !== "flex") {
    throw new Error("expected a flex message");
  }
  return message;
}

/** The Messaging API limits every message here has to respect. */
function expectWithinLimits(message: LineMessage): void {
  for (const item of message.quickReply?.items ?? []) {
    expect((item.action.label ?? "").length).toBeLessThanOrEqual(20);
  }
  expect(message.quickReply?.items.length ?? 0).toBeLessThanOrEqual(13);
  if (message.type === "text") {
    expect(message.text.length).toBeGreaterThan(0);
    expect(message.text.length).toBeLessThanOrEqual(5000);
    return;
  }
  if (message.type !== "flex") {
    return;
  }
  expect(message.altText.length).toBeGreaterThan(0);
  expect(message.altText.length).toBeLessThanOrEqual(400);
  expect(bubbles(message).length).toBeLessThanOrEqual(12);
  for (const bubble of bubbles(message)) {
    expect(Buffer.byteLength(JSON.stringify(bubble))).toBeLessThanOrEqual(30_000);
  }
  expect(Buffer.byteLength(JSON.stringify(message.contents))).toBeLessThanOrEqual(50_000);
  for (const action of actions(message)) {
    expect((action.label ?? "").length).toBeGreaterThan(0);
    expect((action.label ?? "").length).toBeLessThanOrEqual(20);
    if (action.type === "uri") {
      expect(action.uri.length).toBeLessThanOrEqual(1000);
    }
    if (action.type === "message") {
      expect(action.text.length).toBeLessThanOrEqual(300);
    }
  }
  for (const component of components(message)) {
    if (component.type === "text") {
      expect(component.text.length).toBeGreaterThan(0);
    }
  }
}

describe("stockHeadline", () => {
  it("leads with the item's label, marked urgent, for an in-budget restock", () => {
    expect(stockHeadline(X2D_ITEM, IN_STOCK)).toBe(
      "【緊急】X2D AMS Combo 再入荷｜税込144,000円"
    );
  });

  it("flags a price above the limit but still announces the restock", () => {
    expect(stockHeadline(X2D_ITEM, OVER_BUDGET)).toBe(
      "【希望価格超過】X2D AMS Combo 再入荷｜税込150,000円"
    );
  });

  it("is urgent at any price when the item has no limit", () => {
    expect(stockHeadline(NO_LIMIT, OVER_BUDGET)).toBe(
      "【緊急】X2D AMS Combo 再入荷｜税込150,000円"
    );
  });

  it("says 予約受付 when orders are accepted as pre-orders", () => {
    expect(stockHeadline(X2D_ITEM, PREORDER)).toBe(
      "【緊急】X2D AMS Combo 予約受付｜税込144,000円"
    );
  });

  it("does not invent a price it could not confirm", () => {
    expect(stockHeadline(X2D_ITEM, PRICE_UNCLEAR)).toBe(
      "【要確認】X2D AMS Combo 再入荷｜価格要確認"
    );
    // Not even when any price would do: what it costs is still unknown.
    expect(stockHeadline(NO_LIMIT, PRICE_UNCLEAR)).not.toContain("緊急");
  });

  it("does not say 税込 unless the page does", () => {
    const html = patchProduct(comboInStock(), { priceDescriptionList: [] });
    expect(stockHeadline(X2D_ITEM, variant(html))).toBe(
      "【緊急】X2D AMS Combo 再入荷｜表示価格144,000円"
    );
  });

  it("names a later drop into budget for what it is", () => {
    expect(stockHeadline(X2D_ITEM, IN_STOCK, { reason: "price_drop" })).toBe(
      "【緊急】X2D AMS Combo 希望価格内に値下げ｜税込144,000円"
    );
  });

  it("numbers a reminder so it is not taken for a second restock", () => {
    expect(
      stockHeadline(X2D_ITEM, IN_STOCK, { reason: "reminder", reminderNumber: 2 })
    ).toBe("【緊急・再通知2/3】X2D AMS Combo 再入荷｜税込144,000円");
  });

  it("keeps 緊急 for what is urgent: not for an over-budget price or a test", () => {
    expect(stockHeadline(X2D_ITEM, OVER_BUDGET)).not.toContain("緊急");
    expect(stockHeadline(X2D_ITEM, IN_STOCK, { test: true })).toBe(
      "【テスト表示】X2D AMS Combo 再入荷｜税込144,000円"
    );
  });

  it("announces a quantity discount with its condition", () => {
    expect(stockHeadline(PLA_ITEM, DEAL_ON)).toBe(
      "【割引開始】PLA マット｜6点以上で35%オフ"
    );
    expect(stockHeadline(PLA_ITEM, DEAL_ON, { test: true })).toBe(
      "【テスト表示】PLA マット｜6点以上で35%オフ"
    );
  });
});

describe("stockNotification: a configuration", () => {
  const message = stockNotification(X2D_ITEM, IN_STOCK, CHECKED_AT);
  const text = allText(message);

  it("leads the notification banner with the urgent headline and what to do", () => {
    expect(message.altText).toBe(
      "【緊急】X2D AMS Combo 再入荷｜税込144,000円｜在庫がなくなる前に今すぐ購入手続きを"
    );
    expect(text).toContain("【緊急】X2D AMS Combo 再入荷｜税込144,000円");
  });

  it("spells out the steps to the order", () => {
    expect(text).toContain(
      "手順: 下のボタンで開く → X2D AMS Combo を確認 → 「カートに追加」 → 注文手続き（支払いはご自身で）"
    );
    expect(allText(stockNotification(X2D_ITEM, PREORDER, CHECKED_AT))).toContain(
      "「予約販売」または「カートに追加」"
    );
  });

  it("states the product, the configuration, the JST check time and the shipping line", () => {
    expect(text).toContain("【感謝祭特価】Bambu Lab X2D");
    expect(text).toContain("注文できます（在庫あり）");
    expect(text).toContain("12/10 03:12 JST");
    expect(text).toContain("日本国内倉庫から2～3営業日以内出荷");
    expect(text).toContain("X2D-GIFT2");
    expect(text).toContain("税込144,000円（希望144,000円以内）");
  });

  it("opens the purchase page in one tap, in the external browser", () => {
    const find = (label: string) =>
      actions(message).find((action) => action.label === label);
    expect(find("購入ページを開く")).toEqual({
      type: "uri",
      label: "購入ページを開く",
      uri: `${DEEP_LINK}&openExternalBrowser=1`,
    });
    expect(find("LINE内で開く")).toMatchObject({ type: "uri", uri: DEEP_LINK });
    expect(find("公式ページ")).toMatchObject({ type: "uri", uri: DEEP_LINK });
    expect(text).toContain(DEEP_LINK);
  });

  it("only ever links to the page it was registered with", () => {
    for (const candidate of [IN_STOCK, OVER_BUDGET, PREORDER, NO_DEEP_LINK]) {
      const built = stockNotification(REMINDING, candidate, CHECKED_AT);
      for (const action of actions(built)) {
        if (action.type === "uri") {
          expect(action.uri.startsWith(X2D_URL)).toBe(true);
        } else {
          // The only other action is the acknowledgement, a plain message.
          expect(action).toEqual({
            type: "message",
            label: "✅ 確認した",
            text: "入荷 1 了解",
          });
        }
      }
    }
  });

  it("has only links on it unless reminders are on", () => {
    expect(actions(message).every((action) => action.type === "uri")).toBe(true);
    expect(text).not.toContain("再通知します");
  });

  it("offers 確認した only where a reminder can follow", () => {
    const withAck = stockNotification(REMINDING, IN_STOCK, CHECKED_AT);
    expect(commands(withAck)).toEqual({ "✅ 確認した": "入荷 1 了解" });
    expect(allText(withAck)).toContain("約3分おきに最大3回 再通知します");
    // Over budget, unclear price, a test card: no reminders, so no button.
    for (const built of [
      stockNotification(REMINDING, OVER_BUDGET, CHECKED_AT),
      stockNotification(REMINDING, PRICE_UNCLEAR, CHECKED_AT),
      stockNotification(REMINDING, IN_STOCK, CHECKED_AT, { test: true }),
      stockNotification(REMINDING, SOLD_OUT, CHECKED_AT, { test: true }),
    ]) {
      expect(commands(built)).toEqual({});
    }
  });

  it("shows no limit on the price row when the item has none", () => {
    const free = allText(stockNotification(NO_LIMIT, OVER_BUDGET, CHECKED_AT));
    expect(free).toContain("税込150,000円");
    expect(free).not.toContain("希望");
  });

  it("adds the selection step when the variant link could not be confirmed", () => {
    const fallback = allText(stockNotification(X2D_ITEM, NO_DEEP_LINK, CHECKED_AT));
    expect(fallback).toContain("開いたら「X2D AMS Combo」を選んでください。");
    expect(fallback).toContain(X2D_URL);
    expect(fallback).not.toContain("?id=");
    // And not when it could.
    expect(text).not.toContain("選んでください");
  });

  it("spells out by how much the price exceeds the limit", () => {
    const over = stockNotification(X2D_ITEM, OVER_BUDGET, CHECKED_AT);
    expect(over.altText).toBe(
      "【希望価格超過】X2D AMS Combo 再入荷｜税込150,000円｜価格を確認してください"
    );
    expect(allText(over)).toContain("税込150,000円（希望144,000円を6,000円超過）");
  });

  it("marks a pre-order as such, with the announced ship date", () => {
    const preorder = allText(stockNotification(X2D_ITEM, PREORDER, CHECKED_AT));
    expect(preorder).toContain("予約受付中（公式ボタン「予約販売」）");
    // 1798473599000 = 2026-12-29 00:59 JST, shown by the store as 12月29日.
    expect(preorder).toContain("12/29(火)頃 出荷予定（予約）");
  });

  it("surfaces warnings from the page check", () => {
    const html = patchSku(comboInStock(), COMBO_ID, { skuCode: "X2D-NEW" });
    const warned = allText(stockNotification(X2D_ITEM, variant(html), CHECKED_AT));
    expect(warned).toContain("SKUが登録時の X2D-GIFT2 と異なります");
    expect(warned).toContain("X2D-NEW");
  });

  it("labels a test card so it cannot be mistaken for a restock", () => {
    const test = stockNotification(X2D_ITEM, SOLD_OUT, CHECKED_AT, { test: true });
    expect(test.altText).toBe("【テスト表示】X2D AMS Combo 再入荷｜税込144,000円");
    expect(allText(test)).toContain("売り切れ（再入荷予定 12/10(木)頃）");
    expect(allText(test)).toContain("確認用です");
    expect(allText(test)).not.toContain("手順:");
  });
});

describe("stockNotification: a quantity discount", () => {
  const message = stockNotification(PLA_ITEM, DEAL_ON, CHECKED_AT);
  const text = allText(message);

  it("puts the condition and the cheapest unit price in the banner", () => {
    expect(message.altText).toBe(
      "【割引開始】PLA マット｜6点以上で35%オフ｜1点1,560円〜"
    );
  });

  it("shows what the discount applies to and the prices per piece", () => {
    expect(text).toContain("適用中（注文可 31/42種のすべて）");
    expect(text).toContain("1,560円（定価2,400円）／1,885円（定価2,900円）");
    expect(text).toContain("種類を混ぜて数えられます");
    expect(text).toContain("12/10 03:12 JST");
  });

  it("links to the product page", () => {
    expect(actions(message)).toEqual([
      {
        type: "uri",
        label: "商品ページを開く",
        uri: `${PLA_MATTE_URL}?openExternalBrowser=1`,
      },
      { type: "uri", label: "LINE内で開く", uri: PLA_MATTE_URL },
    ]);
  });

  it("says so on a test card when the discount is not on", () => {
    const off = stockNotification(PLA_ITEM, DEAL_OFF, CHECKED_AT, { test: true });
    expect(allText(off)).toContain("対象外");
    expect(off.altText.startsWith("【テスト表示】")).toBe(true);
  });
});

describe("externalBrowserUrl", () => {
  it("appends to an existing query string", () => {
    expect(externalBrowserUrl(DEEP_LINK)).toBe(`${DEEP_LINK}&openExternalBrowser=1`);
  });

  it("starts a query string when there is none", () => {
    expect(externalBrowserUrl(X2D_URL)).toBe(`${X2D_URL}?openExternalBrowser=1`);
  });
});

describe("stockItemMessage (the control card)", () => {
  const NOW = CHECKED_AT + 30_000;
  const soldOutState: StockStateDoc = {
    checkedAt: CHECKED_AT,
    lastOutcome: "sold_out",
    lastKnown: {
      at: CHECKED_AT,
      status: "sold_out",
      priceYen: 144_000,
      restockEtaMs: SOLD_OUT.restockEtaMs,
    },
  };

  it("explains the watch before the first check", () => {
    const card = stockItemMessage(X2D_ITEM, null, NOW);
    const text = allText(card);
    expect(card.altText).toBe("入荷監視 #1 X2D AMS Combo｜ON");
    expect(text).toContain("入荷監視 #1｜ON");
    expect(text).toContain("「X2D AMS Combo」の入荷");
    expect(text).toContain("144,000円以下");
    expect(text).toContain("まだ一度も確認していません。");
    expect(text).toContain("1分（深夜も監視）");
  });

  it("shows the last reading while sold out", () => {
    const card = stockItemMessage(X2D_ITEM, soldOutState, NOW);
    const text = allText(card);
    expect(card.altText).toBe("入荷監視 #1 X2D AMS Combo｜ON｜売り切れ");
    expect(text).toContain("12/10 03:12 JST");
    expect(text).toContain("売り切れ");
    expect(text).toContain("144,000円");
    expect(text).toContain("12/10(木)頃（公式表示）");
    expect(text).toContain("なし");
  });

  it("lets every setting be changed with a tap, addressed to this item", () => {
    expect(commands(stockItemMessage(X2D_ITEM, soldOutState, NOW))).toEqual({
      "⏸ 停止": "入荷 1 停止",
      "🔍 今すぐ確認": "入荷 1 テスト",
      "1分": "入荷 1 1分",
      "2分": "入荷 1 2分",
      "5分": "入荷 1 5分",
      "🔔 再通知ON": "入荷 1 再通知 ON",
      "🗑 削除": "入荷 1 削除",
    });
    const stopped = commands(
      stockItemMessage({ ...PLA_ITEM, enabled: false, remind: true }, null, NOW)
    );
    expect(stopped["▶️ 開始"]).toBe("入荷 2 開始");
    expect(stopped["🔕 再通知OFF"]).toBe("入荷 2 再通知 OFF");
    expect(stopped["⏸ 停止"]).toBeUndefined();
  });

  it("highlights the interval in use", () => {
    const card = stockItemMessage({ ...X2D_ITEM, intervalMinutes: 2 }, null, NOW);
    const styles = Object.fromEntries(
      components(card).flatMap((component) =>
        component.type === "button" && /^\d分$/.test(component.action.label ?? "")
          ? [[component.action.label, component.style]]
          : []
      )
    );
    expect(styles).toEqual({ "1分": "secondary", "2分": "primary", "5分": "secondary" });
  });

  it("offers the known price as a limit when none is set", () => {
    const free = commands(stockItemMessage(NO_LIMIT, soldOutState, NOW));
    expect(free["上限を144,000円に"]).toBe("入荷 1 上限 144000");
    expect(allText(stockItemMessage(NO_LIMIT, soldOutState, NOW))).toContain(
      "なし（価格を問わず通知）"
    );
    // Not before a price is known, and not for a quantity discount.
    expect(Object.keys(commands(stockItemMessage(NO_LIMIT, null, NOW)))).not.toContain(
      "上限を144,000円に"
    );
    const bulk = Object.keys(commands(stockItemMessage(PLA_ITEM, null, NOW)));
    expect(bulk.some((label) => label.startsWith("上限"))).toBe(false);
  });

  it("describes a quantity discount and what was last seen of it", () => {
    const state: StockStateDoc = {
      checkedAt: CHECKED_AT,
      lastOutcome: "deal_on",
      lastNotifiedAt: CHECKED_AT,
      lastKnown: {
        at: CHECKED_AT,
        status: "deal_on",
        priceYen: null,
        restockEtaMs: null,
        bulk: {
          totalSkus: 42,
          orderableSkus: 31,
          qualifyingSkus: 31,
          unitPrices: DEAL_ON.unitPrices,
          mixable: true,
        },
      },
    };
    const card = stockItemMessage(PLA_ITEM, state, NOW);
    const text = allText(card);
    expect(card.altText).toBe("入荷監視 #2 PLA マット｜ON｜割引 適用中");
    expect(text).toContain("PLA マット｜6点以上で35%オフ");
    expect(text).toContain("6点以上で35%オフ（注文できる全品）");
    expect(text).toContain("適用中（注文可 31/42種のすべて）");
    expect(text).toContain("1,560円（定価2,400円）");
    expect(text).not.toContain("上限価格");
  });

  it("links to the product page", () => {
    const uris = actions(stockItemMessage(X2D_ITEM, null, NOW)).flatMap((action) =>
      action.type === "uri" ? [action.uri] : []
    );
    expect(uris).toEqual([`${X2D_URL}?openExternalBrowser=1`]);
  });

  it("says so plainly when the last check was unknown", () => {
    const state: StockStateDoc = {
      ...soldOutState,
      lastOutcome: "unknown",
      lastDetail: "timeout: no response within 15000 ms",
      failureStreak: 3,
      nextCheckAt: CHECKED_AT + 8 * 60_000,
      pending: {
        retryKey: "k",
        createdAt: CHECKED_AT,
        leaseUntil: 0,
        reason: "restock",
        withinBudget: true,
        checkedAt: CHECKED_AT,
        fingerprint: "f",
      },
    };
    const text = allText(stockItemMessage(X2D_ITEM, state, NOW));
    expect(text).toContain("不明（取得または照合に失敗）");
    expect(text).toContain("timeout: no response within 15000 ms");
    expect(text).toContain("3回");
    expect(text).toContain("12/10 03:20 JST 以降");
    expect(text).toContain("売り切れ（12/10 03:12）");
    expect(text).toContain("通知の送信に失敗しており、次回確認時に再送します。");
  });

  it("shows the deadline as the last minute that is still watched", () => {
    const deadlineMs = Date.parse("2026-12-11T00:00:00+09:00");
    const text = allText(stockItemMessage({ ...X2D_ITEM, deadlineMs }, null, NOW));
    expect(text).toContain("12/10 23:59 JST まで");
    expect(allText(stockItemMessage(X2D_ITEM, null, NOW))).toContain("期限");
  });

  it("reports the end of the watch and leaves only removal", () => {
    const deadlineMs = Date.parse("2026-12-11T00:00:00+09:00");
    const ended: StockItemDoc = {
      ...X2D_ITEM,
      deadlineMs,
      enabled: false,
      endedReason: "deadline",
    };
    const card = stockItemMessage(ended, soldOutState, deadlineMs + 60_000);
    expect(card.altText).toContain("｜終了");
    expect(allText(card)).toContain("入荷監視 #1｜終了");
    expect(allText(card)).toContain("期限を過ぎたため、ストアへの確認は行いません。");
    expect(commands(card)).toEqual({ "🗑 削除": "入荷 1 削除" });
  });
});

describe("stockListMessage", () => {
  const NOW = CHECKED_AT;

  it("explains how to register when nothing is watched", () => {
    const empty = stockListMessage([], NOW, SITES);
    expect(empty.type).toBe("text");
    if (empty.type === "text") {
      expect(empty.text).toContain("まだ何も登録されていません。");
      expect(empty.text).toContain(`例: 入荷 ${X2D_URL}`);
      expect(empty.text).toContain("Bambu Lab 日本公式ストア");
      expect(empty.text).toContain(`登録は${MAX_STOCK_ITEMS}件まで`);
    }
  });

  it("shows every item as its own card, with its own buttons", () => {
    const list = asFlex(
      stockListMessage(
        [
          { item: X2D_ITEM, state: null },
          { item: { ...PLA_ITEM, enabled: false }, state: null },
        ],
        NOW,
        SITES
      )
    );
    expect(list.altText).toBe("入荷監視｜2件（監視中 1件）");
    expect(bubbles(list)).toHaveLength(2);
    const sent = Object.values(commands(list));
    // The later card's buttons win in the by-label map; check both by text.
    const all = actions(list).flatMap((action) =>
      action.type === "message" ? [action.text] : []
    );
    expect(all).toContain("入荷 1 停止");
    expect(all).toContain("入荷 2 開始");
    expect(sent.length).toBeGreaterThan(0);
  });

  it("does not count an item past its deadline as running", () => {
    const list = asFlex(
      stockListMessage(
        [{ item: { ...X2D_ITEM, deadlineMs: NOW - 1 }, state: null }],
        NOW,
        SITES
      )
    );
    expect(list.altText).toBe("入荷監視｜1件（監視中 0件）");
  });
});

describe("stockListingMessage (choosing what to watch)", () => {
  it("offers every configuration with its price and state", () => {
    const card = stockListingMessage(X2D_LISTING);
    const text = allText(card);
    expect(card.altText).toBe(
      "【感謝祭特価】Bambu Lab X2D｜監視する構成を選んでください（3件）"
    );
    expect(text).toContain("X2D AMS Combo");
    expect(text).toContain("144,000円・売り切れ");
    expect(text).toContain("180,000円・予約受付中");
    expect(text).toContain("いま注文できる構成を登録すると、最初の確認で1回通知します。");
  });

  it("registers by SKU id, with the canonical page URL", () => {
    const sent = actions(stockListingMessage(X2D_LISTING)).flatMap((action) =>
      action.type === "message" ? [action.text] : []
    );
    expect(sent).toEqual([
      `入荷 追加 ${X2D_URL} 764024199420403716`,
      `入荷 追加 ${X2D_URL} ${COMBO_ID}`,
      `入荷 追加 ${X2D_URL} 764024199424598021`,
    ]);
  });

  it("shows only so many of a long list, and says how to narrow it", () => {
    const card = stockListingMessage(PLA_LISTING);
    const watch = actions(card).filter((action) => action.label === "監視する");
    expect(watch).toHaveLength(MAX_LISTED_VARIANTS);
    expect(card.altText).toContain("（42件）");
    expect(allText(card)).toContain(`ほか${42 - MAX_LISTED_VARIANTS}件。`);
    expect(allText(card)).toContain(`例: 入荷 ${PLA_MATTE_URL} ブラック`);
  });

  it("narrows by keyword, ignoring width and case", () => {
    const card = stockListingMessage(X2D_LISTING, "ｃｏｍｂｏ");
    expect(actions(card).filter((action) => action.label === "監視する")).toEqual([
      { type: "message", label: "監視する", text: `入荷 追加 ${X2D_URL} ${COMBO_ID}` },
    ]);
    const none = stockListingMessage(X2D_LISTING, "H2D");
    expect(allText(none)).toContain("「H2D」を含む構成はありません。");
    expect(actions(none).some((action) => action.label === "監視する")).toBe(false);
  });

  it("offers the quantity discounts the page advertises", () => {
    const sent = commands(stockListingMessage(PLA_LISTING));
    expect(sent["2点〜25%オフを監視"]).toBe(`入荷 追加 ${PLA_MATTE_URL} まとめ買い 2 25`);
    expect(sent["6点〜35%オフを監視"]).toBe(`入荷 追加 ${PLA_MATTE_URL} まとめ買い 6 35`);
    expect(sent["10点〜45%オフを監視"]).toBe(`入荷 追加 ${PLA_MATTE_URL} まとめ買い 10 45`);
    // And none where the page has none.
    const x2d = Object.keys(commands(stockListingMessage(X2D_LISTING)));
    expect(x2d.some((label) => label.includes("オフを監視"))).toBe(false);
  });
});

describe("other replies", () => {
  it("describes an unknown observation as unknown", () => {
    expect(
      describeObservation({ kind: "unknown", reason: "http_error", detail: "HTTP 503" })
    ).toBe("不明（http_error: HTTP 503）");
  });

  it("describes a known observation with state and price", () => {
    expect(describeObservation(OVER_BUDGET, 144_000)).toBe(
      "注文できます（在庫あり）／税込150,000円（希望144,000円を6,000円超過）"
    );
    expect(describeObservation(OVER_BUDGET)).toBe("注文できます（在庫あり）／税込150,000円");
    expect(describeObservation(DEAL_ON)).toBe(
      "6点以上で35%オフ: 適用中（注文可 31/42種のすべて）"
    );
  });

  it("tells the user the watch is blind, with the page to check by hand", () => {
    const { text } = stockDegradedMessage(X2D_ITEM, "blocked: HTTP 403", CHECKED_AT);
    expect(text).toContain("#1「X2D AMS Combo」");
    expect(text).toContain("12/10 03:12 JST 以降");
    expect(text).toContain("blocked: HTTP 403");
    expect(text).toContain(X2D_URL);
    expect(text).not.toContain("緊急");
  });

  it("announces a moved restock date without making it sound like a restock", () => {
    const from = Date.parse("2026-12-10T12:00:00+09:00");
    const to = Date.parse("2026-12-09T12:00:00+09:00");
    const { text } = stockEtaChangeMessage(X2D_ITEM, from, to, CHECKED_AT);
    expect(text).toContain("12/10(木)頃 → 12/9(水)頃");
    expect(text).toContain("まだ注文はできません。");
    expect(text.startsWith("【入荷監視】#1「X2D AMS Combo」")).toBe(true);
    expect(stockEtaChangeMessage(X2D_ITEM, from, null, CHECKED_AT).text).toContain(
      "12/10(木)頃 → 表示なし"
    );
  });

  it("explains the commands with the supported stores", () => {
    const text = stockHowToText(SITES);
    expect(text).toContain("商品ページのURLを「入荷」に続けて送る");
    expect(text).toContain("「入荷 1 上限 144000」");
    expect(text).toContain("対応ストア: Bambu Lab 日本公式ストア");
  });

  it("keeps a way back to the sauna watch in the quick replies", () => {
    const sent = stockQuickReply().items.map((item) =>
      item.action.type === "message" ? item.action.text : ""
    );
    expect(sent).toEqual(["入荷", "入荷 使い方", "状態"]);
  });
});

describe("Messaging API limits", () => {
  const NOW = CHECKED_AT;
  const fullState: StockStateDoc = {
    checkedAt: CHECKED_AT,
    lastOutcome: "unknown",
    lastDetail: "x".repeat(300),
    failureStreak: 12,
    nextCheckAt: CHECKED_AT + 60_000,
    lastNotifiedAt: CHECKED_AT,
    lastKnown: {
      at: CHECKED_AT,
      status: "sold_out",
      priceYen: 144_000,
      restockEtaMs: CHECKED_AT,
    },
  };
  /** As long as a registered label can get. */
  const LONG: StockItemDoc = {
    ...X2D_ITEM,
    id: "5",
    label: "あ".repeat(60),
    productName: "い".repeat(120),
    remind: true,
  };

  it("holds for every notification", () => {
    for (const item of [X2D_ITEM, NO_LIMIT, REMINDING, LONG]) {
      for (const candidate of [IN_STOCK, OVER_BUDGET, PREORDER, NO_DEEP_LINK, PRICE_UNCLEAR, SOLD_OUT]) {
        expectWithinLimits(stockNotification(item, candidate, CHECKED_AT, { test: true }));
        expectWithinLimits(
          stockNotification(item, candidate, CHECKED_AT, {
            reason: "reminder",
            reminderNumber: 3,
          })
        );
      }
    }
    for (const candidate of [DEAL_ON, DEAL_OFF]) {
      expectWithinLimits(stockNotification(PLA_ITEM, candidate, CHECKED_AT));
      expectWithinLimits(stockNotification({ ...LONG, target: SIX_FOR_35 }, candidate, CHECKED_AT));
    }
  });

  it("holds for the cards, a full list and the listings", () => {
    const items = Array.from({ length: MAX_STOCK_ITEMS }, (_, index) => ({
      item: { ...LONG, id: String(index + 1) },
      state: fullState,
    }));
    expectWithinLimits(stockListMessage(items, NOW, SITES));
    expectWithinLimits(stockListMessage([], NOW, SITES));
    expectWithinLimits(stockItemMessage(LONG, fullState, NOW));
    expectWithinLimits(stockItemMessage(NO_LIMIT, fullState, NOW));
    expectWithinLimits(stockItemMessage(PLA_ITEM, null, NOW));
    expectWithinLimits(stockListingMessage(X2D_LISTING));
    expectWithinLimits(stockListingMessage(PLA_LISTING));
    expectWithinLimits(stockListingMessage(PLA_LISTING, "ブラック"));
    expectWithinLimits(stockListingMessage(X2D_LISTING, "該当なし"));
    expectWithinLimits(stockDegradedMessage(LONG, "x".repeat(2000), CHECKED_AT));
    expectWithinLimits(stockEtaChangeMessage(LONG, null, CHECKED_AT, CHECKED_AT));
  });
});
