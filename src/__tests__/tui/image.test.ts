import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import { describe, expect, it } from "vitest";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";

import {
  buildOpenCommand,
  defaultImageWidth,
  defaultOpener,
  openMessageImages,
  parseImageRefs,
  renderImageBlock,
  resolveMessageImages,
  resolveLocalFile,
} from "../../tui/image.js";

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function tmpFile(name: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "employee-img-")), name);
}

function writePng(
  file: string,
  w: number,
  h: number,
  paint: (x: number, y: number) => [number, number, number],
): void {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const [r, g, b] = paint(x, y);
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
  }
  fs.writeFileSync(file, PNG.sync.write(png));
}

describe("tui images", () => {
  it("parses image refs and ignores malformed ones", () => {
    expect(parseImageRefs("Hello ![cat](c.png) and ![x](http://e/f.jpg)!")).toEqual([
      { alt: "cat", src: "c.png" },
      { alt: "x", src: "http://e/f.jpg" },
    ]);
    expect(parseImageRefs("![x](")).toEqual([]);
    expect(parseImageRefs("no images")).toEqual([]);
    const many = Array.from({ length: 9 }, (_, i) => `![a${i}](f${i}.png)`).join(" ");
    expect(parseImageRefs(many)).toHaveLength(8);
  });

  it("renders a PNG file as half-block art with a caption", async () => {
    const file = tmpFile("q.png");
    writePng(file, 4, 2, (x, y) => (y === 0 ? (x < 2 ? [255, 0, 0] : [0, 255, 0]) : [0, 0, 255]));
    const lines = await renderImageBlock("q", file, { maxCols: 8, maxRows: 8 });
    expect(lines).toHaveLength(2);
    expect(stripAnsi(lines[0])).toBe("▀▀▀▀");
    expect(lines[1]).toContain("🖼 q (4×2)");
  });

  it("renders a JPEG file as art", async () => {
    const file = tmpFile("r.jpg");
    const w = 6;
    const h = 4;
    const data = Buffer.alloc(w * h * 4, 255);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 255;
      data[i * 4 + 1] = 0;
      data[i * 4 + 2] = 0;
    }
    fs.writeFileSync(file, jpeg.encode({ data, width: w, height: h }, 90).data);
    const lines = await renderImageBlock("r", file, { maxCols: 8, maxRows: 8 });
    expect(lines).toHaveLength(3);
    expect(stripAnsi(lines[0])).toHaveLength(6);
    expect(lines[2]).toContain("(6×4)");
  });

  it("falls back to text on missing, corrupt, oversized, or huge-dim images", async () => {
    const missing = await renderImageBlock("ghost", "/nope/missing.png");
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("[image ghost:");

    const bad = tmpFile("bad.png");
    fs.writeFileSync(bad, "hello not an image");
    expect((await renderImageBlock("b", bad))[0]).toContain("unsupported format");

    const big = tmpFile("big.png");
    const buf = Buffer.alloc(6 * 1024 * 1024, 0);
    buf[0] = 0x89;
    buf[1] = 0x50;
    buf[2] = 0x4e;
    buf[3] = 0x47;
    fs.writeFileSync(big, buf);
    expect((await renderImageBlock("b", big))[0]).toContain("too large");

    const wide = tmpFile("wide.png");
    writePng(wide, 5000, 8, () => [1, 2, 3]);
    expect((await renderImageBlock("w", wide))[0]).toContain("bad dimensions");
  });

  it("scales large images into the caps", async () => {
    const file = tmpFile("big-red.png");
    writePng(file, 200, 100, () => [200, 0, 0]);
    const lines = await renderImageBlock("big", file, { maxCols: 64, maxRows: 30 });
    expect(lines.length).toBeLessThanOrEqual(31);
    for (const line of lines.slice(0, -1)) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(64);
    }
  });

  it("averages source pixels instead of point-sampling", async () => {
    const file = tmpFile("checker.png");
    writePng(file, 4, 2, (x) => (x % 2 === 0 ? [0, 0, 0] : [255, 255, 255]));
    const prev = chalk.level;
    chalk.level = 3;
    try {
      const lines = await renderImageBlock("c", file, { maxCols: 2, maxRows: 8 });
      expect(stripAnsi(lines[0])).toHaveLength(2);
      // Black + white averaged: mid gray, not noise.
      expect(lines[0]).toContain("38;2;128;128;128");
    } finally {
      chalk.level = prev;
    }
  });

  it("uses wide terminals up to 120 columns", () => {
    const prev = process.stdout.columns;
    (process.stdout as { columns?: number }).columns = 200;
    try {
      expect(defaultImageWidth()).toBe(120);
    } finally {
      (process.stdout as { columns?: number }).columns = prev;
    }
  });

  it("allows tall renders by default", async () => {
    const file = tmpFile("tall.png");
    writePng(file, 100, 400, () => [10, 20, 30]);
    const lines = await renderImageBlock("t", file);
    expect(lines.length).toBe(61);
  });

  it("replaces block-level image lines and leaves the rest untouched", async () => {
    const file = tmpFile("m.png");
    writePng(file, 2, 2, () => [0, 255, 0]);
    const out = await resolveMessageImages(`Intro\n![m](${file})\nOutro`);
    expect(out).toContain("▀");
    expect(out).toContain("Intro");
    expect(out).toContain("Outro");
    expect(out).not.toContain("![m]");

    const inline = `see ![m](${file}) here`;
    expect(await resolveMessageImages(inline)).toBe(inline);

    const plain = "just text";
    expect(await resolveMessageImages(plain)).toBe(plain);
  });

  it("builds the native viewer command per platform", () => {
    expect(buildOpenCommand("C:\\a\\b.png", "win32")).toEqual({
      cmd: "cmd",
      args: ["/c", "start", "", '"C:\\a\\b.png"'],
    });
    expect(buildOpenCommand("/tmp/a.png", "darwin")).toEqual({ cmd: "open", args: ["/tmp/a.png"] });
    expect(buildOpenCommand("/tmp/a.png", "linux")).toEqual({ cmd: "xdg-open", args: ["/tmp/a.png"] });
  });

  it("resolves local refs and skips remote URLs", () => {
    expect(resolveLocalFile("http://e/x.png")).toBeNull();
    expect(resolveLocalFile("rel.png")).toBe(path.resolve(process.cwd(), "rel.png"));
  });

  it("opens each unique local block image once, skips the rest, never throws", async () => {
    const f1 = tmpFile("o1.png");
    const f2 = tmpFile("o2.png");
    writePng(f1, 2, 2, () => [1, 2, 3]);
    writePng(f2, 2, 2, () => [1, 2, 3]);
    const calls: Array<{ cmd: string; args: string[] }> = [];
    await openMessageImages(
      `![a](${f1})\n![b](${f2})\n![a2](${f1})\n![web](http://e/x.png)\nsee ![in](${f1}) here\n![ghost](/nope/missing.png)`,
      { opener: (cmd, args) => calls.push({ cmd, args }), platform: "linux" },
    );
    expect(calls).toEqual([
      { cmd: "xdg-open", args: [f1] },
      { cmd: "xdg-open", args: [f2] },
    ]);
    await openMessageImages(`![a](${f1})`, {
      opener: () => {
        throw new Error("no viewer");
      },
    });
    expect(true).toBe(true);
  });

  it("swallows a missing viewer instead of crashing", async () => {
    defaultOpener("definitely-not-a-viewer-xyz", ["x.png"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(true).toBe(true);
  });

  it("shows the file path in the caption", async () => {
    const file = tmpFile("q.png");
    writePng(file, 4, 2, () => [9, 9, 9]);
    const lines = await renderImageBlock("q", file, { maxCols: 8, maxRows: 8 });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(file);
  });
});
