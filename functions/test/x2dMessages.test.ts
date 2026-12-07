import { describe, it, expect } from "vitest";
import type {
  FlexComponent,
  LineAction,
  LineFlexMessage,
  X2dStateDoc,
} from "../src/types/index.js";
import {
  describeObservation,
  externalBrowserUrl,
  x2dDegradedMessage,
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
  it("matches the requested wording for an in-budget restock", () => {
    expect(x2dHeadline(IN_STOCK)).toBe("X2D Combo 再入荷｜税込144,000円");
  });

  it("flags a price above the limit but still announces the restock", () => {
    expect(x2dHeadline(OVER_BUDGET)).toBe(
      "【希望価格超過】X2D Combo 再入荷｜税込150,000円"
    );
  });

  it("says 予約受付 when orders are accepted as pre-orders", () => {
    expect(x2dHeadline(PREORDER)).toBe("X2D Combo 予約受付｜税込144,000円");
  });

  it("does not invent a price it could not confirm", () => {
    expect(x2dHeadline(PRICE_UNCLEAR)).toBe("X2D Combo 再入荷｜価格要確認");
  });

  it("does not say 税込 unless the page does", () => {
    const html = patchProduct(comboInStock(), { priceDescriptionList: [] });
    expect(x2dHeadline(parseX2dPage(html) as X2dKnown)).toBe(
      "X2D Combo 再入荷｜表示価格144,000円"
    );
  });

  it("names a later drop into budget for what it is", () => {
    expect(x2dHeadline(IN_STOCK, { reason: "price_drop" })).toBe(
      "X2D Combo 希望価格内に値下げ｜税込144,000円"
    );
  });
});

describe("x2dRestockMessage", () => {
  const message = x2dRestockMessage(IN_STOCK, CHECKED_AT);
  const text = allText(message);

  it("shows the headline in the notification banner and on the card", () => {
    expect(message.altText).toBe("X2D Combo 再入荷｜税込144,000円");
    expect(text).toContain("X2D Combo 再入荷｜税込144,000円");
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
      for (const action of actions(x2dRestockMessage(candidate, CHECKED_AT))) {
        expect(action.type).toBe("uri");
        if (action.type === "uri") {
          expect(action.uri.startsWith("https://jp.store.bambulab.com/products/x2d")).toBe(true);
        }
      }
    }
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
    for (const candidate of [IN_STOCK, OVER_BUDGET, PREORDER, NO_DEEP_LINK, PRICE_UNCLEAR]) {
      const built = x2dRestockMessage(candidate, CHECKED_AT, { test: true });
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

describe("x2dStatusMessage", () => {
  const NOW = Date.parse("2026-12-09T12:00:00+09:00");

  it("explains the watch before the first check", () => {
    const { text } = x2dStatusMessage(null, null, NOW);
    expect(text).toContain("監視: OFF");
    expect(text).toContain("希望価格: 税込144,000円以下");
    expect(text).toContain("期限: 12/10 23:59 JST まで");
    expect(text).toContain("まだ一度も確認していません。");
  });

  it("shows the last reading while sold out", () => {
    const state: X2dStateDoc = {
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
    const { text } = x2dStatusMessage(
      { enabled: true, intervalMinutes: 1, updatedAt: 0 },
      state,
      NOW
    );
    expect(text).toContain("監視: ON");
    expect(text).toContain("間隔: 1分（深夜も監視）");
    expect(text).toContain("最終確認: 12/9 11:59 JST");
    expect(text).toContain("結果: 売り切れ");
    expect(text).toContain("再入荷予定（公式表示）: 12/10(木)頃");
    expect(text).toContain("最終通知: なし");
  });

  it("says so plainly when the last check was unknown", () => {
    const state: X2dStateDoc = {
      checkedAt: NOW,
      nextCheckAt: NOW + 8 * 60_000,
      lastOutcome: "unknown",
      lastDetail: "blocked: access was refused (HTTP 403)",
      failureStreak: 3,
      failureSince: NOW - 12 * 60_000,
    };
    const { text } = x2dStatusMessage({ enabled: true, updatedAt: 0 }, state, NOW);
    expect(text).toContain("結果: 不明（取得または照合に失敗）");
    expect(text).toContain("理由: blocked: access was refused (HTTP 403)");
    expect(text).toContain("連続失敗: 3回");
    expect(text).toContain("次回確認: 12/9 12:08 JST 以降");
  });

  it("reports the end of the monitoring period", () => {
    const after = Date.parse("2026-12-11T00:05:00+09:00");
    const { text } = x2dStatusMessage(
      { enabled: false, endedReason: "deadline", updatedAt: 0 },
      null,
      after
    );
    expect(text).toContain("監視: 終了");
    expect(text).toContain("ストアへの確認は行いません");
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

  it("offers the opposite toggle in the quick replies", () => {
    const labels = (enabled: boolean) =>
      x2dQuickReply(enabled).items.map((item) => item.action.label);
    expect(labels(true)[0]).toBe("⏸ X2D停止");
    expect(labels(false)[0]).toBe("▶️ X2D開始");
    for (const label of [...labels(true), ...labels(false)]) {
      expect((label ?? "").length).toBeLessThanOrEqual(20);
    }
  });
});
