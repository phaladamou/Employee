import { describe, expect, it } from "vitest";

import { checkCapabilities, formatMissingCapabilities } from "../../config/capabilities.js";

describe("checkCapabilities", () => {
  it("reports everything missing on an empty env", () => {
    const all = checkCapabilities({});
    expect(all).toHaveLength(3);
    expect(all.every((c) => !c.ok)).toBe(true);
    const lines = formatMissingCapabilities(all);
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).toContain("EMPLOYEE_API_KEY");
    expect(lines.join("\n")).toContain("TAVILY_API_KEY");
    expect(lines.join("\n")).toContain("GITHUB_TOKEN");
  });

  it("reports ok when keys are present", () => {
    const all = checkCapabilities({
      EMPLOYEE_API_KEY: "k",
      TAVILY_API_KEY: "t",
      GITHUB_TOKEN: "g",
    });
    expect(all.every((c) => c.ok)).toBe(true);
    expect(formatMissingCapabilities(all)).toEqual([]);
  });

  it("treats blank values as missing", () => {
    const all = checkCapabilities({ EMPLOYEE_API_KEY: "   " });
    expect(all.find((c) => c.name === "inference")?.ok).toBe(false);
  });
});
