import { describe, it, expect } from "vitest";
import {
  MUTATING_COMMANDS,
  STOCK_OWNER_COMMANDS,
  parseDate,
  splitPastDates,
  parseMultipleDates,
  resolveCommand,
} from "../src/lib/commands.js";

const TODAY = "2026-08-22";

describe("parseDate", () => {
  it("accepts slash, dash and Japanese forms", () => {
    expect(parseDate("8/23", TODAY)).toBe("2026-08-23");
    expect(parseDate("08-23", TODAY)).toBe("2026-08-23");
    expect(parseDate("8月23日", TODAY)).toBe("2026-08-23");
    expect(parseDate("8月23", TODAY)).toBe("2026-08-23");
  });

  it("accepts an explicit year", () => {
    expect(parseDate("2027/1/15", TODAY)).toBe("2027-01-15");
    expect(parseDate("2027-01-15", TODAY)).toBe("2027-01-15");
  });

  it("resolves a bare month/day to the next occurrence", () => {
    // Typed in August, "1/15" means next January - not eight months ago.
    expect(parseDate("1/15", TODAY)).toBe("2027-01-15");
  });

  it("keeps today itself in the current year", () => {
    expect(parseDate("8/22", TODAY)).toBe("2026-08-22");
  });

  it("rejects dates that do not exist", () => {
    expect(parseDate("2/30", TODAY)).toBeNull();
    expect(parseDate("13/1", TODAY)).toBeNull();
    expect(parseDate("2027-02-29", TODAY)).toBeNull();
  });

  it("rejects non-dates", () => {
    expect(parseDate("開始", TODAY)).toBeNull();
    expect(parseDate("", TODAY)).toBeNull();
    expect(parseDate("5分", TODAY)).toBeNull();
  });
});

describe("parseMultipleDates", () => {
  it("splits on spaces, commas and full-width separators", () => {
    expect(parseMultipleDates("9/1 9/2, 9/3、9/4", TODAY)).toEqual([
      "2026-09-01",
      "2026-09-02",
      "2026-09-03",
      "2026-09-04",
    ]);
  });

  it("de-duplicates and sorts", () => {
    expect(parseMultipleDates("9/3 9/1 9/3", TODAY)).toEqual([
      "2026-09-01",
      "2026-09-03",
    ]);
  });

  it("refuses a message that is not purely dates", () => {
    expect(parseMultipleDates("8/23は空いてますか?", TODAY)).toEqual([]);
    expect(parseMultipleDates("9/1 とりあえず", TODAY)).toEqual([]);
  });
});

describe("resolveCommand", () => {
  it("maps Japanese and English keywords", () => {
    expect(resolveCommand("登録", TODAY)).toEqual({ kind: "register" });
    expect(resolveCommand("start", TODAY)).toEqual({ kind: "register" });
    expect(resolveCommand("開始", TODAY)).toEqual({ kind: "start" });
    expect(resolveCommand("ON", TODAY)).toEqual({ kind: "start" });
    expect(resolveCommand("停止", TODAY)).toEqual({ kind: "stop" });
    expect(resolveCommand("状態", TODAY)).toEqual({ kind: "status" });
    expect(resolveCommand("使い方", TODAY)).toEqual({ kind: "help" });
    expect(resolveCommand("全削除", TODAY)).toEqual({ kind: "clear" });
  });

  it("toggles the night pause", () => {
    expect(resolveCommand("夜間停止", TODAY)).toEqual({
      kind: "night",
      on: true,
    });
    expect(resolveCommand("24時間監視", TODAY)).toEqual({
      kind: "night",
      on: false,
    });
  });

  it("parses interval commands", () => {
    expect(resolveCommand("5分", TODAY)).toEqual({
      kind: "interval",
      minutes: 5,
    });
    expect(resolveCommand("間隔 10", TODAY)).toEqual({
      kind: "interval",
      minutes: 10,
    });
    expect(resolveCommand("interval 30", TODAY)).toEqual({
      kind: "interval",
      minutes: 30,
    });
  });

  it("rejects out-of-range intervals instead of storing them", () => {
    expect(resolveCommand("0分", TODAY)).toEqual({ kind: "intervalOutOfRange" });
    expect(resolveCommand("90分", TODAY)).toEqual({
      kind: "intervalOutOfRange",
    });
  });

  it("opens the delete picker for a bare 削除", () => {
    expect(resolveCommand("削除", TODAY)).toEqual({ kind: "delmenu" });
  });

  it("deletes a specific date", () => {
    expect(resolveCommand("削除 9/1", TODAY)).toEqual({
      kind: "del",
      date: "2026-09-01",
    });
    expect(resolveCommand("削除9/1", TODAY)).toEqual({
      kind: "del",
      date: "2026-09-01",
    });
  });

  it("reports an unreadable delete target", () => {
    expect(resolveCommand("削除 らいしゅう", TODAY)).toEqual({
      kind: "badDate",
    });
  });

  it("adds dates", () => {
    expect(resolveCommand("9/1 9/2", TODAY)).toEqual({
      kind: "add",
      dates: ["2026-09-01", "2026-09-02"],
    });
  });

  it("falls through to unknown for free text", () => {
    expect(resolveCommand("こんにちは", TODAY)).toEqual({ kind: "unknown" });
  });

  it("treats the things a stuck user actually types as a help request", () => {
    for (const text of [
      "使い方",
      "ヘルプ",
      "メニュー",
      "menu",
      "はじめて",
      "初めて",
      "わからない",
      "分からない",
      "わかりません",
      "教えて",
      "?",
      "？",
    ]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "help" });
    }
  });

  it("does not resolve keywords through the prototype chain", () => {
    // A bare object lookup returns Object.prototype members here, which then
    // fall through execute() as a command with no kind.
    for (const text of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "unknown" });
    }
  });
});

describe("splitPastDates", () => {
  it("keeps today and future dates", () => {
    expect(
      splitPastDates(["2026-08-22", "2026-09-01"], TODAY)
    ).toEqual({ future: ["2026-08-22", "2026-09-01"], past: [] });
  });

  it("separates out dates that have already passed", () => {
    // An explicit year bypasses the "next occurrence" rule, and a date picker
    // built on an earlier day can still be tapped today.
    expect(splitPastDates(["2020-01-01", "2026-09-01"], TODAY)).toEqual({
      future: ["2026-09-01"],
      past: ["2020-01-01"],
    });
  });

  it("reports everything as past when nothing is usable", () => {
    expect(splitPastDates(["2026-08-21"], TODAY)).toEqual({
      future: [],
      past: ["2026-08-21"],
    });
  });
});

describe("MUTATING_COMMANDS", () => {
  it("covers every command that writes to watch/config", () => {
    expect([...MUTATING_COMMANDS].sort()).toEqual([
      "add",
      "clear",
      "del",
      "interval",
      "night",
      "start",
      "stop",
    ]);
  });

  it("leaves read-only commands open to anyone", () => {
    // Showing state or help cannot affect the registered user, and blocking
    // them would leave a second person with no way to understand the bot.
    for (const kind of ["status", "help", "delmenu", "unknown", "badDate"]) {
      expect(MUTATING_COMMANDS.has(kind as never)).toBe(false);
    }
  });

  it("does not block registration, which is the deliberate takeover path", () => {
    expect(MUTATING_COMMANDS.has("register")).toBe(false);
    expect(MUTATING_COMMANDS.has("follow")).toBe(false);
  });
});

describe("stock watch commands", () => {
  const kind = (text: string) => resolveCommand(text, TODAY).kind;
  const URL = "https://jp.store.bambulab.com/products/x2d";

  it("lists the watched items for the bare word, in any width", () => {
    for (const text of ["入荷", "入荷監視", "在庫監視", "入荷 一覧", "入荷 状態", "restock", "Restock list"]) {
      expect(kind(text)).toBe("stockList");
    }
  });

  it("keeps the old X2D word working as a way in", () => {
    for (const text of ["X2D", "x2d", "Ｘ２Ｄ", "X2D 状態"]) {
      expect(kind(text)).toBe("stockList");
    }
    // The old one-item commands have no item number: explain instead of guessing.
    expect(kind("X2D 開始")).toBe("stockHelp");
  });

  it("explains itself", () => {
    for (const text of ["入荷 使い方", "入荷 ヘルプ", "入荷 help", "入荷 ?", "入荷 って何"]) {
      expect(kind(text)).toBe("stockHelp");
    }
  });

  it("looks a product page up, keeping the link exactly as sent", () => {
    expect(resolveCommand(`入荷 ${URL}`, TODAY)).toEqual({
      kind: "stockLookup",
      url: URL,
      filter: "",
    });
    const mixed = "https://jp.store.bambulab.com/products/PLA-Matte?id=AbC";
    expect(resolveCommand(`入荷\u3000${mixed}\u3000Combo 黒`, TODAY)).toEqual({
      kind: "stockLookup",
      url: mixed,
      filter: "Combo 黒",
    });
    // No space after the word is fine too.
    expect(kind(`入荷${URL}`)).toBe("stockLookup");
  });

  it("does not treat a bare link as a command", () => {
    // Sending a link alone must not start a request to anywhere.
    expect(kind(URL)).toBe("unknown");
  });

  it("registers a configuration from a listing card's button", () => {
    expect(resolveCommand(`入荷 追加 ${URL} 43437642645640`, TODAY)).toEqual({
      kind: "stockAddVariant",
      url: URL,
      skuId: "43437642645640",
    });
    expect(kind(`入荷 追加 ${URL}`)).toBe("stockHelp");
    expect(kind(`入荷 追加 ${URL} a/b`)).toBe("stockHelp");
    expect(kind("入荷 追加 ftp://example.com/x 123")).toBe("stockHelp");
  });

  it("registers a quantity discount", () => {
    expect(resolveCommand(`入荷 追加 ${URL} まとめ買い 6 35`, TODAY)).toEqual({
      kind: "stockAddBulk",
      url: URL,
      quantity: 6,
      percent: 35,
    });
    expect(resolveCommand(`入荷 追加 ${URL} まとめ買い 6 35%`, TODAY)).toMatchObject({
      quantity: 6,
      percent: 35,
    });
    for (const tail of ["1 35", "6 0", "6 96", "6", "x 35", "101 10"]) {
      expect(kind(`入荷 追加 ${URL} まとめ買い ${tail}`)).toBe("stockHelp");
    }
  });

  it("addresses one item by its number", () => {
    expect(resolveCommand("入荷 1", TODAY)).toEqual({ kind: "stockShow", id: "1" });
    expect(resolveCommand("入荷 #2", TODAY)).toEqual({ kind: "stockShow", id: "2" });
    expect(resolveCommand("入荷1", TODAY)).toEqual({ kind: "stockShow", id: "1" });
    expect(resolveCommand("入荷 ０１ 状態", TODAY)).toEqual({ kind: "stockShow", id: "1" });
    expect(resolveCommand("入荷 1 開始", TODAY)).toEqual({ kind: "stockStart", id: "1" });
    expect(resolveCommand("入荷 1 停止", TODAY)).toEqual({ kind: "stockStop", id: "1" });
    expect(resolveCommand("入荷 3 削除", TODAY)).toEqual({ kind: "stockDelete", id: "3" });
    expect(resolveCommand("入荷 1 テスト", TODAY)).toEqual({ kind: "stockTest", id: "1" });
    expect(resolveCommand("入荷 1 今すぐ確認", TODAY)).toEqual({ kind: "stockTest", id: "1" });
    expect(kind("入荷 1 なにか")).toBe("stockHelp");
  });

  it("acknowledges a notification, for one item or for all", () => {
    expect(resolveCommand("入荷 1 了解", TODAY)).toEqual({ kind: "stockAck", id: "1" });
    expect(resolveCommand("入荷 了解", TODAY)).toEqual({ kind: "stockAck" });
    // 「確認」 alone still means "check now", not "I have seen it".
    expect(kind("入荷 1 確認")).toBe("stockTest");
    // And outside the prefix none of this exists.
    expect(kind("了解")).toBe("unknown");
  });

  it("sets the interval within 1-60 minutes", () => {
    expect(resolveCommand("入荷 1 1分", TODAY)).toEqual({ kind: "stockInterval", id: "1", minutes: 1 });
    expect(resolveCommand("入荷 1 間隔 5", TODAY)).toEqual({ kind: "stockInterval", id: "1", minutes: 5 });
    expect(kind("入荷 1 0分")).toBe("stockHelp");
    expect(kind("入荷 1 90分")).toBe("stockHelp");
  });

  it("switches reminders on and off", () => {
    for (const text of ["入荷 1 再通知 ON", "入荷 1 再通知on", "入荷 1 リマインド オン", "入荷 １ 再通知 ＯＮ"]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "stockRemind", id: "1", on: true });
    }
    for (const text of ["入荷 1 再通知 OFF", "入荷 1 リマインド オフ"]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "stockRemind", id: "1", on: false });
    }
    expect(kind("入荷 1 再通知")).toBe("stockHelp");
  });

  it("sets and clears the price limit", () => {
    for (const text of ["入荷 1 上限 144000", "入荷 1 上限 144,000円", "入荷 1 上限 ¥144,000", "入荷 1 予算 １４４０００"]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "stockMaxPrice", id: "1", yen: 144_000 });
    }
    expect(resolveCommand("入荷 1 上限 なし", TODAY)).toEqual({ kind: "stockMaxPrice", id: "1", yen: null });
    expect(kind("入荷 1 上限 0")).toBe("stockHelp");
    expect(kind("入荷 1 上限 安く")).toBe("stockHelp");
    expect(kind("入荷 1 上限 999999999999")).toBe("stockHelp");
  });

  it("sets and clears the deadline, refusing dates already past", () => {
    expect(resolveCommand("入荷 1 期限 12/10", TODAY)).toEqual({
      kind: "stockDeadline",
      id: "1",
      date: "2026-12-10",
    });
    expect(resolveCommand("入荷 1 期限 なし", TODAY)).toEqual({ kind: "stockDeadline", id: "1", date: null });
    expect(kind("入荷 1 期限 いつか")).toBe("stockHelp");
  });

  it("leaves every existing sauna command exactly as it was", () => {
    expect(kind("開始")).toBe("start");
    expect(kind("停止")).toBe("stop");
    expect(kind("状態")).toBe("status");
    expect(kind("5分")).toBe("interval");
    expect(kind("登録")).toBe("register");
    expect(kind("使い方")).toBe("help");
    expect(kind("削除")).toBe("delmenu");
    expect(kind("夜間停止")).toBe("night");
    expect(resolveCommand("8/23", TODAY)).toEqual({ kind: "add", dates: ["2026-08-23"] });
    // Text that merely starts with the same letters is not a stock command.
    expect(kind("x2dx")).toBe("unknown");
    expect(kind("restocked")).toBe("unknown");
  });

  it("reserves changes and live fetches for the registered user", () => {
    expect([...STOCK_OWNER_COMMANDS].sort()).toEqual([
      "stockAck",
      "stockAddBulk",
      "stockAddVariant",
      "stockDeadline",
      "stockDelete",
      "stockInterval",
      "stockLookup",
      "stockMaxPrice",
      "stockRemind",
      "stockStart",
      "stockStop",
      "stockTest",
    ]);
    // Reading the list sends nothing to the store and changes nothing.
    for (const open of ["stockList", "stockShow", "stockHelp"]) {
      expect(STOCK_OWNER_COMMANDS.has(open as never)).toBe(false);
    }
  });
});
