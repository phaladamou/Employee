/** Vision helpers: screenshots reach the model as data URLs, on a
 *  vision-capable model. Text-only default models never see them. */
import fs from "node:fs";

import { decodePng, downscalePx, encodePng } from "./screenshot-grid.js";

/** Data URL for a screenshot file (mime sniffed, PNG or JPEG). */
export function imageDataUrl(filePath: string): string | undefined {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 8) return undefined;
    const mime = buf[0] === 0xff && buf[1] === 0xd8 ? "image/jpeg" : "image/png";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

/** Tiny reference thumbnail: state recognition without the megabyte cost. */
export function thumbDataUrl(filePath: string, maxWidth = 200): string | undefined {
  try {
    const buf = fs.readFileSync(filePath);
    const small = downscalePx(decodePng(buf), maxWidth);
    return `data:image/png;base64,${encodePng(small).toString("base64")}`;
  } catch {
    return undefined;
  }
}

/** Model override for turns carrying images ("" = keep the default model). */
export function visionModel(): string {
  return process.env.EMPLOYEE_VISION_MODEL || "";
}
