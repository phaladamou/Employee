import { describe, expect, it } from "vitest";

import { truncateText } from "../../agent/truncate.js";

describe("truncateText", () => {
  it("leaves short text untouched", () => {
    expect(truncateText("hello", 100)).toBe("hello");
  });

  it("cuts at a word boundary with an ellipsis", () => {
    expect(truncateText("un deux trois quatre cinq", 12)).toBe("un deux…");
  });

  it("prefers sentence boundaries", () => {
    const out = truncateText("First sentence. Second part here.", 22);
    expect(out).toBe("First sentence.…");
  });

  it("never ends mid-word", () => {
    // Naive slice(0, 12) would give "Certaines i" — cut mid-word.
    expect(truncateText("Certaines informations importantes", 12)).toBe("Certaines…");
  });
});
