/**
 * Chrome Bridge — Employee TALKS to Chrome, it never pilots it.
 *
 * A tiny WebSocket server on 127.0.0.1. The companion Chrome extension
 * (see the extension/ folder) connects to it and executes requests with
 * the chrome.tabs API: list tabs, activate one, open a page. Chrome does
 * the work and answers; Employee never simulates mouse/keyboard input,
 * never closes or relaunches Chrome, never forces a debugging port.
 */
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";

export interface ChromeTabInfo {
  id: number;
  title: string;
  url: string;
  active: boolean;
  windowId: number;
}

export type ChromeCommand =
  | { action: "list_tabs" }
  | { action: "activate"; query: string }
  | { action: "open"; url: string; query?: string };

export interface ChromeReply {
  ok: boolean;
  tabs?: ChromeTabInfo[];
  tab?: ChromeTabInfo;
  error?: string;
}

export class ChromeNotConnectedError extends Error {
  constructor() {
    super("chrome extension not connected");
    this.name = "ChromeNotConnectedError";
  }
}

const DEFAULT_PORT = 17891;

export function chromeBridgePort(): number {
  const fromEnv = Number(process.env.EMPLOYEE_CHROME_BRIDGE_PORT ?? DEFAULT_PORT);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_PORT;
}

/** Folder the user loads in chrome://extensions ("Load unpacked"). */
export function chromeExtensionDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "extension");
}

// ─── Minimal WebSocket framing (RFC 6455, text messages) ──────

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface Frame {
  opcode: number;
  payload: Buffer<ArrayBuffer>;
  rest: Buffer<ArrayBuffer>;
}

function decodeFrame(buffer: Buffer): Frame | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let len = buffer[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buffer.length < offset + 2) return null;
    len = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buffer.length < offset + 8) return null;
    len = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  let mask: Buffer | null = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + len) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + len)) as Buffer<ArrayBuffer>;
  if (mask) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  }
  return { opcode, payload, rest: Buffer.from(buffer.subarray(offset + len)) as Buffer<ArrayBuffer> };
}

// ─── Server singleton ─────────────────────────────────────────

interface Client {
  socket: Socket;
  send(text: string): void;
}

const clients = new Set<Client>();
const pending = new Map<
  string,
  { resolve: (reply: ChromeReply) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
>();

let server: http.Server | null = null;
let serverPort: number | null = null;
let starting: Promise<void> | null = null;
let pingTimer: NodeJS.Timeout | null = null;

function handleMessage(text: string): void {
  let msg: { id?: string } & ChromeReply;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!msg.id) return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  clearTimeout(entry.timer);
  entry.resolve({ ok: Boolean(msg.ok), tabs: msg.tabs, tab: msg.tab, error: msg.error });
}

function attachClient(socket: Socket): void {
  let buffer = Buffer.alloc(0);
  const client: Client = {
    socket,
    send(text: string) {
      try {
        socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
      } catch {
        // Dead socket: cleanup happens on close.
      }
    },
  };
  clients.add(client);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const frame = decodeFrame(buffer);
      if (!frame) break;
      buffer = frame.rest;
      if (frame.opcode === 0x1) {
        handleMessage(frame.payload.toString("utf8"));
      } else if (frame.opcode === 0x8) {
        try {
          socket.end(encodeFrame(0x8, Buffer.alloc(0)));
        } catch { /* already gone */ }
      } else if (frame.opcode === 0x9) {
        try {
          socket.write(encodeFrame(0xA, frame.payload));
        } catch { /* already gone */ }
      }
    }
  });
  const cleanup = () => clients.delete(client);
  socket.on("close", cleanup);
  socket.on("error", cleanup);
}

async function ensureServer(port: number): Promise<void> {
  if (server && serverPort === port) return;
  if (starting) return starting;
  starting = new Promise<void>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ service: "employee-chrome-bridge", clients: clients.size }));
    });
    srv.on("upgrade", (req, socket: Socket) => {
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      attachClient(socket);
    });
    srv.once("error", (err) => {
      starting = null;
      reject(err);
    });
    srv.listen(port, "127.0.0.1", () => {
      server = srv;
      serverPort = port;
      starting = null;
      pingTimer = setInterval(() => {
        for (const client of clients) {
          try {
            client.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
          } catch { /* cleanup on close */ }
        }
      }, 20_000);
      pingTimer.unref?.();
      resolve();
    });
  });
  return starting;
}

async function waitForClient(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (clients.size > 0) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return clients.size > 0;
}

/**
 * Send one request to Chrome via the extension and await its answer.
 * Throws ChromeNotConnectedError when no extension is connected —
 * callers must report that plainly, never fall back to piloting.
 */
export async function chromeAsk(
  command: ChromeCommand,
  opts?: { port?: number; timeoutMs?: number; connectWaitMs?: number },
): Promise<ChromeReply> {
  const port = opts?.port ?? chromeBridgePort();
  await ensureServer(port);
  const connected = await waitForClient(opts?.connectWaitMs ?? 6_000);
  if (!connected) throw new ChromeNotConnectedError();
  const client = [...clients][0];
  const id = crypto.randomUUID();
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  return new Promise<ChromeReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome extension did not answer in ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    client.send(JSON.stringify({ id, ...command }));
  });
}

export function formatTabs(tabs: ChromeTabInfo[] | undefined): string {
  if (!tabs || tabs.length === 0) return "(no tabs)";
  return tabs
    .map((t) => `${t.active ? "* " : ""}${t.title || "(untitled)"} <${t.url}>`)
    .join(" || ")
    .slice(0, 800);
}

/** Human-verifiable one-line result, in the house RESULT style. */
export function formatChromeReply(command: ChromeCommand, reply: ChromeReply): string {
  if (command.action === "list_tabs") {
    const tabs = reply.tabs ?? [];
    return `RESULT: ${tabs.length} tab(s) open in Chrome: ${formatTabs(tabs)}`;
  }
  if (!reply.ok && reply.error === "multiple_matches") {
    return (
      `RESULT: several tabs match "${command.query ?? ""}": ${formatTabs(reply.tabs)}. ` +
      "Pick the right one by its URL, then call chrome_ask activate with a more specific query (part of that URL)."
    );
  }
  if (!reply.ok || !reply.tab) {
    const known = formatTabs(reply.tabs);
    return (
      `RESULT: tab not found for query. Open tabs: ${known}. ` +
      "If the page is not there, open it with chrome_ask action=open instead of searching again."
    );
  }
  const where = `${reply.tab.title || "(untitled)"} <${reply.tab.url}>`;
  return command.action === "activate"
    ? `RESULT: now on tab: ${where} — Chrome activated it, no further check needed.`
    : `RESULT: now on tab: ${where} — Chrome opened/activated it, no further check needed.`;
}

/** Test hook: stop the singleton server and drop all clients. */
export async function stopChromeBridge(): Promise<void> {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error("chrome bridge stopped"));
  }
  pending.clear();
  for (const client of clients) {
    try {
      client.socket.destroy();
    } catch { /* already gone */ }
  }
  clients.clear();
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (server) {
    const srv = server;
    server = null;
    serverPort = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}
