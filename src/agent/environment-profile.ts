import os from "os";

export interface EnvironmentProfile {
  os: string;
  shell: string;
  workingDirectory: string;
  capabilities: string[];
  unavailable: string[];
  homeDirectory: string;
}

export function detectEnvironment(): EnvironmentProfile {
  const platform = os.platform();
  const homeDir = os.homedir();
  const cwd = process.cwd();

  let shell = "cmd.exe";
  let osName = "Unknown";

  if (platform === "win32") {
    osName = "Windows";
    shell = "cmd.exe";
  } else if (platform === "linux") {
    osName = "Linux";
    shell = "bash";
  } else if (platform === "darwin") {
    osName = "macOS";
    shell = "zsh";
  }

  const capabilities = ["filesystem", "process execution", "command execution"];
  const unavailable: string[] = [];

  // Web research is a real capability when keyed; otherwise say exactly
  // what is missing so the agent asks for it instead of assuming no network.
  if (process.env.TAVILY_API_KEY) {
    capabilities.push("web search (web_search tool)");
  } else {
    unavailable.push("web search (set TAVILY_API_KEY to enable)");
  }

  if (platform !== "win32") {
    unavailable.push("Windows commands (dir, find)");
  } else {
    unavailable.push("Unix tools (ls, grep, head, tail, cat, find, timeout, …) — cmd/PowerShell equivalents only on Windows");
  }

  return {
    os: osName,
    shell: shell,
    workingDirectory: cwd,
    capabilities: capabilities,
    unavailable: unavailable,
    homeDirectory: homeDir,
  };
}

export function formatEnvironmentProfile(profile: EnvironmentProfile): string {
  return [
    "## ENVIRONMENT PROFILE",
    "OS: " + profile.os,
    "Shell: " + profile.shell,
    "Working directory: " + profile.workingDirectory,
    "Home: " + profile.homeDirectory,
    "Capabilities: " + profile.capabilities.join(", "),
    "Unavailable: " + profile.unavailable.join(", "),
  ].join("\n");
}
