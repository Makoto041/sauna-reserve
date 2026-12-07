/**
 * What the stock-watch commands do.
 *
 * Kept apart from the webhook handler, with all I/O injected, so the whole
 * flow — send a product link, pick a configuration, change its settings — can
 * be tested without Firestore, LINE or a store.
 */

import type {
  LineMessage,
  StockItemDoc,
  StockMetaDoc,
  StockStateDoc,
  StockTarget,
} from "../types/index.js";
import type { Command } from "./commands.js";
import { addDays, jstMidnightUnix } from "./datetime.js";
import {
  STOCK_COMMAND,
  describeObservation,
  stockHowToText,
  stockItemMessage,
  stockListMessage,
  stockListingMessage,
  stockNotification,
  stockQuickReply,
  stockTextReply,
} from "./stockMessages.js";
import type {
  ProductListing,
  SiteAdapter,
  StockObservation,
  StockUnknown,
} from "./stockPage.js";
import { SITE_ADAPTERS, resolveProductUrl } from "./stockSites.js";
import {
  MANUAL_FETCH_COOLDOWN_MS,
  MAX_STOCK_ITEMS,
  acknowledgeReminder,
  claimManualFetch,
} from "./stockWatch.js";

export type StockCommand = Extract<Command, { kind: `stock${string}` }>;

export function isStockCommand(command: Command): command is StockCommand {
  return command.kind.startsWith("stock");
}

/** A listing shown a moment ago is reused instead of requesting the page again. */
export const LISTING_CACHE_MS = 10 * 60_000;

/** Longest headline name; longer ones are cut. */
const MAX_LABEL_CHARS = 60;

export type NewStockItem = Omit<StockItemDoc, "id" | "createdAt" | "updatedAt">;

export type AddStockItemResult =
  | { status: "added"; item: StockItemDoc }
  /** The same thing is already being watched. */
  | { status: "exists"; item: StockItemDoc }
  | { status: "full" };

function sameTarget(a: StockTarget, b: StockTarget): boolean {
  if (a.type === "variant") {
    return b.type === "variant" && a.skuId === b.skuId;
  }
  return (
    b.type === "bulk" &&
    a.quantity === b.quantity &&
    a.minDiscountPercent === b.minDiscountPercent
  );
}

/**
 * Decides what registering `draft` does, given everything registered so far.
 * Pure, so the rules can be tested; the store runs it inside a transaction.
 *
 * Items are numbered from 1 and a freed number is reused, so the numbers the
 * user types stay small.
 */
export function planStockItem(
  items: StockItemDoc[],
  draft: NewStockItem,
  now: number
): AddStockItemResult {
  const existing = items.find(
    (item) =>
      item.site === draft.site &&
      item.url === draft.url &&
      sameTarget(item.target, draft.target)
  );
  if (existing) {
    return { status: "exists", item: existing };
  }
  if (items.length >= MAX_STOCK_ITEMS) {
    return { status: "full" };
  }
  const taken = new Set(items.map((item) => item.id));
  let number = 1;
  while (taken.has(String(number))) {
    number++;
  }
  return {
    status: "added",
    item: { ...draft, id: String(number), createdAt: now, updatedAt: now },
  };
}

/** Settings the user can change on an item. `null` removes the setting. */
export interface StockItemPatch {
  maxPriceYen?: number | null;
  deadlineMs?: number | null;
  intervalMinutes?: number;
  remind?: boolean;
}

export interface StockCommandDeps {
  now: () => number;
  listItems(): Promise<StockItemDoc[]>;
  getItem(id: string): Promise<StockItemDoc | null>;
  addItem(draft: NewStockItem): Promise<AddStockItemResult>;
  /** @returns false when there is no such item */
  updateItem(id: string, patch: StockItemPatch): Promise<boolean>;
  /** @returns false when there is no such item */
  setItemEnabled(id: string, enabled: boolean): Promise<boolean>;
  deleteItem(id: string): Promise<void>;
  getState(id: string): Promise<StockStateDoc>;
  updateState<T>(
    id: string,
    update: (state: StockStateDoc) => { state: StockStateDoc; result: T }
  ): Promise<T>;
  updateMeta<T>(
    update: (meta: StockMetaDoc) => { state: StockMetaDoc; result: T }
  ): Promise<T>;
  /** One request to the store. */
  fetchListing(
    adapter: SiteAdapter,
    url: string
  ): Promise<ProductListing | StockUnknown>;
  /** One request to the store. */
  fetchObservation(item: StockItemDoc): Promise<StockObservation>;
  log: (message: string, data?: Record<string, unknown>) => void;
}

const SITES = SITE_ADAPTERS.map(({ label, example }) => ({ label, example }));

const WAIT_TEXT =
  `直前にストアへ確認したばかりです。負荷を抑えるため、${MANUAL_FETCH_COOLDOWN_MS / 1000}秒ほど空けてからもう一度お試しください。`;

function unsupportedText(): string {
  return [
    "このURLには対応していません。",
    `対応しているのは次のストアの商品ページです: ${SITES.map((site) => site.label).join("、")}`,
    `例: ${STOCK_COMMAND} ${SITES[0]?.example ?? ""}`,
  ].join("\n");
}

function notFoundText(id: string): string {
  return `#${id} は登録されていません。「${STOCK_COMMAND}」で一覧を表示します。`;
}

function unreadableText(problem: StockUnknown): string {
  return `商品ページを読み取れませんでした（${problem.reason}: ${problem.detail}）。\n時間をおいてもう一度お試しください。`;
}

type ListingResult =
  | { status: "ok"; listing: ProductListing }
  | { status: "wait" }
  | { status: "failed"; problem: StockUnknown };

/**
 * The listing of a product page: the one shown a moment ago if there is one,
 * otherwise a fresh request — unless a request was made only seconds ago.
 */
async function loadListing(
  deps: StockCommandDeps,
  adapter: SiteAdapter,
  url: string
): Promise<ListingResult> {
  const now = deps.now();
  type Plan = { cached: string } | { fetch: boolean };
  const plan = await deps.updateMeta<Plan>((meta) => {
    const cached = meta.listing;
    if (cached && cached.url === url && now - cached.at < LISTING_CACHE_MS) {
      return { state: meta, result: { cached: cached.json } };
    }
    const claim = claimManualFetch(meta, now);
    return { state: claim.state, result: { fetch: claim.result } };
  });
  if ("cached" in plan) {
    return { status: "ok", listing: JSON.parse(plan.cached) as ProductListing };
  }
  if (!plan.fetch) {
    return { status: "wait" };
  }
  const listing = await deps.fetchListing(adapter, url);
  if ("kind" in listing) {
    return { status: "failed", problem: listing };
  }
  await deps.updateMeta((meta) => ({
    state: { ...meta, listing: { url, at: now, json: JSON.stringify(listing) } },
    result: undefined,
  }));
  return { status: "ok", listing };
}

/** The name used in headlines for one configuration of a product. */
function variantLabel(listing: ProductListing, variantName: string): string {
  // "X2D AMS Combo" says it all; "ブラック / 1kg" needs the product in front.
  const selfExplanatory = listing.variants.every(
    (variant) => !variant.name.includes(" / ")
  );
  const label = selfExplanatory ? variantName : `${listing.title} ${variantName}`;
  return label.length > MAX_LABEL_CHARS
    ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…`
    : label;
}

async function itemCard(
  deps: StockCommandDeps,
  item: StockItemDoc
): Promise<LineMessage> {
  return stockItemMessage(item, await deps.getState(item.id), deps.now());
}

/** Re-reads an item after a change and shows its card. */
async function refreshedCard(
  deps: StockCommandDeps,
  id: string
): Promise<LineMessage[]> {
  const item = await deps.getItem(id);
  return item ? [await itemCard(deps, item)] : [stockTextReply(notFoundText(id))];
}

async function register(
  deps: StockCommandDeps,
  draft: NewStockItem,
  followUp: string[]
): Promise<LineMessage[]> {
  const added = await deps.addItem(draft);
  if (added.status === "full") {
    return [
      stockTextReply(
        `登録は${MAX_STOCK_ITEMS}件までです。「${STOCK_COMMAND}」で一覧を表示し、不要なものを削除してから登録してください。`
      ),
    ];
  }
  if (added.status === "exists") {
    return [
      stockTextReply(`すでに #${added.item.id} として登録されています。`),
      await itemCard(deps, added.item),
    ];
  }
  deps.log("Stock item added", { item: added.item.id, label: added.item.label });
  return [
    stockTextReply(
      [`#${added.item.id} として登録し、監視を開始しました。`, ...followUp].join("\n")
    ),
    await itemCard(deps, added.item),
  ];
}

/** Runs a stock-watch command and returns the messages to reply with. */
export async function executeStockCommand(
  command: StockCommand,
  deps: StockCommandDeps
): Promise<LineMessage[]> {
  switch (command.kind) {
    case "stockList": {
      const items = await deps.listItems();
      const entries = await Promise.all(
        items.map(async (item) => ({ item, state: await deps.getState(item.id) }))
      );
      return [stockListMessage(entries, deps.now(), SITES)];
    }

    case "stockHelp":
      return [stockTextReply(stockHowToText(SITES))];

    case "stockLookup": {
      const product = resolveProductUrl(command.url);
      if (!product) {
        return [stockTextReply(unsupportedText())];
      }
      const loaded = await loadListing(deps, product.adapter, product.url);
      if (loaded.status === "wait") {
        return [stockTextReply(WAIT_TEXT)];
      }
      if (loaded.status === "failed") {
        return [stockTextReply(unreadableText(loaded.problem))];
      }
      return [stockListingMessage(loaded.listing, command.filter)];
    }

    case "stockAddVariant":
    case "stockAddBulk": {
      const product = resolveProductUrl(command.url);
      if (!product) {
        return [stockTextReply(unsupportedText())];
      }
      // Never trust what the button text says about the product: read the page.
      const loaded = await loadListing(deps, product.adapter, product.url);
      if (loaded.status === "wait") {
        return [stockTextReply(WAIT_TEXT)];
      }
      if (loaded.status === "failed") {
        return [stockTextReply(unreadableText(loaded.problem))];
      }
      const { listing } = loaded;
      const common = {
        site: product.adapter.id,
        url: product.url,
        productName: listing.title,
        enabled: true,
      };

      if (command.kind === "stockAddBulk") {
        return register(
          deps,
          {
            ...common,
            label: listing.title.slice(0, MAX_LABEL_CHARS),
            target: {
              type: "bulk",
              quantity: command.quantity,
              minDiscountPercent: command.percent,
            },
          },
          [
            "注文できる全品にこの割引が付いたら通知します。いま適用中なら、次の確認（1分以内）で1回通知します。",
          ]
        );
      }

      const variant = listing.variants.find(
        (candidate) => candidate.skuId === command.skuId
      );
      if (!variant) {
        return [
          stockTextReply(
            "その構成は商品ページに見つかりませんでした。URLを送り直して選び直してください。"
          ),
        ];
      }
      const buyable =
        variant.availability === "orderable" ||
        variant.availability === "preorder";
      const price = variant.priceYen.toLocaleString("ja-JP");
      return register(
        deps,
        {
          ...common,
          label: variantLabel(listing, variant.name),
          target: {
            type: "variant",
            skuId: variant.skuId,
            name: variant.name,
            skuCode: variant.skuCode,
          },
        },
        [
          buyable
            ? "いま注文できる状態のため、次の確認（1分以内）で1回通知します。"
            : "注文できるようになったら通知します。",
          `上限価格を付ける場合: 「${STOCK_COMMAND} <番号> 上限 ${variant.priceYen}」（現在 ${price}円）`,
        ]
      );
    }

    case "stockShow": {
      const item = await deps.getItem(command.id);
      return item
        ? [await itemCard(deps, item)]
        : [stockTextReply(notFoundText(command.id))];
    }

    case "stockStart": {
      const item = await deps.getItem(command.id);
      if (!item) {
        return [stockTextReply(notFoundText(command.id))];
      }
      if (item.deadlineMs !== undefined && deps.now() >= item.deadlineMs) {
        return [
          stockTextReply(
            `#${item.id} は期限を過ぎているため開始できません。「${STOCK_COMMAND} ${item.id} 期限 なし」で期限を外すか、新しい期限を設定してください。`
          ),
        ];
      }
      await deps.setItemEnabled(command.id, true);
      deps.log("Stock item enabled", { item: command.id });
      return refreshedCard(deps, command.id);
    }

    case "stockStop": {
      if (!(await deps.setItemEnabled(command.id, false))) {
        return [stockTextReply(notFoundText(command.id))];
      }
      deps.log("Stock item disabled", { item: command.id });
      return refreshedCard(deps, command.id);
    }

    case "stockDelete": {
      const item = await deps.getItem(command.id);
      if (!item) {
        return [stockTextReply(notFoundText(command.id))];
      }
      await deps.deleteItem(command.id);
      deps.log("Stock item deleted", { item: command.id });
      return [
        stockTextReply(
          `#${item.id}「${item.label}」を削除しました。このページへの確認も止まります。`
        ),
      ];
    }

    case "stockTest": {
      // Reads the store right now and shows the result with the real link.
      // Nothing about the watch is changed, so this cannot use up the real
      // notification. Each use is one request to the store, so taps in quick
      // succession are answered from what is already known instead.
      const item = await deps.getItem(command.id);
      if (!item) {
        return [stockTextReply(notFoundText(command.id))];
      }
      const allowed = await deps.updateMeta((meta) =>
        claimManualFetch(meta, deps.now())
      );
      if (!allowed) {
        return [stockTextReply(WAIT_TEXT), await itemCard(deps, item)];
      }
      const observation = await deps.fetchObservation(item);
      const summary = stockTextReply(
        `【テスト】#${item.id}「${item.label}」のいまの判定:\n${describeObservation(observation, item.maxPriceYen)}`
      );
      if (observation.kind !== "known") {
        return [summary];
      }
      // LINE only shows the quick replies of the last message.
      return [
        summary,
        {
          ...stockNotification(item, observation, deps.now(), { test: true }),
          quickReply: stockQuickReply(),
        },
      ];
    }

    case "stockAck": {
      const ids = command.id
        ? [command.id]
        : (await deps.listItems()).map((item) => item.id);
      let acknowledged = 0;
      for (const id of ids) {
        if (
          await deps.updateState(id, (state) =>
            acknowledgeReminder(state, deps.now())
          )
        ) {
          acknowledged++;
        }
      }
      return [
        stockTextReply(
          acknowledged > 0
            ? "確認済みにしました。この入荷についての再通知は止めます。\n次に売り切れ→再入荷したときは、あらためて通知します。"
            : "いま再通知の対象になっている通知はありません。"
        ),
      ];
    }

    case "stockMaxPrice": {
      const item = await deps.getItem(command.id);
      if (!item) {
        return [stockTextReply(notFoundText(command.id))];
      }
      if (item.target.type !== "variant") {
        return [
          stockTextReply("まとめ買い割引の監視には、上限価格の設定はありません。"),
        ];
      }
      await deps.updateItem(command.id, { maxPriceYen: command.yen });
      return refreshedCard(deps, command.id);
    }

    case "stockDeadline": {
      const deadlineMs =
        command.date === null
          ? null
          : // Through the end of that day in Japan.
            jstMidnightUnix(addDays(command.date, 1)) * 1000;
      if (!(await deps.updateItem(command.id, { deadlineMs }))) {
        return [stockTextReply(notFoundText(command.id))];
      }
      return refreshedCard(deps, command.id);
    }

    case "stockInterval": {
      if (
        !(await deps.updateItem(command.id, { intervalMinutes: command.minutes }))
      ) {
        return [stockTextReply(notFoundText(command.id))];
      }
      return refreshedCard(deps, command.id);
    }

    case "stockRemind": {
      if (!(await deps.updateItem(command.id, { remind: command.on }))) {
        return [stockTextReply(notFoundText(command.id))];
      }
      return refreshedCard(deps, command.id);
    }
  }
}
