import { describe, it, expect } from "vitest";
import type {
  LineAction,
  LineMessage,
  StockItemDoc,
  StockMetaDoc,
  StockStateDoc,
} from "../src/types/index.js";
import { resolveCommand } from "../src/lib/commands.js";
import {
  LISTING_CACHE_MS,
  executeStockCommand,
  isStockCommand,
  planStockItem,
  type NewStockItem,
  type StockCommandDeps,
} from "../src/lib/stockCommands.js";
import { listBambuProduct, observeBambuVariant } from "../src/lib/stockBambu.js";
import type {
  ProductListing,
  StockObservation,
  StockUnknown,
} from "../src/lib/stockPage.js";
import { MANUAL_FETCH_COOLDOWN_MS, MAX_STOCK_ITEMS } from "../src/lib/stockWatch.js";
import {
  CAPTURED,
  COMBO_ID,
  COMBO_TARGET,
  PLA_ITEM,
  PLA_MATTE,
  PLA_MATTE_URL,
  SINGLE_ID,
  X2D_ITEM,
  X2D_URL,
  comboInStock,
} from "./helpers/bambuFixture.js";

const TODAY = "2026-12-07";
const START = Date.parse("2026-12-07T12:00:00+09:00");
const TIMEOUT: StockUnknown = {
  kind: "unknown",
  reason: "timeout",
  detail: "no response within 15000 ms",
};

/** The pages a store would serve, by canonical product URL. */
const PAGES: Record<string, string> = {
  [X2D_URL]: CAPTURED,
  [PLA_MATTE_URL]: PLA_MATTE,
};

interface World {
  clock: { now: number };
  items: Map<string, StockItemDoc>;
  states: Map<string, StockStateDoc>;
  meta: StockMetaDoc;
  /** Requests made to a store, in order. */
  requests: string[];
  /** What the next listing request returns instead of the page, if set. */
  listingFailure: StockUnknown | null;
  /** What 「今すぐ確認」 reads. */
  observation: StockObservation;
  deps: StockCommandDeps;
  /** Sends a line of text the way the webhook would, as the registered user. */
  say: (text: string) => Promise<LineMessage[]>;
}

function world(initial: StockItemDoc[] = []): World {
  const w: World = {
    clock: { now: START },
    items: new Map(initial.map((item) => [item.id, item])),
    states: new Map(),
    meta: {},
    requests: [],
    listingFailure: null,
    observation: observeBambuVariant(comboInStock(), X2D_URL, COMBO_TARGET),
    deps: undefined as unknown as StockCommandDeps,
    say: async (text) => {
      const command = resolveCommand(text, TODAY);
      if (!isStockCommand(command)) {
        throw new Error(`not a stock command: ${text}`);
      }
      return executeStockCommand(command, w.deps);
    },
  };
  w.deps = {
    now: () => w.clock.now,
    listItems: async () =>
      [...w.items.values()].sort((a, b) => Number(a.id) - Number(b.id)),
    getItem: async (id) => w.items.get(id) ?? null,
    addItem: async (draft) => {
      const result = planStockItem([...w.items.values()], draft, w.clock.now);
      if (result.status === "added") {
        w.items.set(result.item.id, result.item);
        w.states.delete(result.item.id);
      }
      return result;
    },
    updateItem: async (id, patch) => {
      const item = w.items.get(id);
      if (!item) {
        return false;
      }
      const next: Record<string, unknown> = { ...item, updatedAt: w.clock.now };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
          delete next[key];
        } else {
          next[key] = value;
        }
      }
      w.items.set(id, next as unknown as StockItemDoc);
      return true;
    },
    setItemEnabled: async (id, enabled) => {
      const item = w.items.get(id);
      if (!item) {
        return false;
      }
      const { endedReason: _ended, ...rest } = item;
      w.items.set(id, { ...rest, enabled });
      return true;
    },
    deleteItem: async (id) => {
      w.items.delete(id);
      w.states.delete(id);
    },
    getState: async (id) => w.states.get(id) ?? {},
    updateState: async (id, update) => {
      const { state, result } = update(w.states.get(id) ?? {});
      w.states.set(id, state);
      return result;
    },
    updateMeta: async (update) => {
      const { state, result } = update(w.meta);
      w.meta = state;
      return result;
    },
    fetchListing: async (adapter, url) => {
      w.requests.push(`list ${url}`);
      if (w.listingFailure) {
        return w.listingFailure;
      }
      return adapter.list(PAGES[url] ?? "<html></html>", url);
    },
    fetchObservation: async (item) => {
      w.requests.push(`observe ${item.id}`);
      return w.observation;
    },
    log: () => undefined,
  };
  return w;
}

function textOf(messages: LineMessage[]): string {
  return messages
    .map((message) =>
      message.type === "text"
        ? message.text
        : message.type === "flex"
          ? `${message.altText}\n${JSON.stringify(message.contents)}`
          : ""
    )
    .join("\n");
}

/** Every message-action text on the cards of a reply. */
function buttons(messages: LineMessage[]): string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      const action = (value as { action?: LineAction }).action;
      if (action?.type === "message") {
        found.push(action.text);
      }
      Object.values(value).forEach(visit);
    }
  };
  for (const message of messages) {
    if (message.type === "flex") {
      visit(message.contents);
    }
  }
  return found;
}

describe("sending a product link", () => {
  it("shows the page's configurations with one request", async () => {
    const w = world();
    const reply = await w.say(`入荷 ${X2D_URL}?id=${COMBO_ID}&utm_source=x`);
    expect(w.requests).toEqual([`list ${X2D_URL}`]);
    expect(buttons(reply)).toContain(`入荷 追加 ${X2D_URL} ${COMBO_ID}`);
    expect(textOf(reply)).toContain("監視する構成を選んでください（3件）");
  });

  it("narrows the list by the words after the link", async () => {
    const w = world();
    const reply = await w.say(`入荷 ${PLA_MATTE_URL} チャコール`);
    const offered = buttons(reply).filter((text) => !text.includes("まとめ買い"));
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.length).toBeLessThan(10);
    expect(textOf(reply)).toContain("チャコール");
  });

  it("refuses a link to anywhere else without requesting it", async () => {
    const w = world();
    for (const url of [
      "https://example.com/products/x2d",
      "https://jp.store.bambulab.com.evil.example/products/x2d",
      "http://jp.store.bambulab.com/products/x2d",
      "https://jp.store.bambulab.com/cart",
      "https://169.254.169.254/latest/meta-data",
    ]) {
      const reply = await w.say(`入荷 ${url}`);
      expect(textOf(reply)).toContain("このURLには対応していません。");
      expect(textOf(reply)).toContain("Bambu Lab 日本公式ストア");
    }
    expect(w.requests).toEqual([]);
  });

  it("says so when the page cannot be read, and registers nothing", async () => {
    const w = world();
    w.listingFailure = TIMEOUT;
    const reply = await w.say(`入荷 ${X2D_URL}`);
    expect(textOf(reply)).toContain("商品ページを読み取れませんでした（timeout");
    expect(w.items.size).toBe(0);
    expect(w.meta.listing).toBeUndefined();
  });

  it("answers the same link again from what it just read", async () => {
    const w = world();
    await w.say(`入荷 ${X2D_URL}`);
    w.clock.now += 5_000;
    const again = await w.say(`入荷 ${X2D_URL} combo`);
    expect(w.requests).toHaveLength(1);
    expect(buttons(again)).toEqual([`入荷 追加 ${X2D_URL} ${COMBO_ID}`]);
  });

  it("asks to wait rather than request a second page seconds later", async () => {
    const w = world();
    await w.say(`入荷 ${X2D_URL}`);
    w.clock.now += 5_000;
    const other = await w.say(`入荷 ${PLA_MATTE_URL}`);
    expect(textOf(other)).toContain("直前にストアへ確認したばかりです。");
    expect(w.requests).toHaveLength(1);
    w.clock.now += MANUAL_FETCH_COOLDOWN_MS;
    await w.say(`入荷 ${PLA_MATTE_URL}`);
    expect(w.requests).toEqual([`list ${X2D_URL}`, `list ${PLA_MATTE_URL}`]);
  });

  it("reads the page again once what it knows is old", async () => {
    const w = world();
    await w.say(`入荷 ${X2D_URL}`);
    w.clock.now += LISTING_CACHE_MS;
    await w.say(`入荷 ${X2D_URL}`);
    expect(w.requests).toHaveLength(2);
  });
});

describe("pressing 「監視する」", () => {
  it("registers the configuration, switched on, without a second request", async () => {
    const w = world();
    await w.say(`入荷 ${X2D_URL}`);
    w.clock.now += 3_000;
    const reply = await w.say(`入荷 追加 ${X2D_URL} ${COMBO_ID}`);
    expect(w.requests).toHaveLength(1);
    expect(w.items.get("1")).toEqual({
      id: "1",
      site: "bambulab-jp",
      url: X2D_URL,
      productName: "【感謝祭特価】Bambu Lab X2D",
      label: "X2D AMS Combo",
      target: {
        type: "variant",
        skuId: COMBO_ID,
        name: "X2D AMS Combo",
        skuCode: "X2D-GIFT2",
      },
      enabled: true,
      createdAt: w.clock.now,
      updatedAt: w.clock.now,
    });
    expect(textOf(reply)).toContain("#1 として登録し、監視を開始しました。");
    expect(textOf(reply)).toContain("注文できるようになったら通知します。");
    expect(textOf(reply)).toContain("「入荷 <番号> 上限 144000」（現在 144,000円）");
    // The card that follows carries the item's controls.
    expect(buttons(reply)).toContain("入荷 1 停止");
  });

  it("takes the product's name and SKU from the page, never from the message", async () => {
    const w = world();
    // No listing was shown first: the button text is all there is.
    await w.say(`入荷 追加 ${X2D_URL} ${SINGLE_ID}`);
    expect(w.requests).toEqual([`list ${X2D_URL}`]);
    expect(w.items.get("1")?.target).toMatchObject({ name: "X2D", skuCode: "X2D-GIFT1" });
  });

  it("refuses a configuration the page does not have", async () => {
    const w = world();
    const reply = await w.say(`入荷 追加 ${X2D_URL} 999`);
    expect(textOf(reply)).toContain("その構成は商品ページに見つかりませんでした。");
    expect(w.items.size).toBe(0);
  });

  it("warns that something orderable right now will be announced at once", async () => {
    const w = world();
    const listing = listBambuProduct(CAPTURED, X2D_URL) as ProductListing;
    const preorder = listing.variants.find((variant) => variant.availability === "preorder");
    const reply = await w.say(`入荷 追加 ${X2D_URL} ${preorder?.skuId}`);
    expect(textOf(reply)).toContain("いま注文できる状態のため、次の確認（1分以内）で1回通知します。");
  });

  it("puts the product in front of a configuration that does not name it", async () => {
    const w = world();
    const listing = listBambuProduct(PLA_MATTE, PLA_MATTE_URL) as ProductListing;
    const first = listing.variants[0];
    await w.say(`入荷 追加 ${PLA_MATTE_URL} ${first.skuId}`);
    expect(w.items.get("1")?.label).toBe(`PLA マット ${first.name}`.slice(0, 60));
    expect(w.items.get("1")?.label.length).toBeLessThanOrEqual(60);
  });

  it("registers a quantity discount", async () => {
    const w = world();
    const reply = await w.say(`入荷 追加 ${PLA_MATTE_URL} まとめ買い 6 35`);
    expect(w.items.get("1")).toMatchObject({
      url: PLA_MATTE_URL,
      productName: "PLA マット",
      label: "PLA マット",
      target: { type: "bulk", quantity: 6, minDiscountPercent: 35 },
      enabled: true,
    });
    expect(textOf(reply)).toContain("注文できる全品にこの割引が付いたら通知します。");
  });

  it("does not register the same thing twice", async () => {
    const w = world();
    await w.say(`入荷 追加 ${X2D_URL} ${COMBO_ID}`);
    w.clock.now += 1_000;
    const again = await w.say(`入荷 追加 ${X2D_URL} ${COMBO_ID}`);
    expect(textOf(again)).toContain("すでに #1 として登録されています。");
    expect(w.items.size).toBe(1);
    // Another configuration of the same page is a different item.
    await w.say(`入荷 追加 ${X2D_URL} ${SINGLE_ID}`);
    expect([...w.items.keys()]).toEqual(["1", "2"]);
  });

  it("stops at the limit, which bounds the load on the store", async () => {
    const w = world();
    const listing = listBambuProduct(PLA_MATTE, PLA_MATTE_URL) as ProductListing;
    for (const variant of listing.variants.slice(0, MAX_STOCK_ITEMS)) {
      await w.say(`入荷 追加 ${PLA_MATTE_URL} ${variant.skuId}`);
    }
    expect(w.items.size).toBe(MAX_STOCK_ITEMS);
    const reply = await w.say(
      `入荷 追加 ${PLA_MATTE_URL} ${listing.variants[MAX_STOCK_ITEMS].skuId}`
    );
    expect(textOf(reply)).toContain(`登録は${MAX_STOCK_ITEMS}件までです。`);
    expect(w.items.size).toBe(MAX_STOCK_ITEMS);
  });
});

describe("planStockItem", () => {
  const draft: NewStockItem = {
    site: X2D_ITEM.site,
    url: X2D_ITEM.url,
    productName: X2D_ITEM.productName,
    label: X2D_ITEM.label,
    target: X2D_ITEM.target,
    enabled: true,
  };

  it("reuses the smallest free number", () => {
    const items = [
      { ...PLA_ITEM, id: "1" },
      { ...PLA_ITEM, id: "3", url: `${PLA_MATTE_URL}-2` },
    ];
    expect(planStockItem(items, draft, START)).toMatchObject({
      status: "added",
      item: { id: "2", createdAt: START, updatedAt: START },
    });
  });

  it("tells a configuration from a discount on the same page", () => {
    const bulk: NewStockItem = {
      ...draft,
      target: { type: "bulk", quantity: 6, minDiscountPercent: 35 },
    };
    expect(planStockItem([X2D_ITEM], bulk, START).status).toBe("added");
    expect(planStockItem([X2D_ITEM], draft, START)).toEqual({
      status: "exists",
      item: X2D_ITEM,
    });
    // A different threshold is a different thing to wait for.
    const tenFor45: NewStockItem = {
      ...draft,
      url: PLA_ITEM.url,
      target: { type: "bulk", quantity: 10, minDiscountPercent: 45 },
    };
    expect(planStockItem([PLA_ITEM], tenFor45, START).status).toBe("added");
  });
});

describe("the list and one item", () => {
  it("explains how to start when nothing is registered", async () => {
    const reply = await world().say("入荷");
    expect(textOf(reply)).toContain("まだ何も登録されていません。");
    expect(textOf(reply)).toContain("商品ページのURLを「入荷」に続けて送る");
  });

  it("lists every item without contacting a store", async () => {
    const w = world([X2D_ITEM, PLA_ITEM]);
    const reply = await w.say("入荷");
    expect(textOf(reply)).toContain("入荷監視｜2件（監視中 2件）");
    expect(buttons(reply)).toEqual(
      expect.arrayContaining(["入荷 1 停止", "入荷 2 停止"])
    );
    expect(w.requests).toEqual([]);
  });

  it("shows one item, or says there is none with that number", async () => {
    const w = world([X2D_ITEM]);
    expect(textOf(await w.say("入荷 1"))).toContain("入荷監視 #1 X2D AMS Combo｜ON");
    for (const text of ["入荷 4", "入荷 4 停止", "入荷 4 開始", "入荷 4 削除", "入荷 4 テスト", "入荷 4 2分", "入荷 4 再通知 ON", "入荷 4 上限 1000", "入荷 4 期限 12/10"]) {
      expect(textOf(await w.say(text))).toContain("#4 は登録されていません。");
    }
    expect(w.requests).toEqual([]);
  });

  it("explains itself", async () => {
    expect(textOf(await world().say("入荷 使い方"))).toContain("【入荷監視の使い方】");
  });
});

describe("changing an item", () => {
  it("stops and starts", async () => {
    const w = world([X2D_ITEM]);
    expect(textOf(await w.say("入荷 1 停止"))).toContain("｜OFF");
    expect(w.items.get("1")?.enabled).toBe(false);
    expect(textOf(await w.say("入荷 1 開始"))).toContain("｜ON");
    expect(w.items.get("1")?.enabled).toBe(true);
  });

  it("does not start an item whose deadline has passed", async () => {
    const w = world([
      { ...X2D_ITEM, enabled: false, endedReason: "deadline", deadlineMs: START - 1 },
    ]);
    const reply = await w.say("入荷 1 開始");
    expect(textOf(reply)).toContain("期限を過ぎているため開始できません。");
    expect(w.items.get("1")?.enabled).toBe(false);
    // With the deadline lifted it can run again.
    await w.say("入荷 1 期限 なし");
    await w.say("入荷 1 開始");
    expect(w.items.get("1")).toMatchObject({ enabled: true });
    expect(w.items.get("1")?.deadlineMs).toBeUndefined();
    expect(w.items.get("1")?.endedReason).toBeUndefined();
  });

  it("deletes the item together with what was known about it", async () => {
    const w = world([X2D_ITEM, PLA_ITEM]);
    w.states.set("1", { announced: true });
    const reply = await w.say("入荷 1 削除");
    expect(textOf(reply)).toContain("#1「X2D AMS Combo」を削除しました。");
    expect([...w.items.keys()]).toEqual(["2"]);
    expect(w.states.has("1")).toBe(false);
  });

  it("sets and clears the price limit", async () => {
    const w = world([{ ...X2D_ITEM, maxPriceYen: undefined }]);
    expect(textOf(await w.say("入荷 1 上限 144,000円"))).toContain("144,000円以下");
    expect(w.items.get("1")?.maxPriceYen).toBe(144_000);
    expect(textOf(await w.say("入荷 1 上限 なし"))).toContain("なし（価格を問わず通知）");
    expect(w.items.get("1")?.maxPriceYen).toBeUndefined();
  });

  it("has no price limit for a quantity discount", async () => {
    const w = world([{ ...PLA_ITEM, id: "1" }]);
    const reply = await w.say("入荷 1 上限 2000");
    expect(textOf(reply)).toContain("上限価格の設定はありません");
    expect(w.items.get("1")?.maxPriceYen).toBeUndefined();
  });

  it("watches through the end of the deadline's day in Japan", async () => {
    const w = world([X2D_ITEM]);
    const reply = await w.say("入荷 1 期限 12/10");
    expect(w.items.get("1")?.deadlineMs).toBe(Date.parse("2026-12-11T00:00:00+09:00"));
    expect(textOf(reply)).toContain("12/10 23:59 JST まで");
  });

  it("sets the interval and the reminders", async () => {
    const w = world([X2D_ITEM]);
    await w.say("入荷 1 5分");
    await w.say("入荷 1 再通知 ON");
    expect(w.items.get("1")).toMatchObject({ intervalMinutes: 5, remind: true });
    await w.say("入荷 1 再通知 OFF");
    expect(w.items.get("1")?.remind).toBe(false);
  });
});

describe("「今すぐ確認」", () => {
  it("reads the store once and shows a card marked as a test", async () => {
    const w = world([X2D_ITEM]);
    const reply = await w.say("入荷 1 テスト");
    expect(w.requests).toEqual(["observe 1"]);
    expect(reply).toHaveLength(2);
    expect(textOf(reply)).toContain("【テスト】#1「X2D AMS Combo」のいまの判定:");
    expect(textOf(reply)).toContain("【テスト表示】X2D AMS Combo 再入荷｜税込144,000円");
    // Only the last message's quick replies are shown by LINE.
    expect(reply[1].quickReply).toBeDefined();
  });

  it("changes nothing about the watch, so the real notification is not used up", async () => {
    const w = world([X2D_ITEM]);
    await w.say("入荷 1 テスト");
    expect(w.states.get("1")).toBeUndefined();
    expect(w.items.get("1")).toEqual(X2D_ITEM);
  });

  it("reports an unreadable page as unknown, without a card", async () => {
    const w = world([X2D_ITEM]);
    w.observation = TIMEOUT;
    const reply = await w.say("入荷 1 テスト");
    expect(reply).toHaveLength(1);
    expect(textOf(reply)).toContain("不明（timeout: no response within 15000 ms）");
  });

  it("answers taps in quick succession without another request", async () => {
    const w = world([X2D_ITEM, PLA_ITEM]);
    await w.say("入荷 1 テスト");
    w.clock.now += 2_000;
    const second = await w.say("入荷 2 テスト");
    expect(textOf(second)).toContain("直前にストアへ確認したばかりです。");
    expect(w.requests).toEqual(["observe 1"]);
    w.clock.now += MANUAL_FETCH_COOLDOWN_MS;
    await w.say("入荷 2 テスト");
    expect(w.requests).toEqual(["observe 1", "observe 2"]);
  });

  it("shares the cooldown with looking a link up", async () => {
    const w = world([X2D_ITEM]);
    await w.say("入荷 1 テスト");
    w.clock.now += 2_000;
    expect(textOf(await w.say(`入荷 ${PLA_MATTE_URL}`))).toContain(
      "直前にストアへ確認したばかりです。"
    );
    expect(w.requests).toEqual(["observe 1"]);
  });
});

describe("「確認した」", () => {
  const reminding: StockStateDoc = {
    announced: true,
    reminder: { sent: 1, nextAt: START + 60_000 },
  };

  it("stops the reminders of that item only", async () => {
    const w = world([X2D_ITEM, PLA_ITEM]);
    w.states.set("1", reminding);
    w.states.set("2", reminding);
    const reply = await w.say("入荷 1 了解");
    expect(textOf(reply)).toContain("確認済みにしました。");
    expect(w.states.get("1")?.reminder?.acknowledgedAt).toBe(START);
    expect(w.states.get("2")?.reminder?.acknowledgedAt).toBeUndefined();
  });

  it("stops them all when no item is named", async () => {
    const w = world([X2D_ITEM, PLA_ITEM]);
    w.states.set("1", reminding);
    w.states.set("2", reminding);
    await w.say("入荷 了解");
    expect(w.states.get("1")?.reminder?.acknowledgedAt).toBe(START);
    expect(w.states.get("2")?.reminder?.acknowledgedAt).toBe(START);
  });

  it("says so when there is nothing to acknowledge", async () => {
    const w = world([X2D_ITEM]);
    expect(textOf(await w.say("入荷 了解"))).toContain(
      "いま再通知の対象になっている通知はありません。"
    );
  });
});
