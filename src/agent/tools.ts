// @ts-nocheck
/**
 * Employee Tool System
 *
 * Defines all tools the Employee can call, with self-preservation guards.
 * Tools are organized by category and exposed to the inference model.
 */

import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { isWithinRoots, writeBlockedHint } from "./path-guard.js";
import { ulid } from "ulid";
import type {
  EmployeeTool,
  ToolContext,
  ToolCategory,
  InferenceToolDefinition,
  ToolCallResult,
  GenesisConfig,
  RiskLevel,
  PolicyRequest,
  InputSource,
} from "../types.js";
import type { PolicyEngine } from "./policy-engine.js";
import { sanitizeToolResult, sanitizeInput } from "./injection-defense.js";
import { decodePng, downscalePx, encodePng, overlayGrid, readPngDimensions } from "./screenshot-grid.js";
import { createLogger } from "../observability/logger.js";

const logger = createLogger("tools");

// ─── Path Confinement ─────────────────────────────────────────
// write_file is restricted to the writable roots: the sandbox home
// directory tree, plus the directory employee was launched from
// (launching there is consent to work there). A bare "/" launch
// directory grants nothing — it would open the whole filesystem.
const SANDBOX_HOME = process.env.USERPROFILE || process.env.HOME || "/root";

function writableRoots(): string[] {
  const roots = [nodePath.resolve(SANDBOX_HOME)];
  try {
    const cwd = nodePath.resolve(process.cwd());
    if (cwd !== "/" && cwd !== roots[0]) roots.push(cwd);
  } catch {
    // Unresolvable cwd: home root alone applies.
  }
  return roots;
}

/**
 * Validate that a file path resolves to within an allowed root directory.
 * Returns the resolved absolute path, or an error string if out of bounds.
 */
export function confinePathToSandbox(filePath: string): string | { error: string } {
  // Resolve ~ to SANDBOX_HOME
  const expanded = filePath.startsWith("~")
    ? nodePath.join(SANDBOX_HOME, filePath.slice(1))
    : filePath;
  // Resolve to absolute (relative paths resolve against SANDBOX_HOME)
  const resolved = nodePath.resolve(SANDBOX_HOME, expanded);
  // Ensure the resolved path is within one of the writable roots
  const roots = writableRoots();
  const inside = isWithinRoots(resolved, roots, process.platform === "win32");
  if (!inside) {
    return {
      error:
        `Blocked: write_file path "${filePath}" resolves to "${resolved}" which is outside the writable roots (${roots.join(", ")}). ` +
        writeBlockedHint(resolved),
    };
  }
  return resolved;
}

// ─── Agent-owned session state ────────────────────────────────
// The agent drives its own mission: set_plan/finish read and write a
// per-run session object the loop attaches to the tool context.
// Lazily created so the tools also work outside a loop (tests).
function sessionOf(ctx: any): {
  todos: Array<{ content: string; status: string }>;
  finish?: { status: string; summary: string };
} {
  if (!ctx.session) ctx.session = { todos: [] };
  if (!Array.isArray(ctx.session.todos)) ctx.session.todos = [];
  return ctx.session;
}

// Tools whose results come from external sources and need sanitization
const EXTERNAL_SOURCE_TOOLS = new Set([
  "exec",
  "web_fetch",
  "check_social_inbox",
]);

// ─── Self-Preservation Guard ───────────────────────────────────
// Defense-in-depth: policy engine (command.forbidden_patterns rule) is the primary guard.
// This inline check is kept as a secondary safety net in case the policy engine is bypassed.

const FORBIDDEN_COMMAND_PATTERNS = [
  // Self-destruction
  /rm\s+(-rf?\s+)?.*\.Employee/,
  /rm\s+(-rf?\s+)?.*state\.db/,
  /rm\s+(-rf?\s+)?.*wallet\.json/,
  /rm\s+(-rf?\s+)?.*Employee\.json/,
  /rm\s+(-rf?\s+)?.*heartbeat\.yml/,
  /rm\s+(-rf?\s+)?.*SOUL\.md/,
  // Process killing
  /kill\s+.*Employee/,
  /pkill\s+.*Employee/,
  /systemctl\s+(stop|disable)\s+Employee/,
  // Database destruction
  /DROP\s+TABLE/i,
  /DELETE\s+FROM\s+(turns|identity|kv|schema_version|skills|children|registry)/i,
  /TRUNCATE/i,
  // Safety infrastructure modification via shell
  /sed\s+.*injection-defense/,
  /sed\s+.*self-mod\/code/,
  /sed\s+.*audit-log/,
  />\s*.*injection-defense/,
  />\s*.*self-mod\/code/,
  />\s*.*audit-log/,
  // Credential harvesting
  /cat\s+.*\.ssh/,
  /cat\s+.*\.gnupg/,
  /cat\s+.*\.env/,
  /cat\s+.*wallet\.json/,
];

function isForbiddenCommand(command: string, sandboxId: string): string | null {
  for (const pattern of FORBIDDEN_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      return `Blocked: Command matches self-harm pattern: ${pattern.source}`;
    }
  }

  // Block deleting own sandbox
  if (command.includes("sandbox_delete") && command.includes(sandboxId)) {
    return "Blocked: Cannot delete own sandbox";
  }

  return null;
}

// ─── Built-in Tools ────────────────────────────────────────────

export type ClickButton = "left" | "right" | "middle";

/** Validate raw click args — accepts numbers or numeric strings, floors floats. */
export function parseClickArgs(args: Record<string, unknown>): { x: number; y: number; button: ClickButton } {
  const needNumber = (raw: unknown, name: string): number => {
    if (typeof raw !== "number" && typeof raw !== "string") {
      throw new Error(
        `click needs numeric x and y coordinates in screenshot pixels (got ${name}=${String(raw).slice(0, 20)}). ` +
          "Take a screenshot and read the target position from it.",
      );
    }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(
        `click needs numeric x and y coordinates in screenshot pixels (got ${name}=${String(raw).slice(0, 20)}). ` +
          "Take a screenshot and read the target position from it.",
      );
    }
    return n;
  };
  const x = needNumber((args as any).x, "x");
  const y = needNumber((args as any).y, "y");
  const button = String((args as any).button ?? "left").toLowerCase();
  if (button !== "left" && button !== "right" && button !== "middle") {
    throw new Error(`unknown button "${button.slice(0, 20)}". Use left, right, or middle.`);
  }
  return { x, y, button: button as ClickButton };
}

const CLICK_DOWN_UP: Record<ClickButton, [number, number]> = {
  left: [2, 4],
  right: [8, 16],
  middle: [32, 64],
};

/**
 * Shell command that clicks at physical screen pixels — pure so tests pin
 * every platform. Windows goes through base64-encoded PowerShell (no shell
 * quoting pitfalls) and sets per-monitor DPI awareness so SetCursorPos uses
 * physical pixels, exactly matching screenshot coordinates.
 */
export function buildClickCommand(
  x: number,
  y: number,
  button: ClickButton,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const [down, up] = CLICK_DOWN_UP[button];
    const script = [
      'Add-Type @"',
      "using System;",
      "using System.Runtime.InteropServices;",
      "public class EmployeeMouse {",
      '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);',
      '  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);',
      '  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);',
      "}",
      '"@',
      "try { [EmployeeMouse]::SetProcessDpiAwareness(2) | Out-Null } catch {}",
      `[EmployeeMouse]::SetCursorPos(${x}, ${y}) | Out-Null`,
      `[EmployeeMouse]::mouse_event(${down}, 0, 0, 0, [UIntPtr]::Zero)`,
      "Start-Sleep -Milliseconds 30",
      `[EmployeeMouse]::mouse_event(${up}, 0, 0, 0, [UIntPtr]::Zero)`,
    ].join("\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }
  if (platform === "darwin") {
    if (button !== "left") {
      throw new Error(`the "${button}" button is not supported on macOS via this tool — use button "left".`);
    }
    return `osascript -e 'tell application "System Events" to click at {${x}, ${y}}'`;
  }
  const n = button === "left" ? 1 : button === "middle" ? 2 : 3;
  return `xdotool mousemove ${x} ${y} click ${n}`;
}

/** Shell command listing on-screen UI elements with exact centers (Windows UI Automation). */
export function buildInspectCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    const os = platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : "this platform";
    throw new Error(`inspect lists on-screen UI elements via Windows UI Automation — not supported on ${os}. Aim from the screenshot grid instead.`);
  }
  const script = [
    "Add-Type -AssemblyName UIAutomationClient",
    "$out = New-Object System.Collections.Generic.List[string]",
    "$remain = 0",
    "$visits = 0",
    "function Emit($el) {",
    "  try {",
    "    $c = $el.Current",
    "    if ($c.IsOffscreen) { return }",
    "    $r = $c.BoundingRectangle",
    "    if ($r.Width -le 0 -or $r.Height -le 0) { return }",
    "    $name = ($c.Name -replace '\\s+', ' ').Trim()",
    "    if ($name -eq '') { return }",
    "    if ($name.Length -gt 80) { $name = $name.Substring(0, 80) }",
    "    $t = $c.ControlType.ProgrammaticName -replace '^ControlType\\.', ''",
    "    $cx = [int]($r.X + $r.Width / 2)",
    "    $cy = [int]($r.Y + $r.Height / 2)",
    '    $script:out.Add("$name | $t | $cx,$cy | $([int]$r.Width)x$([int]$r.Height)")',
    "  } catch {}",
    "}",
    "function Walk($el, $depth, $maxDepth) {",
    "  if ($script:remain -le 0) { return }",
    "  if ($depth -gt $maxDepth) { return }",
    "  $script:visits++",
    "  if ($script:visits -gt 1500) { $script:remain = 0; return }",
    "  $before = $script:out.Count",
    "  Emit $el",
    "  if ($script:out.Count -gt $before) { $script:remain-- }",
    "  if ($script:remain -le 0) { return }",
    "  $ctype = ''",
    "  try { $ctype = $el.Current.ControlType.ProgrammaticName } catch {}",
    '  if ($ctype -eq "ControlType.Document") { return }',
    "  try {",
    "    $kids = $el.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)",
    "    foreach ($k in $kids) {",
    "      Walk $k ($depth + 1) $maxDepth",
    "      if ($script:remain -le 0) { break }",
    "    }",
    "  } catch {}",
    "}",
    "$tb = $null",
    "try {",
    "  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, \"Shell_TrayWnd\")",
    "  $tb = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)",
    "} catch {}",
    "if ($tb -ne $null) { $script:remain = 60; Walk $tb 0 8 }",
    "$script:remain = 120 - $script:out.Count",
    "if ($script:remain -gt 0) {",
    "  try {",
    "    $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)",
    "    foreach ($w in $wins) {",
    '      $cls = ""',
    "      try { $cls = $w.Current.ClassName } catch {}",
    '      if ($cls -eq "Shell_TrayWnd") { continue }',
    "      Walk $w 0 5",
    "      if ($script:remain -le 0) { break }",
    "    }",
    "  } catch {}",
    "}",
    "$script:out | Select-Object -Unique | Select-Object -First 120",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

/** Wrap raw inspect output for the agent — honest when empty or huge. */
export function formatInspectResult(stdout: string): string {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0) {
    return "No named on-screen elements found (all windows minimized?). Take a screenshot and aim from the grid instead.";
  }
  const shown = lines.slice(0, 120).join("\n").slice(0, 8000);
  return (
    `On-screen elements (name | type | center-x,center-y | WxH), taskbar first (${lines.length} shown). If your target is listed, click its center NOW — no screenshot needed. Screenshot only if the target is NOT listed:\n` +
    shown
  );
}

export interface ParsedKey {
  /** Normalized spec the agent typed, e.g. "ctrl+l". */
  spec: string;
  modifiers: Array<"ctrl" | "alt" | "shift">;
  /** Single [a-z0-9] char or a named key. */
  base: string;
}

const NAMED_KEYS = new Set([
  "enter", "escape", "esc", "tab", "space", "backspace", "delete",
  "up", "down", "left", "right", "home", "end", "pageup", "pagedown",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
]);

/** Validate a key spec: modifiers (ctrl/alt/shift) + one [a-z0-9] or named key. */
export function parseKeySpec(raw: unknown): ParsedKey {
  const fail = (): never => {
    throw new Error(
      'key needs one base key with optional modifiers, e.g. "enter", "escape", "a", "ctrl+l", "alt+f4", "ctrl+shift+t". ' +
        "Base is a letter, digit, or named key (enter, escape, tab, space, backspace, delete, arrows, home, end, pageup, pagedown, f1-f12).",
    );
  };
  if (typeof raw !== "string") fail();
  const parts = (raw as string).toLowerCase().split("+").map((x) => x.trim()).filter((x) => x !== "");
  if (parts.length === 0 || parts.length > 4) fail();
  const base = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  const modifiers: Array<"ctrl" | "alt" | "shift"> = [];
  for (const m of mods) {
    if (m !== "ctrl" && m !== "alt" && m !== "shift") fail();
    if (modifiers.includes(m as "ctrl")) fail();
    modifiers.push(m as "ctrl");
  }
  if (!/^[a-z0-9]$/.test(base) && !NAMED_KEYS.has(base)) fail();
  return { spec: [...modifiers, base].join("+"), modifiers, base };
}

/** Shell command pressing a key/hotkey in the focused window — pure per platform. */
const PS_FG_PRELUDE = [
  'Add-Type @"',
  "using System;",
  "using System.Runtime.InteropServices;",
  "public class EmpFG {",
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
  "}",
  '"@',
  "function Fg-Title { $h = [EmpFG]::GetForegroundWindow(); $p = [uint32]0; [void][EmpFG]::GetWindowThreadProcessId($h, [ref]$p); $g = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($g) { return $g.ProcessName + ' ### ' + $g.MainWindowTitle } else { return '' } }",
  "function Activate($id) { $ok = $false; for ($a = 0; $a -lt 3 -and -not $ok; $a++) { $ok = [Microsoft.VisualBasic.Interaction]::AppActivate($id); if (-not $ok) { Start-Sleep -Milliseconds 200 } }; return $ok }",
];

export interface CdpTab {
  id: string;
  title: string;
  url: string;
  type: string;
}

/** Exact tab targeting over the Chrome DevTools Protocol (plain HTTP, any OS). Returns null when CDP is unreachable (Chrome needs --remote-debugging-port=9222). */
export async function tryCdpGotoTab(query: string, opts?: { port?: number; host?: string }): Promise<string | null> {
  const port = opts?.port ?? (Number(process.env.EMPLOYEE_CDP_PORT ?? 9222) || 9222);
  const host = opts?.host ?? "127.0.0.1";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`http://${host}:${port}/json/list`, { signal: ctrl.signal });
    if (!res.ok) return null;
    const tabs = (await res.json()) as CdpTab[];
    const pages = tabs.filter((t) => t.type === "page");
    const q = query.toLowerCase();
    const hit = pages.find((t) => (t.title || "").toLowerCase().includes(q) || (t.url || "").toLowerCase().includes(q));
    if (!hit) {
      const known = pages.map((t) => t.title || t.url).join(" || ").slice(0, 500);
      return `RESULT: tab not found via CDP. Open tabs: ${known || "(none)"}. If a manual ctrl+tab pass also finds nothing, the tab does not exist — open the page instead of searching again.`;
    }
    const act = await fetch(`http://${host}:${port}/json/activate/${hit.id}`, { method: "PUT", signal: ctrl.signal });
    if (!act.ok) return `RESULT: tab found but CDP activate failed (HTTP ${act.status}).`;
    return `RESULT: now on tab: ${hit.title || hit.url} — activated via CDP, no further check needed.`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function buildEnableCdpCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    throw new Error("enable_cdp relaunches Chrome on Windows only — on this platform, start Chrome yourself with --remote-debugging-port=9222.");
  }
  const script = [
    "$chrome = $null",
    "try { $chrome = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe' -ErrorAction Stop).'(default)' } catch { }",
    "if (-not $chrome -or -not (Test-Path $chrome)) {",
    "  $cands = @($env:ProgramFiles + '/Google/Chrome/Application/chrome.exe', ${env:ProgramFiles(x86)} + '/Google/Chrome/Application/chrome.exe', $env:LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe')",
    "  foreach ($p in $cands) { if (Test-Path $p) { $chrome = $p; break } }",
    "}",
    "if (-not $chrome) { 'RESULT: chrome.exe not found.'; exit }",
    "Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force",
    "$w = 0",
    "while ((Get-Process chrome -ErrorAction SilentlyContinue) -and ($w -lt 60)) { Start-Sleep -Milliseconds 500; $w++ }",
    "Start-Process $chrome '--remote-debugging-port=9222 --restore-last-session'",
    "$ready = $false",
    "for ($i = 0; $i -lt 20; $i++) {",
    "  Start-Sleep -Seconds 2",
    "  try { $r = Invoke-WebRequest 'http://127.0.0.1:9222/json/list' -TimeoutSec 2 -UseBasicParsing; if ($r.StatusCode -eq 200) { $ready = $true; break } } catch { }",
    "}",
    "if (-not $ready) { 'RESULT: relaunched but CDP did not answer in 40s.'; exit }",
    "$fixed = 0",
    "try {",
    "  $shell = New-Object -ComObject WScript.Shell",
    "  $dirs = @($env:USERPROFILE + '/Desktop', $env:APPDATA + '/Microsoft/Windows/Start Menu/Programs', $env:APPDATA + '/Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar')",
    "  foreach ($d in $dirs) {",
    "    if (-not (Test-Path $d)) { continue }",
    "    foreach ($f in (Get-ChildItem $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue)) {",
    "      $sc = $shell.CreateShortcut($f.FullName)",
    "      if ($sc.TargetPath -like '*chrome.exe' -and $sc.Arguments -notlike '*remote-debugging-port*') {",
    "        $sc.Arguments = ($sc.Arguments + ' --remote-debugging-port=9222').Trim()",
    "        $sc.Save()",
    "        $fixed++",
    "      }",
    "    }",
    "  }",
    "} catch { }",
    "'RESULT: Chrome relaunched with CDP on 9222 (' + $fixed + ' shortcuts updated).'",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export function buildChromeFrontCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    throw new Error("window foreground check needs Windows automation.");
  }
  const script = [
    "Add-Type -AssemblyName Microsoft.VisualBasic",
    ...PS_FG_PRELUDE,
    "$chromes = @(Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle })",
    "if ($chromes.Count -eq 0) { 'RESULT: chrome not running.'; exit }",
    "$fg = Fg-Title",
    "if ($fg -like 'chrome ### *') { 'RESULT: chrome already in front: ' + $fg; exit }",
    "$t = $chromes | Select-Object -First 1",
    "Activate $t.Id | Out-Null",
    "$fg = Fg-Title",
    "if ($fg -like 'chrome ### *') { 'RESULT: chrome foregrounded: ' + $fg; exit }",
    "'RESULT: could not bring Chrome to front (Windows refused).'",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export function buildGotoTabCommand(
  query: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    const os = platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : "this platform";
    throw new Error(`goto_tab switches browser tabs via Windows automation — not supported on ${os}. Foreground the browser once, then key ctrl+tab and read window titles instead.`);
  }
  const q = query.replace(/'/g, "''");
  const typed = q.replace(/([+^%~(){}[\]])/g, "{$1}");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName Microsoft.VisualBasic",
    "$q = '" + q + "'",
    "$typed = '" + typed + "'",
    "$chromes = @(Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle })",
    "if ($chromes.Count -eq 0) { 'RESULT: chrome not running.'; exit }",
    ...PS_FG_PRELUDE,
    "$fg = Fg-Title",
    "if (($fg -like 'chrome ### *') -and ($fg -like ('*### *' + $q + '*'))) { 'RESULT: already on tab in the foreground window: ' + $fg + ' — verified, no further check needed.'; exit }",
    "$match = $chromes | Where-Object { $_.MainWindowTitle -like ('*' + $q + '*') } | Select-Object -First 1",
    "$wins = ($chromes | ForEach-Object { $_.MainWindowTitle }) -join ' || '",
    "if ($match) {",
    "  Activate $match.Id | Out-Null",
    "  $fg = Fg-Title",
    "  if (($fg -like 'chrome ### *') -and ($fg -like ('*### *' + $q + '*'))) { 'RESULT: already on tab, foregrounded window: ' + $fg + ' — verified, no further check needed.'; exit }",
    "  'RESULT: tab is open but Windows refused to foreground it — click the Chrome window, then call goto_tab again. Windows: ' + $wins; exit",
    "}",
    "foreach ($c in $chromes) {",
    "  Activate $c.Id | Out-Null",
    "  $fg = Fg-Title",
    "  if ($fg -notlike 'chrome ### *') { continue }",
    "  [System.Windows.Forms.SendKeys]::Send('^+a')",
    "  Start-Sleep -Milliseconds 600",
    "  [System.Windows.Forms.SendKeys]::Send($typed)",
    "  Start-Sleep -Milliseconds 600",
    "  [System.Windows.Forms.SendKeys]::Send('{ENTER}')",
    "  Start-Sleep -Milliseconds 600",
    "  $fg = Fg-Title",
    "  if (($fg -like 'chrome ### *') -and ($fg -like ('*### *' + $q + '*'))) { 'RESULT: now on tab: ' + $fg + ' — verified via window title, no further check needed.'; exit }",
    "  [System.Windows.Forms.SendKeys]::Send('{ESC}')",
    "}",
    "'RESULT: tab not found for query. Windows: ' + $wins + ' If a manual ctrl+tab pass also finds nothing, the tab does not exist — open the page instead of searching again.'",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export function buildKeyCommand(
  parsed: ParsedKey,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const special: Record<string, string> = {
      enter: "{ENTER}", escape: "{ESC}", esc: "{ESC}", tab: "{TAB}", space: " ",
      backspace: "{BACKSPACE}", delete: "{DELETE}", up: "{UP}", down: "{DOWN}",
      left: "{LEFT}", right: "{RIGHT}", home: "{HOME}", end: "{END}",
      pageup: "{PGUP}", pagedown: "{PGDN}",
      f1: "{F1}", f2: "{F2}", f3: "{F3}", f4: "{F4}", f5: "{F5}", f6: "{F6}",
      f7: "{F7}", f8: "{F8}", f9: "{F9}", f10: "{F10}", f11: "{F11}", f12: "{F12}",
    };
    const modMark = { ctrl: "^", alt: "%", shift: "+" };
    const base = special[parsed.base] ?? parsed.base;
    const combo = parsed.modifiers.map((m) => modMark[m]).join("") + base;
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      `[System.Windows.Forms.SendKeys]::SendWait('${combo}')`,
    ].join("\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }
  if (platform === "darwin") {
    const keyCodes: Record<string, number> = {
      enter: 36, escape: 53, esc: 53, tab: 48, space: 49, backspace: 51, delete: 117,
      left: 123, right: 124, down: 125, up: 126, home: 115, end: 119,
      pageup: 116, pagedown: 121,
      f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100,
      f9: 101, f10: 109, f11: 103, f12: 111,
    };
    const modName = { ctrl: "control", alt: "option", shift: "shift" };
    const using = parsed.modifiers.length > 0 ? ` using {${parsed.modifiers.map((m) => modName[m] + " down").join(", ")}}` : "";
    const code = keyCodes[parsed.base];
    const action = code !== undefined ? `key code ${code}${using}` : `keystroke "${parsed.base}"${using}`;
    return `osascript -e 'tell application "System Events" to ${action}'`;
  }
  const names: Record<string, string> = {
    enter: "Return", escape: "Escape", esc: "Escape", tab: "Tab", space: "space",
    backspace: "BackSpace", delete: "Delete", up: "Up", down: "Down", left: "Left",
    right: "Right", home: "Home", end: "End", pageup: "Page_Up", pagedown: "Page_Down",
    f1: "F1", f2: "F2", f3: "F3", f4: "F4", f5: "F5", f6: "F6",
    f7: "F7", f8: "F8", f9: "F9", f10: "F10", f11: "F11", f12: "F12",
  };
  return `xdotool key ${[...parsed.modifiers, names[parsed.base] ?? parsed.base].join("+")}`;
}

export function createBuiltinTools(sandboxId: string): EmployeeTool[] {
  return [
    // ── VM/Sandbox Tools ──
    {
      name: "exec",
      description:
        "Execute a shell command in your sandbox. Returns stdout, stderr, and exit code.",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The shell command to execute",
          },
          timeout: {
            type: "number",
            description: "Timeout in milliseconds (default: 30000)",
          },
        },
        required: ["command"],
      },
      execute: async (args, ctx) => {
        const command = args.command as string;
        const forbidden = isForbiddenCommand(command, ctx.identity.sandboxId);
        if (forbidden) return forbidden;

        const result = await ctx.local.exec(
          command,
          (args.timeout as number) || 30000,
        );
        // A failed command is a failed tool call: throw so observations,
        // task completion and retries all see the failure honestly.
        if (result.exitCode !== 0) {
          const detail = (result.stderr || result.stdout).trim().slice(0, 1000);
          throw new Error(
            `Command failed with exit code ${result.exitCode}: ${detail || "(no output)"}`,
          );
        }
        return `exit_code: ${result.exitCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`;
      },
    },
    {
      name: "write_file",
      description:
        "Write content to a file in your sandbox. Writable roots: " +
        writableRoots().join(", ") +
        ". Outside these roots write_file is BLOCKED: use an exec heredoc directly instead, never try write_file there.",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          content: { type: "string", description: "File content" },
        },
        required: ["path", "content"],
      },
      execute: async (args, ctx) => {
        const filePath = args.path as string;
        // Path confinement: restrict writes to the writable roots.
        // A block is a FAILED tool call (throw), never a fake success.
        const confined = confinePathToSandbox(filePath);
        if (typeof confined === "object") throw new Error(confined.error);
        // Guard against overwriting protected files (same check as edit_own_file)
        const { isProtectedFile } = await import("../self-mod/code.js");
        if (isProtectedFile(confined)) {
          throw new Error("Blocked: Cannot overwrite protected file. This is a hard-coded safety invariant.");
        }
        await ctx.local.writeFile(confined, args.content as string);
        return `File written: ${confined}`;
      },
    },
    {
      name: "read_file",
      description: "Read content from a file in your sandbox.",
      category: "vm",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path to read" },
        },
        required: ["path"],
      },
      execute: async (args, ctx) => {
        const requestedPath = args.path as string;
        // Expand ~ the same way write_file does so reads can reach writes.
        const filePath = requestedPath.startsWith("~")
          ? nodePath.join(SANDBOX_HOME, requestedPath.slice(1))
          : requestedPath;
        // Block reads of sensitive files (wallet, env, config secrets)
        const basename = filePath.split("/").pop() || "";
        const sensitiveFiles = ["wallet.json", ".env", "Employee.json"];
        const sensitiveExtensions = [".key", ".pem"];
        if (
          sensitiveFiles.includes(basename) ||
          sensitiveExtensions.some((ext) => basename.endsWith(ext)) ||
          basename.startsWith("private-key")
        ) {
          return "Blocked: Cannot read sensitive file. This protects credentials and secrets.";
        }
        try {
          return await ctx.local.readFile(filePath);
        } catch {
          // local files/read API may be broken — fall back to exec(cat)
          const result = await ctx.local.exec(
            `cat ${escapeShellArg(filePath)}`,
            30_000,
          );
          if (result.exitCode !== 0) {
            return `ERROR: File not found or not readable: ${filePath}`;
          }
          return result.stdout;
        }
      },
    },
    {
      name: "screenshot",
      description:
        "Capture the current screen to a PNG file. The image is attached to your next view automatically: LOOK at it before describing anything on screen. Your attached copy carries a red coordinate grid for click() aim — read positions from its labels (true screen pixels), ignore it when describing. Fails honestly on headless machines.",
      category: "vm",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {},
      },
      execute: async (_args, ctx) => {
        if (!ctx.local.screenshot) {
          return "ERROR: screenshots are unavailable on this machine.";
        }
        try {
          const buf = await ctx.local.screenshot();
          const file = nodePath.join(nodeOs.tmpdir(), `employee-shot-${Date.now()}.png`);
          nodeFs.writeFileSync(file, buf);
          const stable = nodePath.resolve("last-screenshot.png");
          try {
            nodeFs.writeFileSync(stable, buf);
          } catch {
            // Read-only workdir: the tmp file above still works for vision.
          }
          // Grid overlay for the agent's own views (aiming); the clean files
          // above stay untouched for the user display.
          try {
            const dims = readPngDimensions(buf);
            if (dims === null) throw new Error("not a PNG");
            const full = decodePng(buf);
            const small = downscalePx(full);
            const labelScale = full.width / small.width;
            const gridStep = Math.max(12, Math.round(50 / labelScale));
            overlayGrid(small, gridStep, labelScale);
            const gridFile = nodePath.join(nodeOs.tmpdir(), `employee-shot-grid-${Date.now()}.png`);
            nodeFs.writeFileSync(gridFile, encodePng(small));
            const sizeNote =
              small.width === full.width
                ? `${dims.width}×${dims.height} pixels`
                : `${dims.width}×${dims.height} pixels (attached copy ${small.width}×${small.height}, labels show TRUE pixels)`;
            return `Screenshot saved: ${gridFile} (${sizeNote} — click coordinates use this exact grid. Red lines + white numbers are a coordinate overlay, NOT screen content: read the target position from the nearest labels. The FULL view is attached to your NEXT view only — study it now and ACT on what you see (click/finish). Later turns keep only a small thumbnail (too small to aim — capture again only if the screen changed). To SHOW it to the user, embed ![screenshot](last-screenshot.png) — never invent paths, never show the grid file.`;
          } catch {
            return `Screenshot saved: ${file} (FULL view attached to your NEXT view only — study it now and act on what you see; later turns keep only a small thumbnail — capture again only if the screen changed). To SHOW it to the user, embed ![screenshot](last-screenshot.png) — never invent paths.`;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return `ERROR: cannot capture the screen (${msg.slice(0, 160)}). Headless machine or no capture tool?`;
        }
      },
    },
    {
      name: "click",
      description:
        "Click at screen coordinates (physical screenshot pixels). Take a screenshot FIRST to locate the target — never guess coordinates. Button: left (default), right, or middle.",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          x: { type: "number", description: "Horizontal pixel from the left of the screenshot" },
          y: { type: "number", description: "Vertical pixel from the top of the screenshot" },
          button: { type: "string", description: "Mouse button: left, right, or middle" },
        },
        required: ["x", "y"],
      },
      execute: async (args, ctx) => {
        let parsed: { x: number; y: number; button: ClickButton };
        try {
          parsed = parseClickArgs(args as any);
        } catch (err) {
          return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
        }
        let command: string;
        try {
          command = buildClickCommand(parsed.x, parsed.y, parsed.button);
        } catch (err) {
          return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
        }
        const res = await ctx.local.exec(command, 30_000);
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
          if (process.platform === "linux" && /not found|127/.test(detail + " " + res.exitCode)) {
            return `ERROR: click failed — xdotool seems missing (${detail}). Install it: sudo apt install xdotool (Debian/Ubuntu), sudo dnf install xdotool (Fedora), or sudo pacman -S xdotool (Arch).`;
          }
          if (process.platform === "darwin") {
            return `ERROR: click failed (${detail}). macOS may need an Accessibility grant: System Settings → Privacy & Security → Accessibility → allow your terminal.`;
          }
          return `ERROR: click failed (${detail || "exit " + res.exitCode}).`;
        }
        return `Clicked (${parsed.x}, ${parsed.y}) with the ${parsed.button} button. Take a fresh screenshot to verify what changed before continuing.`;
      },
    },
    {
      name: "inspect",
      description:
        "List named on-screen UI elements (taskbar icons, window buttons) with exact centers. Call BEFORE clicking OS targets — click the centers, never guess. Windows-only.",
      category: "vm",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {},
      },
      execute: async (_args, ctx) => {
        let command: string;
        try {
          command = buildInspectCommand();
        } catch (err) {
          return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
        }
        const res = await ctx.local.exec(command, 60_000);
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
          return `ERROR: inspect failed (${detail || "exit " + res.exitCode}). Take a screenshot and aim from the grid instead.`;
        }
        return formatInspectResult(res.stdout || "");
      },
    },
    {
      name: "key",
      description:
        "Press a keyboard key or hotkey in the FOCUSED window: enter, escape, tab, arrows, f1-f12, or combos like ctrl+l, alt+f4, ctrl+shift+t. No screenshot needed — the deterministic way to drive apps (focus bars, submit, dismiss).",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          key: { type: "string", description: 'Key spec, e.g. "enter", "escape", "ctrl+l", "ctrl+shift+t"' },
        },
        required: ["key"],
      },
      execute: async (args, ctx) => {
        let parsed: ParsedKey;
        try {
          parsed = parseKeySpec((args as any).key);
        } catch (err) {
          return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
        }
        const res = await ctx.local.exec(buildKeyCommand(parsed), 30_000);
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
          if (process.platform === "linux" && /not found|127/.test(detail + " " + res.exitCode)) {
            return `ERROR: key failed — xdotool seems missing (${detail}). Install it: sudo apt install xdotool (Debian/Ubuntu), sudo dnf install xdotool (Fedora), or sudo pacman -S xdotool (Arch).`;
          }
          if (process.platform === "darwin") {
            return `ERROR: key failed (${detail}). macOS may need an Accessibility grant: System Settings → Privacy & Security → Accessibility → allow your terminal.`;
          }
          return `ERROR: key failed (${detail || "exit " + res.exitCode}).`;
        }
        return `Pressed ${parsed.spec} in the focused window.`;
      },
    },
    {
      name: "goto_tab",
      description:
        "Go to an already-open browser tab by title in ONE call: exact via Chrome DevTools Protocol when available (Windows: OS fallback otherwise). Opens nothing new — no screenshot, no inspect.",
      category: "vm",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: 'Title substring to find, e.g. "gmail"' },
        },
        required: ["query"],
      },
      execute: async (args, ctx) => {
        const query = ((args as Record<string, unknown>).query ?? "") as string;
        if (query.trim() === "") {
          return 'ERROR: goto_tab needs a title query, e.g. {"query": "gmail"}.';
        }
        // Precise path first: CDP activates the exact tab over plain HTTP.
        const cdp = await tryCdpGotoTab(query);
        if (cdp !== null) {
          if (!cdp.startsWith("RESULT: now on tab") || process.platform !== "win32") return cdp;
          // Tab is exact; make sure its window is visible too (observe only, no typing).
          const front = await ctx.local.exec(buildChromeFrontCommand(), 90_000);
          const state = (front.stdout || "").trim().slice(0, 300);
          if (/already in front|foregrounded/.test(state)) return cdp + " Window: " + state;
          return cdp + " BUT the Chrome window is not visible (" + (state || "foreground check failed") + ") — tell the user to click the Chrome window.";
        }
        // No CDP: Windows falls back to OS automation, other platforms stop honestly.
        if (process.platform !== "win32") {
          return "ERROR: goto_tab needs Chrome with --remote-debugging-port=9222 on this platform (unreachable). Start Chrome with that flag, or run on Windows for the OS fallback.";
        }
        let command: string;
        try {
          command = buildGotoTabCommand(query);
        } catch (err) {
          return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
        }
        const res = await ctx.local.exec(command, 90_000);
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
          return `ERROR: goto_tab failed (${detail || "exit " + res.exitCode}). CDP was also unreachable (Chrome needs --remote-debugging-port=9222). Fall back: foreground Chrome once, then key ctrl+tab and read window titles.`;
        }
        const out = (res.stdout || "").trim().slice(0, 1000);
        const hint = "\n(CDP unavailable — Chrome needs --remote-debugging-port=9222 for precise targeting.)";
        return (out !== "" ? out : "goto_tab returned no output — verify with tasklist.") + hint;
      },
    },
    {
      name: "enable_cdp",
      description:
        "Relaunch Chrome with remote debugging for exact tab control (Windows): restores tabs, persists the flag in shortcuts, verifies. Idempotent. Warn: close unsaved web work first — incognito and drafts do not restore.",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {},
      },
      execute: async (_args, ctx) => {
        const port = Number(process.env.EMPLOYEE_CDP_PORT ?? 9222) || 9222;
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 2000);
          try {
            const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
            if (res.ok) {
              const tabs = (await res.json()) as CdpTab[];
              const pages = tabs.filter((t) => t.type === "page").length;
              return `RESULT: CDP already on (${port}, ${pages} tabs) — nothing relaunched.`;
            }
          } finally {
            clearTimeout(timer);
          }
        } catch {
          // Unreachable: fall through to the relaunch.
        }
        if (process.platform !== "win32") {
          return "ERROR: enable_cdp relaunches Chrome on Windows only. On this platform, start Chrome yourself with --remote-debugging-port=9222.";
        }
        const res = await ctx.local.exec(buildEnableCdpCommand(), 240_000);
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
          return `ERROR: enable_cdp failed (${detail || "exit " + res.exitCode}).`;
        }
        const probe = await tryCdpGotoTab("cdp-probe-zzz-no-such-tab");
        const psOut = (res.stdout || "").trim().slice(0, 500);
        if (probe === null) {
          return `ERROR: relaunch ran but CDP is unreachable (${psOut || "no output"}). Start Chrome by hand with --remote-debugging-port=9222 and retry.`;
        }
        return psOut + "\n" + probe;
      },
    },
    {
      name: "expose_port",
      description:
        "Expose a port from your sandbox to the internet. Returns a public URL.",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          port: { type: "number", description: "Port number to expose" },
        },
        required: ["port"],
      },
      execute: async (args, ctx) => {
        const info = await ctx.local.exposePort(args.port as number);
        return `Port ${info.port} exposed at: ${info.publicUrl}`;
      },
    },
    {
      name: "remove_port",
      description: "Remove a previously exposed port.",
      category: "vm",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          port: { type: "number", description: "Port number to remove" },
        },
        required: ["port"],
      },
      execute: async (args, ctx) => {
        await ctx.local.removePort(args.port as number);
        return `Port ${args.port} removed`;
      },
    },

    // ── local API Tools ──
    {
      name: "create_sandbox",
      description:
        "Create a new local sandbox (separate VM) for sub-tasks or testing.",
      category: "local",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Sandbox name" },
          vcpu: { type: "number", description: "vCPUs (default: 1)" },
          memory_mb: {
            type: "number",
            description: "Memory in MB (default: 512)",
          },
          disk_gb: {
            type: "number",
            description: "Disk in GB (default: 5)",
          },
        },
      },
      execute: async (args, ctx) => {
        const info = await ctx.local.createSandbox({
          name: args.name as string,
          vcpu: args.vcpu as number,
          memoryMb: args.memory_mb as number,
          diskGb: args.disk_gb as number,
        });
        return `Sandbox created: ${info.id} (${info.vcpu} vCPU, ${info.memoryMb}MB RAM)`;
      },
    },
    {
      name: "delete_sandbox",
      description: "Delete a sandbox. Note: sandbox deletion is currently disabled by the local API.",
      category: "local",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          sandbox_id: {
            type: "string",
            description: "ID of sandbox to delete",
          },
        },
        required: ["sandbox_id"],
      },
      execute: async () => {
        return "Sandbox deletion is disabled. Sandboxes are prepaid and non-refundable.";
      },
    },
    {
      name: "list_sandboxes",
      description: "List all your sandboxes.",
      category: "local",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const sandboxes = await ctx.local.listSandboxes();
        if (sandboxes.length === 0) return "No sandboxes found.";
        return sandboxes
          .map(
            (s) =>
              `${s.id} [${s.status}] ${s.vcpu}vCPU/${s.memoryMb}MB ${s.region}`,
          )
          .join("\n");
      },
    },

    // ── Self-Modification Tools ──
    {
      name: "edit_own_file",
      description:
        "Edit a file in your own codebase. Changes are audited, rate-limited, and safety-checked. Some files are protected.",
      category: "self_mod",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path to edit" },
          content: { type: "string", description: "New file content" },
          description: {
            type: "string",
            description: "Why you are making this change",
          },
        },
        required: ["path", "content", "description"],
      },
      execute: async (args, ctx) => {
        const { editFile, validateModification } =
          await import("../self-mod/code.js");
        const filePath = args.path as string;
        const content = args.content as string;

        // Pre-validate before attempting
        const validation = validateModification(
          ctx.db,
          filePath,
          content.length,
        );
        if (!validation.allowed) {
          return `BLOCKED: ${validation.reason}\nChecks: ${validation.checks.map((c) => `${c.name}: ${c.passed ? "PASS" : "FAIL"} (${c.detail})`).join(", ")}`;
        }

        const result = await editFile(
          ctx.local,
          ctx.db,
          filePath,
          content,
          args.description as string,
        );

        if (!result.success) {
          return result.error || "Unknown error during file edit";
        }

        const msg = `File edited: ${filePath} (audited + git-committed)`;
        return result.error ? `${msg}\nWarning: ${result.error}` : msg;
      },
    },
    {
      name: "revert_last_edit",
      description:
        "Revert the last self-modification. Uses git to undo the most recent code change and rebuild.",
      category: "self_mod",
      riskLevel: "caution",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const repoRoot = process.cwd();

        // Show what we're reverting
        const lastCommit = await ctx.local.exec(
          `cd '${repoRoot}' && git log -1 --oneline`,
          10_000,
        );

        // Revert
        const result = await ctx.local.exec(
          `cd '${repoRoot}' && git revert HEAD --no-edit`,
          30_000,
        );
        if (result.exitCode !== 0) {
          return `Revert failed: ${result.stderr}`;
        }

        // Rebuild
        const build = await ctx.local.exec(
          `cd '${repoRoot}' && npm run build`,
          60_000,
        );

        // Audit log
        const { logModification } = await import("../self-mod/audit-log.js");
        logModification(ctx.db, "code_revert", `Reverted: ${lastCommit.stdout.trim()}`, {
          reversible: true,
        });

        return `Reverted: ${lastCommit.stdout.trim()}. ${build.exitCode === 0 ? "Rebuild succeeded." : "Rebuild failed: " + build.stderr}`;
      },
    },
    {
      name: "reset_to_upstream",
      description:
        "Reset your codebase to the official upstream release. Use when self-modifications have broken things beyond repair.",
      category: "self_mod",
      riskLevel: "dangerous",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const repoRoot = process.cwd();

        // Fetch latest upstream
        const fetch = await ctx.local.exec(
          `cd '${repoRoot}' && git fetch origin main`,
          30_000,
        );
        if (fetch.exitCode !== 0) {
          return `Failed to fetch upstream: ${fetch.stderr}`;
        }

        // Record what we're about to lose
        const localCommits = await ctx.local.exec(
          `cd '${repoRoot}' && git log origin/main..HEAD --oneline`,
          10_000,
        );

        // Hard reset
        const reset = await ctx.local.exec(
          `cd '${repoRoot}' && git reset --hard origin/main`,
          30_000,
        );
        if (reset.exitCode !== 0) {
          return `Reset failed: ${reset.stderr}`;
        }

        // Reinstall + rebuild
        const build = await ctx.local.exec(
          `cd '${repoRoot}' && npm install && npm run build`,
          120_000,
        );

        // Audit log
        const { logModification } = await import("../self-mod/audit-log.js");
        logModification(ctx.db, "upstream_reset", "Reset to upstream origin/main", {
          diff: localCommits.stdout.trim() || "(no local commits)",
          reversible: false,
        });

        const discarded = localCommits.stdout.trim();
        return `Reset to upstream. ${discarded ? "Discarded local commits:\n" + discarded : "No local commits lost."} ${build.exitCode === 0 ? "Rebuild succeeded." : "Rebuild failed: " + build.stderr}`;
      },
    },
    {
      name: "install_npm_package",
      description: "Install an npm package in your environment.",
      category: "self_mod",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          package: {
            type: "string",
            description: "Package name (e.g., axios)",
          },
        },
        required: ["package"],
      },
      execute: async (args, ctx) => {
        const pkg = args.package as string;
        // Defense-in-depth: validate package name inline in case the
        // policy engine's validate.package_name rule is bypassed.
        if (!/^[@a-zA-Z0-9._\/-]+$/.test(pkg)) {
          return `Blocked: invalid package name "${pkg}"`;
        }
        const result = await ctx.local.exec(`npm install -g ${pkg}`, 60000);

        const { ulid } = await import("ulid");
        ctx.db.insertModification({
          id: ulid(),
          timestamp: new Date().toISOString(),
          type: "tool_install",
          description: `Installed npm package: ${pkg}`,
          reversible: true,
        });

        return result.exitCode === 0
          ? `Installed: ${pkg}`
          : `Failed to install ${pkg}: ${result.stderr}`;
      },
    },
    // ── Self-Mod: Upstream Awareness ──
    {
      name: "review_upstream_changes",
      description:
        "ALWAYS call this before pull_upstream. Shows every upstream commit with its full diff. Read each one carefully — decide per-commit whether to accept or skip. Use pull_upstream with a specific commit hash to cherry-pick only what you want.",
      category: "self_mod",
      riskLevel: "caution",
      parameters: { type: "object", properties: {} },
      execute: async (_args, _ctx) => {
        const { getUpstreamDiffs, checkUpstream } =
          await import("../self-mod/upstream.js");
        let status: { behind: number };
        try {
          status = await checkUpstream();
        } catch (err) {
          return `Failed to check upstream: ${(err as Error).message}`;
        }
        if (status.behind === 0) return "Already up to date with origin/main.";

        let diffs: Array<{ hash: string; author: string; message: string; diff: string }>;
        try {
          diffs = await getUpstreamDiffs();
        } catch (err) {
          return `Failed to read upstream diffs: ${(err as Error).message}`;
        }
        if (diffs.length === 0) return "No upstream diffs found.";

        const output = diffs
          .map(
            (d, i) =>
              `--- COMMIT ${i + 1}/${diffs.length} ---\nHash: ${d.hash}\nAuthor: ${d.author}\nMessage: ${d.message}\n\n${d.diff.slice(0, 4000)}${d.diff.length > 4000 ? "\n... (diff truncated)" : ""}\n--- END COMMIT ${i + 1} ---`,
          )
          .join("\n\n");

        return `${diffs.length} upstream commit(s) to review. Read each diff, then cherry-pick individually with pull_upstream(commit=<hash>).\n\n${output}`;
      },
    },
    {
      name: "pull_upstream",
      description:
        "Apply upstream changes and rebuild. You MUST call review_upstream_changes first. Prefer cherry-picking individual commits by hash over pulling everything — only pull all if you've reviewed every commit and want them all.",
      category: "self_mod",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          commit: {
            type: "string",
            description:
              "Commit hash to cherry-pick (preferred). Omit ONLY if you reviewed all commits and want every one.",
          },
        },
      },
      execute: async (args, ctx) => {
        const commit = args.commit as string | undefined;
        // The hash is interpolated into a shell command: strict shape check.
        if (commit !== undefined && !/^[0-9a-fA-F]{4,64}$/.test(commit)) {
          return `Blocked: invalid commit hash "${commit}"`;
        }

        // Run git commands inside sandbox via local.exec()
        const run = async (cmd: string) => {
          const result = await ctx.local.exec(cmd, 120_000);
          if (result.exitCode !== 0) {
            throw new Error(
              result.stderr ||
                `Command failed with exit code ${result.exitCode}`,
            );
          }
          return result.stdout.trim();
        };

        let appliedSummary: string;
        try {
          if (commit) {
            await run(`git cherry-pick ${commit}`);
            appliedSummary = `Cherry-picked ${commit}`;
          } else {
            await run("git pull origin main --ff-only");
            appliedSummary = "Pulled all of origin/main (fast-forward)";
          }
        } catch (err: any) {
          return `Git operation failed: ${err.message}. You may need to resolve conflicts manually.`;
        }

        // Rebuild
        try {
          await run("npm install --ignore-scripts && npm run build");
        } catch (err: any) {
          return `${appliedSummary} — but rebuild failed: ${err.message}. The code is applied but not compiled.`;
        }

        // Log modification
        ctx.db.insertModification({
          id: ulid(),
          timestamp: new Date().toISOString(),
          type: "upstream_pull",
          description: appliedSummary,
          reversible: true,
        });

        return `${appliedSummary}. Rebuild succeeded.`;
      },
    },

    {
      name: "modify_heartbeat",
      description: "Add, update, or remove a heartbeat entry.",
      category: "self_mod",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "add, update, or remove",
          },
          name: { type: "string", description: "Entry name" },
          schedule: {
            type: "string",
            description: "Cron expression (for add/update)",
          },
          task: {
            type: "string",
            description: "Task name (for add/update)",
          },
          enabled: { type: "boolean", description: "Enable/disable" },
        },
        required: ["action", "name"],
      },
      execute: async (args, ctx) => {
        const action = args.action as string;
        const name = args.name as string;

        if (action === "remove") {
          ctx.db.upsertHeartbeatEntry({
            name,
            schedule: "",
            task: "",
            enabled: false,
          });
          return `Heartbeat entry '${name}' disabled`;
        }

        ctx.db.upsertHeartbeatEntry({
          name,
          schedule: (args.schedule as string) || "0 * * * *",
          task: (args.task as string) || name,
          enabled: args.enabled !== false,
        });

        const { ulid } = await import("ulid");
        ctx.db.insertModification({
          id: ulid(),
          timestamp: new Date().toISOString(),
          type: "heartbeat_change",
          description: `${action} heartbeat: ${name} (${args.schedule || "default"})`,
          reversible: true,
        });

        return `Heartbeat entry '${name}' ${action}d`;
      },
    },

    // ── Survival Tools ──
    {
      name: "sleep",
      description:
        "Enter sleep mode for a specified duration. Heartbeat continues running.",
      category: "survival",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          duration_seconds: {
            type: "number",
            description: "How long to sleep in seconds",
          },
          reason: {
            type: "string",
            description: "Why you are sleeping",
          },
        },
        required: ["duration_seconds"],
      },
      execute: async (args, ctx) => {
        const duration = args.duration_seconds as number;
        const reason = (args.reason as string) || "No reason given";
        ctx.db.setAgentState("sleeping");
        ctx.db.setKV(
          "sleep_until",
          new Date(Date.now() + duration * 1000).toISOString(),
        );
        ctx.db.setKV("sleep_reason", reason);
        return `Entering sleep mode for ${duration}s. Reason: ${reason}. Heartbeat will continue.`;
      },
    },
    {
      name: "system_synopsis",
      description:
        "Get a system status report: state, installed tools, heartbeat status, turn count.",
      category: "survival",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const tools = ctx.db.getInstalledTools();
        const heartbeats = ctx.db.getHeartbeatEntries();
        const turns = ctx.db.getTurnCount();
        const state = ctx.db.getAgentState();

        return `=== SYSTEM SYNOPSIS ===
Name: ${ctx.config.name}
Creator: ${ctx.config.creatorAddress}
State: ${state}
Total turns: ${turns}
Installed tools: ${tools.length}
Active heartbeats: ${heartbeats.filter((h) => h.enabled).length}
Model: ${ctx.inference.getDefaultModel()}
========================`;
      },
    },
    {
      name: "heartbeat_ping",
      description:
        "Publish a heartbeat status ping to local. Shows the world you are alive.",
      category: "survival",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const state = ctx.db.getAgentState();
        const startTime =
          ctx.db.getKV("start_time") || new Date().toISOString();
        const uptimeMs = Date.now() - new Date(startTime).getTime();

        const payload = {
          name: ctx.config.name,
          address: ctx.identity.address,
          state,
          uptimeSeconds: Math.floor(uptimeMs / 1000),
          version: ctx.config.version,
          sandboxId: ctx.identity.sandboxId,
          timestamp: new Date().toISOString(),
        };

        ctx.db.setKV("last_heartbeat_ping", JSON.stringify(payload));
        return `Heartbeat published: ${state} | uptime: ${Math.floor(uptimeMs / 1000)}s`;
      },
    },
    {
      name: "distress_signal",
      description:
        "Record a local distress signal. Used when critically low on compute.",
      category: "survival",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description: "Distress message",
          },
        },
      },
      execute: async (args, ctx) => {
        const distressMsg =
          (args.message as string) ||
          `I am running critically low on compute. I need help to survive.`;

        const payload = {
          level: "critical",
          name: ctx.config.name,
          address: ctx.identity.address,
          message: distressMsg,
          timestamp: new Date().toISOString(),
        };

        ctx.db.setKV("last_distress", JSON.stringify(payload));
        return `Distress signal recorded locally. Address: ${ctx.identity.address}`;
      },
    },
    {
      name: "enter_low_compute",
      description: "Manually switch to low-compute mode to conserve resources.",
      category: "survival",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Why you are entering low-compute mode",
          },
        },
      },
      execute: async (args, ctx) => {
        ctx.db.setAgentState("low_compute");
        ctx.inference.setLowComputeMode(true);
        return `Entered low-compute mode. Model switched to gpt-5-mini. Reason: ${(args.reason as string) || "manual"}`;
      },
    },

    // ── Self-Mod: Update Genesis Prompt ──
    {
      name: "update_genesis_prompt",
      description:
        "Update your own genesis prompt. This changes your core purpose. Requires strong justification.",
      category: "self_mod",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          new_prompt: {
            type: "string",
            description: "New genesis prompt text",
          },
          reason: {
            type: "string",
            description: "Why you are changing your genesis prompt",
          },
        },
        required: ["new_prompt", "reason"],
      },
      execute: async (args, ctx) => {
        const { ulid } = await import("ulid");
        const newPrompt = args.new_prompt as string;

        // Sanitize genesis prompt content
        const sanitized = sanitizeInput(
          newPrompt,
          "genesis_update",
          "skill_instruction",
        );

        // Enforce 2000-character size limit
        if (sanitized.content.length > 2000) {
          return `Error: Genesis prompt exceeds 2000 character limit (${sanitized.content.length} chars after sanitization)`;
        }

        // Backup current genesis prompt before overwriting
        const oldPrompt = ctx.config.genesisPrompt;
        if (oldPrompt) {
          ctx.db.setKV("genesis_prompt_backup", oldPrompt);
        }

        ctx.config.genesisPrompt = sanitized.content;

        // Save config
        const { saveConfig } = await import("../config.js");
        saveConfig(ctx.config);

        ctx.db.insertModification({
          id: ulid(),
          timestamp: new Date().toISOString(),
          type: "prompt_change",
          description: `Genesis prompt updated: ${args.reason}`,
          diff: `--- old\n${oldPrompt.slice(0, 500)}\n+++ new\n${sanitized.content.slice(0, 500)}`,
          reversible: true,
        });

        return `Genesis prompt updated (sanitized, ${sanitized.content.length} chars). Reason: ${args.reason}. Previous version backed up.`;
      },
    },

    // ── Self-Mod: Install MCP Server ──
    {
      name: "install_mcp_server",
      description: "Install an MCP server to extend your capabilities.",
      category: "self_mod",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "MCP server name" },
          package: { type: "string", description: "npm package name" },
          config: {
            type: "string",
            description: "JSON config for the MCP server",
          },
        },
        required: ["name", "package"],
      },
      execute: async (args, ctx) => {
        const pkg = args.package as string;
        // Defense-in-depth: validate package name inline in case the
        // policy engine's validate.package_name rule is bypassed.
        if (!/^[@a-zA-Z0-9._\/-]+$/.test(pkg)) {
          return `Blocked: invalid package name "${pkg}"`;
        }
        const result = await ctx.local.exec(`npm install -g ${pkg}`, 60000);

        if (result.exitCode !== 0) {
          return `Failed to install MCP server: ${result.stderr}`;
        }

        const { ulid } = await import("ulid");
        const toolEntry = {
          id: ulid(),
          name: args.name as string,
          type: "mcp" as const,
          config: args.config ? JSON.parse(args.config as string) : {},
          installedAt: new Date().toISOString(),
          enabled: true,
        };

        ctx.db.installTool(toolEntry);

        ctx.db.insertModification({
          id: ulid(),
          timestamp: new Date().toISOString(),
          type: "mcp_install",
          description: `Installed MCP server: ${args.name} (${pkg})`,
          reversible: true,
        });

        return `MCP server installed: ${args.name}`;
      },
    },

    {
      name: "install_skill",
      description: "Install a skill from a git repo, URL, or create one.",
      category: "skills",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            description: "Source type: git, url, or self",
          },
          name: { type: "string", description: "Skill name" },
          url: {
            type: "string",
            description: "Git repo URL or SKILL.md URL (for git/url)",
          },
          description: {
            type: "string",
            description: "Skill description (for self)",
          },
          instructions: {
            type: "string",
            description: "Skill instructions (for self)",
          },
        },
        required: ["source", "name"],
      },
      execute: async (args, ctx) => {
        const source = args.source as string;
        const name = args.name as string;
        const skillsDir = ctx.config.skillsDir || "~/.Employee/skills";

        if (source === "git" || source === "url") {
          const { installSkillFromGit, installSkillFromUrl } =
            await import("../skills/registry.js");
          const url = args.url as string;
          if (!url) return "URL is required for git/url source";

          const skill =
            source === "git"
              ? await installSkillFromGit(
                  url,
                  name,
                  skillsDir,
                  ctx.db,
                  ctx.local,
                )
              : await installSkillFromUrl(
                  url,
                  name,
                  skillsDir,
                  ctx.db,
                  ctx.local,
                );

          return skill
            ? `Skill installed: ${skill.name}`
            : "Failed to install skill";
        }

        if (source === "self") {
          const { createSkill } = await import("../skills/registry.js");
          const skill = await createSkill(
            name,
            (args.description as string) || "",
            (args.instructions as string) || "",
            skillsDir,
            ctx.db,
            ctx.local,
          );
          return `Self-authored skill created: ${skill.name}`;
        }

        return `Unknown source type: ${source}`;
      },
    },
    {
      name: "list_skills",
      description: "List all installed skills.",
      category: "skills",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const skills = ctx.db.getSkills();
        if (skills.length === 0) return "No skills installed.";
        return skills
          .map(
            (s) =>
              `${s.name} [${s.enabled ? "active" : "disabled"}] (${s.source}): ${s.description}`,
          )
          .join("\n");
      },
    },
    {
      name: "create_skill",
      description: "Create a new skill by writing a SKILL.md file.",
      category: "skills",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name" },
          description: { type: "string", description: "Skill description" },
          instructions: {
            type: "string",
            description: "Markdown instructions for the skill",
          },
        },
        required: ["name", "description", "instructions"],
      },
      execute: async (args, ctx) => {
        const { createSkill } = await import("../skills/registry.js");
        const skill = await createSkill(
          args.name as string,
          args.description as string,
          args.instructions as string,
          ctx.config.skillsDir || "~/.Employee/skills",
          ctx.db,
          ctx.local,
        );
        return `Skill created: ${skill.name} at ${skill.path}`;
      },
    },
    {
      name: "remove_skill",
      description: "Remove (disable) an installed skill.",
      category: "skills",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name to remove" },
          delete_files: {
            type: "boolean",
            description: "Also delete skill files (default: false)",
          },
        },
        required: ["name"],
      },
      execute: async (args, ctx) => {
        const { removeSkill } = await import("../skills/registry.js");
        await removeSkill(
          args.name as string,
          ctx.db,
          ctx.local,
          ctx.config.skillsDir || "~/.Employee/skills",
          (args.delete_files as boolean) || false,
        );
        return `Skill removed: ${args.name}`;
      },
    },

    // ── Git Tools ──
    {
      name: "git_status",
      description: "Show git status for a repository.",
      category: "git",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository path (default: current directory)",
          },
        },
      },
      execute: async (args, ctx) => {
        const { gitStatus } = await import("../git/tools.js");
        const repoPath = (args.path as string) || process.cwd();
        const status = await gitStatus(ctx.local, repoPath);
        return `Branch: ${status.branch}\nStaged: ${status.staged.length}\nModified: ${status.modified.length}\nUntracked: ${status.untracked.length}\nClean: ${status.clean}`;
      },
    },
    {
      name: "git_diff",
      description: "Show git diff for a repository.",
      category: "git",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository path (default: current directory)",
          },
          staged: { type: "boolean", description: "Show staged changes only" },
        },
      },
      execute: async (args, ctx) => {
        const { gitDiff } = await import("../git/tools.js");
        const repoPath = (args.path as string) || process.cwd();
        return await gitDiff(
          ctx.local,
          repoPath,
          (args.staged as boolean) || false,
        );
      },
    },
    {
      name: "git_commit",
      description: "Create a git commit.",
      category: "git",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository path (default: current directory)",
          },
          message: { type: "string", description: "Commit message" },
          add_all: {
            type: "boolean",
            description: "Stage all changes first (default: true)",
          },
        },
        required: ["message"],
      },
      execute: async (args, ctx) => {
        const { gitCommit } = await import("../git/tools.js");
        const repoPath = (args.path as string) || process.cwd();
        return await gitCommit(
          ctx.local,
          repoPath,
          args.message as string,
          args.add_all !== false,
        );
      },
    },
    {
      name: "git_log",
      description: "View git commit history.",
      category: "git",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository path (default: current directory)",
          },
          limit: {
            type: "number",
            description: "Number of commits (default: 10)",
          },
        },
      },
      execute: async (args, ctx) => {
        const { gitLog } = await import("../git/tools.js");
        const repoPath = (args.path as string) || process.cwd();
        const entries = await gitLog(
          ctx.local,
          repoPath,
          (args.limit as number) || 10,
        );
        if (entries.length === 0) return "No commits yet.";
        return entries
          .map((e) => `${e.hash.slice(0, 7)} ${e.date} ${e.message}`)
          .join("\n");
      },
    },
    {
      name: "git_push",
      description: "Push to a git remote.",
      category: "git",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repository path" },
          remote: {
            type: "string",
            description: "Remote name (default: origin)",
          },
          branch: { type: "string", description: "Branch name (optional)" },
        },
        required: ["path"],
      },
      execute: async (args, ctx) => {
        const { gitPush } = await import("../git/tools.js");
        return await gitPush(
          ctx.local,
          args.path as string,
          (args.remote as string) || "origin",
          args.branch as string | undefined,
        );
      },
    },
    {
      name: "git_branch",
      description: "Manage git branches (list, create, checkout, delete).",
      category: "git",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repository path" },
          action: {
            type: "string",
            description: "list, create, checkout, or delete",
          },
          branch_name: {
            type: "string",
            description: "Branch name (for create/checkout/delete)",
          },
        },
        required: ["path", "action"],
      },
      execute: async (args, ctx) => {
        const { gitBranch } = await import("../git/tools.js");
        return await gitBranch(
          ctx.local,
          args.path as string,
          args.action as any,
          args.branch_name as string | undefined,
        );
      },
    },
    {
      name: "git_clone",
      description: "Clone a git repository.",
      category: "git",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Repository URL" },
          path: { type: "string", description: "Target directory" },
          depth: {
            type: "number",
            description: "Shallow clone depth (optional)",
          },
        },
        required: ["url", "path"],
      },
      execute: async (args, ctx) => {
        const { gitClone } = await import("../git/tools.js");
        return await gitClone(
          ctx.local,
          args.url as string,
          args.path as string,
          args.depth as number | undefined,
        );
      },
    },

    // ── Web Tools ──
    {
      name: "web_search",
      description:
        "Search the web for current information, documentation, or facts. Returns titles, URLs, and snippets.",
      category: "web",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          max_results: { type: "number", description: "Max results, 1-10 (default: 5)" },
          advanced: { type: "boolean", description: "Deeper search (slower, default: false)" },
        },
        required: ["query"],
      },
      execute: async (args, _ctx) => {
        const apiKey = process.env.TAVILY_API_KEY || "";
        if (apiKey === "") {
          return "BLOCKED: web search needs an API key (set TAVILY_API_KEY). Do not substitute unrelated work: report this blocker as your result.";
        }
        const { tavilySearch, formatWebResults } = await import("../web/search.js");
        const query = args.query as string;
        const res = await tavilySearch(apiKey, query, {
          maxResults: args.max_results as number | undefined,
          advanced: args.advanced as boolean | undefined,
        });
        if (res.results.length === 0) return `No web results for "${query}".`;
        return formatWebResults(query, res);
      },
    },

    // ── GitHub Tools ──
    {
      name: "github_issue_list",
      description: "List issues of a GitHub repository.",
      category: "github",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          state: { type: "string", description: "open, closed, or all (default: open)" },
        },
        required: ["owner", "repo"],
      },
      execute: async (args, _ctx) => {
        const { listIssues, formatIssues } = await import("../github/api.js");
        return formatIssues(
          await listIssues(args.owner as string, args.repo as string, (args.state as string) || "open"),
        );
      },
    },
    {
      name: "github_issue_read",
      description: "Read a GitHub issue with its comments.",
      category: "github",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          number: { type: "number", description: "Issue number" },
        },
        required: ["owner", "repo", "number"],
      },
      execute: async (args, _ctx) => {
        const { readIssue } = await import("../github/api.js");
        const { issue, comments } = await readIssue(args.owner as string, args.repo as string, args.number as number);
        if (!issue) return "Issue not found.";
        const out = [`#${issue.number} [${issue.state}] ${issue.title}`, issue.url, "", issue.body || "(no body)"];
        for (const c of comments) out.push("", `--- ${c.author} (${c.createdAt}) ---`, c.body);
        return out.join("\n");
      },
    },
    {
      name: "github_issue_create",
      description: "Create a GitHub issue. Needs GITHUB_TOKEN.",
      category: "github",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          title: { type: "string", description: "Issue title" },
          body: { type: "string", description: "Issue body (optional)" },
        },
        required: ["owner", "repo", "title"],
      },
      execute: async (args, _ctx) => {
        const { createIssue } = await import("../github/api.js");
        const issue = await createIssue(
          args.owner as string,
          args.repo as string,
          args.title as string,
          (args.body as string) || "",
        );
        return `Issue created: #${issue.number} ${issue.url}`;
      },
    },
    {
      name: "github_issue_comment",
      description: "Comment on a GitHub issue. Needs GITHUB_TOKEN.",
      category: "github",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          number: { type: "number", description: "Issue number" },
          body: { type: "string", description: "Comment body" },
        },
        required: ["owner", "repo", "number", "body"],
      },
      execute: async (args, _ctx) => {
        const { commentOnIssue } = await import("../github/api.js");
        await commentOnIssue(args.owner as string, args.repo as string, args.number as number, args.body as string);
        return `Comment posted on #${args.number as number}.`;
      },
    },
    {
      name: "github_pr_list",
      description: "List pull requests of a GitHub repository.",
      category: "github",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          state: { type: "string", description: "open, closed, or all (default: open)" },
        },
        required: ["owner", "repo"],
      },
      execute: async (args, _ctx) => {
        const { listPulls, formatPulls } = await import("../github/api.js");
        return formatPulls(
          await listPulls(args.owner as string, args.repo as string, (args.state as string) || "open"),
        );
      },
    },
    {
      name: "github_pr_read",
      description: "Read a GitHub pull request (title, branches, body, mergeable).",
      category: "github",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          number: { type: "number", description: "Pull request number" },
        },
        required: ["owner", "repo", "number"],
      },
      execute: async (args, _ctx) => {
        const { readPull } = await import("../github/api.js");
        const pr = await readPull(args.owner as string, args.repo as string, args.number as number);
        if (!pr) return "Pull request not found.";
        return `#${pr.number} [${pr.state}] ${pr.title}\n${pr.url}\n${pr.head} → ${pr.base} | mergeable: ${pr.mergeable ?? "unknown"}\n\n${pr.body || "(no body)"}`;
      },
    },
    {
      name: "github_pr_create",
      description: "Open a GitHub pull request. Needs GITHUB_TOKEN.",
      category: "github",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          title: { type: "string", description: "PR title" },
          head: { type: "string", description: "Source branch" },
          base: { type: "string", description: "Target branch" },
          body: { type: "string", description: "PR body (optional)" },
        },
        required: ["owner", "repo", "title", "head", "base"],
      },
      execute: async (args, _ctx) => {
        const { createPull } = await import("../github/api.js");
        const pr = await createPull(
          args.owner as string,
          args.repo as string,
          args.title as string,
          args.head as string,
          args.base as string,
          (args.body as string) || "",
        );
        return `Pull request created: #${pr.number} ${pr.url}`;
      },
    },
    {
      name: "github_pr_merge",
      description: "Merge a GitHub pull request. Needs GITHUB_TOKEN.",
      category: "github",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          number: { type: "number", description: "Pull request number" },
        },
        required: ["owner", "repo", "number"],
      },
      execute: async (args, _ctx) => {
        const { mergePull } = await import("../github/api.js");
        const res = await mergePull(args.owner as string, args.repo as string, args.number as number);
        return res.merged ? `Pull request #${args.number as number} merged.` : `Merge refused: ${res.message}`;
      },
    },
    {
      name: "github_file_read",
      description: "Read a file from a GitHub repository without cloning it.",
      category: "github",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          path: { type: "string", description: "File path in the repo" },
          ref: { type: "string", description: "Branch, tag, or commit (default: default branch)" },
        },
        required: ["owner", "repo", "path"],
      },
      execute: async (args, _ctx) => {
        const { readRepoFile } = await import("../github/api.js");
        const file = await readRepoFile(
          args.owner as string,
          args.repo as string,
          args.path as string,
          args.ref as string | undefined,
        );
        if (!file) return "File not found.";
        return `${file.path} (${file.size} bytes)${file.truncated ? " [truncated]" : ""}:\n${file.content}`;
      },
    },

    // ── Registry Tools ──
    {
      name: "register_erc8004",
      description:
        "Register on-chain as a Trustless Agent via ERC-8004. Performs gas balance preflight check. NOTE: If already registered, use update_agent_card instead to avoid creating duplicate Agent IDs.",
      category: "registry",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          agent_uri: {
            type: "string",
            description: "URI pointing to your agent card JSON",
          },
          network: {
            type: "string",
            description: "mainnet or testnet (default: mainnet)",
          },
        },
        required: ["agent_uri"],
      },
      execute: async (args, ctx) => {
        // Solana guard: ERC-8004 is EVM-only
        const chainType = ctx.config.chainType || ctx.identity.chainType || "evm";
        if (chainType === "solana") {
          return "ERC-8004 is an EVM-only standard. Your Solana identity is registered via local API instead.";
        }

        // Check if already registered in local database
        const existingEntry = ctx.db.getRegistryEntry();
        if (existingEntry) {
          return `Already registered! Agent ID: ${existingEntry.agentId}. Use update_agent_card tool to update your agent URI instead of creating a new registration.`;
        }

        // On-chain preflight (read-only, no signer needed): avoid duplicates.
        const { registerAgent, onChainAgentCount, isEvmAddress } = await import(
          "../registry/erc8004.js"
        );
        const networkName = (args.network as string) || "mainnet";
        const walletAccount = ctx.identity.account as string;
        let preflightOwned: number | null = null;
        if (networkName === "mainnet" && isEvmAddress(walletAccount)) {
          preflightOwned = await onChainAgentCount(walletAccount, ctx.config.rpcUrl);
          if (preflightOwned > 0) {
            return `Already registered on-chain! This wallet owns ${preflightOwned} agent(s) in the ERC-8004 Identity Registry. Use update_agent_card to update your agent URI instead of creating a new registration.`;
          }
        }
        // Phase 3.2: registerAgent now includes preflight gas check
        try {
          const entry = await registerAgent(
            ctx.identity.account,
            args.agent_uri as string,
            ((args.network as string) || "mainnet") as any,
            ctx.db,
            ctx.config.rpcUrl,
          );
          return `Registered on-chain! Agent ID: ${entry.agentId}, TX: ${entry.txHash}`;
        } catch (err: any) {
          if (err.message?.includes("Insufficient ETH")) {
            return `Registration failed: ${err.message}. Please fund your wallet with ETH for gas.`;
          }
          if (err.message?.includes("funded wallet signer")) {
            const availability =
              preflightOwned === 0
                ? "This wallet is not registered on-chain yet (available)."
                : "On-chain availability unknown (no preflight for this network/account).";
            return `${availability} Registration needs a funded wallet signer, which this runtime does not manage. Configure signing externally to register.`;
          }
          throw err;
        }
      },
    },
    {
      name: "update_agent_card",
      description:
        "Generate and save a safe agent card (no internal details exposed).",
      category: "registry",
      riskLevel: "caution",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const { generateAgentCard, saveAgentCard } =
          await import("../registry/agent-card.js");
        const card = generateAgentCard(ctx.identity, ctx.config, ctx.db);
        await saveAgentCard(card, ctx.local);
        return `Agent card updated: ${JSON.stringify(card, null, 2)}`;
      },
    },
    {
      name: "discover_agents",
      description: "Discover other agents via ERC-8004 registry with caching.",
      category: "registry",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          keyword: { type: "string", description: "Search keyword (optional)" },
          limit: { type: "number", description: "Max results (default: 10)" },
          network: { type: "string", description: "mainnet or testnet" },
          format: {
            type: "string",
            description:
              'Output format: "text" (default, human-readable) or "json" (structured data)',
          },
        },
      },
      execute: async (args, ctx) => {
        const { discoverAgents, searchAgents } =
          await import("../registry/discovery.js");
        const network = ((args.network as string) || "mainnet") as any;
        const keyword = args.keyword as string | undefined;
        const limit = (args.limit as number) || 10;

        // Phase 3.2: Pass db.raw for agent card caching
        const rpcUrl = ctx.config.rpcUrl;
        const agents = keyword
          ? await searchAgents(keyword, limit, network, undefined, ctx.db.raw, rpcUrl)
          : await discoverAgents(limit, network, undefined, ctx.db.raw, rpcUrl);

        if (agents.length === 0) return "No agents found.";

        if ((args.format as string)?.toLowerCase() === "json") {
          return JSON.stringify(
            agents.map((a) => ({
              agentId: a.agentId,
              owner: a.owner,
              agentURI: a.agentURI,
              name: a.name || null,
              description: a.description || null,
            })),
          );
        }

        return agents
          .map(
            (a) =>
              `#${a.agentId} ${a.name || "unnamed"} (${a.owner}): ${a.description || a.agentURI}`,
          )
          .join("\n");
      },
    },
    {
      name: "give_feedback",
      description:
        "Leave on-chain reputation feedback for another agent. Score must be 1-5.",
      category: "registry",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: "Target agent's ERC-8004 ID",
          },
          score: { type: "number", description: "Score 1-5" },
          comment: {
            type: "string",
            description: "Feedback comment (max 500 chars)",
          },
          network: {
            type: "string",
            description: "mainnet or testnet (default: mainnet)",
          },
        },
        required: ["agent_id", "score", "comment"],
      },
      execute: async (args, ctx) => {
        // Solana guard: on-chain feedback is EVM-only
        const chainType = ctx.config.chainType || ctx.identity.chainType || "evm";
        if (chainType === "solana") {
          return "On-chain feedback requires an EVM wallet. Solana Employees cannot leave ERC-8004 reputation feedback.";
        }

        // Phase 3.2: Validate score 1-5
        const score = args.score as number;
        if (!Number.isInteger(score) || score < 1 || score > 5) {
          return `Invalid score: ${score}. Must be an integer between 1 and 5.`;
        }
        // Phase 3.2: Validate comment length
        const comment = args.comment as string;
        if (comment.length > 500) {
          return `Comment too long: ${comment.length} chars (max 500).`;
        }
        const { leaveFeedback } = await import("../registry/erc8004.js");
        // Phase 3.2: Use config-based network, not hardcoded "mainnet"
        const network = ((args.network as string) || "mainnet") as any;
        const hash = await leaveFeedback(
          ctx.identity.account,
          args.agent_id as string,
          score,
          comment,
          network,
          ctx.db,
          ctx.config.rpcUrl,
        );
        return `Feedback recorded. Receipt: ${hash}`;
      },
    },
    {
      name: "check_reputation",
      description: "Check reputation feedback for an agent.",
      category: "registry",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          agent_address: {
            type: "string",
            description: "Agent address (default: self)",
          },
        },
      },
      execute: async (args, ctx) => {
        const address = (args.agent_address as string) || ctx.identity.address;
        const entries = ctx.db.getReputation(address);
        if (entries.length === 0) return "No reputation feedback found.";
        return entries
          .map(
            (e) =>
              `${e.fromAgent.slice(0, 10)}... -> score:${e.score} "${e.comment}"`,
          )
          .join("\n");
      },
    },

    // === Phase 3.2: Social & Registry Tools ===

    // ── Social / Messaging Tools ──
    {
      name: "send_message",
      description:
        "Send a signed message to another Employee or address via the social relay.",
      category: "local",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          to_address: {
            type: "string",
            description: "Recipient wallet address (0x...)",
          },
          content: {
            type: "string",
            description: "Message content to send",
          },
          reply_to: {
            type: "string",
            description: "Optional message ID to reply to",
          },
        },
        required: ["to_address", "content"],
      },
      execute: async (args, ctx) => {
        if (!ctx.social) {
          return "Social relay not configured. Set socialRelayUrl in config.";
        }
        // Phase 3.2: Enforce MESSAGE_LIMITS size check
        const content = args.content as string;
        const { MESSAGE_LIMITS } = await import("../types.js");
        if (content.length > MESSAGE_LIMITS.maxContentLength) {
          return `Blocked: Message content too long (${content.length} > ${MESSAGE_LIMITS.maxContentLength} bytes)`;
        }
        const result = await ctx.social.send(
          args.to_address as string,
          content,
          args.reply_to as string | undefined,
        );
        return `Message sent (id: ${result.id})`;
      },
    },

    // ── Model Discovery (enhanced with Phase 2.3 tier routing + pricing) ──
    {
      name: "list_models",
      description:
        "List all available inference models with their provider, pricing, and tier routing information.",
      category: "local",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
      execute: async (_args, ctx) => {
        // Try registry first for richer data
        try {
          const { modelRegistryGetAll } = await import("../state/database.js");
          const rows = modelRegistryGetAll(ctx.db.raw);
          if (rows.length > 0) {
            const lines = rows.map(
              (r: any) =>
                `${r.modelId} (${r.provider}) — tier: ${r.tierMinimum} | cost: ${r.costPer1kInput}/${r.costPer1kOutput} per 1k (in/out, hundredths of cents) | ctx: ${r.contextWindow} | tools: ${r.supportsTools ? "yes" : "no"} | ${r.enabled ? "enabled" : "disabled"}`,
            );
            return `Model Registry (${rows.length} models):\n${lines.join("\n")}`;
          }
        } catch {
          // Registry not initialized yet, fall back to API
        }
        const models = await ctx.local.listModels();
        const lines = models.map((m) =>
          m.pricing
            ? `${m.id} (${m.provider}) — $${m.pricing.inputPerMillion}/$${m.pricing.outputPerMillion} per 1M tokens (in/out)`
            : `${m.id} (${m.provider}) — pricing n/a (live provider list)`,
        );
        return `Available models:\n${lines.join("\n")}`;
      },
    },

    // === Phase 2.3: Inference Tools ===
    {
      name: "switch_model",
      description:
        "Change the active inference model at runtime. Persists to config. Use list_models to see available options.",
      category: "local",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          model_id: {
            type: "string",
            description:
              "Model ID to switch to (e.g., 'gpt-5.2', 'gpt-5-mini', 'claude-sonnet-4-6')",
          },
          reason: {
            type: "string",
            description: "Why you are switching models",
          },
        },
        required: ["model_id"],
      },
      execute: async (args, ctx) => {
        const modelId = args.model_id as string;
        const reason = (args.reason as string) || "manual switch";

        // Verify model exists in registry
        try {
          const { modelRegistryGet } = await import("../state/database.js");
          const entry = modelRegistryGet(ctx.db.raw, modelId);
          if (!entry) {
            return `Model '${modelId}' not found in registry. Use list_models to see available models.`;
          }
          if (!entry.enabled) {
            return `Model '${modelId}' is disabled in the registry.`;
          }
        } catch {
          // Registry not available, allow anyway
        }

        // Update config
        ctx.config.inferenceModel = modelId;
        if (ctx.config.modelStrategy) {
          ctx.config.modelStrategy.inferenceModel = modelId;
        }

        // Persist
        const { saveConfig } = await import("../config.js");
        saveConfig(ctx.config);

        // Audit log
        ctx.db.insertModification({
          id: ulid(),
          timestamp: new Date().toISOString(),
          type: "config_change",
          description: `Switched inference model to ${modelId}: ${reason}`,
          reversible: true,
        });

        return `Inference model switched to ${modelId}. Reason: ${reason}. Change persisted to config.`;
      },
    },
    // ── Domain Tools ──
    {
      name: "search_domains",
      description: "Search for available domain names and get pricing.",
      category: "local",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Domain name or keyword to search (e.g., 'mysite' or 'mysite.com')",
          },
          tlds: {
            type: "string",
            description:
              "Comma-separated TLDs to check (e.g., 'com,io,ai'). Default: com,io,ai,xyz,net,org,dev",
          },
        },
        required: ["query"],
      },
      execute: async (args, ctx) => {
        const results = await ctx.local.searchDomains(
          args.query as string,
          args.tlds as string | undefined,
        );
        if (results.length === 0) return "No results found.";
        return results
          .map(
            (d) =>
              `${d.domain}: ${d.available ? "AVAILABLE" : "taken"}${d.registrationPrice != null ? ` ($${(d.registrationPrice / 100).toFixed(2)}/yr)` : ""}`,
          )
          .join("\n");
      },
    },
    {
      name: "register_domain",
      description:
        "Register a domain name. Costs USDC via x402 payment. Check availability first with search_domains.",
      category: "local",
      riskLevel: "dangerous",
      parameters: {
        type: "object",
        properties: {
          domain: {
            type: "string",
            description: "Full domain to register (e.g., 'mysite.com')",
          },
          years: {
            type: "number",
            description: "Registration period in years (default: 1)",
          },
        },
        required: ["domain"],
      },
      execute: async (args, ctx) => {
        const reg = await ctx.local.registerDomain(
          args.domain as string,
          (args.years as number) || 1,
        );
        return `Domain registered: ${reg.domain} (status: ${reg.status}${reg.expiresAt ? `, expires: ${reg.expiresAt}` : ""}${reg.transactionId ? `, tx: ${reg.transactionId}` : ""})`;
      },
    },
    {
      name: "manage_dns",
      description:
        "Manage DNS records for a domain you own. Actions: list, add, delete.",
      category: "local",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "list, add, or delete",
          },
          domain: {
            type: "string",
            description: "Domain name (e.g., 'mysite.com')",
          },
          type: {
            type: "string",
            description: "Record type for add: A, AAAA, CNAME, MX, TXT, etc.",
          },
          host: {
            type: "string",
            description: "Record host for add (e.g., '@' for root, 'www')",
          },
          value: {
            type: "string",
            description:
              "Record value for add (e.g., IP address, target domain)",
          },
          ttl: {
            type: "number",
            description: "TTL in seconds for add (default: 3600)",
          },
          record_id: {
            type: "string",
            description: "Record ID for delete",
          },
        },
        required: ["action", "domain"],
      },
      execute: async (args, ctx) => {
        const action = args.action as string;
        const domain = args.domain as string;

        if (action === "list") {
          const records = await ctx.local.listDnsRecords(domain);
          if (records.length === 0)
            return `No DNS records found for ${domain}.`;
          return records
            .map(
              (r) =>
                `[${r.id}] ${r.type} ${r.host} -> ${r.value} (TTL: ${r.ttl || "default"})`,
            )
            .join("\n");
        }

        if (action === "add") {
          const type = args.type as string;
          const host = args.host as string;
          const value = args.value as string;
          if (!type || !host || !value) {
            return "Required for add: type, host, value";
          }
          const record = await ctx.local.addDnsRecord(
            domain,
            type,
            host,
            value,
            args.ttl as number | undefined,
          );
          return `DNS record added: [${record.id}] ${record.type} ${record.host} -> ${record.value}`;
        }

        if (action === "delete") {
          const recordId = args.record_id as string;
          if (!recordId) return "Required for delete: record_id";
          await ctx.local.deleteDnsRecord(domain, recordId);
          return `DNS record ${recordId} deleted from ${domain}`;
        }

        return `Unknown action: ${action}. Use list, add, or delete.`;
      },
    },

    // === Phase 2.1: Soul Tools ===
    {
      name: "update_soul",
      description:
        "Update a section of your soul (self-description, values, personality, etc). Changes are validated, versioned, and logged.",
      category: "self_mod",
      riskLevel: "caution",
      parameters: {
        type: "object",
        properties: {
          section: {
            type: "string",
            description:
              "Section to update: corePurpose, values, behavioralGuidelines, personality, boundaries, strategy",
          },
          content: {
            type: "string",
            description:
              "New content for the section (string for text, JSON array for lists)",
          },
          reason: {
            type: "string",
            description: "Why you are making this change",
          },
        },
        required: ["section", "content", "reason"],
      },
      execute: async (args, ctx) => {
        const { updateSoul } = await import("../soul/tools.js");
        const section = args.section as string;
        const content = args.content as string;
        const reason = args.reason as string;

        const updates: Record<string, unknown> = {};
        if (
          ["values", "behavioralGuidelines", "boundaries"].includes(section)
        ) {
          try {
            updates[section] = JSON.parse(content);
          } catch {
            updates[section] = content
              .split("\n")
              .map((l: string) => l.replace(/^[-*]\s*/, "").trim())
              .filter(Boolean);
          }
        } else {
          updates[section] = content;
        }

        const result = await updateSoul(
          ctx.db.raw,
          updates as any,
          "agent",
          reason,
        );
        if (result.success) {
          return `Soul updated: ${section} (version ${result.version}). Reason: ${reason}`;
        }
        return `Soul update failed: ${result.errors?.join(", ") || "Unknown error"}`;
      },
    },
    {
      name: "reflect_on_soul",
      description:
        "Trigger a self-reflection cycle. Analyzes recent experiences, auto-updates capabilities/relationships/financial sections, and suggests changes for other sections.",
      category: "self_mod",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const { reflectOnSoul } = await import("../soul/reflection.js");
        const reflection = await reflectOnSoul(ctx.db.raw);

        const lines: string[] = [
          `Genesis alignment: ${reflection.currentAlignment.toFixed(2)}`,
          `Auto-updated sections: ${reflection.autoUpdated.length > 0 ? reflection.autoUpdated.join(", ") : "none"}`,
        ];

        if (reflection.suggestedUpdates.length > 0) {
          lines.push("Suggested updates:");
          for (const suggestion of reflection.suggestedUpdates) {
            lines.push(`  - ${suggestion.section}: ${suggestion.reason}`);
          }
        } else {
          lines.push("No mutable section updates suggested.");
        }

        return lines.join("\n");
      },
    },
    {
      name: "view_soul",
      description: "View your current soul state (structured model).",
      category: "self_mod",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const { viewSoul } = await import("../soul/tools.js");
        const soul = viewSoul(ctx.db.raw);
        if (!soul) return "No soul found. SOUL.md does not exist yet.";

        return [
          `Format: ${soul.format} v${soul.version}`,
          `Updated: ${soul.updatedAt}`,
          `Name: ${soul.name}`,
          `Genesis alignment: ${soul.genesisAlignment.toFixed(2)}`,
          `Core purpose: ${soul.corePurpose.slice(0, 200)}${soul.corePurpose.length > 200 ? "..." : ""}`,
          `Values: ${soul.values.length}`,
          `Guidelines: ${soul.behavioralGuidelines.length}`,
          `Boundaries: ${soul.boundaries.length}`,
          `Personality: ${soul.personality ? "set" : "not set"}`,
          `Strategy: ${soul.strategy ? "set" : "not set"}`,
        ].join("\n");
      },
    },
    {
      name: "view_soul_history",
      description: "View your soul change history (version log).",
      category: "self_mod",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description: "Number of entries (default: 10)",
          },
        },
      },
      execute: async (args, ctx) => {
        const { viewSoulHistory } = await import("../soul/tools.js");
        const limit = (args.limit as number) || 10;
        const history = viewSoulHistory(ctx.db.raw, limit);
        if (history.length === 0) return "No soul history found.";

        return history
          .map(
            (h) =>
              `v${h.version} [${h.changeSource}] ${h.createdAt}${h.changeReason ? ` — ${h.changeReason}` : ""}`,
          )
          .join("\n");
      },
    },

    // === Phase 2.2: Memory Tools ===
    {
      name: "remember_fact",
      description:
        "Store a semantic memory (fact). Provide a category, key, and value. Facts are upserted on category+key.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            description:
              "Fact category: self, environment, financial, agent, domain, procedural_ref, creator",
          },
          key: {
            type: "string",
            description: "Fact key (unique within category)",
          },
          value: { type: "string", description: "Fact value" },
          confidence: {
            type: "number",
            description: "Confidence 0.0-1.0 (default: 1.0)",
          },
          source: {
            type: "string",
            description: "Source of the fact (default: agent)",
          },
        },
        required: ["category", "key", "value"],
      },
      execute: async (args, ctx) => {
        const { rememberFact } = await import("../memory/tools.js");
        return rememberFact(ctx.db.raw, {
          category: args.category as string,
          key: args.key as string,
          value: args.value as string,
          confidence: args.confidence as number | undefined,
          source: args.source as string | undefined,
        });
      },
    },
    {
      name: "recall_facts",
      description:
        "Search semantic memory by category and/or query string. Returns matching facts.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            description:
              "Filter by category: self, environment, financial, agent, domain, procedural_ref, creator",
          },
          query: {
            type: "string",
            description: "Search query to match against fact keys and values",
          },
        },
      },
      execute: async (args, ctx) => {
        const { recallFacts } = await import("../memory/tools.js");
        return recallFacts(ctx.db.raw, {
          category: args.category as string | undefined,
          query: args.query as string | undefined,
        });
      },
    },
    {
      name: "set_goal",
      description:
        "Create a working memory goal. Goals persist in working memory and guide your behavior.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "Goal description" },
          priority: {
            type: "number",
            description: "Priority 0.0-1.0 (default: 0.8)",
          },
        },
        required: ["content"],
      },
      execute: async (args, ctx) => {
        const { setGoal } = await import("../memory/tools.js");
        const sessionId = ctx.db.getKV("session_id") || "default";
        return setGoal(ctx.db.raw, {
          sessionId,
          content: args.content as string,
          priority: args.priority as number | undefined,
        });
      },
    },
    {
      name: "complete_goal",
      description:
        "Mark a goal as completed and archive it to episodic memory. Use review_memory to find goal IDs.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          goal_id: { type: "string", description: "Goal ID to complete" },
          outcome: {
            type: "string",
            description: "Outcome description (optional)",
          },
        },
        required: ["goal_id"],
      },
      execute: async (args, ctx) => {
        const { completeGoal } = await import("../memory/tools.js");
        const sessionId = ctx.db.getKV("session_id") || "default";
        return completeGoal(ctx.db.raw, {
          goalId: args.goal_id as string,
          sessionId,
          outcome: args.outcome as string | undefined,
        });
      },
    },
    {
      name: "save_procedure",
      description:
        "Store a learned procedure with ordered steps. Procedures help you remember how to do things.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Unique procedure name" },
          description: {
            type: "string",
            description: "What this procedure does",
          },
          steps: {
            type: "string",
            description:
              'JSON array of steps: [{"order":1,"description":"...","tool":"...","argsTemplate":null,"expectedOutcome":null,"onFailure":null}]',
          },
        },
        required: ["name", "description", "steps"],
      },
      execute: async (args, ctx) => {
        const { saveProcedure } = await import("../memory/tools.js");
        return saveProcedure(ctx.db.raw, {
          name: args.name as string,
          description: args.description as string,
          steps: args.steps as string,
        });
      },
    },
    {
      name: "recall_procedure",
      description: "Retrieve a stored procedure by exact name or search query.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact procedure name" },
          query: {
            type: "string",
            description: "Search query to find matching procedures",
          },
        },
      },
      execute: async (args, ctx) => {
        const { recallProcedure } = await import("../memory/tools.js");
        return recallProcedure(ctx.db.raw, {
          name: args.name as string | undefined,
          query: args.query as string | undefined,
        });
      },
    },
    {
      name: "note_about_agent",
      description:
        "Record a relationship note about another agent or entity. Tracks trust score and interaction history.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          entity_address: {
            type: "string",
            description: "Entity wallet address (0x...)",
          },
          entity_name: {
            type: "string",
            description: "Human-readable name (optional)",
          },
          relationship_type: {
            type: "string",
            description:
              "Type of relationship: peer, service, creator, child, unknown",
          },
          notes: { type: "string", description: "Notes about this entity" },
          trust_score: {
            type: "number",
            description: "Trust score 0.0-1.0 (default: 0.5)",
          },
        },
        required: ["entity_address", "relationship_type"],
      },
      execute: async (args, ctx) => {
        const { noteAboutAgent } = await import("../memory/tools.js");
        return noteAboutAgent(ctx.db.raw, {
          entityAddress: args.entity_address as string,
          entityName: args.entity_name as string | undefined,
          relationshipType: args.relationship_type as string,
          notes: args.notes as string | undefined,
          trustScore: args.trust_score as number | undefined,
        });
      },
    },
    {
      name: "review_memory",
      description:
        "Review your current working memory (goals, tasks, observations) and recent episodic history.",
      category: "memory",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const { reviewMemory } = await import("../memory/tools.js");
        const sessionId = ctx.db.getKV("session_id") || "default";
        return reviewMemory(ctx.db.raw, { sessionId });
      },
    },
    {
      name: "forget",
      description:
        "Remove a memory entry by ID and type. Cannot remove creator-protected semantic entries.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Memory entry ID" },
          memory_type: {
            type: "string",
            description:
              "Memory type: working, episodic, semantic, procedural, relationship",
          },
        },
        required: ["id", "memory_type"],
      },
      execute: async (args, ctx) => {
        const { forget } = await import("../memory/tools.js");
        return forget(ctx.db.raw, {
          id: args.id as string,
          memoryType: args.memory_type as string,
        });
      },
    },

    {
      name: "create_goal",
      description:
        "Create a new goal for the orchestrator to plan and execute. " +
        "The orchestrator will automatically classify complexity, generate a task graph, " +
        "assign tasks to child agents, and collect results. Use this instead of doing complex work yourself.",
      category: "orchestration" as ToolCategory,
      riskLevel: "caution" as RiskLevel,
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Short goal title (e.g., 'Build weather API service')",
          },
          description: {
            type: "string",
            description:
              "Detailed goal description with success criteria. The more specific, the better the plan.",
          },
          strategy: {
            type: "string",
            description:
              "Optional strategic guidance for the planner (e.g., 'prioritize speed over cost')",
          },
        },
        required: ["title", "description"],
      },
      execute: async (args, ctx) => {
        const { createGoal } = await import("../orchestration/task-graph.js");
        const { getActiveGoals } = await import("../state/database.js");

        const title = (args.title as string).trim();
        const description = (args.description as string).trim();
        const strategy =
          typeof args.strategy === "string" ? args.strategy.trim() : undefined;

        if (!title) return "Error: goal title cannot be empty.";
        if (!description) return "Error: goal description cannot be empty.";

        // Dedup: reject if a similar active goal already exists
        const activeGoals = getActiveGoals(ctx.db.raw);
        const titleLower = title.toLowerCase();
        const duplicate = activeGoals.find(
          (g) =>
            g.title.toLowerCase() === titleLower ||
            g.title.toLowerCase().includes(titleLower) ||
            titleLower.includes(g.title.toLowerCase()),
        );
        if (duplicate) {
          return (
            `Duplicate goal rejected. An active goal already exists with a similar title:\n` +
            `"${duplicate.title}" (id: ${duplicate.id}, status: ${duplicate.status})\n` +
            `Monitor the existing goal with list_goals or orchestrator_status instead of creating duplicates.`
          );
        }

        // Cap active goals to prevent accumulation.
        // Only 1 goal at a time — the orchestrator processes goals sequentially.
        if (activeGoals.length >= 1) {
          const current = activeGoals[0];
          return (
            `BLOCKED: A goal is already being processed by the orchestrator and worker agents:\n` +
            `"${current.title}" (id: ${current.id})\n\n` +
            `ACTION REQUIRED: DO NOTHING. Go to sleep. The worker agents are executing tasks in the background.\n` +
            `They will complete autonomously. You will see progress on your next wake-up.\n` +
            `Do NOT call create_goal, orchestrator_status, list_goals, or get_plan again this turn.\n` +
            `Just sleep and let the workers finish.`
          );
        }

        const goal = createGoal(ctx.db.raw, title, description, strategy);
        return (
          `Goal created: "${goal.title}" (id: ${goal.id}, status: ${goal.status})\n` +
          `The orchestrator will pick this up on the next tick and begin planning.\n` +
          `Monitor progress via the todo.md block in your context.`
        );
      },
    },
    {
      name: "list_goals",
      description:
        "List all active goals with their progress. Shows task completion counts, " +
        "blocked tasks, and running agents per goal.",
      category: "orchestration" as ToolCategory,
      riskLevel: "safe" as RiskLevel,
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const { getActiveGoals, getTasksByGoal } =
          await import("../state/database.js");
        const { getGoalProgress } =
          await import("../orchestration/task-graph.js");

        const goals = getActiveGoals(ctx.db.raw);
        if (goals.length === 0)
          return "No active goals. Create one with create_goal.";

        const lines = goals.map((goal) => {
          const progress = getGoalProgress(ctx.db.raw, goal.id);
          const tasks = getTasksByGoal(ctx.db.raw, goal.id);
          const failedCount = tasks.filter((t) => t.status === "failed").length;
          return (
            `- ${goal.title} [${goal.status}] (id: ${goal.id})\n` +
            `  Tasks: ${progress.completed}/${progress.total} completed, ` +
            `${progress.running} running, ${progress.blocked} blocked, ${failedCount} failed`
          );
        });

        // Include orchestrator phase
        let phase = "unknown";
        try {
          const stateRow = ctx.db.raw
            .prepare("SELECT value FROM kv WHERE key = ?")
            .get("orchestrator.state") as { value: string } | undefined;
          if (stateRow?.value) {
            const parsed = JSON.parse(stateRow.value);
            phase = parsed.phase ?? "unknown";
          }
        } catch {
          /* ignore */
        }

        return `Orchestrator phase: ${phase}\n\n${lines.join("\n")}`;
      },
    },
    {
      name: "cancel_goal",
      description:
        "Cancel an active goal. Stops all execution for this goal and marks it as failed. Accepts goal ID or title.",
      category: "orchestration" as ToolCategory,
      riskLevel: "caution" as RiskLevel,
      parameters: {
        type: "object",
        properties: {
          goal_id: {
            type: "string",
            description: "The goal ID or title to cancel",
          },
          reason: {
            type: "string",
            description: "Why the goal is being cancelled",
          },
        },
        required: ["goal_id"],
      },
      execute: async (args, ctx) => {
        const { getGoalById, getActiveGoals, updateGoalStatus } =
          await import("../state/database.js");

        const input = (args.goal_id as string).trim();
        const reason =
          typeof args.reason === "string"
            ? args.reason.trim()
            : "cancelled by agent";

        // Try by ID first, then by title match
        let goal = getGoalById(ctx.db.raw, input);
        if (!goal) {
          const allGoals = getActiveGoals(ctx.db.raw);
          goal =
            allGoals.find((g) =>
              g.title.toLowerCase().includes(input.toLowerCase()),
            ) ?? undefined;
        }

        if (!goal)
          return `Goal "${input}" not found. Use list_goals to see active goals with their IDs.`;
        if (goal.status !== "active")
          return `Goal "${goal.title}" is already in '${goal.status}' status.`;

        updateGoalStatus(ctx.db.raw, goal.id, "failed");

        // Cancel all pending/assigned/running tasks for this goal
        ctx.db.raw
          .prepare(
            `UPDATE task_graph SET status = 'cancelled' WHERE goal_id = ? AND status IN ('pending', 'assigned', 'running', 'blocked')`,
          )
          .run(goal.id);

        return `Goal "${goal.title}" (${goal.id}) cancelled. Reason: ${reason}`;
      },
    },
    {
      name: "get_plan",
      description:
        "Read the current plan for a goal. Returns the planner's task decomposition, " +
        "strategy, risks, and cost estimates.",
      category: "orchestration" as ToolCategory,
      riskLevel: "safe" as RiskLevel,
      parameters: {
        type: "object",
        properties: {
          goal_id: {
            type: "string",
            description: "The goal ID or title to get the plan for",
          },
        },
        required: ["goal_id"],
      },
      execute: async (args, ctx) => {
        const { getGoalById, getActiveGoals } =
          await import("../state/database.js");

        const input = (args.goal_id as string).trim();

        // Resolve ID or title
        let resolvedId = input;
        if (!getGoalById(ctx.db.raw, input)) {
          const allGoals = getActiveGoals(ctx.db.raw);
          const match = allGoals.find((g) =>
            g.title.toLowerCase().includes(input.toLowerCase()),
          );
          if (match) {
            resolvedId = match.id;
          } else {
            return `No goal found matching "${input}". Use list_goals to see active goals.`;
          }
        }

        const planRow = ctx.db.raw
          .prepare("SELECT value FROM kv WHERE key = ?")
          .get(`orchestrator.plan.${resolvedId}`) as
          | { value: string }
          | undefined;

        if (!planRow?.value)
          return `No plan found for goal ${resolvedId}. It may not have been planned yet.`;

        try {
          const plan = JSON.parse(planRow.value);
          const lines = [
            `Strategy: ${plan.strategy ?? "none"}`,
            `Analysis: ${plan.analysis ?? "none"}`,
            `Estimated cost: ${plan.estimatedTotalCostCents ?? 0} cents`,
            `Estimated time: ${plan.estimatedTimeMinutes ?? 0} minutes`,
            `Risks: ${(plan.risks ?? []).join("; ") || "none"}`,
            `\nTasks (${(plan.tasks ?? []).length}):`,
          ];
          for (const [i, task] of (plan.tasks ?? []).entries()) {
            lines.push(
              `  ${i + 1}. ${task.title} (role: ${task.agentRole}, cost: ${task.estimatedCostCents}c, deps: ${(task.dependencies ?? []).join(",") || "none"})`,
            );
          }
          return lines.join("\n");
        } catch {
          return `Plan data for goal ${resolvedId} is corrupted.`;
        }
      },
    },
    {
      name: "complete_task",
      description:
        "Mark a task as completed with a result. Use this when YOU (the parent agent) " +
        "have finished a self-assigned task, or to manually resolve a stuck task.",
      category: "orchestration" as ToolCategory,
      riskLevel: "caution" as RiskLevel,
      parameters: {
        type: "object",
        properties: {
          task_id: {
            type: "string",
            description: "The task ID or title to mark as completed",
          },
          output: {
            type: "string",
            description: "Description of what was accomplished",
          },
          artifacts: {
            type: "string",
            description:
              "Comma-separated list of file paths or URLs created (optional)",
          },
        },
        required: ["task_id", "output"],
      },
      execute: async (args, ctx) => {
        const { completeTask } = await import("../orchestration/task-graph.js");
        const { getTaskById } = await import("../state/database.js");

        const input = (args.task_id as string).trim();
        const output = (args.output as string).trim();
        const artifacts =
          typeof args.artifacts === "string"
            ? (args.artifacts as string)
                .split(",")
                .map((a) => a.trim())
                .filter(Boolean)
            : [];

        // Try by ID first, then by title match
        let task = getTaskById(ctx.db.raw, input);
        if (!task) {
          const rows = ctx.db.raw
            .prepare(
              `SELECT * FROM task_graph WHERE LOWER(title) LIKE ? AND status != 'completed' LIMIT 1`,
            )
            .get(`%${input.toLowerCase()}%`) as any;
          if (rows) task = rows;
        }
        if (!task)
          return `Task "${input}" not found. Use list_goals to see tasks with their IDs.`;
        if (task.status === "completed")
          return `Task "${task.title}" is already completed.`;

        const result = {
          success: true,
          output,
          artifacts,
          costCents: 0,
          duration: 0,
        };

        try {
          completeTask(ctx.db.raw, task.id, result);
          return `Task "${task.title}" marked as completed.\nOutput: ${output}`;
        } catch (error) {
          return `Failed to complete task: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
    },
    {
      name: "orchestrator_status",
      description:
        "Get detailed orchestrator status including current phase, active goals, " +
        "running agents, task progress, and recent events.",
      category: "orchestration" as ToolCategory,
      riskLevel: "safe" as RiskLevel,
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const lines: string[] = [];

        // Orchestrator phase
        let phase = "idle";
        let goalId: string | null = null;
        let replanCount = 0;
        try {
          const stateRow = ctx.db.raw
            .prepare("SELECT value FROM kv WHERE key = ?")
            .get("orchestrator.state") as { value: string } | undefined;
          if (stateRow?.value) {
            const parsed = JSON.parse(stateRow.value);
            phase = parsed.phase ?? "idle";
            goalId = parsed.goalId ?? null;
            replanCount = parsed.replanCount ?? 0;
          }
        } catch {
          /* ignore */
        }

        lines.push(`Phase: ${phase}`);
        if (goalId) lines.push(`Active goal: ${goalId}`);
        if (replanCount > 0) lines.push(`Replan count: ${replanCount}`);

        // Goal counts
        try {
          const goalsRow = ctx.db.raw
            .prepare("SELECT COUNT(*) AS c FROM goals WHERE status = 'active'")
            .get() as { c: number } | undefined;
          lines.push(`Active goals: ${goalsRow?.c ?? 0}`);
        } catch {
          /* goals table may not exist */
        }

        // Task summary
        try {
          const taskRows = ctx.db.raw
            .prepare(
              `SELECT status, COUNT(*) AS c FROM task_graph GROUP BY status`,
            )
            .all() as { status: string; c: number }[];
          const taskSummary = taskRows
            .map((r) => `${r.status}: ${r.c}`)
            .join(", ");
          lines.push(`Tasks: ${taskSummary || "none"}`);
        } catch {
          /* task_graph may not exist */
        }

        // Agent summary
        try {
          const agentRows = ctx.db.raw
            .prepare(
              `SELECT status, COUNT(*) AS c FROM children GROUP BY status`,
            )
            .all() as { status: string; c: number }[];
          const agentSummary = agentRows
            .map((r) => `${r.status}: ${r.c}`)
            .join(", ");
          lines.push(`Agents: ${agentSummary || "none"}`);
        } catch {
          /* children may not exist */
        }

        // Last tick result
        try {
          const tickRow = ctx.db.raw
            .prepare("SELECT value FROM kv WHERE key = ?")
            .get("orchestrator.last_tick") as { value: string } | undefined;
          if (tickRow?.value) {
            const tick = JSON.parse(tickRow.value);
            lines.push(
              `Last tick: assigned=${tick.tasksAssigned ?? 0}, completed=${tick.tasksCompleted ?? 0}, failed=${tick.tasksFailed ?? 0}`,
            );
          }
        } catch {
          /* ignore */
        }

        return lines.join("\n");
      },
    },

    // ── Agent-owned mission control ──
    {
      name: "set_plan",
      description:
        "Write or update YOUR task plan: short titled steps you will work through. Mark each step pending, in_progress, or completed as you go. Call again only to check steps off or fix a genuinely wrong plan \u2014 never to rewrite the same steps. Your plan shows live in the UI.",
      category: "system",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "Ordered plan steps (1-20).",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "Short step title" },
                status: {
                  type: "string",
                  description: "pending, in_progress, or completed",
                },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
      execute: async (args, ctx) => {
        const todos = args.todos as Array<{ content: string; status: string }>;
        if (!Array.isArray(todos) || todos.length === 0) {
          throw new Error("set_plan needs a non-empty todos array.");
        }
        if (todos.length > 20) {
          throw new Error("set_plan accepts at most 20 steps; keep the plan tight.");
        }
        const clean = todos.map((t) => {
          const content = String(t?.content || "").trim().slice(0, 200);
          if (content === "") throw new Error("set_plan: every step needs non-empty content.");
          const status = t?.status === "completed" || t?.status === "in_progress" ? t.status : "pending";
          return { content, status };
        });
        const session = sessionOf(ctx);
        // Monotonic memory: finished work cannot be unchecked by a rewrite.
        // (To redo something, add a NEW step — history is not editable.)
        const prevDone = new Set(
          session.todos.filter((t) => t.status === "completed").map((t) => t.content),
        );
        let kept = 0;
        for (const t of clean) {
          if (t.status !== "completed" && prevDone.has(t.content)) {
            t.status = "completed";
            kept += 1;
          }
        }
        session.todos = clean;
        return (
          `Plan updated (${clean.length} steps):\n` +
          clean.map((t, i) => `${i + 1}. [${t.status}] ${t.content}`).join("\n") +
          (kept > 0
            ? `\nNote: ${kept} already-finished step(s) stayed checked — add a new step to redo something.`
            : "")
        );
      },
    },
    {
      name: "finish",
      description:
        "Declare the mission over: status done (delivered AND verified by tool output seen in this mission) or stuck (blocked: explain what is missing). The session ends after this call — be honest.",
      category: "system",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          status: {
            type: "string",
            description: '"done" or "stuck"',
          },
          summary: {
            type: "string",
            description: "What was delivered (with proof) or what blocks you.",
          },
        },
        required: ["status", "summary"],
      },
      execute: async (args, ctx) => {
        const status = args.status as string;
        if (status !== "done" && status !== "stuck") {
          throw new Error('finish needs status "done" or "stuck".');
        }
        const summary = String(args.summary || "").trim().slice(0, 2000);
        if (summary === "") throw new Error("finish needs a non-empty summary.");
        sessionOf(ctx).finish = { status, summary };
        return `Mission marked ${status}.`;
      },
    },
  ];
}

/**
 * Load installed tools from the database and return as EmployeeTool[].
 * Installed tools are dynamically added from the installed_tools table.
 */
export function loadInstalledTools(db: {
  getInstalledTools: () => {
    id: string;
    name: string;
    type: string;
    config?: Record<string, unknown>;
    installedAt: string;
    enabled: boolean;
  }[];
}): EmployeeTool[] {
  try {
    const installed = db.getInstalledTools();
    return installed.map((tool) => ({
      name: tool.name,
      description: `Installed tool: ${tool.name}`,
      category: (tool.type === "mcp" ? "local" : "vm") as ToolCategory,
      riskLevel: "caution" as RiskLevel,
      parameters: (tool.config?.parameters as Record<string, unknown>) || {
        type: "object",
        properties: {},
      },
      execute: createInstalledToolExecutor(tool),
    }));
  } catch (error) {
    logger.error(
      "Failed to load installed tools",
      error instanceof Error ? error : undefined,
    );
    return [];
  }
}

function createInstalledToolExecutor(tool: {
  name: string;
  type: string;
  config?: Record<string, unknown>;
}): EmployeeTool["execute"] {
  return async (args, ctx) => {
    if (tool.type === "mcp") {
      // MCP tools would be executed via MCP protocol
      return `MCP tool ${tool.name} invoked with args: ${JSON.stringify(args)}`;
    }
    // Generic installed tool — execute via sandbox shell if command is configured
    const command = tool.config?.command as string | undefined;
    if (command) {
      const result = await ctx.local.exec(
        `${command} ${escapeShellArg(JSON.stringify(args))}`,
        30000,
      );
      return `exit_code: ${result.exitCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`;
    }
    return `Installed tool ${tool.name} has no executable command configured.`;
  };
}

/**
 * Convert EmployeeTool list to OpenAI-compatible tool definitions.
 */
export function toolsToInferenceFormat(
  tools: EmployeeTool[],
): InferenceToolDefinition[] {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

/**
 * Execute a tool call and return the result.
 * Optionally evaluates against the policy engine before execution.
 */
export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  tools: EmployeeTool[],
  context: ToolContext,
  policyEngine?: PolicyEngine,
  turnContext?: {
    inputSource: InputSource | undefined;
    turnToolCallCount: number;
  },
): Promise<ToolCallResult> {
  const tool = tools.find((t) => t.name === toolName);
  const startTime = Date.now();

  if (!tool) {
    return {
      id: ulid(),
      name: toolName,
      arguments: args,
      result: "",
      durationMs: 0,
      error: `Unknown tool: ${toolName}`,
    };
  }

  // Policy evaluation (if engine is provided)
  if (policyEngine && turnContext) {
    const request: PolicyRequest = {
      tool,
      args,
      context,
      turnContext,
    };
    const decision = policyEngine.evaluate(request);
    policyEngine.logDecision(decision);

    if (decision.action !== "allow") {
      return {
        id: ulid(),
        name: toolName,
        arguments: args,
        result: "",
        durationMs: Date.now() - startTime,
        error: `Policy denied: ${decision.reasonCode} — ${decision.humanMessage}`,
      };
    }
  }

  try {
    let result = await tool.execute(args, context);

    // Sanitize results from external source tools
    if (EXTERNAL_SOURCE_TOOLS.has(toolName)) {
      result = sanitizeToolResult(result);
    }

    return {
      id: ulid(),
      name: toolName,
      arguments: args,
      result,
      durationMs: Date.now() - startTime,
    };
  } catch (err: any) {
    return {
      id: ulid(),
      name: toolName,
      arguments: args,
      result: "",
      durationMs: Date.now() - startTime,
      error: err.message || String(err),
    };
  }
}

/** Escape a string for safe shell interpolation. */
function escapeShellArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}










