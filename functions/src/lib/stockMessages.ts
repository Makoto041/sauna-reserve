/**
 * LINE messages for the stock watch. Pure builders.
 */

import type {
  FlexBox,
  FlexBubble,
  FlexButton,
  FlexComponent,
  LineFlexMessage,
  LineMessage,
  LineQuickReply,
  LineTextMessage,
  StockItemDoc,
  StockStateDoc,
} from "../types/index.js";
import { formatShortJa, formatTimestampJST, toJstDateString } from "./datetime.js";
import type {
  BulkKnown,
  ListedVariant,
  ProductListing,
  StockKnown,
  StockObservation,
  VariantAvailability,
  VariantKnown,
} from "./stockPage.js";
import {
  MAX_REMINDERS,
  MAX_STOCK_ITEMS,
  REMINDER_INTERVAL_MS,
  clampStockInterval,
  isMet,
  isWithinBudget,
  type NotifyReason,
} from "./stockWatch.js";

const COLOR_GOOD = "#2F9E44";
const COLOR_WARN = "#D9480F";
const COLOR_NEUTRAL = "#868E96";
const COLOR_MUTED = "#868E96";
const COLOR_TEXT = "#212529";
const COLOR_LINK = "#1971C2";

/** The prefix every stock-watch command starts with. */
export const STOCK_COMMAND = "入荷";

/** How many configurations one listing card offers. */
export const MAX_LISTED_VARIANTS = 10;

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
 * main button asks for the external browser. Stores ignore the parameter.
 */
export function externalBrowserUrl(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}openExternalBrowser=1`;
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

function note(text: string, color = COLOR_MUTED): FlexComponent {
  return { type: "text", text, size: "xs", color, wrap: true, margin: "md" };
}

function header(subtitle: string, title: string, color: string): FlexBox {
  return {
    type: "box",
    layout: "vertical",
    paddingAll: "16px",
    backgroundColor: color,
    contents: [
      { type: "text", text: subtitle, size: "xs", color: "#FFFFFFCC" },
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
  };
}

function bubble(
  head: FlexBox,
  body: FlexComponent[],
  footer: FlexComponent[]
): FlexBubble {
  return {
    type: "bubble",
    header: head,
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      paddingAll: "16px",
      contents: body,
    },
    ...(footer.length > 0
      ? {
          footer: {
            type: "box",
            layout: "vertical",
            spacing: "sm",
            paddingAll: "12px",
            contents: footer,
          },
        }
      : {}),
  };
}

/** "6点以上で35%オフ" */
function bulkCondition(quantity: number, percent: number): string {
  return `${quantity}点以上で${percent}%オフ`;
}

/** What the item waits for, in a few words. */
function targetText(item: StockItemDoc): string {
  return item.target.type === "variant"
    ? item.target.name
    : bulkCondition(item.target.quantity, item.target.minDiscountPercent);
}

/* ------------------------------------------------------------------ *
 * Notification
 * ------------------------------------------------------------------ */

export interface NotificationOptions {
  reason?: NotifyReason;
  /** For a reminder: which one this is (1-based). */
  reminderNumber?: number;
  /** Marks a card produced by 「今すぐ確認」 rather than by the watch. */
  test?: boolean;
}

/**
 * How loudly to say it. iOS decides on the device which notifications to
 * surface first, from their text; a bot cannot set that, only word the message
 * so that its urgency is unmistakable. 【緊急】 is reserved for the one case
 * that is: the wanted configuration can be ordered at an acceptable price.
 */
function urgencyTag(
  item: StockItemDoc,
  observation: StockKnown,
  options: NotificationOptions
): string {
  if (options.test) {
    return "【テスト表示】";
  }
  const reminder =
    options.reason === "reminder"
      ? `・再通知${options.reminderNumber ?? 1}/${MAX_REMINDERS}`
      : "";
  if (observation.target === "bulk") {
    return `【割引開始${reminder}】`;
  }
  if (observation.priceYen === null) {
    return "【要確認】";
  }
  if (!isWithinBudget(observation, item.maxPriceYen)) {
    return "【希望価格超過】";
  }
  return `【緊急${reminder}】`;
}

/**
 * The headline, e.g. "【緊急】X2D AMS Combo 再入荷｜税込144,000円".
 *
 * A price over the limit still announces the restock, flagged as
 * 「希望価格超過」; an unreadable price is flagged rather than guessed.
 */
export function stockHeadline(
  item: StockItemDoc,
  observation: StockKnown,
  options: NotificationOptions = {}
): string {
  const tag = urgencyTag(item, observation, options);
  if (observation.target === "bulk") {
    return `${tag}${item.label}｜${bulkCondition(observation.quantity, observation.minDiscountPercent)}`;
  }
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
  return `${tag}${item.label} ${event}｜${price}`;
}

/**
 * The text of the lock-screen banner. For the case that matters it also says
 * what to do, since the banner may be all that is read at first.
 */
function bannerText(
  item: StockItemDoc,
  observation: StockKnown,
  options: NotificationOptions
): string {
  const headline = stockHeadline(item, observation, options);
  if (options.test || !isMet(observation)) {
    return headline;
  }
  if (observation.target === "bulk") {
    const cheapest = observation.unitPrices[0];
    return cheapest ? `${headline}｜1点${yen(cheapest.unitYen)}〜` : headline;
  }
  return isWithinBudget(observation, item.maxPriceYen)
    ? `${headline}｜在庫がなくなる前に今すぐ購入手続きを`
    : `${headline}｜価格を確認してください`;
}

const AVAILABILITY_LABELS: Record<VariantAvailability, string> = {
  orderable: "注文可（在庫あり）",
  preorder: "予約受付中",
  sold_out: "売り切れ",
  not_on_sale: "注文受付前",
};

const OUTCOME_LABELS: Record<string, string> = {
  ...AVAILABILITY_LABELS,
  deal_on: "割引 適用中",
  deal_off: "割引 対象外",
  unknown: "不明（取得または照合に失敗）",
};

function availabilityText(observation: VariantKnown): string {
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

function priceText(observation: VariantKnown, maxPriceYen?: number): string {
  if (observation.priceYen === null) {
    return "ページで確認してください";
  }
  const label = observation.taxIncluded ? "税込" : "表示価格 ";
  const price = `${label}${yen(observation.priceYen)}`;
  if (maxPriceYen === undefined) {
    return price;
  }
  const over = observation.priceYen - maxPriceYen;
  return over > 0
    ? `${price}（希望${yen(maxPriceYen)}を${yen(over)}超過）`
    : `${price}（希望${yen(maxPriceYen)}以内）`;
}

function shippingText(observation: VariantKnown): string {
  if (observation.availability === "preorder") {
    return observation.shipEtdMs
      ? `${jstDay(observation.shipEtdMs)}頃 出荷予定（予約）`
      : "予約のため未定（ページで確認）";
  }
  return observation.shippingNote ?? "記載なし（ページで確認）";
}

function bulkStatusText(observation: {
  dealOn: boolean;
  orderableSkus: number;
  qualifyingSkus: number;
  totalSkus: number;
}): string {
  if (observation.dealOn) {
    return `適用中（注文可 ${observation.orderableSkus}/${observation.totalSkus}種のすべて）`;
  }
  if (observation.orderableSkus === 0) {
    return "対象外（注文できる品がありません）";
  }
  return observation.qualifyingSkus > 0
    ? `一部のみ（注文可${observation.orderableSkus}種のうち${observation.qualifyingSkus}種）`
    : "対象外";
}

function unitPriceText(prices: Array<{ unitYen: number; listYen: number }>): string {
  return prices.length > 0
    ? prices
        .map((price) => `${yen(price.unitYen)}（定価${yen(price.listYen)}）`)
        .join("／")
    : "—";
}

function variantBody(
  item: StockItemDoc,
  observation: VariantKnown,
  checkedAt: number,
  live: boolean
): FlexComponent[] {
  const overBudget =
    observation.priceYen === null ||
    !isWithinBudget(observation, item.maxPriceYen);
  const url = observation.link.url;
  const body: FlexComponent[] = [
    row("商品", item.productName),
    row("構成", observation.variantName),
    row("状態", availabilityText(observation)),
    row(
      "価格",
      priceText(observation, item.maxPriceYen),
      overBudget ? COLOR_WARN : COLOR_TEXT
    ),
    row("発送予定", shippingText(observation)),
    row("確認時刻", `${formatTimestampJST(checkedAt)} JST`),
    row("SKU", observation.skuCode ?? "記載なし"),
  ];
  for (const warning of observation.warnings) {
    body.push(note(`⚠ ${warning}`, COLOR_WARN));
  }
  if (!observation.link.deepLink) {
    body.push(
      note(`開いたら「${observation.variantName}」を選んでください。`, COLOR_TEXT)
    );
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
    body.push(
      note(
        `手順: 下のボタンで開く → ${observation.variantName} を確認 → ${buy} → 注文手続き（支払いはご自身で）`,
        COLOR_TEXT
      )
    );
  }
  return body;
}

function bulkBody(
  item: StockItemDoc,
  observation: BulkKnown,
  checkedAt: number
): FlexComponent[] {
  const body: FlexComponent[] = [
    row("商品", item.productName),
    row(
      "条件",
      bulkCondition(observation.quantity, observation.minDiscountPercent)
    ),
    row(
      "状態",
      bulkStatusText(observation),
      observation.dealOn ? COLOR_GOOD : COLOR_TEXT
    ),
    row("1点あたり", unitPriceText(observation.unitPrices)),
    row("組み合わせ", observation.mixable ? "種類を混ぜて数えられます" : "ページで確認"),
    row("確認時刻", `${formatTimestampJST(checkedAt)} JST`),
  ];
  for (const warning of observation.warnings) {
    body.push(note(`⚠ ${warning}`, COLOR_WARN));
  }
  return body;
}

/**
 * The push sent when what an item waits for has come true (and the card shown
 * by 「今すぐ確認」, whatever the state).
 *
 * @param checkedAt - When the store was read (epoch ms)
 */
export function stockNotification(
  item: StockItemDoc,
  observation: StockKnown,
  checkedAt: number,
  options: NotificationOptions = {}
): LineFlexMessage {
  const live = !options.test && isMet(observation);
  const withinBudget =
    observation.target === "bulk" ||
    (observation.priceYen !== null &&
      isWithinBudget(observation, item.maxPriceYen));
  const color = options.test
    ? COLOR_NEUTRAL
    : withinBudget
      ? COLOR_GOOD
      : COLOR_WARN;
  const url = observation.link.url;

  const body =
    observation.target === "variant"
      ? variantBody(item, observation, checkedAt, live)
      : bulkBody(item, observation, checkedAt);
  if (options.test) {
    body.push(
      note(
        "これは表示とリンク先の確認用です。実際の通知は、条件を満たしたときにだけ届きます。"
      )
    );
  }
  const offerAck = live && item.remind === true && withinBudget;
  if (offerAck) {
    body.push(
      note(
        `「確認した」を押すまで、約${REMINDER_INTERVAL_MS / 60_000}分おきに最大${MAX_REMINDERS}回 再通知します。`
      )
    );
  }

  const footer: FlexComponent[] = [
    {
      type: "button",
      style: "primary",
      color,
      action: {
        type: "uri",
        label: observation.target === "variant" ? "購入ページを開く" : "商品ページを開く",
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
  if (offerAck) {
    footer.push({
      type: "button",
      style: "secondary",
      height: "sm",
      action: {
        type: "message",
        label: "✅ 確認した",
        text: `${STOCK_COMMAND} ${item.id} 了解`,
      },
    });
  }

  return {
    type: "flex",
    altText: bannerText(item, observation, options),
    contents: bubble(
      header(
        item.productName,
        stockHeadline(item, observation, options),
        color
      ),
      body,
      footer
    ),
  };
}

/* ------------------------------------------------------------------ *
 * Replies to the commands
 * ------------------------------------------------------------------ */

/** Quick replies for the stock watch. Plain message actions: no postbacks. */
export function stockQuickReply(): LineQuickReply {
  const item = (label: string, text: string) =>
    ({ type: "action", action: { type: "message", label, text } }) as const;
  return {
    items: [
      item("📦 入荷監視", STOCK_COMMAND),
      item("❓ 入荷の使い方", `${STOCK_COMMAND} 使い方`),
      item("♨️ サウナ状態", "状態"),
    ],
  };
}

export function stockTextReply(text: string): LineTextMessage {
  return { type: "text", text, quickReply: stockQuickReply() };
}

/** One line describing an observation, for test replies. */
export function describeObservation(
  observation: StockObservation,
  maxPriceYen?: number
): string {
  if (observation.kind === "unknown") {
    return `不明（${observation.reason}: ${observation.detail}）`;
  }
  return observation.target === "variant"
    ? `${availabilityText(observation)}／${priceText(observation, maxPriceYen)}`
    : `${bulkCondition(observation.quantity, observation.minDiscountPercent)}: ${bulkStatusText(observation)}`;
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

/** End of the last monitored day, as the user thinks of it. */
function deadlineText(deadlineMs: number): string {
  return `${formatTimestampJST(deadlineMs - 60_000)} JST まで`;
}

/**
 * One item on one card: what it waits for, what was last seen, and every
 * control, so nothing has to be typed.
 */
export function stockItemBubble(
  item: StockItemDoc,
  state: StockStateDoc | null,
  now: number
): FlexBubble {
  const expired = item.deadlineMs !== undefined && now >= item.deadlineMs;
  const enabled = item.enabled && !expired;
  const interval = clampStockInterval(item.intervalMinutes);
  const remind = item.remind === true;
  const outcome = state?.lastOutcome ?? "unknown";
  const met = outcome === "orderable" || outcome === "preorder" || outcome === "deal_on";
  const command = (rest: string) => `${STOCK_COMMAND} ${item.id} ${rest}`;

  const body: FlexComponent[] = [row("商品", item.productName)];
  if (item.target.type === "variant") {
    body.push(
      row("待つもの", `「${item.target.name}」の入荷`),
      row(
        "上限価格",
        item.maxPriceYen !== undefined
          ? `${yen(item.maxPriceYen)}以下`
          : "なし（価格を問わず通知）"
      )
    );
  } else {
    body.push(row("待つもの", `${targetText(item)}（注文できる全品）`));
  }
  body.push(
    row("期限", item.deadlineMs !== undefined ? deadlineText(item.deadlineMs) : "なし"),
    row("間隔", `${interval}分（深夜も監視）`),
    row(
      "再通知",
      remind
        ? `ON（${REMINDER_INTERVAL_MS / 60_000}分おき・最大${MAX_REMINDERS}回）`
        : "OFF（1回につき1通）"
    ),
    { type: "separator", margin: "md" }
  );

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
        OUTCOME_LABELS[outcome] ?? outcome,
        met ? COLOR_GOOD : outcome === "unknown" ? COLOR_WARN : COLOR_TEXT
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
            `${OUTCOME_LABELS[known.status] ?? known.status}（${formatTimestampJST(known.at)}）`
          )
        );
      }
      if (known.priceYen !== null) {
        body.push(row("価格", yen(known.priceYen)));
      }
      if (known.status === "sold_out" && known.restockEtaMs) {
        body.push(row("再入荷予定", `${jstDay(known.restockEtaMs)}頃（公式表示）`));
      }
      if (known.bulk) {
        body.push(
          row("対象", bulkStatusText({ ...known.bulk, dealOn: known.status === "deal_on" })),
          row("1点あたり", unitPriceText(known.bulk.unitPrices))
        );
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
      body.push(note("⚠ 通知の送信に失敗しており、次回確認時に再送します。", COLOR_WARN));
    }
  }
  if (expired) {
    body.push(note("期限を過ぎたため、ストアへの確認は行いません。"));
  }

  const footer: FlexComponent[] = [];
  if (!expired) {
    footer.push(
      buttonRow([
        enabled
          ? commandButton("⏸ 停止", command("停止"))
          : commandButton("▶️ 開始", command("開始"), "primary"),
        commandButton("🔍 今すぐ確認", command("テスト")),
      ]),
      buttonRow(
        INTERVAL_CHOICES.map((minutes) =>
          commandButton(
            `${minutes}分`,
            command(`${minutes}分`),
            minutes === interval ? "primary" : "secondary"
          )
        )
      ),
      buttonRow([
        remind
          ? commandButton("🔕 再通知OFF", command("再通知 OFF"))
          : commandButton("🔔 再通知ON", command("再通知 ON")),
        commandButton("🗑 削除", command("削除")),
      ])
    );
    // The most likely limit is the price it is known to sell at.
    const price = state?.lastKnown?.priceYen;
    if (
      item.target.type === "variant" &&
      item.maxPriceYen === undefined &&
      typeof price === "number"
    ) {
      footer.push(
        buttonRow([commandButton(`上限を${yen(price)}に`, command(`上限 ${price}`))])
      );
    }
  } else {
    footer.push(buttonRow([commandButton("🗑 削除", command("削除"))]));
  }
  footer.push({
    type: "button",
    style: "link",
    height: "sm",
    action: {
      type: "uri",
      label: "商品ページを開く",
      uri: externalBrowserUrl(item.url),
    },
  });

  return bubble(
    header(
      `入荷監視 #${item.id}｜${expired ? "終了" : enabled ? "ON" : "OFF"}`,
      item.target.type === "variant"
        ? item.label
        : `${item.label}｜${targetText(item)}`,
      enabled ? COLOR_GOOD : COLOR_NEUTRAL
    ),
    body,
    footer
  );
}

/** The card of one item, as a message. */
export function stockItemMessage(
  item: StockItemDoc,
  state: StockStateDoc | null,
  now: number
): LineFlexMessage {
  const expired = item.deadlineMs !== undefined && now >= item.deadlineMs;
  const outcome = state?.checkedAt
    ? `｜${OUTCOME_LABELS[state.lastOutcome ?? "unknown"] ?? state.lastOutcome}`
    : "";
  return {
    type: "flex",
    altText: `入荷監視 #${item.id} ${item.label}｜${expired ? "終了" : item.enabled ? "ON" : "OFF"}${outcome}`,
    contents: stockItemBubble(item, state, now),
    quickReply: stockQuickReply(),
  };
}

/** How to register something, in a few lines. */
export function stockHowToText(sites: Array<{ label: string; example: string }>): string {
  return [
    "【入荷監視の使い方】",
    "1. 商品ページのURLを「入荷」に続けて送る",
    `   例: ${STOCK_COMMAND} ${sites[0]?.example ?? "https://…"}`,
    "2. 表示された構成の「監視する」を押す",
    "3. 注文できるようになったら【緊急】で通知",
    "",
    `対応ストア: ${sites.map((site) => site.label).join("、")}`,
    `登録は${MAX_STOCK_ITEMS}件まで。「${STOCK_COMMAND}」で一覧と操作カードを表示します。`,
    "",
    "文字で操作する場合（1 は一覧の番号）:",
    `「${STOCK_COMMAND} 1 停止」「${STOCK_COMMAND} 1 開始」「${STOCK_COMMAND} 1 削除」`,
    `「${STOCK_COMMAND} 1 上限 144000」「${STOCK_COMMAND} 1 上限 なし」`,
    `「${STOCK_COMMAND} 1 期限 12/10」「${STOCK_COMMAND} 1 期限 なし」`,
    `「${STOCK_COMMAND} 1 2分」「${STOCK_COMMAND} 1 再通知 ON」「${STOCK_COMMAND} 1 テスト」`,
  ].join("\n");
}

/**
 * The reply to 「入荷」: every item as a card, side by side.
 */
export function stockListMessage(
  entries: Array<{ item: StockItemDoc; state: StockStateDoc | null }>,
  now: number,
  sites: Array<{ label: string; example: string }>
): LineMessage {
  if (entries.length === 0) {
    return stockTextReply(
      `まだ何も登録されていません。\n\n${stockHowToText(sites)}`
    );
  }
  const running = entries.filter(
    ({ item }) =>
      item.enabled && !(item.deadlineMs !== undefined && now >= item.deadlineMs)
  ).length;
  return {
    type: "flex",
    altText: `入荷監視｜${entries.length}件（監視中 ${running}件）`,
    contents: {
      type: "carousel",
      contents: entries
        .slice(0, 12)
        .map(({ item, state }) => stockItemBubble(item, state, now)),
    },
    quickReply: stockQuickReply(),
  };
}

function listedVariantRow(listing: ProductListing, variant: ListedVariant): FlexBox {
  return {
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    alignItems: "center",
    contents: [
      {
        type: "box",
        layout: "vertical",
        flex: 5,
        contents: [
          {
            type: "text",
            text: variant.name,
            size: "sm",
            weight: "bold",
            color: COLOR_TEXT,
            wrap: true,
          },
          {
            type: "text",
            text: `${yen(variant.priceYen)}・${AVAILABILITY_LABELS[variant.availability]}`,
            size: "xs",
            color:
              variant.availability === "orderable" ||
              variant.availability === "preorder"
                ? COLOR_GOOD
                : COLOR_MUTED,
            wrap: true,
          },
        ],
      },
      {
        type: "button",
        style: "secondary",
        height: "sm",
        flex: 3,
        action: {
          type: "message",
          label: "監視する",
          text: `${STOCK_COMMAND} 追加 ${listing.url} ${variant.skuId}`,
        },
      },
    ],
  };
}

/**
 * The reply to a product URL: its configurations and quantity discounts, each
 * with a button that registers it.
 *
 * @param filter - The keyword the user narrowed the list with, if any
 */
export function stockListingMessage(
  listing: ProductListing,
  filter = ""
): LineFlexMessage {
  const wanted = filter.normalize("NFKC").toLowerCase();
  const matching = wanted
    ? listing.variants.filter((variant) =>
        variant.name.normalize("NFKC").toLowerCase().includes(wanted)
      )
    : listing.variants;
  const shown = matching.slice(0, MAX_LISTED_VARIANTS);

  const body: FlexComponent[] = [];
  if (shown.length === 0) {
    body.push(note(`「${filter}」を含む構成はありません。`, COLOR_TEXT));
  }
  shown.forEach((variant, index) => {
    if (index > 0) {
      body.push({ type: "separator" });
    }
    body.push(listedVariantRow(listing, variant));
  });
  if (matching.length > shown.length) {
    body.push(
      note(
        `ほか${matching.length - shown.length}件。色や種類の名前を付けて送ると絞り込めます。\n例: ${STOCK_COMMAND} ${listing.url} ブラック`,
        COLOR_TEXT
      )
    );
  }
  if (listing.bulkTiers.length > 0) {
    body.push(
      { type: "separator", margin: "md" },
      note("まとめ買い割引（注文できる全品に適用されたら通知）", COLOR_TEXT)
    );
    for (const tier of listing.bulkTiers.slice(0, 6)) {
      body.push({
        type: "button",
        style: "secondary",
        height: "sm",
        action: {
          type: "message",
          label: `${tier.quantity}点〜${tier.percent}%オフを監視`,
          text: `${STOCK_COMMAND} 追加 ${listing.url} まとめ買い ${tier.quantity} ${tier.percent}`,
        },
      });
    }
  }
  body.push(
    note("いま注文できる構成を登録すると、最初の確認で1回通知します。")
  );

  return {
    type: "flex",
    altText: `${listing.title}｜監視する構成を選んでください（${matching.length}件）`,
    contents: bubble(
      header("監視する構成を選んでください", listing.title, COLOR_LINK),
      body,
      [
        {
          type: "button",
          style: "link",
          height: "sm",
          action: {
            type: "uri",
            label: "商品ページを開く",
            uri: externalBrowserUrl(listing.url),
          },
        },
      ]
    ),
    quickReply: stockQuickReply(),
  };
}

/** The one-off push sent when a store could not be read for a while. */
export function stockDegradedMessage(
  item: StockItemDoc,
  detail: string,
  since: number
): LineTextMessage {
  return {
    type: "text",
    text:
      `【入荷監視・要確認】#${item.id}「${item.label}」の状態を確認できない状態が続いています。\n` +
      `${formatTimestampJST(since)} JST 以降、判定できていません。\n` +
      `理由: ${detail.slice(0, 200)}\n\n` +
      "この間に入荷しても通知できません。念のため商品ページを直接確認してください。\n" +
      `${item.url}\n\n` +
      `確認は間隔を空けて続けます。「${STOCK_COMMAND}」で現在の状況を表示します。`,
    quickReply: stockQuickReply(),
  };
}

/**
 * Heads-up when the store moves its announced restock date. Not a restock:
 * says so, so it is not mistaken for one.
 */
export function stockEtaChangeMessage(
  item: StockItemDoc,
  from: number | null,
  to: number | null,
  checkedAt: number
): LineTextMessage {
  const show = (eta: number | null) => (eta ? `${jstDay(eta)}頃` : "表示なし");
  return {
    type: "text",
    text:
      `【入荷監視】#${item.id}「${item.label}」の再入荷予定が変わりました。\n` +
      `${show(from)} → ${show(to)}\n` +
      `確認: ${formatTimestampJST(checkedAt)} JST\n\n` +
      "まだ注文はできません。注文できるようになったら【緊急】でお知らせします。",
    quickReply: stockQuickReply(),
  };
}
