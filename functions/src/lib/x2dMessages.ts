/**
 * LINE messages for the X2D Combo restock watch. Pure builders.
 */

import type {
  FlexBox,
  FlexButton,
  FlexComponent,
  LineFlexMessage,
  LineQuickReply,
  LineTextMessage,
  X2dConfigDoc,
  X2dFilamentSummary,
  X2dStateDoc,
} from "../types/index.js";
import { formatShortJa, formatTimestampJST, toJstDateString } from "./datetime.js";
import { FILAMENT_TARGET } from "./x2dFilament.js";
import { X2D_TARGET, type X2dKnown, type X2dObservation } from "./x2dPage.js";
import {
  MAX_REMINDERS,
  REMINDER_INTERVAL_MS,
  clampX2dInterval,
  isWithinBudget,
  type NotifyReason,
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
  reason?: NotifyReason;
  /** For a reminder: which one this is (1-based). */
  reminderNumber?: number;
  /** Offer the 「確認した」 button that stops the reminders. */
  remind?: boolean;
  /** The last PLA Matte reading, shown as a side note. */
  filament?: X2dFilamentSummary | null;
  /** Marks a card produced by the `X2D テスト` command rather than a restock. */
  test?: boolean;
}

/**
 * How loudly to say it. iOS decides on the device which notifications to
 * surface first, from their text; a bot cannot set that, only word the message
 * so that its urgency is unmistakable. 【緊急】 is reserved for the one case
 * that is: the wanted configuration can be ordered at the wanted price.
 */
function urgencyTag(observation: X2dKnown, options: RestockMessageOptions): string {
  if (options.test) {
    return "【テスト表示】";
  }
  if (observation.priceYen === null) {
    return "【要確認】";
  }
  if (!isWithinBudget(observation)) {
    return "【希望価格超過】";
  }
  return options.reason === "reminder"
    ? `【緊急・再通知${options.reminderNumber ?? 1}/${MAX_REMINDERS}】`
    : "【緊急】";
}

/**
 * The headline, e.g. "【緊急】X2D Combo 再入荷｜税込144,000円".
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
  return `${urgencyTag(observation, options)}X2D Combo ${event}｜${price}`;
}

/**
 * The text of the lock-screen banner. For the case that matters it also says
 * what to do, since the banner may be all that is read at first.
 */
function bannerText(observation: X2dKnown, options: RestockMessageOptions): string {
  const headline = x2dHeadline(observation, options);
  if (options.test || !isOrderable(observation)) {
    return headline;
  }
  return isWithinBudget(observation)
    ? `${headline}｜在庫がなくなる前に今すぐ購入手続きを`
    : `${headline}｜価格を確認してください`;
}

function isOrderable(observation: X2dKnown): boolean {
  return (
    observation.availability === "orderable" ||
    observation.availability === "preorder"
  );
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

/* ------------------------------------------------------------------ *
 * PLA Matte side note
 * ------------------------------------------------------------------ */

const FILAMENT_DEAL = `${FILAMENT_TARGET.quantity}本以上で${FILAMENT_TARGET.minDiscountPercent}%オフ`;

function filamentPrices(summary: X2dFilamentSummary): string {
  return summary.unitPrices
    .map((price) => `${yen(price.unitYen)}（定価${yen(price.listYen)}）`)
    .join("／");
}

/** One line for a table row, e.g. "6本以上で35%オフ 適用中（1本1,560円〜）". */
function filamentShort(summary: X2dFilamentSummary): string {
  if (!summary.dealOn) {
    return summary.qualifyingSkus > 0
      ? `${FILAMENT_DEAL}は一部のみ（注文可${summary.orderableSkus}種のうち${summary.qualifyingSkus}種）`
      : `${FILAMENT_DEAL}は対象外`;
  }
  const cheapest = summary.unitPrices[0];
  return `${FILAMENT_DEAL} 適用中${cheapest ? `（1本${yen(cheapest.unitYen)}〜）` : ""}`;
}

function filamentDetail(summary: X2dFilamentSummary): string {
  const parts = [
    `${formatTimestampJST(summary.at)} 時点`,
    `注文可 ${summary.orderableSkus}/${summary.totalSkus}種`,
  ];
  if (summary.dealOn) {
    parts.push(`${summary.qualifyingColors}色`);
    if (summary.mixable) {
      parts.push("色の組み合わせ可");
    }
  }
  return parts.join("・");
}

function filamentComponents(summary: X2dFilamentSummary): FlexComponent[] {
  return [
    { type: "separator", margin: "md" },
    row(
      FILAMENT_TARGET.name,
      filamentShort(summary),
      summary.dealOn ? COLOR_IN_BUDGET : COLOR_TEXT
    ),
    {
      type: "text",
      text: filamentDetail(summary),
      size: "xs",
      color: COLOR_MUTED,
      wrap: true,
    },
  ];
}

function filamentButton(): FlexButton {
  return {
    type: "button",
    style: "link",
    height: "sm",
    action: {
      type: "uri",
      label: `${FILAMENT_TARGET.name} を開く`,
      uri: externalBrowserUrl(FILAMENT_TARGET.productUrl),
    },
  };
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
  const live = !options.test && isOrderable(observation);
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
  if (live) {
    // The one thing to do next, so nothing has to be worked out half asleep.
    const buy = observation.preorderLabel
      ? `「${observation.preorderLabel}」または「カートに追加」`
      : "「カートに追加」";
    body.push({
      type: "text",
      text: `手順: 下のボタンで開く → ${X2D_TARGET.variantName} ×1 を確認 → ${buy} → 注文手続き（支払いはご自身で）`,
      size: "xs",
      color: COLOR_TEXT,
      wrap: true,
      margin: "md",
    });
  }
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
  if (options.filament) {
    body.push(...filamentComponents(options.filament));
  }
  const offerAck = live && options.remind === true && !overBudget;
  if (offerAck) {
    body.push({
      type: "text",
      text: `「確認した」を押すまで、約${REMINDER_INTERVAL_MS / 60_000}分おきに最大${MAX_REMINDERS}回 再通知します。`,
      size: "xs",
      color: COLOR_MUTED,
      wrap: true,
      margin: "md",
    });
  }

  const footer: FlexComponent[] = [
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
  ];
  if (options.filament?.dealOn) {
    footer.push(filamentButton());
  }
  if (offerAck) {
    footer.push({
      type: "button",
      style: "secondary",
      height: "sm",
      action: { type: "message", label: "✅ 確認した", text: "X2D 了解" },
    });
  }

  return {
    type: "flex",
    altText: bannerText(observation, options),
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
        contents: footer,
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
      {
        type: "action",
        action: { type: "message", label: "🖨 X2D操作", text: "X2D" },
      },
      {
        type: "action",
        action: { type: "message", label: "🔍 今すぐ確認", text: "X2D テスト" },
      },
      { type: "action", action: { type: "message", ...toggle } },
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

function commandButton(
  label: string,
  text: string,
  style: FlexButton["style"] = "secondary"
): FlexButton {
  return {
    type: "button",
    style,
    height: "sm",
    flex: 1,
    action: { type: "message", label, text },
  };
}

function buttonRow(buttons: FlexComponent[]): FlexBox {
  return { type: "box", layout: "horizontal", spacing: "sm", contents: buttons };
}

/** Intervals offered as buttons; any other value can still be typed. */
const INTERVAL_CHOICES = [1, 2, 5] as const;

/**
 * The reply to `X2D`: the state of the watch and every control, on one card,
 * so nothing has to be typed.
 */
export function x2dStatusMessage(
  config: X2dConfigDoc | null,
  state: X2dStateDoc | null,
  now: number
): LineFlexMessage {
  const expired = now >= X2D_TARGET.deadlineMs;
  const enabled = (config?.enabled ?? false) && !expired;
  const interval = clampX2dInterval(config?.intervalMinutes);
  const remind = config?.remind === true;
  const outcome = state?.lastOutcome ?? "unknown";
  const outcomeLabel = OUTCOME_LABELS[outcome] ?? outcome;
  const buyable = outcome === "orderable" || outcome === "preorder";
  const title = expired
    ? "X2D Combo 監視｜終了"
    : `X2D Combo 監視｜${enabled ? "ON" : "OFF"}`;

  const body: FlexComponent[] = [
    row("対象", CONFIG_LABEL),
    row("希望価格", `税込${yen(X2D_TARGET.maxPriceYen)}以下`),
    row("期限", `${formatTimestampJST(X2D_TARGET.deadlineMs - 60_000)} JST まで`),
    row("間隔", `${interval}分（深夜も監視）`),
    row(
      "再通知",
      remind
        ? `ON（${REMINDER_INTERVAL_MS / 60_000}分おき・最大${MAX_REMINDERS}回）`
        : "OFF（入荷1回につき1通）"
    ),
    { type: "separator", margin: "md" },
  ];

  if (!state?.checkedAt) {
    body.push({
      type: "text",
      text: "まだ一度も確認していません。",
      size: "sm",
      color: COLOR_MUTED,
      wrap: true,
    });
  } else {
    body.push(
      row("最終確認", `${formatTimestampJST(state.checkedAt)} JST`),
      row(
        "結果",
        outcomeLabel,
        buyable
          ? COLOR_IN_BUDGET
          : outcome === "unknown"
            ? COLOR_OVER_BUDGET
            : COLOR_TEXT
      )
    );
    if (outcome === "unknown") {
      if (state.lastDetail) {
        body.push(row("理由", state.lastDetail));
      }
      body.push(row("連続失敗", `${state.failureStreak ?? 0}回`));
      if (state.nextCheckAt) {
        body.push(
          row("次回確認", `${formatTimestampJST(state.nextCheckAt)} JST 以降`)
        );
      }
    }
    const known = state.lastKnown;
    if (known) {
      if (outcome === "unknown") {
        body.push(
          row(
            "前回の判定",
            `${OUTCOME_LABELS[known.availability] ?? known.availability}（${formatTimestampJST(known.at)}）`
          )
        );
      }
      if (known.priceYen !== null) {
        body.push(row("価格", yen(known.priceYen)));
      }
      if (known.availability === "sold_out" && known.restockEtaMs) {
        body.push(row("再入荷予定", `${jstDay(known.restockEtaMs)}頃（公式表示）`));
      }
    }
    body.push(
      row(
        "最終通知",
        state.lastNotifiedAt
          ? `${formatTimestampJST(state.lastNotifiedAt)} JST`
          : "なし"
      )
    );
    if (state.pending) {
      body.push({
        type: "text",
        text: "⚠ 通知の送信に失敗しており、次回確認時に再送します。",
        size: "xs",
        color: COLOR_OVER_BUDGET,
        wrap: true,
      });
    }
  }
  if (state?.filament?.summary) {
    body.push(...filamentComponents(state.filament.summary));
  }
  if (expired || config?.endedReason === "deadline") {
    body.push({
      type: "text",
      text: "セール終了時刻を過ぎたため、ストアへの確認は行いません。",
      size: "xs",
      color: COLOR_MUTED,
      wrap: true,
      margin: "md",
    });
  }

  const footer: FlexComponent[] = [];
  if (!expired) {
    footer.push(
      buttonRow([
        enabled
          ? commandButton("⏸ 監視を停止", "X2D 停止")
          : commandButton("▶️ 監視を開始", "X2D 開始", "primary"),
        commandButton("🔍 今すぐ確認", "X2D テスト"),
      ]),
      buttonRow(
        INTERVAL_CHOICES.map((minutes) =>
          commandButton(
            `${minutes}分`,
            `X2D ${minutes}分`,
            minutes === interval ? "primary" : "secondary"
          )
        )
      ),
      buttonRow([
        remind
          ? commandButton("🔕 再通知をOFF", "X2D 再通知 OFF")
          : commandButton("🔔 再通知をON", "X2D 再通知 ON"),
      ])
    );
  }
  footer.push({
    type: "button",
    style: "link",
    height: "sm",
    action: {
      type: "uri",
      label: "公式ページを開く",
      uri: externalBrowserUrl(X2D_TARGET.productUrl),
    },
  });
  if (state?.filament?.summary?.dealOn) {
    footer.push(filamentButton());
  }

  return {
    type: "flex",
    altText: `${title}${state?.checkedAt ? `｜${outcomeLabel}` : ""}`,
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        paddingAll: "16px",
        backgroundColor: enabled ? COLOR_IN_BUDGET : COLOR_TEST,
        contents: [
          {
            type: "text",
            text: "Bambu Lab 公式ストア",
            size: "xs",
            color: "#FFFFFFCC",
          },
          {
            type: "text",
            text: title,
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
        contents: footer,
      },
    },
    quickReply: x2dQuickReply(enabled),
  };
}

/** The one-off push sent when the store could not be read for a while. */
export function x2dDegradedMessage(
  detail: string,
  since: number
): LineTextMessage {
  return {
    type: "text",
    text:
      "【X2D監視・要確認】ストアの状態を確認できない状態が続いています。\n" +
      `${formatTimestampJST(since)} JST 以降、在庫を判定できていません。\n` +
      `理由: ${detail.slice(0, 200)}\n\n` +
      "この間に再入荷しても通知できません。念のため公式ページを直接確認してください。\n" +
      `${X2D_TARGET.productUrl}\n\n` +
      "確認は間隔を空けて続けます。「X2D」で現在の状況を表示します。",
    quickReply: x2dQuickReply(true),
  };
}

/**
 * Heads-up when the store moves its announced restock date. Not a restock:
 * says so, so it is not mistaken for one.
 */
export function x2dEtaChangeMessage(
  from: number | null,
  to: number | null,
  checkedAt: number
): LineTextMessage {
  const show = (eta: number | null) => (eta ? `${jstDay(eta)}頃` : "表示なし");
  return {
    type: "text",
    text:
      "【X2D監視】公式の再入荷予定が変わりました。\n" +
      `${show(from)} → ${show(to)}\n` +
      `確認: ${formatTimestampJST(checkedAt)} JST\n\n` +
      "まだ注文はできません。注文できるようになったら【緊急】でお知らせします。",
    quickReply: x2dQuickReply(true),
  };
}

/** Sent when the PLA Matte bulk discount switches on or off. */
export function x2dFilamentChangeMessage(
  summary: X2dFilamentSummary
): LineTextMessage {
  const lines = summary.dealOn
    ? [
        `【${FILAMENT_TARGET.name}】${FILAMENT_DEAL}が適用されています。`,
        `1本あたり ${filamentPrices(summary)}`,
        filamentDetail(summary),
        FILAMENT_TARGET.productUrl,
      ]
    : [
        `【${FILAMENT_TARGET.name}】${filamentShort(summary)}になりました。`,
        filamentDetail(summary),
        FILAMENT_TARGET.productUrl,
      ];
  return {
    type: "text",
    text: lines.join("\n"),
    quickReply: x2dQuickReply(true),
  };
}
