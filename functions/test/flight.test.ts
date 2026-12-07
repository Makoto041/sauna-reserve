import { describe, it, expect } from "vitest";
import {
  deref,
  extractFlightPayload,
  findObjects,
  parseFlightRows,
} from "../src/lib/flight.js";

function page(...chunks: string[]): string {
  return chunks
    .map((chunk) => `<script>self.__next_f.push(${JSON.stringify([1, chunk])})</script>`)
    .join("");
}

describe("extractFlightPayload", () => {
  it("joins the data chunks in order", () => {
    expect(extractFlightPayload(page('1:{"a"', ':1}\n'))).toBe('1:{"a":1}\n');
  });

  it("ignores bootstrap pushes that carry no data string", () => {
    const html = `<script>self.__next_f.push([0])</script>${page("1:1\n")}`;
    expect(extractFlightPayload(html)).toBe("1:1\n");
  });

  it("returns an empty string for a page without flight data", () => {
    expect(extractFlightPayload("<html><body>blocked</body></html>")).toBe("");
  });
});

describe("parseFlightRows", () => {
  it("reads JSON rows and skips module rows", () => {
    const rows = parseFlightRows('1:{"a":1}\n2:I[3657,["x"],"Y"]\n3:["$1"]\n');
    expect(rows.get("1")).toEqual({ a: 1 });
    expect(rows.has("2")).toBe(false);
    expect(rows.get("3")).toEqual(["$1"]);
  });

  it("reads text rows by UTF-8 byte length, without a trailing newline", () => {
    // "税込" is 6 bytes; the next row starts immediately after the text.
    const text = "税込\n1:x";
    const length = Buffer.byteLength(text, "utf8").toString(16);
    const rows = parseFlightRows(`a:T${length},${text}b:{"ok":true}\n`);
    expect(rows.get("a")).toBe(text);
    expect(rows.get("b")).toEqual({ ok: true });
  });

  it("recovers after a line it cannot parse", () => {
    const rows = parseFlightRows('garbage without id\n1:{"a":1}\n');
    expect(rows.get("1")).toEqual({ a: 1 });
  });
});

describe("deref", () => {
  const rows = parseFlightRows('1:"$2"\n2:{"v":1}\n3:"$9"\n');

  it("follows references to the value", () => {
    expect(deref(rows, "$1")).toEqual({ v: 1 });
  });

  it("returns undefined for a reference to a missing row", () => {
    expect(deref(rows, "$3")).toBeUndefined();
  });

  it("leaves non-reference strings and lazy markers alone", () => {
    expect(deref(rows, "$L1f")).toBe("$L1f");
    expect(deref(rows, "plain")).toBe("plain");
    expect(deref(rows, null)).toBeNull();
  });
});

describe("findObjects", () => {
  it("finds matching objects nested inside component props", () => {
    const rows = parseFlightRows(
      '1:["$","div",null,{"children":{"seoCode":"x2d","n":1}}]\n2:{"seoCode":"other"}\n'
    );
    expect(findObjects(rows, (o) => o.seoCode === "x2d")).toEqual([
      { seoCode: "x2d", n: 1 },
    ]);
  });
});
