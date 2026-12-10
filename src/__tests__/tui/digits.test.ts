import { describe, expect, it } from "vitest";

import { bigDigits } from "../../tui/digits.js";

describe("bigDigits", () => {
  it("renders three rows", () => {
    const rows = bigDigits("12");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe("     _");
    expect(rows[1]).toBe("  |  _|");
    expect(rows[2]).toBe("  | |_");
  });

  it("blanks unknown chars", () => {
    expect(bigDigits("a")).toEqual(["", "", ""]);
  });
});
