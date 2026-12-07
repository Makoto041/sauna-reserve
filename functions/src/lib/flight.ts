/**
 * Reader for the data a Next.js App Router page embeds in its HTML.
 *
 * The Bambu Lab store renders the product page on the server and ships the
 * props of every component as a "flight" stream: a series of
 * `self.__next_f.push([1,"..."])` script tags whose string chunks concatenate
 * into newline-separated rows of the form `<hex id>:<payload>`. A payload is
 * either JSON, or a tagged value such as `T<hex byte length>,<text>` for a long
 * string. Values refer to other rows as `"$<hex id>"`.
 *
 * Only the two things the stock check needs are implemented: splitting the
 * stream into rows and following references. Everything here is pure.
 */

const PUSH_PATTERN =
  /<script[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\)\s*<\/script>/g;

const ROW_ID_PATTERN = /^[0-9a-f]{1,8}$/;
const REFERENCE_PATTERN = /^\$([0-9a-f]{1,8})$/;

/** How many references deep `deref` will follow before giving up. */
const MAX_REFERENCE_DEPTH = 8;

export type FlightRows = Map<string, unknown>;

/**
 * Concatenates the flight chunks found in a page.
 *
 * @returns The raw stream, or "" when the page carries no flight data
 */
export function extractFlightPayload(html: string): string {
  const parts: string[] = [];
  for (const match of html.matchAll(PUSH_PATTERN)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue; // Not a data chunk we understand; other chunks still count.
    }
    if (
      Array.isArray(parsed) &&
      parsed[0] === 1 &&
      typeof parsed[1] === "string"
    ) {
      parts.push(parsed[1]);
    }
  }
  return parts.join("");
}

/**
 * Splits a flight stream into rows.
 *
 * Works on bytes rather than characters because a `T` row declares its length
 * in UTF-8 bytes and is *not* newline-terminated: the next row starts right
 * after it. Rows that are not JSON or text (module imports, hints) are skipped.
 */
export function parseFlightRows(payload: string): FlightRows {
  const rows: FlightRows = new Map();
  const bytes = Buffer.from(payload, "utf8");
  const COLON = 0x3a;
  const NEWLINE = 0x0a;
  const COMMA = 0x2c;
  const TEXT_TAG = 0x54; // "T"

  let pos = 0;
  while (pos < bytes.length) {
    const colon = bytes.indexOf(COLON, pos);
    if (colon === -1) {
      break;
    }
    const id = bytes.toString("latin1", pos, colon);
    if (!ROW_ID_PATTERN.test(id)) {
      // Lost sync (unknown row shape). Resume at the next line.
      const next = bytes.indexOf(NEWLINE, pos);
      if (next === -1) {
        break;
      }
      pos = next + 1;
      continue;
    }

    if (bytes[colon + 1] === TEXT_TAG) {
      const comma = bytes.indexOf(COMMA, colon + 2);
      const length =
        comma === -1
          ? NaN
          : parseInt(bytes.toString("latin1", colon + 2, comma), 16);
      if (comma !== -1 && Number.isFinite(length)) {
        const start = comma + 1;
        rows.set(id, bytes.toString("utf8", start, start + length));
        pos = start + length;
        continue;
      }
    }

    const newline = bytes.indexOf(NEWLINE, colon + 1);
    const end = newline === -1 ? bytes.length : newline;
    const first = bytes[colon + 1];
    // JSON values start with one of: { [ " digit - t f n
    if (
      first === 0x7b ||
      first === 0x5b ||
      first === 0x22 ||
      first === 0x2d ||
      (first >= 0x30 && first <= 0x39) ||
      first === 0x74 ||
      first === 0x66 ||
      first === 0x6e
    ) {
      try {
        rows.set(id, JSON.parse(bytes.toString("utf8", colon + 1, end)));
      } catch {
        // A tagged row that happens to start with one of those characters.
      }
    }
    pos = end + 1;
  }
  return rows;
}

/**
 * Follows `"$<id>"` references until a concrete value is reached.
 *
 * @returns The value, or undefined when a reference points at a row that is
 *   missing (so callers treat it as "could not read" rather than guessing)
 */
export function deref(rows: FlightRows, value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < MAX_REFERENCE_DEPTH; depth++) {
    if (typeof current !== "string") {
      return current;
    }
    const match = current.match(REFERENCE_PATTERN);
    if (!match) {
      return current;
    }
    if (!rows.has(match[1])) {
      return undefined;
    }
    current = rows.get(match[1]);
  }
  return undefined;
}

/** True for non-null, non-array objects. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Collects every object in the stream that satisfies a predicate, looking
 * inside nested props without following references (each row is visited once
 * on its own, so a referenced object is found where it is defined).
 */
export function findObjects(
  rows: FlightRows,
  predicate: (candidate: Record<string, unknown>) => boolean
): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    if (predicate(value)) {
      found.push(value);
    }
    for (const child of Object.values(value)) {
      visit(child);
    }
  };
  for (const value of rows.values()) {
    visit(value);
  }
  return found;
}
