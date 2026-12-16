import http from "node:http";

export interface MockCdp {
  port: number;
  activated: string[];
  close: () => Promise<void>;
}

export function mockCdp(
  tabs: Array<{ id: string; title: string; url: string; type: string }>,
  opts?: { activateStatus?: number; port?: number },
): Promise<MockCdp> {
  return new Promise((resolve) => {
    const activated: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/json/list" && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(tabs));
      } else if (req.url?.startsWith("/json/activate/") && req.method === "PUT") {
        activated.push(req.url.split("/").pop() as string);
        res.statusCode = opts?.activateStatus ?? 200;
        res.end("Target activated");
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    server.listen(opts?.port ?? 0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, activated, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

export async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

export async function withCdpEnv<T>(port: number, fn: () => Promise<T>): Promise<T> {
  const oldEnv = process.env.EMPLOYEE_CDP_PORT;
  process.env.EMPLOYEE_CDP_PORT = String(port);
  try {
    return await fn();
  } finally {
    if (oldEnv === undefined) delete process.env.EMPLOYEE_CDP_PORT;
    else process.env.EMPLOYEE_CDP_PORT = oldEnv;
  }
}
