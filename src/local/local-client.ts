import { exec } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import screenshot from "screenshot-desktop";

function detectShell(_command: string): string {
  // Windows keeps cmd.exe; everywhere else the POSIX shell runs commands.
  if (process.platform === "win32") {
    return "cmd.exe";
  }
  return "/bin/sh";
}

export function createlocalClient(config: any) {
  return {
    async registerEmployee(...args: any[]): Promise<any> { return null; },
    
    async exec(command: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string; exitCode: number }> {
      // Async child_process.exec (never execSync): a slow command must not
      // freeze the event loop and the whole TUI while it runs.
      const shell = detectShell(command);
      const timeout = timeoutMs || 10000;
      return await new Promise((resolve) => {
        const child = exec(command, { timeout, encoding: "utf-8", shell }, (err: any, stdout: string, stderr: string) => {
          if (!err) {
            resolve({ stdout: stdout || "", stderr: stderr || "", exitCode: 0 });
            return;
          }
          // Preserve the child output: callers (git, npm, ...) match on it.
          const out = typeof stdout === "string" ? stdout : (typeof err.stdout === "string" ? err.stdout : "");
          const errText = typeof stderr === "string" && stderr !== "" ? stderr : (typeof err.stderr === "string" && err.stderr !== "" ? err.stderr : err.message);
          if (err.killed) {
            resolve({ stdout: out, stderr: `Timed out after ${timeout}ms: ${errText}`.trim(), exitCode: 124 });
            return;
          }
          resolve({ stdout: out, stderr: errText, exitCode: typeof err.code === "number" ? err.code : 1 });
        });
        // Close stdin right away: a command that reads stdin (bare `wc -l`,
        // `cat` with no file) must see EOF and exit, not hang until timeout.
        try { child.stdin?.end(); } catch { /* stdin already closed */ }
      });
    },
    
    async readFile(filePath: string): Promise<string> {
      try {
        return fs.readFileSync(filePath, 'utf-8');
      } catch {
        return "";
      }
    },
    
    async screenshot(): Promise<Buffer> {
      const img: unknown = await screenshot({ format: "png" });
      if (Buffer.isBuffer(img)) return img;
      if (typeof img === "string") return fs.readFileSync(img);
      throw new Error("screenshot returned an unexpected value");
    },

    async writeFile(filePath: string, content: string): Promise<{ success: boolean }> {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf-8');
        return { success: true };
      } catch {
        return { success: false };
      }
    },
    
    async exposePort(port: number): Promise<{ port: number; publicUrl: string }> {
      void port;
      throw new Error(
        "exposePort needs the local cloud backend (tunnel allocation), which is not configured in this runtime.",
      );
    },

    async removePort(port: number): Promise<void> {
      void port;
      throw new Error(
        "removePort needs the local cloud backend, which is not configured in this runtime.",
      );
    },

    async listModels(): Promise<Array<{ id: string; provider: string; pricing?: { inputPerMillion: number; outputPerMillion: number } }>> {
      const baseUrl = typeof config?.inferenceBaseUrl === "string" ? config.inferenceBaseUrl.replace(/\/$/, "") : "";
      const apiKey = typeof config?.inferenceApiKey === "string" ? config.inferenceApiKey : "";
      if (baseUrl === "" || apiKey === "") {
        throw new Error(
          "listModels needs inferenceBaseUrl and inferenceApiKey in the local client config.",
        );
      }
      const provider = typeof config?.inferenceProvider === "string" ? config.inferenceProvider : "custom";
      const res = await fetch(baseUrl + "/models", {
        headers: { Authorization: "Bearer " + apiKey },
      });
      if (!res.ok) {
        throw new Error(`listModels: provider returned HTTP ${res.status}.`);
      }
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      if (!Array.isArray(body.data)) {
        throw new Error("listModels: unexpected provider response (no data array).");
      }
      return body.data
        .map((m) => (typeof m?.id === "string" ? m.id : ""))
        .filter((id) => id !== "")
        .map((id) => ({ id, provider }));
    },

    async createSandbox(opts: { name: string; vcpu?: number; memoryMb?: number; diskGb?: number }): Promise<{ id: string; name: string; status: string }> {
      void opts;
      throw new Error(
        "createSandbox needs the local cloud backend (VM provisioning), which is not configured in this runtime.",
      );
    },

    async listSandboxes(): Promise<Array<{ id: string; name: string; status: string }>> {
      throw new Error(
        "listSandboxes needs the local cloud backend, which is not configured in this runtime.",
      );
    },

    async searchDomains(
      query: string,
      tlds?: string,
    ): Promise<Array<{ domain: string; available: boolean; registrationPrice?: number }>> {
      void query;
      void tlds;
      throw new Error(
        "searchDomains needs the local domain backend, which is not configured in this runtime.",
      );
    },

    async registerDomain(
      domain: string,
      years?: number,
    ): Promise<{ domain: string; status: string; expiresAt?: string; transactionId?: string }> {
      void domain;
      void years;
      throw new Error(
        "registerDomain needs the local domain backend, which is not configured in this runtime.",
      );
    },

    async listDnsRecords(
      domain: string,
    ): Promise<Array<{ id: string; type: string; host: string; value: string }>> {
      void domain;
      throw new Error(
        "listDnsRecords needs the local DNS backend, which is not configured in this runtime.",
      );
    },

    async addDnsRecord(
      domain: string,
      type: string,
      host: string,
      value: string,
      ttl?: number,
    ): Promise<{ id: string; type: string; host: string; value: string }> {
      void domain;
      void type;
      void host;
      void value;
      void ttl;
      throw new Error(
        "addDnsRecord needs the local DNS backend, which is not configured in this runtime.",
      );
    },

    async deleteDnsRecord(domain: string, recordId: string): Promise<void> {
      void domain;
      void recordId;
      throw new Error(
        "deleteDnsRecord needs the local DNS backend, which is not configured in this runtime.",
      );
    },

    async listDir(dirPath: string): Promise<string[]> {
      try {
        return fs.readdirSync(dirPath);
      } catch {
        return [];
      }
    },
  };
}

