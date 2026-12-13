import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PNG } from "pngjs";

import { thumbDataUrl } from "../../agent/vision.js";
import { readPngDimensions } from "../../agent/screenshot-grid.js";

describe("vision thumbnails", () => {
  it("shrinks captures to a 200-wide reference", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "employee-thumb-"));
    const file = path.join(dir, "shot.png");
    const png = new PNG({ width: 800, height: 450 });
    for (let i = 0; i < 800 * 450; i++) {
      png.data[i * 4] = 10;
      png.data[i * 4 + 1] = 20;
      png.data[i * 4 + 2] = 30;
      png.data[i * 4 + 3] = 255;
    }
    fs.writeFileSync(file, PNG.sync.write(png));
    const url = thumbDataUrl(file) as string;
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
    expect(readPngDimensions(Buffer.from(url.split(",")[1], "base64"))).toEqual({ width: 200, height: 112 });
  });

  it("fails soft on missing or corrupt files", () => {
    expect(thumbDataUrl("/nope/missing.png")).toBeUndefined();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "employee-thumb-"));
    const bad = path.join(dir, "bad.png");
    fs.writeFileSync(bad, "not an image");
    expect(thumbDataUrl(bad)).toBeUndefined();
  });
});
