/**
 * Command parsing for the LINE bot.
 *
 * Kept separate from the webhook handler so the whole command surface can be
 * unit-tested without constructing Cloud Functions handlers.
 */

export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 60;

/* ------------------------------------------------------------------ *
 * Date parsing
 * ------------------------------------------------------------------ */

/** Formats y/m/d as YYYY-MM-DD, or null when the calendar date does not exist. */
function toIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null; // e.g. 2/30
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Parses a date the user typed and returns YYYY-MM-DD.
 *
 * Accepts "1/15", "01-15", "1月15日", "2027/1/15", "2027-01-15". When the year
 * is omitted it resolves to the next occurrence, so "1/15" sent in August means
 * next January rather than a date eight months in the past.
 *
 * @param input - Raw token
 * @param today - Today's date in JST (YYYY-MM-DD)
 */
export function parseDate(input: string, today: string): string | null {
  const trimmed = input.trim();

  const withYear = trimmed.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (withYear) {
    return toIsoDate(+withYear[1], +withYear[2], +withYear[3]);
  }

  const monthDay =
    trimmed.match(/^(\d{1,2})[/-](\d{1,2})$/) ??
    trimmed.match(/^(\d{1,2})月(\d{1,2})日?$/);
  if (!monthDay) {
    return null;
  }

  const month = +monthDay[1];
  const day = +monthDay[2];
  const currentYear = parseInt(today.slice(0, 4), 10);
  const thisYear = toIsoDate(currentYear, month, day);
  if (thisYear && thisYear >= today) {
    return thisYear;
  }
  return toIsoDate(currentYear + 1, month, day);
}

/**
 * Parses a whole message as a list of dates.
 *
 * Every token must be a date; otherwise the message is not a date command at
 * all (so "8/23は空いてますか?" is not silently treated as an add).
 *
 * @returns Sorted unique dates, or an empty array when the text is not a date list
 */
export function parseMultipleDates(input: string, today: string): string[] {
  // \u3000 is the full-width space: phones insert it when typing Japanese.
  const parts = input
    .split(/[\s,、\u3000]+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return [];
  }

  const dates = new Set<string>();
  for (const part of parts) {
    const parsed = parseDate(part, today);
    if (!parsed) {
      return [];
    }
    dates.add(parsed);
  }

  return [...dates].sort();
}

/**
 * Commands that change the shared watch configuration.
 *
 * The rich menu is the default for every user of the channel, so these are now
 * one tap away for anyone who adds the bot — while line/target holds a single
 * recipient. The webhook refuses them when someone else is registered.
 */
export const MUTATING_COMMANDS: ReadonlySet<Command["kind"]> = new Set([
  "start",
  "stop",
  "add",
  "del",
  "clear",
  "interval",
  "night",
]);

/**
 * Stock-watch commands reserved for the registered user, for the same reason.
 * Looking at the list is open; anything that changes an item, or makes the
 * bot request a store page on demand, is not.
 */
export const STOCK_OWNER_COMMANDS: ReadonlySet<Command["kind"]> = new Set([
  "stockLookup",
  "stockAddVariant",
  "stockAddBulk",
  "stockStart",
  "stockStop",
  "stockDelete",
  "stockTest",
  "stockAck",
  "stockMaxPrice",
  "stockDeadline",
  "stockInterval",
  "stockRemind",
]);

/**
 * Splits requested dates into ones still worth monitoring and ones already
 * gone. An explicit year ("2020/1/1") or a date picker built on an earlier day
 * can both hand us a past date, which the scheduler would only prune later.
 *
 * @param dates - YYYY-MM-DD dates
 * @param today - Today's date in JST
 */
export function splitPastDates(
  dates: string[],
  today: string
): { future: string[]; past: string[] } {
  return {
    future: dates.filter((date) => date >= today),
    past: dates.filter((date) => date < today),
  };
}

/* ------------------------------------------------------------------ *
 * Command resolution
 * ------------------------------------------------------------------ */

export type Command =
  | { kind: "register" }
  /** Produced by the follow event, never by resolveCommand. */
  | { kind: "follow" }
  | { kind: "start" }
  | { kind: "stop" }
  | { kind: "status" }
  | { kind: "help" }
  | { kind: "clear" }
  | { kind: "delmenu" }
  | { kind: "del"; date: string }
  | { kind: "add"; dates: string[] }
  | { kind: "interval"; minutes: number }
  | { kind: "intervalOutOfRange" }
  | { kind: "night"; on: boolean }
  | { kind: "badDate" }
  /** Stock watch — independent of the sauna watch above. */
  | { kind: "stockList" }
  | { kind: "stockHelp" }
  /** A product link: show what can be watched on that page. */
  | { kind: "stockLookup"; url: string; filter: string }
  | { kind: "stockAddVariant"; url: string; skuId: string }
  | { kind: "stockAddBulk"; url: string; quantity: number; percent: number }
  | { kind: "stockShow"; id: string }
  | { kind: "stockStart"; id: string }
  | { kind: "stockStop"; id: string }
  | { kind: "stockDelete"; id: string }
  | { kind: "stockTest"; id: string }
  /** 「確認した」: stop repeating a notification. Without an id: all of them. */
  | { kind: "stockAck"; id?: string }
  | { kind: "stockMaxPrice"; id: string; yen: number | null }
  /** `date` is the last day to monitor (YYYY-MM-DD), or null for no end. */
  | { kind: "stockDeadline"; id: string; date: string | null }
  | { kind: "stockInterval"; id: string; minutes: number }
  /** Repeat the notification until acknowledged (opt-in). */
  | { kind: "stockRemind"; id: string; on: boolean }
  | { kind: "unknown" };

const KEYWORDS: Record<string, Command> = {
  start: { kind: "register" },
  登録: { kind: "register" },
  on: { kind: "start" },
  開始: { kind: "start" },
  監視開始: { kind: "start" },
  off: { kind: "stop" },
  停止: { kind: "stop" },
  監視停止: { kind: "stop" },
  status: { kind: "status" },
  状態: { kind: "status" },
  clear: { kind: "clear" },
  全削除: { kind: "clear" },
  削除: { kind: "delmenu" },
  help: { kind: "help" },
  menu: { kind: "help" },
  ヘルプ: { kind: "help" },
  使い方: { kind: "help" },
  メニュー: { kind: "help" },
  // People who are stuck rarely type the exact command name.
  はじめて: { kind: "help" },
  初めて: { kind: "help" },
  わからない: { kind: "help" },
  分からない: { kind: "help" },
  わかりません: { kind: "help" },
  教えて: { kind: "help" },
  "?": { kind: "help" },
  "？": { kind: "help" },
  夜間停止: { kind: "night", on: true },
  "24時間監視": { kind: "night", on: false },
};

/**
 * Everything for the stock watch sits behind one prefix, so it can never be
 * mistaken for a sauna command (a bare 「開始」 still starts the sauna watch,
 * exactly as before). `x2d` is the prefix of the feature's first version.
 */
const STOCK_PREFIX =
  /^(?:(?:入荷監視|入荷|在庫監視)\s*|(?:restock|x2d)(?:\s+|$|(?=[^a-z0-9])))(.*)$/is;

const STOCK_LIST_WORDS = new Set(["", "一覧", "状態", "list", "status"]);
const STOCK_HELP_WORDS = new Set(["使い方", "ヘルプ", "help", "?"]);
const STOCK_ACK_WORDS = new Set(["了解", "確認した", "ok", "ack"]);
const STOCK_ITEM_WORDS: Record<string, "stockShow" | "stockStart" | "stockStop" | "stockDelete" | "stockTest" | "stockAck"> = {
  "": "stockShow",
  状態: "stockShow",
  status: "stockShow",
  開始: "stockStart",
  監視開始: "stockStart",
  on: "stockStart",
  start: "stockStart",
  停止: "stockStop",
  監視停止: "stockStop",
  off: "stockStop",
  stop: "stockStop",
  削除: "stockDelete",
  delete: "stockDelete",
  テスト: "stockTest",
  確認: "stockTest",
  今すぐ確認: "stockTest",
  test: "stockTest",
  了解: "stockAck",
  確認した: "stockAck",
  ok: "stockAck",
  ack: "stockAck",
};
const STOCK_NONE_WORDS = new Set(["なし", "無し", "解除", "none", "off"]);

/** Largest price limit accepted: anything above is a typo, not a budget. */
const MAX_PRICE_LIMIT_YEN = 100_000_000;

/** Settings of one item: everything after "入荷 <番号>". */
function resolveStockItemCommand(
  id: string,
  rest: string,
  today: string
): Command {
  const word = rest.toLowerCase();
  if (Object.hasOwn(STOCK_ITEM_WORDS, word)) {
    return { kind: STOCK_ITEM_WORDS[word], id };
  }
  const remind = word.match(/^(?:再通知|リマインド|remind)\s*(on|off|オン|オフ)$/);
  if (remind) {
    return { kind: "stockRemind", id, on: remind[1] === "on" || remind[1] === "オン" };
  }
  const interval = word.match(/^(?:間隔\s*)?(\d+)\s*分$|^間隔\s*(\d+)$/);
  if (interval) {
    const minutes = parseInt(interval[1] ?? interval[2], 10);
    return minutes >= MIN_INTERVAL_MINUTES && minutes <= MAX_INTERVAL_MINUTES
      ? { kind: "stockInterval", id, minutes }
      : { kind: "stockHelp" };
  }
  const limit = word.match(/^(?:上限|上限価格|予算)\s*(.+)$/);
  if (limit) {
    const value = limit[1].trim();
    if (STOCK_NONE_WORDS.has(value)) {
      return { kind: "stockMaxPrice", id, yen: null };
    }
    const amount = value.match(/^[¥￥]?\s*(\d[\d,]*)\s*円?$/);
    const yen = amount ? parseInt(amount[1].replace(/,/g, ""), 10) : NaN;
    return yen > 0 && yen <= MAX_PRICE_LIMIT_YEN
      ? { kind: "stockMaxPrice", id, yen }
      : { kind: "stockHelp" };
  }
  const deadline = word.match(/^(?:期限|まで)\s*(.+)$/);
  if (deadline) {
    const value = deadline[1].trim().replace(/まで$/, "");
    if (STOCK_NONE_WORDS.has(value)) {
      return { kind: "stockDeadline", id, date: null };
    }
    const date = parseDate(value, today);
    return date && date >= today
      ? { kind: "stockDeadline", id, date }
      : { kind: "stockHelp" };
  }
  return { kind: "stockHelp" };
}

/**
 * Resolves the "入荷 ..." family.
 *
 * @returns null when the text is not a stock-watch command at all
 */
function resolveStockCommand(rawText: string, today: string): Command | null {
  // NFKC folds full-width letters and digits and the ideographic space. Case
  // is kept: what follows may be a URL.
  const match = rawText.normalize("NFKC").match(STOCK_PREFIX);
  if (!match) {
    return null;
  }
  const rest = match[1].trim();
  const word = rest.toLowerCase();
  if (STOCK_LIST_WORDS.has(word)) {
    return { kind: "stockList" };
  }
  if (STOCK_HELP_WORDS.has(word)) {
    return { kind: "stockHelp" };
  }
  if (STOCK_ACK_WORDS.has(word)) {
    return { kind: "stockAck" };
  }

  const tokens = rest.split(/\s+/);
  // "追加 <URL> <SKU ID>" / "追加 <URL> まとめ買い <数量> <割引率>": what the
  // buttons of a listing card send.
  if ((tokens[0] === "追加" || tokens[0].toLowerCase() === "add") && tokens.length >= 3) {
    const url = tokens[1];
    if (!/^https:\/\//i.test(url)) {
      return { kind: "stockHelp" };
    }
    if (tokens.length === 3 && /^[0-9A-Za-z_-]{1,64}$/.test(tokens[2])) {
      return { kind: "stockAddVariant", url, skuId: tokens[2] };
    }
    if (
      tokens.length === 5 &&
      (tokens[2] === "まとめ買い" || tokens[2].toLowerCase() === "bulk") &&
      /^\d{1,3}$/.test(tokens[3]) &&
      /^\d{1,2}%?$/.test(tokens[4])
    ) {
      const quantity = parseInt(tokens[3], 10);
      const percent = parseInt(tokens[4], 10);
      return quantity >= 2 && quantity <= 100 && percent >= 1 && percent <= 95
        ? { kind: "stockAddBulk", url, quantity, percent }
        : { kind: "stockHelp" };
    }
    return { kind: "stockHelp" };
  }
  // A link: show what that page offers. Further words narrow the list.
  if (/^https?:\/\//i.test(tokens[0])) {
    return {
      kind: "stockLookup",
      url: tokens[0],
      filter: tokens.slice(1).join(" "),
    };
  }
  // "<番号> ...": one item.
  const item = rest.match(/^#?(\d{1,2})(?:\s+(.*))?$/s);
  if (item) {
    return resolveStockItemCommand(
      String(parseInt(item[1], 10)),
      (item[2] ?? "").trim(),
      today
    );
  }
  return { kind: "stockHelp" };
}

/**
 * Maps a typed message to a command.
 *
 * @param rawText - The user's message, already trimmed
 * @param today - Today's date in JST
 */
export function resolveCommand(rawText: string, today: string): Command {
  const stock = resolveStockCommand(rawText, today);
  if (stock) {
    return stock;
  }

  // hasOwn, not a bare lookup: "constructor" and "__proto__" would otherwise
  // resolve through the prototype chain into a bogus command object.
  const key = rawText.toLowerCase();
  if (Object.hasOwn(KEYWORDS, key)) {
    return KEYWORDS[key];
  }

  const interval = rawText.match(
    /^(?:間隔\s*(\d+)分?|interval\s*(\d+)|(\d+)分)$/i
  );
  if (interval) {
    const minutes = parseInt(interval[1] ?? interval[2] ?? interval[3], 10);
    return minutes >= MIN_INTERVAL_MINUTES && minutes <= MAX_INTERVAL_MINUTES
      ? { kind: "interval", minutes }
      : { kind: "intervalOutOfRange" };
  }

  const remove = rawText.match(/^削除\s*(.+)$/);
  if (remove) {
    const date = parseDate(remove[1], today);
    return date ? { kind: "del", date } : { kind: "badDate" };
  }

  const dates = parseMultipleDates(rawText, today);
  if (dates.length > 0) {
    return { kind: "add", dates };
  }

  return { kind: "unknown" };
}

