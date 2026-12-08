import { describe, expect, it } from "vitest";
import {
  availableCapabilities,
  buildSuggestionsPrompt,
  MAX_SUGGESTIONS,
  parseSuggestions,
} from "../../orchestration/suggestions.js";

describe("parseSuggestions", () => {
  it("parses a numbered list", () => {
    expect(parseSuggestions("1. Do A\n2. Do B\n3. Do C")).toEqual(["Do A", "Do B", "Do C"]);
  });

  it("parses dashed and bullet lists", () => {
    expect(parseSuggestions("- Do A\n* Do B\n• Do C")).toEqual(["Do A", "Do B", "Do C"]);
  });

  it("caps at MAX_SUGGESTIONS and skips blanks", () => {
    const out = parseSuggestions("1. A\n\n2. B\n3. C\n4. D");
    expect(out).toHaveLength(MAX_SUGGESTIONS);
    expect(out).toEqual(["A", "B", "C"]);
  });

  it("returns [] for empty text", () => {
    expect(parseSuggestions("\n  \n")).toEqual([]);
  });
});

describe("buildSuggestionsPrompt", () => {
  it("mentions mission, outcome and result count", () => {
    const p = buildSuggestionsPrompt("Create X", "completed", ["ok"]);
    expect(p).toContain("Create X");
    expect(p).toContain("completed");
    expect(p).toContain("ok");
  });

  it("marks unfinished outcomes", () => {
    const p = buildSuggestionsPrompt("Create X", "unfinished", []);
    expect(p).toContain("ended without completing");
  });

  it("grounds suggestions in the agent answer", () => {
    const p = buildSuggestionsPrompt("bonjour", "completed", [], "Bonjour ! Que puis-je faire ?");
    expect(p).toContain("Agent answered");
    expect(p).toContain("Que puis-je faire");
    expect(p).toContain("continue this conversation");
  });

  it("lists real capabilities to keep suggestions feasible", () => {
    const p = buildSuggestionsPrompt("bonjour", "completed", [], "Bonjour !", ["exec", "read_file"]);
    expect(p).toContain("exec, read_file");
    expect(p).toContain("never suggest the impossible");
  });

  it("filters out tools without a backend", () => {
    expect(availableCapabilities(["exec", "list_sandboxes", "expose_port", "read_file"])).toEqual([
      "exec",
      "read_file",
    ]);
  });
});
