// Fake Chrome extension for tests: a raw-socket WebSocket client that
// speaks the exact bridge protocol and answers like
// extension/background.js does. Raw sockets keep the test off any
// HTTP proxy configured in the environment.
import crypto from "node:crypto";
import net from "node:net";

export interface FakeTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
  windowId: number;
}

export const fakeChromeState: {
  tabs: FakeTab[];
  activated: number[];
  opened: string[];
} = { tabs: [], activated: [], opened: [] };

export async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function handle(message: { action?: string; query?: string; url?: string }): Record<string, unknown> {
  const tabs = fakeChromeState.tabs;
  const findCandidates = (query?: string): FakeTab[] => {
    const q = String(query ?? "").toLowerCase();
    if (q === "") return [];
    const urlHits = tabs.filter((tab) => tab.url.toLowerCase().includes(q));
    if (urlHits.length > 0) return urlHits;
    return tabs.filter((tab) => tab.title.toLowerCase().includes(q));
  };
  if (message.action === "list_tabs") return { ok: true, tabs };
  if (message.action === "activate") {
    const candidates = findCandidates(message.query);
    if (candidates.length === 0) return { ok: false, error: "tab_not_found", tabs };
    if (candidates.length > 1) return { ok: false, error: "multiple_matches", tabs: candidates };
    const hit = candidates[0];
    fakeChromeState.activated.push(hit.id);
    return { ok: true, tabs, tab: { ...hit, active: true } };
  }
  if (message.action === "open") {
    const candidates = message.query ? findCandidates(message.query) : [];
    if (candidates.length > 1) return { ok: false, error: "multiple_matches", tabs: candidates };
    const hit = candidates[0];
    if (hit) {
      fakeChromeState.activated.push(hit.id);
      return { ok: true, tabs, tab: { ...hit, active: true } };
    }
    fakeChromeState.opened.push(String(message.url ?? ""));
    return {
      ok: true,
      tabs,
      tab: { id: 900, title: "", url: String(message.url ?? ""), active: true, windowId: 1 },
    };
  }
  return { ok: false, error: "unknown_action", tabs };
}

function encodeClientFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

let socket: net.Socket | null = null;
let stopped = false;
let startedPort: number | null = null;

async function tryConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString("base64");
    const candidate = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let handshaken = false;
    const fail = () => {
      try {
        candidate.destroy();
      } catch {
        // Already gone.
      }
      resolve(false);
    };
    candidate.once("error", fail);
    candidate.setTimeout(2000, fail);
    candidate.on("connect", () => {
      candidate.write(
        "GET / HTTP/1.1\r\n" +
          `Host: 127.0.0.1:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\n` +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    candidate.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshaken) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buffer.subarray(0, end).toString("utf8");
        if (!head.includes("101")) return fail();
        handshaken = true;
        socket = candidate;
        buffer = buffer.subarray(end + 4);
        resolve(true);
      }
      for (;;) {
        if (buffer.length < 2) break;
        const opcode = buffer[0] & 0x0f;
        let len = buffer[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) break;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) break;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + len) break;
        const payload = buffer.subarray(offset, offset + len).toString("utf8");
        buffer = buffer.subarray(offset + len);
        if (opcode !== 0x1) continue;
        try {
          const message = JSON.parse(payload) as { id?: string };
          if (message.id) {
            candidate.write(encodeClientFrame(JSON.stringify({ id: message.id, ...handle(message) })));
          }
        } catch {
          // Malformed frame: ignore, like the real extension.
        }
      }
    });
  });
}

async function connectLoop(port: number): Promise<void> {
  while (!stopped && !socket) {
    const ok = await tryConnect(port);
    if (!ok) await new Promise((r) => setTimeout(r, 100));
  }
}

/** Connect the fake extension (idempotent per port) and set its tabs. */
export async function startFakeChrome(port: number, tabs: FakeTab[]): Promise<void> {
  process.env.EMPLOYEE_CHROME_BRIDGE_PORT = String(port);
  fakeChromeState.tabs = tabs;
  if (socket && startedPort === port) return;
  stopped = false;
  startedPort = port;
  void connectLoop(port);
}

export function setFakeTabs(tabs: FakeTab[]): void {
  fakeChromeState.tabs = tabs;
}

export function resetFakeChrome(): void {
  fakeChromeState.activated = [];
  fakeChromeState.opened = [];
}

export async function stopFakeChrome(): Promise<void> {
  stopped = true;
  startedPort = null;
  try {
    socket?.destroy();
  } catch {
    // Already closed.
  }
  socket = null;
}
