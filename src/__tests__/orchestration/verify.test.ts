import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildArtifactCheckCommand,
  extractArtifactPaths,
  parseArtifactCheck,
  verifyArtifacts,
} from "../../orchestration/verify.js";

describe("extractArtifactPaths", () => {
  it("finds absolute paths and strips trailing punctuation", () => {
    expect(extractArtifactPaths("Create /tmp/a.txt and /tmp/b/c, then list /tmp.")).toEqual([
      "/tmp/a.txt",
      "/tmp/b/c",
      "/tmp",
    ]);
  });

  it("ignores versions, ratios and URLs", () => {
    expect(extractArtifactPaths("Bump 0.2.11, ratio 1/2, see https://x.io/y for details.")).toEqual([]);
  });

  it("caps at 10 paths", () => {
    const mission = Array.from({ length: 15 }, (_, i) => `/tmp/f${i}`).join(" ");
    expect(extractArtifactPaths(mission)).toHaveLength(10);
  });

  it("skips glob patterns instead of truncating them", () => {
    expect(extractArtifactPaths("Create /tmp/q1.txt then list /tmp/q*.txt and /tmp/q?.txt")).toEqual([
      "/tmp/q1.txt",
    ]);
  });

  it("finds windows absolute paths", () => {
    expect(extractArtifactPaths("Write C:\\Users\\Dell\\a.md please.")).toEqual(["C:\\Users\\Dell\\a.md"]);
    expect(extractArtifactPaths("Check C:/data/b.txt!")).toEqual(["C:/data/b.txt"]);
  });

  it("resolves bare names after fichier/file against the workdir", () => {
    expect(extractArtifactPaths("sauvegarde dans le fichier description-ecran")).toEqual([
      path.resolve("description-ecran"),
    ]);
    expect(extractArtifactPaths("write the file notes/rapport.md")).toEqual([path.resolve("notes/rapport.md")]);
  });

  it("does not mistake profile for file", () => {
    expect(extractArtifactPaths("Check the user profile for details")).toEqual([]);
  });

  it("finds names after write verbs", () => {
    expect(extractArtifactPaths("puis écris ecran-analyse.md avec le reste")).toEqual([
      path.resolve("ecran-analyse.md"),
    ]);
    expect(extractArtifactPaths("write rapport-final.md now")).toEqual([path.resolve("rapport-final.md")]);
    expect(extractArtifactPaths("create serpent-jeu today")).toEqual([path.resolve("serpent-jeu")]);
    expect(extractArtifactPaths("écris moi un poème")).toEqual([]);
    expect(extractArtifactPaths("write a short summary")).toEqual([]);
  });

  it("finds names after dans and cree", () => {
    expect(extractArtifactPaths("Crée dans serpent-jeu un jeu")).toEqual([path.resolve("serpent-jeu")]);
    expect(extractArtifactPaths("range dans le dossier archive-2024")).toEqual([path.resolve("archive-2024")]);
    expect(extractArtifactPaths("crée un jeu amusant")).toEqual([]);
  });

  it("ignores plain words after fichier, keeps file-ish and quoted names", () => {
    expect(extractArtifactPaths("regroupe les fichiers par type")).toEqual([]);
    expect(extractArtifactPaths("écris un fichier texte s'il te plaît")).toEqual([]);
    expect(extractArtifactPaths("lis le fichier 'rapport'")).toEqual([path.resolve("rapport")]);
    expect(extractArtifactPaths("sauvegarde dans le fichier description-ecran")).toEqual([
      path.resolve("description-ecran"),
    ]);
  });
});

describe("buildArtifactCheckCommand", () => {
  it("checks existence and quotes paths", () => {
    const cmd = buildArtifactCheckCommand(["/tmp/a.txt"]);
    expect(cmd).toContain("'/tmp/a.txt'");
    expect(cmd).toContain('echo "OK /tmp/a.txt"');
    expect(cmd).toContain('echo "MISSING /tmp/a.txt"');
  });

  it("builds a powershell check on win32", () => {
    const cmd = buildArtifactCheckCommand(["C:\\a\\b.txt"], "win32");
    expect(cmd).toContain("powershell -NoProfile");
    expect(cmd).toContain("Test-Path");
    expect(cmd).toContain("MISSING C:\\a\\b.txt");
  });
});

describe("parseArtifactCheck", () => {
  it("collects missing and empty entries", () => {
    expect(parseArtifactCheck("OK /tmp/a\nMISSING /tmp/b\nEMPTY /tmp/c\n")).toEqual({
      missing: ["/tmp/b"],
      empty: ["/tmp/c"],
    });
  });
});

describe("verifyArtifacts", () => {
  it("reports clean when the check output proves every path", async () => {
    const local = { exec: async () => ({ stdout: "OK /tmp/a\nOK /tmp/b\n", stderr: "", exitCode: 0 }) };
    const out = await verifyArtifacts(local as never, "Create /tmp/a and /tmp/b");
    expect(out).toEqual({ checked: 2, problems: [] });
  });

  it("lists missing and empty paths as problems", async () => {
    const local = { exec: async () => ({ stdout: "OK /tmp/a\nMISSING /tmp/b\nEMPTY /tmp/c\n", stderr: "", exitCode: 0 }) };
    const out = await verifyArtifacts(local as never, "Create /tmp/a /tmp/b /tmp/c");
    expect(out.checked).toBe(3);
    expect(out.problems).toEqual(["missing /tmp/b", "empty /tmp/c"]);
  });

  it("checks nothing when the mission names no path", async () => {
    let calls = 0;
    const local = {
      exec: async () => {
        calls += 1;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const out = await verifyArtifacts(local as never, "Summarize the news");
    expect(out).toEqual({ checked: 0, problems: [] });
    expect(calls).toBe(0);
  });

  it("throws when the check itself fails", async () => {
    const local = {
      exec: async () => {
        throw new Error("shell gone");
      },
    };
    await expect(verifyArtifacts(local as never, "Create /tmp/a")).rejects.toThrow("shell gone");
  });
});
