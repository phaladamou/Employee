import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PNG } from "pngjs";

import {
  decodePng,
  downscalePx,
  encodePng,
  overlayGrid,
  readPngDimensions,
} from "../../agent/screenshot-grid.js";
import { createBuiltinTools, executeTool } from "../../agent/tools.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

function solidPng(w: number, h: number, r: number, g: number, b: number): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    png.data[i * 4] = r;
    png.data[i * 4 + 1] = g;
    png.data[i * 4 + 2] = b;
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

function pixelOf(px: { width: number; data: Buffer }, x: number, y: number): [number, number, number] {
  const i = (y * px.width + x) * 4;
  return [px.data[i], px.data[i + 1], px.data[i + 2]];
}

describe("screenshot grid", () => {
  it("reads PNG dimensions from the header, rejects garbage", () => {
    expect(readPngDimensions(solidPng(200, 120, 1, 2, 3))).toEqual({ width: 200, height: 120 });
    expect(readPngDimensions(Buffer.from("hello not an image"))).toBeNull();
    expect(readPngDimensions(Buffer.alloc(10))).toBeNull();
  });

  it("draws red lines every step and leaves other pixels alone", () => {
    const px = decodePng(solidPng(300, 200, 0, 0, 0));
    overlayGrid(px, 100);
    expect(pixelOf(px, 100, 50)).toEqual([255, 0, 0]);
    expect(pixelOf(px, 50, 100)).toEqual([255, 0, 0]);
    expect(pixelOf(px, 50, 50)).toEqual([0, 0, 0]);
  });

  it("labels axes with readable white digits", () => {
    const px = decodePng(solidPng(300, 200, 0, 0, 0));
    overlayGrid(px, 100);
    let white = 0;
    for (let y = 0; y < 9; y++) {
      for (let x = 99; x < 118; x++) {
        const [r, g, b] = pixelOf(px, x, y);
        if (r === 255 && g === 255 && b === 255) white += 1;
      }
    }
    expect(white).toBeGreaterThan(10);
  });

  it("never crashes on tiny images", () => {
    const px = decodePng(solidPng(1, 1, 9, 9, 9));
    expect(() => overlayGrid(px)).not.toThrow();
    expect(px.width).toBe(1);
  });

  it("round-trips through encode", () => {
    const px = decodePng(solidPng(300, 200, 4, 5, 6));
    overlayGrid(px, 100);
    const back = decodePng(encodePng(px));
    expect(back.width).toBe(300);
    expect(back.height).toBe(200);
    expect(pixelOf(back, 200, 150)).toEqual([255, 0, 0]);
  });

  it("screenshot tool attaches the grid copy with dimensions", async () => {
    const tools = createBuiltinTools("test");
    const buf = solidPng(300, 200, 10, 20, 30);
    const local = { screenshot: async () => buf };
    const res = await executeTool("screenshot", {}, tools, toolCtx(local));
    expect(res.error || "").toBe("");
    expect(res.result).toContain("Screenshot saved: ");
    expect(res.result).toContain("300×200 pixels");
    expect(res.result).toContain("coordinate overlay");
    expect(res.result).toContain("last-screenshot.png");
    const gridPath = /Screenshot saved: (\S+)/.exec(res.result)?.[1] as string;
    expect(fs.existsSync(gridPath)).toBe(true);
    expect(readPngDimensions(fs.readFileSync(gridPath))).toEqual({ width: 300, height: 200 });
    fs.unlinkSync(gridPath);
    fs.rmSync(path.join(process.cwd(), "last-screenshot.png"), { force: true });
  });

  it("downscales wide images, never upscales", () => {
    const big = decodePng(solidPng(400, 200, 200, 0, 0));
    const small = downscalePx(big, 100);
    expect(small.width).toBe(100);
    expect(small.height).toBe(50);
    expect(pixelOf(small, 0, 0)).toEqual([200, 0, 0]);
    const tiny = decodePng(solidPng(60, 40, 1, 2, 3));
    const kept = downscalePx(tiny, 800);
    expect(kept.width).toBe(60);
    expect(kept.height).toBe(40);
  });

  it("labels show true pixels on a shrunk copy", () => {
    const px = decodePng(solidPng(200, 100, 0, 0, 0));
    overlayGrid(px, 50, 2);
    expect(pixelOf(px, 50, 60)).toEqual([255, 0, 0]);
    let white = 0;
    for (let y = 0; y < 9; y++) {
      for (let x = 50; x < 68; x++) {
        const [r, g, b] = pixelOf(px, x, y);
        if (r === 255 && g === 255 && b === 255) white += 1;
      }
    }
    expect(white).toBeGreaterThan(10);
  });

  it("screenshot tool downsizes big captures and states both sizes", async () => {
    const tools = createBuiltinTools("test");
    const buf = solidPng(1600, 900, 10, 20, 30);
    const local = { screenshot: async () => buf };
    const res = await executeTool("screenshot", {}, tools, toolCtx(local));
    expect(res.error || "").toBe("");
    expect(res.result).toContain("1600×900 pixels");
    expect(res.result).toContain("800×450");
    expect(res.result).toContain("TRUE pixels");
    const gridPath = /Screenshot saved: (\S+)/.exec(res.result)?.[1] as string;
    expect(readPngDimensions(fs.readFileSync(gridPath))).toEqual({ width: 800, height: 450 });
    const grid = decodePng(fs.readFileSync(gridPath));
    expect(pixelOf(grid, 25, 200)).toEqual([255, 0, 0]);
    let white = 0;
    for (let y = 0; y < 9; y++) {
      for (let x = 25; x < 42; x++) {
        const [r, gg, b] = pixelOf(grid, x, y);
        if (r === 255 && gg === 255 && b === 255) white += 1;
      }
    }
    expect(white).toBeGreaterThan(5);
    fs.unlinkSync(gridPath);
    fs.rmSync(path.join(process.cwd(), "last-screenshot.png"), { force: true });
  });

  it("screenshot tool falls back to the clean file when gridding fails", async () => {
    const tools = createBuiltinTools("test");
    const local = { screenshot: async () => Buffer.from("not a png at all") };
    const res = await executeTool("screenshot", {}, tools, toolCtx(local));
    expect(res.error || "").toBe("");
    expect(res.result).toContain("Screenshot saved: ");
    expect(res.result).not.toContain("coordinate overlay");
    const tmpPath = /Screenshot saved: (\S+)/.exec(res.result)?.[1] as string;
    fs.unlinkSync(tmpPath);
    fs.rmSync(path.join(process.cwd(), "last-screenshot.png"), { force: true });
  });
});
