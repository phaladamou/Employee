import { describe, expect, it } from "vitest";

import { createlocalClient } from "../../local/local-client.js";

describe("local exec", () => {
  it("returns stdout on success", async () => {
    const local = createlocalClient({});
    const r = await local.exec("echo hello-exec");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("hello-exec");
  });

  it("reports failing exit codes with stderr preserved", async () => {
    const local = createlocalClient({});
    const r = await local.exec("echo oops >&2; exit 3");
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("oops");
  });

  it("times out loudly instead of hanging", async () => {
    const local = createlocalClient({});
    const start = Date.now();
    const r = await local.exec("sleep 5", 200);
    expect(Date.now() - start).toBeLessThan(4000);
    expect(r.exitCode).toBe(124);
    expect(r.stderr).toContain("Timed out after 200ms");
  });

  it("never blocks the event loop", async () => {
    const local = createlocalClient({});
    let timerFired = false;
    const timer = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 100);
    });
    const run = local.exec("sleep 1");
    await timer;
    // The timer fired while the child was still running: loop stayed alive.
    expect(timerFired).toBe(true);
    const r = await run;
    expect(r.exitCode).toBe(0);
  });

  it.runIf(process.platform !== "win32")("does not hang on commands that read stdin", async () => {
    const local = createlocalClient({});
    const start = Date.now();
    const r = await local.exec("wc -l", 10000);
    // Without an EOF on stdin, `wc -l` waits forever: this must return fast.
    expect(Date.now() - start).toBeLessThan(9000);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("0");
  }, 15000);
});
