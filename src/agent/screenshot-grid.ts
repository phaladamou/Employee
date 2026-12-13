/**
 * Coordinate grid overlay for screenshots: red lines + numbered white labels
 * every N pixels, so click(x, y) can be aimed by reading labels instead of
 * guessing. The overlay only ever touches the agent's own attached copy —
 * the clean original stays untouched for the user display.
 */

import { PNG } from "pngjs";

export interface GridPixels {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Buffer;
}

/** PNG width/height straight from the IHDR header — no full decode needed. */
export function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 100000 || height > 100000) return null;
  return { width, height };
}

export function decodePng(buf: Buffer): GridPixels {
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: Buffer.from(png.data) };
}

export function encodePng(px: GridPixels): Buffer {
  const png = new PNG({ width: px.width, height: px.height });
  px.data.copy(png.data);
  return PNG.sync.write(png);
}

/** Tiny 3x5 bitmap digits for grid labels (no font dependency). */
const DIGITS: Record<string, string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
};

/**
 * Draw the grid in place: red 1px lines every `step` pixels, white labels
 * (black halo) along the top and left edges. Everything clips to the image,
 * so tiny images simply get fewer marks — never a crash.
 */
export function overlayGrid(px: GridPixels, step = 100): void {
  const set = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= px.width || y >= px.height) return;
    const i = (y * px.width + x) * 4;
    px.data[i] = r;
    px.data[i + 1] = g;
    px.data[i + 2] = b;
    px.data[i + 3] = 255;
  };
  for (let gx = 0; gx < px.width; gx += step) {
    for (let y = 0; y < px.height; y++) set(gx, y, 255, 0, 0);
  }
  for (let gy = 0; gy < px.height; gy += step) {
    for (let x = 0; x < px.width; x++) set(x, gy, 255, 0, 0);
  }
  const drawLabel = (text: string, x: number, y: number): void => {
    const w = text.length * 4 - 1;
    if (w >= px.width || 5 >= px.height) return;
    const bx = Math.min(Math.max(0, x), px.width - w - 1);
    const by = Math.min(Math.max(0, y), px.height - 5 - 1);
    for (let dy = -1; dy <= 5; dy++) {
      for (let dx = -1; dx <= w; dx++) set(bx + dx, by + dy, 0, 0, 0);
    }
    [...text].forEach((ch, ci) => {
      const glyph = DIGITS[ch];
      if (!glyph) return;
      for (let dy = 0; dy < 5; dy++) {
        for (let dx = 0; dx < 3; dx++) {
          if (glyph[dy][dx] === "1") set(bx + ci * 4 + dx, by + dy, 255, 255, 255);
        }
      }
    });
  };
  for (let gx = 0; gx < px.width; gx += step) drawLabel(String(gx), gx + 2, 1);
  for (let gy = 0; gy < px.height; gy += step) drawLabel(String(gy), 1, gy + 2);
}
