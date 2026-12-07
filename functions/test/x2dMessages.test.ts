import { describe, it, expect } from "vitest";
import type {
  FlexComponent,
  LineAction,
  LineFlexMessage,
  X2dFilamentSummary,
  X2dStateDoc,
} from "../src/types/index.js";
import {
  describeObservation,
  externalBrowserUrl,
  x2dDegradedMessage,
  x2dEtaChangeMessage,
  x2dFilamentChangeMessage,
  x2dHeadline,
  x2dQuickReply,
  x2dRestockMessage,
  x2dStatusMessage,
} from "../src/lib/x2dMessages.js";
import { parseX2dPage, type X2dKnown } from "../src/lib/x2dPage.js";
import {
  CAPTURED,
  COMBO_ID,
  comboInStock,
  comboPreorder,
  patchJsonLd,
  patchProduct,
  patchSku,
} from "./helpers/x2dFixture.js";

/** 2026-12-10 03:12 JST */
const CHECKED_AT = Date.parse("2026-12-10T03:12:00+09:00");
const DEEP_LINK = `https://jp.store.bambulab.com/products/x2d?id=${COMBO_ID}`;

const IN_STOCK = parseX2dPage(comboInStock()) as X2dKnown;
const OVER_BUDGET = parseX2dPage(comboInStock(CAPTURED, 150_000)) as X2dKnown;
const PREORDER = parseX2dPage(comboPreorder()) as X2dKnown;
const SOLD_OUT = parseX2dPage(CAPTURED) as X2dKnown;
const NO_DEEP_LINK = parseX2dPage(comboInStock(), null) as X2dKnown;
const PRICE_UNCLEAR = parseX2dPage(
  patchJsonLd(comboInStock(), COMBO_ID, { price: 150_000 })
) as X2dKnown;

/** PLA Matte as read on 2026-12-07. */
const DEAL_ON: X2dFilamentSummary = {
  at: Date.parse("2026-12-10T03:00:00+09:00"),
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
};
const DEAL_OFF: X2dFilamentSummary = {
  ...DEAL_ON,
  dealOn: false,
  qualifyingSkus: 0,
  qualifyingColors: 0,
  unitPrices: [],
};
const PLA_MATTE_URL = "https://jp.store.bambulab.com/products/pla-matte-filament";

function components(message: LineFlexMessage): FlexComponent[] {
  const found: FlexComponent[] = [];
  const visit = (component: FlexComponent): void => {
    found.push(component);
    if (component.type === "box") {
      component.contents.forEach(visit);
    }
  };
  if (message.contents.type !== "bubble") {
    throw new Error("expected a bubble");
  }
  for (const part of [message.contents.header, message.contents.body, message.contents.footer]) {
    if (part) {
      visit(part);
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

describe("x2dHeadline", () => {
  it("keeps the requested wording, marked urgent, for an in-budget restock", () => {
    expect(x2dHeadline(IN_STOCK)).toBe("【緊急】X2D Combo 再入荷｜税込144,000円");
  });

  it("flags a price above the limit but still announces the restock", () => {
    expect(x2dHeadline(OVER_BUDGET)).toBe(
      "【希望価格超過】X2D Combo 再入荷｜税込150,000円"
    );
  });

  it("says 予約受付 when orders are accepted as pre-orders", () => {
expect(x2dHeadline(PREORDER)).toBe("【緊急】X2D Combo 予約受付｜税込144,000円");
  });

  it("does not invent a price it could not confirm", () => {
expect(x2dHeadline(PRICE_UNCLEAR)).toBe("【要確認】X2D Combo 再入荷｜価格要確認");
  });

  it("does not say 税込 unless the page does", () => {
    const html = patchProduct(comboInStock(), { priceDescriptionList: [] });
    expect(x2dHeadline(parseX2dPage(html) as X2dKnown)).toBe(
      "【緊急】X2D Combo 再入荷｜表示価格144,000円"
    );
  });

  it("names a later drop into budget for what it is", () => {
    expect(x2dHeadline(IN_STOCK, { reason: "price_drop" })).toBe(
      "【緊急】X2D Combo 希望価格内に値下げ｜税込144,000円"
    );
  });

  it("numbers a reminder so it is not taken for a second restock", () => {
    expect(
      x2dHeadline(IN_STOCK, { reason: "reminder", reminderNumber: 2 })
    ).toBe("【緊急・再通知2/3】X2D Combo 再入荷｜税込144,000円");
  });

  it("keeps 緊急 for what is urgent: not for an over-budget price or a test", () => {
    expect(x2dHeadline(OVER_BUDGET)).not.toContain("緊急");
    expect(x2dHeadline(PRICE_UNCLEAR)).not.toContain("緊急");
    expect(x2dHeadline(IN_STOCK, { test: true })).toBe(
      "【テスト表示】X2D Combo 再入荷｜税込144,000円"
    );
  });
});

describe("x2dRestockMessage", () => {
  const message = x2dRestockMessage(IN_STOCK, CHECKED_AT);
  const text = allText(message);

  it("leads the notification banner with the urgent headline and what to do", () => {
    expect(message.altText).toBe(
      "【緊急】X2D Combo 再入荷｜税込144,000円｜在庫がなくなる前に今すぐ購入手続きを"
    );
    expect(text).toContain("【緊急】X2D Combo 再入荷｜税込144,000円");
  });

  it("spells out the steps to the order", () => {
    expect(text).toContain(
      "手順: 下のボタンで開く → X2D AMS Combo ×1 を確認 → 「カートに追加」 → 注文手続き"
    );
    expect(allText(x2dRestockMessage(PREORDER, CHECKED_AT))).toContain(
      "「予約販売」または「カートに追加」"
    );
  });

  it("states the configuration, the JST check time and the shipping line", () => {
    expect(text).toContain("X2D AMS Combo（AMS 2 Pro付き）");
    expect(text).toContain("12/10 03:12 JST");
    expect(text).toContain("日本国内倉庫から2～3営業日以内出荷");
    expect(text).toContain("X2D-GIFT2");
    expect(text).toContain("税込144,000円（希望144,000円以内）");
  });

  it("puts the official variant link in the body", () => {
    expect(text).toContain(DEEP_LINK);
  });

  it("opens the purchase page in one tap, in the external browser", () => {
    const [primary, inApp, bodyLink] = [
      actions(message).find((action) => action.label === "購入ページを開く"),
      actions(message).find((action) => action.label === "LINE内で開く"),
      actions(message).find((action) => action.label === "公式ページ"),
    ];
    expect(primary).toEqual({
      type: "uri",
      label: "購入ページを開く",
      uri: `${DEEP_LINK}&openExternalBrowser=1`,
    });
    expect(inApp).toMatchObject({ type: "uri", uri: DEEP_LINK });
    expect(bodyLink).toMatchObject({ type: "uri", uri: DEEP_LINK });
  });

  it("only ever links to the official Japan store over https", () => {
    for (const candidate of [IN_STOCK, OVER_BUDGET, PREORDER, NO_DEEP_LINK]) {
      const built = x2dRestockMessage(candidate, CHECKED_AT, {
        filament: DEAL_ON,
        remind: true,
      });
      for (const action of actions(built)) {
        if (action.type === "uri") {
          expect(
            action.uri.startsWith("https://jp.store.bambulab.com/products/x2d") ||
              action.uri.startsWith(PLA_MATTE_URL)
          ).toBe(true);
        } else {
          // The only other action is the acknowledgement, a plain message.
          expect(action).toEqual({
            type: "message",
            label: "✅ 確認した",
            text: "X2D 了解",
          });
        }
      }
    }
  });

  it("has only links on it unless reminders are on", () => {
    for (const action of actions(message)) {
      expect(action.type).toBe("uri");
    }
  });

  it("offers 確認した only where a reminder can follow", () => {
    const labels = (built: LineFlexMessage) =>
      actions(built).map((action) => action.label);
    expect(
      labels(x2dRestockMessage(IN_STOCK, CHECKED_AT, { remind: true }))
    ).toContain("✅ 確認した");
    expect(
      allText(x2dRestockMessage(IN_STOCK, CHECKED_AT, { remind: true }))
    ).toContain("約3分おきに最大3回 再通知します");
    expect(
      labels(x2dRestockMessage(OVER_BUDGET, CHECKED_AT, { remind: true }))
    ).not.toContain("✅ 確認した");
    expect(
      labels(x2dRestockMessage(IN_STOCK, CHECKED_AT, { remind: true, test: true }))
    ).not.toContain("✅ 確認した");
  });

  it("notes the PLA Matte discount, with when it was read and a way there", () => {
    const withDeal = x2dRestockMessage(IN_STOCK, CHECKED_AT, { filament: DEAL_ON });
    expect(allText(withDeal)).toContain("6本以上で35%オフ 適用中（1本1,560円〜）");
    expect(allText(withDeal)).toContain(
      "12/10 03:00 時点・注文可 31/42種・25色・色の組み合わせ可"
    );
    expect(
      actions(withDeal).find((action) => action.label === "PLA Matte を開く")
    ).toEqual({
      type: "uri",
      label: "PLA Matte を開く",
      uri: `${PLA_MATTE_URL}?openExternalBrowser=1`,
    });
  });

  it("says so when the discount is not on, and offers no filament button", () => {
    const without = x2dRestockMessage(IN_STOCK, CHECKED_AT, { filament: DEAL_OFF });
    expect(allText(without)).toContain("6本以上で35%オフは対象外");
    expect(actions(without).map((action) => action.label)).not.toContain(
      "PLA Matte を開く"
    );
    // And nothing at all about filament when it has never been read.
    expect(text).not.toContain("PLA Matte");
  });

  it("adds the selection step when the variant link could not be confirmed", () => {
    const fallback = x2dRestockMessage(NO_DEEP_LINK, CHECKED_AT);
    expect(allText(fallback)).toContain(
      "開いたら「タイプ」で「X2D AMS Combo」を選んでください。"
    );
    expect(allText(fallback)).toContain("https://jp.store.bambulab.com/products/x2d");
    expect(allText(fallback)).not.toContain("?id=");
    // And not when it could.
    expect(text).not.toContain("選んでください");
  });

  it("spells out by how much the price exceeds the limit", () => {
    const over = x2dRestockMessage(OVER_BUDGET, CHECKED_AT);
    expect(over.altText).toContain("希望価格超過");
    expect(allText(over)).toContain("税込150,000円（希望144,000円を6,000円超過）");
  });

  it("marks a pre-order as such, with the announced ship date", () => {
    const preorder = allText(x2dRestockMessage(PREORDER, CHECKED_AT));
    expect(preorder).toContain("予約受付中（公式ボタン「予約販売」）");
    // 1798473599000 = 2026-12-29 00:59 JST, shown by the store as 12月29日.
    expect(preorder).toContain("12/29(火)頃 出荷予定（予約）");
  });

  it("surfaces warnings from the page check", () => {
    const html = patchSku(comboInStock(), COMBO_ID, { skuCode: "X2D-NEW" });
    const warned = allText(
      x2dRestockMessage(parseX2dPage(html) as X2dKnown, CHECKED_AT)
    );
    expect(warned).toContain("SKUが参考値 X2D-GIFT2 と異なります（X2D-NEW）");
  });

  it("labels a test card so it cannot be mistaken for a restock", () => {
    const test = x2dRestockMessage(SOLD_OUT, CHECKED_AT, { test: true });
    expect(test.altText.startsWith("【テスト表示】")).toBe(true);
    expect(allText(test)).toContain("売り切れ（再入荷予定 12/10(木)頃）");
    expect(allText(test)).toContain("確認用です");
  });

  it("stays within the Messaging API's limits", () => {
    const variants = [IN_STOCK, OVER_BUDGET, PREORDER, NO_DEEP_LINK, PRICE_UNCLEAR].flatMap(
      (candidate) => [
        x2dRestockMessage(candidate, CHECKED_AT, { test: true }),
        x2dRestockMessage(candidate, CHECKED_AT, {
          reason: "reminder",
          reminderNumber: 3,
          remind: true,
          filament: DEAL_ON,
        }),
      ]
    );
    for (const built of variants) {
      expect(built.altText.length).toBeLessThanOrEqual(400);
      for (const action of actions(built)) {
        expect((action.label ?? "").length).toBeLessThanOrEqual(20);
        if (action.type === "uri") {
          expect(action.uri.length).toBeLessThanOrEqual(1000);
        }
      }
      for (const component of components(built)) {
        if (component.type === "text") {
          expect(component.text.length).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("externalBrowserUrl", () => {
  it("appends to an existing query string", () => {
    expect(externalBrowserUrl("https://example.com/p?id=1")).toBe(
      "https://example.com/p?id=1&openExternalBrowser=1"
    );
  });

  it("starts a query string when there is none", () => {
    expect(externalBrowserUrl("https://example.com/p")).toBe(
      "https://example.com/p?openExternalBrowser=1"
    );
  });
});

describe("x2dStatusMessage (the control card)", () => {
  const NOW = Date.parse("2026-12-09T12:00:00+09:00");
  const SOLD_OUT_STATE: X2dStateDoc = {
    checkedAt: NOW - 60_000,
    lastOutcome: "sold_out",
    lastKnown: {
      at: NOW - 60_000,
      availability: "sold_out",
      priceYen: 144_000,
      skuId: COMBO_ID,
      skuCode: "X2D-GIFT2",
      restockEtaMs: 1796831999000,
      shipEtdMs: null,
    },
  };
  const commands = (message: LineFlexMessage) =>
    actions(message).flatMap((action) =>
      action.type === "message" ? [action.text] : []
    );

  it("explains the watch before the first check", () => {
    const card = x2dStatusMessage(null, null, NOW);
    const text = allText(card);
    expect(text).toContain("X2D Combo 監視｜OFF");
    expect(text).toContain("税込144,000円以下");
    expect(text).toContain("12/10 23:59 JST まで");
    expect(text).toContain("1分（深夜も監視）");
    expect(text).toContain("OFF（入荷1回につき1通）");
    expect(text).toContain("まだ一度も確認していません。");
    expect(card.altText).toBe("X2D Combo 監視｜OFF");
  });

  it("shows the last reading while sold out", () => {
    const card = x2dStatusMessage(
      { enabled: true, intervalMinutes: 2, updatedAt: 0 },
      SOLD_OUT_STATE,
      NOW
    );
    const text = allText(card);
    expect(text).toContain("X2D Combo 監視｜ON");
    expect(text).toContain("2分（深夜も監視）");
    expect(text).toContain("12/9 11:59 JST");
    expect(text).toContain("売り切れ");
    expect(text).toContain("12/10(木)頃（公式表示）");
    expect(text).toContain("なし");
    expect(card.altText).toBe("X2D Combo 監視｜ON｜売り切れ");
  });

  it("lets every setting be changed with a tap", () => {
    const running = x2dStatusMessage(
      { enabled: true, intervalMinutes: 2, updatedAt: 0 },
      SOLD_OUT_STATE,
      NOW
    );
    expect(commands(running)).toEqual([
      "X2D 停止",
      "X2D テスト",
      "X2D 1分",
      "X2D 2分",
      "X2D 5分",
      "X2D 再通知 ON",
    ]);
    const stopped = x2dStatusMessage(
      { enabled: false, remind: true, updatedAt: 0 },
      SOLD_OUT_STATE,
      NOW
    );
    expect(commands(stopped)).toContain("X2D 開始");
    expect(commands(stopped)).toContain("X2D 再通知 OFF");
    expect(allText(stopped)).toContain("ON（3分おき・最大3回）");
  });

  it("highlights the interval in use", () => {
    const card = x2dStatusMessage(
      { enabled: true, intervalMinutes: 5, updatedAt: 0 },
      null,
      NOW
    );
    const primary = components(card).flatMap((component) =>
      component.type === "button" &&
      component.style === "primary" &&
      component.action.type === "message"
        ? [component.action.text]
        : []
    );
    expect(primary).toEqual(["X2D 5分"]);
  });

  it("links to the official page, and to PLA Matte while the discount is on", () => {
    const card = x2dStatusMessage(
      { enabled: true, updatedAt: 0 },
      { ...SOLD_OUT_STATE, filament: { checkedAt: DEAL_ON.at, summary: DEAL_ON } },
      NOW
    );
    const links = actions(card).flatMap((action) =>
      action.type === "uri" ? [action.uri] : []
    );
    expect(links).toEqual([
      "https://jp.store.bambulab.com/products/x2d?openExternalBrowser=1",
      `${PLA_MATTE_URL}?openExternalBrowser=1`,
    ]);
    expect(allText(card)).toContain("6本以上で35%オフ 適用中（1本1,560円〜）");
  });

  it("says so plainly when the last check was unknown", () => {
    const state: X2dStateDoc = {
      checkedAt: NOW,
      nextCheckAt: NOW + 8 * 60_000,
      lastOutcome: "unknown",
      lastDetail: "blocked: access was refused (HTTP 403)",
      failureStreak: 3,
      failureSince: NOW - 12 * 60_000,
      lastKnown: SOLD_OUT_STATE.lastKnown,
    };
    const card = x2dStatusMessage({ enabled: true, updatedAt: 0 }, state, NOW);
    const text = allText(card);
    expect(text).toContain("不明（取得または照合に失敗）");
    expect(text).toContain("blocked: access was refused (HTTP 403)");
    expect(text).toContain("3回");
    expect(text).toContain("12/9 12:08 JST 以降");
    expect(text).toContain("売り切れ（12/9 11:59）");
    expect(card.altText).toContain("不明");
  });

  it("reports the end of the monitoring period and offers no controls", () => {
    const after = Date.parse("2026-12-11T00:05:00+09:00");
    const card = x2dStatusMessage(
      { enabled: false, endedReason: "deadline", updatedAt: 0 },
      null,
      after
    );
    expect(allText(card)).toContain("X2D Combo 監視｜終了");
    expect(allText(card)).toContain("ストアへの確認は行いません");
    expect(commands(card)).toEqual([]);
  });

  it("stays within the Messaging API's limits", () => {
    const card = x2dStatusMessage(
      { enabled: true, remind: true, updatedAt: 0 },
      { ...SOLD_OUT_STATE, filament: { summary: DEAL_ON } },
      NOW
    );
    expect(card.altText.length).toBeLessThanOrEqual(400);
    for (const action of actions(card)) {
      expect((action.label ?? "").length).toBeLessThanOrEqual(20);
    }
    expect(card.quickReply?.items.length).toBeLessThanOrEqual(13);
  });
});

describe("other replies", () => {
  it("describes an unknown observation as unknown", () => {
    expect(
      describeObservation({
        kind: "unknown",
        reason: "timeout",
        detail: "no response within 15000 ms",
      })
    ).toBe("不明（timeout: no response within 15000 ms）");
  });

  it("describes a known observation with state and price", () => {
    expect(describeObservation(SOLD_OUT)).toBe(
      "売り切れ（再入荷予定 12/10(木)頃）／税込144,000円（希望144,000円以内）"
    );
  });

  it("tells the user the watch is blind, with the page to check by hand", () => {
    const { text } = x2dDegradedMessage("blocked: HTTP 403", CHECKED_AT);
    expect(text).toContain("確認できない状態が続いています");
    expect(text).toContain("12/10 03:12 JST");
    expect(text).toContain("https://jp.store.bambulab.com/products/x2d");
  });

  it("announces a moved restock date without making it sound like a restock", () => {
    const { text } = x2dEtaChangeMessage(
      1796831999000,
      1796831999000 - 24 * 60 * 60_000,
      CHECKED_AT
    );
    expect(text).toContain("12/10(木)頃 → 12/9(水)頃");
    expect(text).toContain("まだ注文はできません");
    expect(text.startsWith("【緊急】")).toBe(false);
    expect(x2dEtaChangeMessage(1796831999000, null, CHECKED_AT).text).toContain(
      "12/10(木)頃 → 表示なし"
    );
  });

  it("reports the PLA Matte discount switching on, with the prices", () => {
    const { text } = x2dFilamentChangeMessage(DEAL_ON);
    expect(text).toContain("【PLA Matte】6本以上で35%オフが適用されています。");
    expect(text).toContain("1,560円（定価2,400円）／1,885円（定価2,900円）");
    expect(text).toContain(PLA_MATTE_URL);
  });

  it("reports the PLA Matte discount switching off", () => {
    expect(x2dFilamentChangeMessage(DEAL_OFF).text).toContain(
      "【PLA Matte】6本以上で35%オフは対象外になりました。"
    );
    const partial = x2dFilamentChangeMessage({ ...DEAL_OFF, qualifyingSkus: 12 });
    expect(partial.text).toContain("一部のみ（注文可31種のうち12種）");
  });

  it("offers the opposite toggle in the quick replies", () => {
    const labels = (enabled: boolean) =>
      x2dQuickReply(enabled).items.map((item) => item.action.label);
    expect(labels(true)).toContain("⏸ X2D停止");
    expect(labels(false)).toContain("▶️ X2D開始");
    expect(labels(true)[0]).toBe("🖨 X2D操作");
    for (const label of [...labels(true), ...labels(false)]) {
      expect((label ?? "").length).toBeLessThanOrEqual(20);
    }
  });
});
