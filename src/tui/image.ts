/**
 * Terminal image rendering for the TUI: PNG/JPEG files or URLs become
 * ANSI half-block art (pure text, so Ink lays it out with zero flash).
 * Anything unreadable degrades to a one-line text fallback — never throws.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import chalk from "chalk";

export interface ImageRef {
  alt: string;
  src: string;
}

const IMAGE_RE = /!\[([^\]\n]*)\]\(([^)\s]+)\)/g;

/** All `![alt](src)` refs in a message (capped, reentrant). */
export function parseImageRefs(text: string): ImageRef[] {
  const refs: ImageRef[] = [];
  IMAGE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMAGE_RE.exec(text)) !== null) {
    refs.push({ alt: m[1].trim(), src: m[2].trim() });
    if (refs.length >= 8) break;
  }
  return refs;
}

export interface PixelData {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Buffer;
}

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_DIM = 4096;

function isPng(b: Buffer): boolean {
  return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

function isJpeg(b: Buffer): boolean {
  return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

async function readSource(src: string): Promise<Buffer> {
  if (/^https?:\/\//i.test(src)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(src, { signal: ctrl.signal, redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_BYTES) throw new Error("file too large");
      return buf;
    } finally {
      clearTimeout(timer);
    }
  }
  const expanded = src.startsWith("~") ? path.join(os.homedir(), src.slice(1)) : src;
  const resolved = path.resolve(process.cwd(), expanded);
  const stat = await fs.promises.stat(resolved);
  if (!stat.isFile()) throw new Error("not a file");
  if (stat.size > MAX_BYTES) throw new Error("file too large");
  return fs.promises.readFile(resolved);
}

/** Decode PNG/JPEG bytes to raw RGBA pixels. */
export async function loadPixels(src: string): Promise<PixelData> {
  const buf = await readSource(src);
  let px: PixelData;
  if (isPng(buf)) {
    const png = PNG.sync.read(buf);
    px = { width: png.width, height: png.height, data: Buffer.from(png.data) };
  } else if (isJpeg(buf)) {
    const raw = jpeg.decode(buf);
    px = { width: raw.width, height: raw.height, data: Buffer.from(raw.data) };
  } else {
    throw new Error("unsupported format (PNG/JPEG only)");
  }
  if (px.width < 1 || px.height < 1 || px.width > MAX_DIM || px.height > MAX_DIM) {
    throw new Error("bad dimensions");
  }
  return px;
}

/** Blend one channel against a black background. */
function blend(c: number, a: number): number {
  return Math.round((c * a) / 255);
}

/**
 * Pixels to half-block art: one character column per pixel column, two
 * image rows per text row (top pixel = foreground, bottom = background),
 * which keeps square pixels square on 1:2 terminal cells.
 */
export function renderAnsiArt(px: PixelData, maxCols: number, maxRows: number): string[] {
  const cols = Math.max(1, Math.min(maxCols, px.width));
  const rowsWanted = Math.max(1, Math.floor(px.height / 2));
  const scale = Math.min(1, cols / px.width, maxRows / rowsWanted);
  const w = Math.max(1, Math.floor(px.width * scale));
  const h = Math.max(1, Math.floor(rowsWanted * scale));
  const lines: string[] = [];
  const d = px.data;
  for (let y = 0; y < h; y++) {
    let line = "";
    for (let x = 0; x < w; x++) {
      const sx = Math.min(px.width - 1, Math.floor(((x + 0.5) * px.width) / w));
      const ty = Math.min(px.height - 1, Math.floor(((y * 2 + 0.5) * px.height) / (h * 2)));
      const by = Math.min(px.height - 1, Math.floor(((y * 2 + 1.5) * px.height) / (h * 2)));
      const t = (ty * px.width + sx) * 4;
      const b = (by * px.width + sx) * 4;
      line += chalk.bgRgb(blend(d[b], d[b + 3]), blend(d[b + 1], d[b + 3]), blend(d[b + 2], d[b + 3])).rgb(
        blend(d[t], d[t + 3]),
        blend(d[t + 1], d[t + 3]),
        blend(d[t + 2], d[t + 3]),
      )("▀");
    }
    lines.push(line);
  }
  return lines;
}

export interface ImageRenderOptions {
  maxCols?: number;
  maxRows?: number;
}

/** Render width from the live terminal (not React state: no stale closure). */
export function defaultImageWidth(): number {
  const stdoutCols = typeof process.stdout.columns === "number" ? process.stdout.columns : 80;
  return Math.min(72, Math.max(24, (stdoutCols || 80) - 8));
}

/** One image ref to art lines plus a caption — or a one-line fallback. */
export async function renderImageBlock(
  alt: string,
  src: string,
  opts: ImageRenderOptions = {},
): Promise<string[]> {
  const label = alt !== "" ? alt : path.basename(src).split("?")[0];
  try {
    const px = await loadPixels(src);
    const art = renderAnsiArt(px, opts.maxCols ?? defaultImageWidth(), opts.maxRows ?? 30);
    return [...art, chalk.dim(`🖼 ${label} (${px.width}×${px.height})`)];
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return [`[image ${label}: ${reason.slice(0, 120)}]`];
  }
}

const BLOCK_IMAGE_RE = /^!\[([^\]\n]*)\]\(([^)\s]+)\)$/;

/**
 * Replace block-level image lines (`![alt](src)` alone on its line) with
 * rendered art. Inline refs and image-free text pass through untouched.
 */
export async function resolveMessageImages(
  text: string,
  opts: ImageRenderOptions = {},
): Promise<string> {
  if (!text.includes("![") || !text.includes("](")) return text;
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = BLOCK_IMAGE_RE.exec(line.trim());
    if (!m) {
      out.push(line);
      continue;
    }
    out.push(...(await renderImageBlock(m[1].trim(), m[2].trim(), opts)));
  }
  return out.join("\n");
}
