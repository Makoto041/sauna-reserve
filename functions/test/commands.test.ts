import { describe, it, expect } from "vitest";
import {
  MUTATING_COMMANDS,
  X2D_OWNER_COMMANDS,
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

describe("X2D commands", () => {
  const kind = (text: string) => resolveCommand(text, TODAY).kind;

  it("shows the status for a bare X2D, in any letter case or width", () => {
    for (const text of ["X2D", "x2d", "Ｘ２Ｄ", "X2D 状態", "x2d status"]) {
      expect(kind(text)).toBe("x2dStatus");
    }
  });

  it("starts and stops with or without a space", () => {
    for (const text of ["X2D 開始", "X2D開始", "x2d on", "X2D　開始", "X2D 監視開始"]) {
      expect(kind(text)).toBe("x2dStart");
    }
    for (const text of ["X2D 停止", "X2D停止", "x2d off", "x2d stop"]) {
      expect(kind(text)).toBe("x2dStop");
    }
  });

  it("runs a live test", () => {
    for (const text of ["X2D テスト", "X2Dテスト", "x2d test", "X2D 確認", "X2D 今すぐ確認"]) {
      expect(kind(text)).toBe("x2dTest");
    }
  });

  it("sets the interval within 1-60 minutes", () => {
    expect(resolveCommand("X2D 1分", TODAY)).toEqual({ kind: "x2dInterval", minutes: 1 });
    expect(resolveCommand("X2D 間隔 5", TODAY)).toEqual({ kind: "x2dInterval", minutes: 5 });
    expect(kind("X2D 0分")).toBe("x2dHelp");
    expect(kind("X2D 90分")).toBe("x2dHelp");
  });

  it("switches reminders on and off", () => {
    for (const text of ["X2D 再通知 ON", "x2d 再通知on", "X2D リマインド オン", "Ｘ２Ｄ 再通知 ＯＮ"]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "x2dRemind", on: true });
    }
    for (const text of ["X2D 再通知 OFF", "X2D リマインド オフ", "x2d remind off"]) {
      expect(resolveCommand(text, TODAY)).toEqual({ kind: "x2dRemind", on: false });
    }
    expect(kind("X2D 再通知")).toBe("x2dHelp");
  });

  it("acknowledges a restock notification", () => {
    for (const text of ["X2D 了解", "X2D 確認した", "x2d ok"]) {
      expect(kind(text)).toBe("x2dAck");
    }
    // 「確認」 alone still means "check now", not "I have seen it".
    expect(kind("X2D 確認")).toBe("x2dTest");
    // And outside the prefix none of this exists.
    expect(kind("了解")).toBe("unknown");
  });

  it("answers anything else after the prefix with the X2D help", () => {
    expect(kind("X2D って何?")).toBe("x2dHelp");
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
    // Text that merely starts with the same letters is not an X2D command.
    expect(kind("x2dx")).toBe("unknown");
  });

  it("reserves changes and live fetches for the registered user", () => {
    expect([...X2D_OWNER_COMMANDS].sort()).toEqual([
      "x2dAck",
      "x2dInterval",
      "x2dRemind",
      "x2dStart",
      "x2dStop",
      "x2dTest",
    ]);
    expect(X2D_OWNER_COMMANDS.has("x2dStatus")).toBe(false);
  });
});
