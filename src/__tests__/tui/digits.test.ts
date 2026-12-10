import { describe, expect, it } from "vitest";

import { bigText } from "../../tui/digits.js";

describe("bigText", () => {
  it("renders three block rows", () => {
    const rows = bigText("hi");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe("█ █ ███");
    expect(rows[1]).toBe("███  █");
    expect(rows[2]).toBe("█ █ ███");
  });

  it("blanks unknown chars", () => {
    expect(bigText("?")).toEqual(["", "", ""]);
  });
});
