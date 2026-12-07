/**
 * LINE messages for the X2D Combo restock watch. Pure builders.
 */

import type {
  FlexBox,
  FlexComponent,
  LineFlexMessage,
  LineQuickReply,
  LineTextMessage,
  X2dConfigDoc,
  X2dStateDoc,
} from "../types/index.js";
import { formatShortJa, formatTimestampJST, toJstDateString } from "./datetime.js";
import { X2D_TARGET, type X2dKnown, type X2dObservation } from "./x2dPage.js";
import {
  clampX2dInterval,
  isWithinBudget,
  type NotifyDecision,
} from "./x2dWatch.js";

const COLOR_IN_BUDGET = "#2F9E44";
const COLOR_OVER_BUDGET = "#D9480F";
const COLOR_TEST = "#868E96";
const COLOR_MUTED = "#868E96";
const COLOR_TEXT = "#212529";
const COLOR_LINK = "#1971C2";

/** The user asked for this wording: the Combo is the one with AMS 2 Pro. */
const CONFIG_LABEL = `${X2D_TARGET.variantName}（AMS 2 Pro付き）`;

function yen(amount: number): string {
  return `${amount.toLocaleString("ja-JP")}円`;
}

/** "12/29(火)" for an epoch timestamp, in JST. */
function jstDay(epochMs: number): string {
  return formatShortJa(toJstDateString(epochMs));
}

/**
 * LINE opens links in its in-app browser unless told otherwise. Checking out
 * is quicker in Safari, where the store login and saved payment live, so the
 * main button asks for the external browser. The store ignores the parameter.
 */
export function externalBrowserUrl(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}openExternalBrowser=1`;
}

/* ------------------------------------------------------------------ *
 * Restock notification
 * ------------------------------------------------------------------ */

export interface RestockMessageOptions {
  reason?: NotifyDecision["reason"];
  /** Marks a card produced by the `X2D テスト` command rather than a restock. */
  test?: boolean;
}

/**
 * The headline, e.g. "X2D Combo 再入荷｜税込144,000円".
 *
 * A price over the limit still announces the restock, flagged as
 * 「希望価格超過」; an unreadable price is flagged rather than guessed.
 */
export function x2dHeadline(
  observation: X2dKnown,
  options: RestockMessageOptions = {}
): string {
  const event =
    options.reason === "price_drop"
      ? "希望価格内に値下げ"
      : observation.availability === "preorder"
        ? "予約受付"
        : "再入荷";
  const price =
    observation.priceYen === null
      ? "価格要確認"
      : `${observation.taxIncluded ? "税込" : "表示価格"}${yen(observation.priceYen)}`;
  const over =
    observation.priceYen !== null && !isWithinBudget(observation)
      ? "【希望価格超過】"
      : "";
  const test = options.test ? "【テスト表示】" : "";
  return `${test}${over}X2D Combo ${event}｜${price}`;
}

function availabilityText(observation: X2dKnown): string {
  switch (observation.availability) {
    case "orderable":
      return "注文できます（在庫あり）";
    case "preorder":
      return observation.preorderLabel
        ? `予約受付中（公式ボタン「${observation.preorderLabel}」）`
        : "予約受付中";
    case "sold_out":
      return observation.restockEtaMs
        ? `売り切れ（再入荷予定 ${jstDay(observation.restockEtaMs)}頃）`
        : "売り切れ";
    case "not_on_sale":
      return observation.saleStartMs
        ? `販売開始前（${jstDay(observation.saleStartMs)} 開始予定）`
        : "注文受付前（入荷時に通知のみ）";
  }
}

function priceText(observation: X2dKnown): string {
  if (observation.priceYen === null) {
    return "ページで確認してください";
  }
  const label = observation.taxIncluded ? "税込" : "表示価格 ";
  const over = observation.priceYen - X2D_TARGET.maxPriceYen;
  const budget =
    over > 0
      ? `（希望${yen(X2D_TARGET.maxPriceYen)}を${yen(over)}超過）`
      : `（希望${yen(X2D_TARGET.maxPriceYen)}以内）`;
  return `${label}${yen(observation.priceYen)}${budget}`;
}

function shippingText(observation: X2dKnown): string {
  if (observation.availability === "preorder") {
    return observation.shipEtdMs
      ? `${jstDay(observation.shipEtdMs)}頃 出荷予定（予約）`
      : "予約のため未定（ページで確認）";
  }
  return observation.shippingNote ?? "記載なし（ページで確認）";
}

function row(label: string, value: string, color = COLOR_TEXT): FlexBox {
  return {
    type: "box",
    layout: "baseline",
    contents: [
      { type: "text", text: label, size: "sm", color: COLOR_MUTED, flex: 2 },
      {
        type: "text",
        text: value,
        size: "sm",
        color,
        weight: "bold",
        flex: 5,
        wrap: true,
      },
    ],
  };
}

/**
 * The push sent when the Combo can be ordered.
 *
 * @param observation - What the store showed
 * @param checkedAt - When it was read (epoch ms)
 */
export function x2dRestockMessage(
  observation: X2dKnown,
  checkedAt: number,
  options: RestockMessageOptions = {}
): LineFlexMessage {
  const headline = x2dHeadline(observation, options);
  const overBudget =
    observation.priceYen === null || !isWithinBudget(observation);
  const color = options.test
    ? COLOR_TEST
    : overBudget
      ? COLOR_OVER_BUDGET
      : COLOR_IN_BUDGET;
  const url = observation.link.url;

  const body: FlexComponent[] = [
    row("構成", CONFIG_LABEL),
    row("状態", availabilityText(observation)),
    row("価格", priceText(observation), overBudget ? COLOR_OVER_BUDGET : COLOR_TEXT),
    row("発送予定", shippingText(observation)),
    row("確認時刻", `${formatTimestampJST(checkedAt)} JST`),
    row("SKU", observation.skuCode ?? "記載なし"),
  ];
  for (const warning of observation.warnings) {
    body.push({
      type: "text",
      text: `⚠ ${warning}`,
      size: "xs",
      color: COLOR_OVER_BUDGET,
      wrap: true,
      margin: "md",
    });
  }
  if (!observation.link.deepLink) {
    body.push({
      type: "text",
      text: `開いたら「タイプ」で「${X2D_TARGET.variantName}」を選んでください。`,
      size: "xs",
      color: COLOR_TEXT,
      wrap: true,
      margin: "md",
    });
  }
  body.push({
    type: "text",
    text: url,
    size: "xs",
    color: COLOR_LINK,
    wrap: true,
    margin: "md",
    action: { type: "uri", label: "公式ページ", uri: url },
  });
  if (options.test) {
    body.push({
      type: "text",
      text: "これは表示とリンク先の確認用です。実際の通知は、注文可能になったときにだけ届きます。",
      size: "xs",
      color: COLOR_MUTED,
      wrap: true,
      margin: "md",
    });
  }

  return {
    type: "flex",
    altText: headline,
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        paddingAll: "16px",
        backgroundColor: color,
        contents: [
          {
            type: "text",
            text: "Bambu Lab 公式ストア",
            size: "xs",
            color: "#FFFFFFCC",
          },
          {
            type: "text",
            text: headline,
            size: "lg",
            weight: "bold",
            color: "#FFFFFF",
            wrap: true,
            margin: "xs",
          },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        paddingAll: "16px",
        contents: body,
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        paddingAll: "12px",
        contents: [
          {
            type: "button",
            style: "primary",
            color,
            action: {
              type: "uri",
              label: "購入ページを開く",
              uri: externalBrowserUrl(url),
            },
          },
          {
            type: "button",
            style: "link",
            height: "sm",
            action: { type: "uri", label: "LINE内で開く", uri: url },
          },
        ],
      },
    },
  };
}

/* ------------------------------------------------------------------ *
 * Replies to the X2D commands
 * ------------------------------------------------------------------ */

/** Quick replies for the X2D commands. Plain message actions: no postbacks. */
export function x2dQuickReply(enabled: boolean): LineQuickReply {
  const toggle = enabled
    ? { label: "⏸ X2D停止", text: "X2D 停止" }
    : { label: "▶️ X2D開始", text: "X2D 開始" };
  return {
    items: [
      { type: "action", action: { type: "message", ...toggle } },
      {
        type: "action",
        action: { type: "message", label: "📋 X2D状態", text: "X2D" },
      },
      {
        type: "action",
        action: { type: "message", label: "🔍 X2Dテスト", text: "X2D テスト" },
      },
      {
        type: "action",
        action: { type: "message", label: "♨️ サウナ状態", text: "状態" },
      },
    ],
  };
}

export function x2dTextReply(text: string, enabled: boolean): LineTextMessage {
  return { type: "text", text, quickReply: x2dQuickReply(enabled) };
}

const OUTCOME_LABELS: Record<string, string> = {
  orderable: "注文可（在庫あり）",
  preorder: "予約受付中",
  sold_out: "売り切れ",
  not_on_sale: "注文受付前",
  unknown: "不明（取得または照合に失敗）",
};

/** One line describing an observation, for status and test replies. */
export function describeObservation(observation: X2dObservation): string {
  if (observation.kind === "unknown") {
    return `不明（${observation.reason}: ${observation.detail}）`;
  }
  return `${availabilityText(observation)}／${priceText(observation)}`;
}

/**
 * The reply to `X2D`: whether the watch is on, and what it last saw.
 */
export function x2dStatusMessage(
  config: X2dConfigDoc | null,
  state: X2dStateDoc | null,
  now: number
): LineTextMessage {
  const enabled = config?.enabled ?? false;
  const expired = now >= X2D_TARGET.deadlineMs;
  const lines: string[] = [
    "【X2D Combo 再入荷監視】",
    expired
      ? "監視: 終了（期限を過ぎました）"
      : `監視: ${enabled ? "ON" : "OFF"}`,
    `対象: ${CONFIG_LABEL}`,
    `希望価格: 税込${yen(X2D_TARGET.maxPriceYen)}以下`,
    `期限: ${formatTimestampJST(X2D_TARGET.deadlineMs - 60_000)} JST まで`,
    `間隔: ${clampX2dInterval(config?.intervalMinutes)}分（深夜も監視）`,
  ];

  if (!state?.checkedAt) {
    lines.push("", "まだ一度も確認していません。");
  } else {
    lines.push(
      "",
      `最終確認: ${formatTimestampJST(state.checkedAt)} JST`,
      `結果: ${OUTCOME_LABELS[state.lastOutcome ?? "unknown"] ?? state.lastOutcome}`
    );
    if (state.lastOutcome === "unknown") {
      if (state.lastDetail) {
        lines.push(`理由: ${state.lastDetail}`);
      }
      lines.push(`連続失敗: ${state.failureStreak ?? 0}回`);
      if (state.nextCheckAt) {
        lines.push(`次回確認: ${formatTimestampJST(state.nextCheckAt)} JST 以降`);
      }
    }
    const known = state.lastKnown;
    if (known) {
      if (state.lastOutcome === "unknown") {
        lines.push(
          `最後に読めた状態: ${OUTCOME_LABELS[known.availability] ?? known.availability}（${formatTimestampJST(known.at)}）`
        );
      }
      if (known.priceYen !== null) {
        lines.push(`価格: ${yen(known.priceYen)}`);
      }
      if (known.availability === "sold_out" && known.restockEtaMs) {
        lines.push(`再入荷予定（公式表示）: ${jstDay(known.restockEtaMs)}頃`);
      }
    }
    lines.push(
      state.lastNotifiedAt
        ? `最終通知: ${formatTimestampJST(state.lastNotifiedAt)} JST`
        : "最終通知: なし"
    );
    if (state.pending) {
      lines.push("通知の送信に失敗しており、次回確認時に再送します。");
    }
  }

  if (config?.endedReason === "deadline" || expired) {
    lines.push("", "セール終了時刻を過ぎたため、ストアへの確認は行いません。");
  }
  return x2dTextReply(lines.join("\n"), enabled && !expired);
}

/** The one-off push sent when the store could not be read for a while. */
export function x2dDegradedMessage(
  detail: string,
  since: number
): LineTextMessage {
  return {
    type: "text",
    text:
      "【X2D監視】ストアの状態を確認できない状態が続いています。\n" +
      `${formatTimestampJST(since)} JST 以降、在庫を判定できていません。\n` +
      `理由: ${detail.slice(0, 200)}\n\n` +
      "この間に再入荷しても通知できません。念のため公式ページを直接確認してください。\n" +
      `${X2D_TARGET.productUrl}\n\n` +
      "確認は間隔を空けて続けます。「X2D」で現在の状況を表示します。",
    quickReply: x2dQuickReply(true),
  };
}
