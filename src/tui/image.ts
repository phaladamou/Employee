/**
 * Terminal image rendering for the TUI: PNG/JPEG files or URLs become
 * ANSI half-block art (pure text, so Ink lays it out with zero flash).
 * Anything unreadable degrades to a one-line text fallback — never throws.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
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
 * Pixels to half-block art: two image rows per text row (top pixel =
 * foreground, bottom = background), which keeps square pixels square on
 * 1:2 terminal cells. Every source pixel is averaged into its half-cell,
 * so downscaled screenshots stay smooth instead of turning to noise.
 */
export function renderAnsiArt(px: PixelData, maxCols: number, maxRows: number): string[] {
  const cols = Math.max(1, Math.min(maxCols, px.width));
  const rowsWanted = Math.max(1, Math.floor(px.height / 2));
  const scale = Math.min(1, cols / px.width, maxRows / rowsWanted);
  const w = Math.max(1, Math.floor(px.width * scale));
  const h = Math.max(1, Math.floor(rowsWanted * scale));
  const sw = px.width;
  const sh = px.height;
  const d = px.data;
  // Half-cell bins: [cell][top|bottom] -> summed r,g,b + pixel count.
  const sum = new Float64Array(w * h * 2 * 4);
  for (let sy = 0; sy < sh; sy++) {
    const ry = (sy * h) / sh;
    const cy = Math.min(h - 1, Math.floor(ry));
    const half = ry - cy < 0.5 ? 0 : 1;
    for (let sx = 0; sx < sw; sx++) {
      const cx = Math.min(w - 1, Math.floor((sx * w) / sw));
      const o = (cy * w + cx) * 2 * 4 + half * 4;
      const i = (sy * sw + sx) * 4;
      sum[o] += blend(d[i], d[i + 3]);
      sum[o + 1] += blend(d[i + 1], d[i + 3]);
      sum[o + 2] += blend(d[i + 2], d[i + 3]);
      sum[o + 3] += 1;
    }
  }
  const avg = (cell: number, half: number, ch: number): number => {
    const o = cell * 2 * 4 + half * 4;
    const n = sum[o + 3];
    return n > 0 ? Math.round(sum[o + ch] / n) : 0;
  };
  const lines: string[] = [];
  for (let y = 0; y < h; y++) {
    let line = "";
    for (let x = 0; x < w; x++) {
      const cell = y * w + x;
      line += chalk
        .bgRgb(avg(cell, 1, 0), avg(cell, 1, 1), avg(cell, 1, 2))
        .rgb(avg(cell, 0, 0), avg(cell, 0, 1), avg(cell, 0, 2))("▀");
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
  return Math.min(120, Math.max(24, (stdoutCols || 80) - 8));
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
    const art = renderAnsiArt(px, opts.maxCols ?? defaultImageWidth(), opts.maxRows ?? 60);
    const where = resolveLocalFile(src);
    const caption =
      where !== null
        ? `🖼 ${label} (${px.width}×${px.height}) — ${where}`
        : `🖼 ${label} (${px.width}×${px.height})`;
    return [...art, chalk.dim(caption)];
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

/** Absolute local path for a ref, or null for remote URLs. */
export function resolveLocalFile(src: string): string | null {
  if (/^https?:\/\//i.test(src)) return null;
  const expanded = src.startsWith("~") ? path.join(os.homedir(), src.slice(1)) : src;
  return path.resolve(process.cwd(), expanded);
}

export interface OpenCommand {
  cmd: string;
  args: string[];
}

/** Native viewer command per OS — pure, so tests pin every platform. */
export function buildOpenCommand(file: string, platform: NodeJS.Platform = process.platform): OpenCommand {
  // No manual quoting: Node quotes args for CreateProcess itself, and embedded
  // quotes break cmd / start. Explorer opens the file with its app directly.
  if (platform === "win32") return { cmd: "explorer.exe", args: [file] };
  if (platform === "darwin") return { cmd: "open", args: [file] };
  return { cmd: "xdg-open", args: [file] };
}

export type OpenerFn = (cmd: string, args: string[]) => void;

/** Fire-and-forget native open: detached, silent, never throws. */
export function defaultOpener(cmd: string, args: string[]): void {
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    // Spawn failures (missing viewer) arrive async — swallow them too.
    child.on("error", () => {});
    child.unref();
  } catch {
    // Viewer unavailable — the terminal art stays the display.
  }
}

/** Block-level image refs only — exactly what gets displayed as art. */
export function collectBlockImageRefs(text: string): ImageRef[] {
  if (!text.includes("![") || !text.includes("](")) return [];
  const refs: ImageRef[] = [];
  for (const line of text.split("\n")) {
    const m = BLOCK_IMAGE_RE.exec(line.trim());
    if (!m) continue;
    refs.push({ alt: m[1].trim(), src: m[2].trim() });
    if (refs.length >= 8) break;
  }
  return refs;
}

export interface OpenMessageImagesOptions {
  opener?: OpenerFn;
  platform?: NodeJS.Platform;
}

/**
 * Open every displayed local image in the native viewer (one per unique
 * file). Remote URLs and missing files are skipped; never throws — a
 * failed open must not disturb the mission display.
 */
export async function openMessageImages(
  text: string,
  opts: OpenMessageImagesOptions = {},
): Promise<void> {
  const opener = opts.opener ?? defaultOpener;
  const seen = new Set<string>();
  for (const ref of collectBlockImageRefs(text)) {
    try {
      const file = resolveLocalFile(ref.src);
      if (file === null || seen.has(file)) continue;
      seen.add(file);
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) continue;
      const { cmd, args } = buildOpenCommand(file, opts.platform);
      opener(cmd, args);
    } catch {
      // Best-effort per file; keep opening the rest.
    }
  }
}
