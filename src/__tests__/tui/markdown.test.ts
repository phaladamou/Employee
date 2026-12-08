import { describe, expect, it } from "vitest";

import { parseInlineMarkdown, parseTableBlock, tableWidths } from "../../tui/markdown.js";

describe("parseInlineMarkdown", () => {
  it("parses bold", () => {
    const segs = parseInlineMarkdown("Do **Exécuter des tâches** now");
    expect(segs).toHaveLength(3);
    expect(segs[1]).toMatchObject({ text: "Exécuter des tâches", bold: true });
  });

  it("parses italic, code and strike", () => {
    const segs = parseInlineMarkdown("*it* `code` ~~gone~~");
    expect(segs.map((s) => s.text)).toEqual(["it", " ", "code", " ", "gone"]);
    expect(segs[0].italic).toBe(true);
    expect(segs[2].code).toBe(true);
    expect(segs[4].strike).toBe(true);
  });

  it("leaves unclosed markers literal", () => {
    expect(parseInlineMarkdown("a **oops").map((s) => s.text).join("")).toBe("a **oops");
    expect(parseInlineMarkdown("5 * 3 = 15").map((s) => s.text).join("")).toBe("5 * 3 = 15");
  });

  it("does not treat code spans as markdown", () => {
    const segs = parseInlineMarkdown("`**not bold**`");
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ text: "**not bold**", code: true, bold: false });
  });

  it("nests bold and italic", () => {
    const segs = parseInlineMarkdown("**bold and *both* styles**");
    const both = segs.find((s) => s.text === "both");
    expect(both).toMatchObject({ bold: true, italic: true });
  });

  it("keeps snake_case untouched", () => {
    const text = "use my_variable_name here";
    expect(parseInlineMarkdown(text).map((s) => s.text).join("")).toBe(text);
  });
});

describe("parseTableBlock", () => {
  it("parses header, delimiter, and rows", () => {
    const parsed = parseTableBlock(["| A | B |", "|---|---|", "| 1 | 2 |", "| 3 | 4 |", "after"]);
    expect(parsed?.table.header).toEqual(["A", "B"]);
    expect(parsed?.table.rows).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
    expect(parsed?.consumed).toBe(4);
  });

  it("rejects non-tables", () => {
    expect(parseTableBlock(["| A |", "not a delimiter"])).toBeNull();
    expect(parseTableBlock(["plain"])).toBeNull();
    expect(parseTableBlock(["| only one line |"])).toBeNull();
  });

  it("computes capped column widths", () => {
    const widths = tableWidths({ header: ["H"], rows: [["x".repeat(100)]] });
    expect(widths).toEqual([42]);
  });
});
