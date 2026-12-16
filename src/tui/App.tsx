import { useCallback, useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import TextInput from "ink-text-input";

import type { AgentLoopEvent, TodoItem } from "../agent/loop-events.js";
import { openMessageImages, resolveMessageImages } from "./image.js";
import { eventToLines, makeLine, previewLines, type ChatLine } from "./lines.js";
import { parseInlineMarkdown, parseTableBlock, splitPaths, tableWidths, truncateCell, type MdTable } from "./markdown.js";

export interface TuiRunner {
  submitMission(mission: string, onEvent: (event: AgentLoopEvent) => void): Promise<void>;
  cancelMission(): void;
}

interface AppProps {
  runner: TuiRunner;
  agentName: string;
  connectionLabel: string;
  debugKeys?: boolean;
  /** Resumed history, oldest first (empty for a new session). */
  initialLines?: ChatLine[];
  /** Demo showcase: submitted once on mount (nothing in production sets this). */
  autoMission?: string;
}

const MENU_CLEAR = "Clear chat";
const MENU_INFO = "Connection info";
const MENU_VERBOSE = "Verbose thoughts";
const MENU_QUIT = "Quit";

type StepStatus = "running" | "ok" | "fail";

interface StepBlock {
  type: "step";
  id: string;
  tool: string;
  args: string;
  status: StepStatus;
  output: string;
  durationMs: number;
}

interface LineBlock {
  type: "line";
  line: ChatLine;
}

interface EdgeBlock {
  type: "edge";
  id: string;
}

type Block = StepBlock | LineBlock | EdgeBlock;

let blockCounter = 0;
let edgeCounter = 0;

function makeEdge(): EdgeBlock {
  edgeCounter += 1;
  return { type: "edge", id: `edge-${edgeCounter}` };
}

function hEdge(left: string, right: string, cols: number): string {
  const w = Math.max(2, cols);
  return left + "─".repeat(w - 2) + right;
}

function welcomeLine(agentName: string): ChatLine {
  return makeLine(
    "info",
    `Hi, I'm ${agentName}. I'm awake and ready to work. What's my mission?`,
  );
}

function shortArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** A finished step collapses to one dim line; only the running step is expanded. */
function StepView({ step, verbose }: { step: StepBlock; verbose: boolean }): React.JSX.Element {
  const [blinkOn, setBlinkOn] = useState(true);
  useEffect(() => {
    if (step.status !== "running") return;
    const timer = setInterval(() => setBlinkOn((v) => !v), 500);
    return () => clearInterval(timer);
  }, [step.status]);
  if (step.status === "running") {
    return (
      <Box flexDirection="column">
        <Text>
          <Text color="cyan">{blinkOn ? "◆ " : "◇ "}</Text>
          <Text color="yellow">⚙ {step.tool}</Text>
          <Text dimColor> {step.args} …</Text>
        </Text>
      </Box>
    );
  }
  if (step.status === "fail") {
    if (!verbose) {
      return (
        <Text>
          <Text color="red">◆ </Text>
          <Text dimColor>✗ {step.tool} · {step.durationMs}ms</Text>
        </Text>
      );
    }
    const prev = previewLines(step.output, 10);
    return (
      <Box flexDirection="column">
        <Text>
          <Text color="red">◆ </Text>
          <Text dimColor>✗ {step.tool} · {step.durationMs}ms</Text>
        </Text>
        {prev.lines.map((l, i) => (
          <Text key={i} dimColor>
            {"  "}
            {l}
          </Text>
        ))}
        {prev.truncated ? <Text dimColor> {"  "}…</Text> : null}
      </Box>
    );
  }
  if (!verbose) {
    return <Text color="green">◆ ✓ {step.tool} · {step.durationMs}ms</Text>;
  }
  const prev = previewLines(step.output, 6);
  return (
    <Box flexDirection="column">
      <Text color="green">◆ ✓ {step.tool} · {step.durationMs}ms</Text>
      {prev.lines.map((l, i) => (
        <Text key={i} dimColor>
          {"  "}
          {l}
        </Text>
      ))}
      {prev.truncated ? <Text dimColor> {"  "}…</Text> : null}
    </Box>
  );
}

type RichBlock =
  | { type: "text"; lines: string[] }
  | { type: "code"; lines: string[] }
  | { type: "table"; table: MdTable };

function splitRichBlocks(text: string): RichBlock[] {
  const lines = text.split("\n");
  const blocks: RichBlock[] = [];
  let textBuf: string[] = [];
  const flushText = (): void => {
    if (textBuf.length > 0) {
      blocks.push({ type: "text", lines: textBuf });
      textBuf = [];
    }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith("```")) {
      flushText();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ type: "code", lines: code });
      continue;
    }
    const table = parseTableBlock(lines.slice(i));
    if (table) {
      flushText();
      blocks.push({ type: "table", table: table.table });
      i += table.consumed;
      continue;
    }
    textBuf.push(line);
    i += 1;
  }
  flushText();
  return blocks;
}

function InlineSegments({ content }: { content: string }): React.JSX.Element {
  const parts: Array<{ text: string; bold: boolean; italic: boolean; strike: boolean; code: boolean; isPath: boolean }> = [];
  for (const seg of parseInlineMarkdown(content)) {
    if (seg.code) {
      parts.push({ text: seg.text, bold: false, italic: false, strike: false, code: true, isPath: false });
    } else {
      for (const part of splitPaths(seg.text)) {
        parts.push({ text: part.text, bold: seg.bold, italic: seg.italic, strike: seg.strike, code: false, isPath: part.isPath });
      }
    }
  }
  return (
    <Text>
      {parts.map((part, pi) => (
        <Text
          // eslint-disable-next-line react/no-array-index-key
          key={pi}
          bold={part.bold || undefined}
          italic={part.italic || undefined}
          strikethrough={part.strike || undefined}
          color={part.isPath ? "blue" : part.code ? "yellow" : undefined}
        >
          {part.text}
        </Text>
      ))}
    </Text>
  );
}

function TableView({ table }: { table: MdTable }): React.JSX.Element {
  const widths = tableWidths(table);
  const renderRow = (cells: string[]): string =>
    cells
      .map((c, i) => truncateCell(c).padEnd(widths[i] ?? c.length))
      .join(" │ ");
  const rows = table.rows.map((r) => renderRow(r));
  return (
    <Text>
      <Text bold>{renderRow(table.header)}</Text>
      {"\n"}
      <Text dimColor>{widths.map((w) => "─".repeat(w)).join("─┼─")}</Text>
      {rows.map((r, i) => (
        <Text key={i}>
          {"\n"}
          {r}
        </Text>
      ))}
    </Text>
  );
}

function CodeView({ lines }: { lines: string[] }): React.JSX.Element {
  return (
    <Text>
      {lines.map((content, i) => {
        const trimmed = content.trimStart();
        const color =
          trimmed.startsWith("+") && !trimmed.startsWith("+++")
            ? "green"
            : trimmed.startsWith("-") && !trimmed.startsWith("---")
              ? "red"
              : trimmed.startsWith("@@")
                ? "cyan"
                : undefined;
        return (
          <Text key={i} color={color} dimColor={color === undefined}>
            {i > 0 ? "\n" : ""}
            {content}
          </Text>
        );
      })}
    </Text>
  );
}

/** LLM prose only (agent + thoughts): headers, bold, italic, code, tables. */
function RichText({ text }: { text: string }): React.JSX.Element {
  const blocks = splitRichBlocks(text);
  return (
    <Text>
      {blocks.map((block, bi) => (
        <Text key={bi}>
          {bi > 0 ? "\n" : ""}
          {block.type === "table" ? (
            <TableView table={block.table} />
          ) : block.type === "code" ? (
            <CodeView lines={block.lines} />
          ) : (
            block.lines.map((content, li) => {
              const header = /^#{1,3}\s+(.*)$/.exec(content);
              return (
                <Text key={li}>
                  {header ? <Text bold>{header[1]}</Text> : <InlineSegments content={content} />}
                  {li < block.lines.length - 1 ? "\n" : ""}
                </Text>
              );
            })
          )}
        </Text>
      ))}
    </Text>
  );
}

/** Live plan marker: the current step pulses, finished and queued steps stay steady. */
export function planMarker(status: string, blinkOn: boolean): string {
  if (status === "completed") return "\u2713 ";
  if (status === "in_progress") return blinkOn ? "\u25b6 " : "\u25b7 ";
  return "\u25cb ";
}

function LineView({ line, agentName }: { line: ChatLine; agentName: string }): React.JSX.Element {
  switch (line.kind) {
    case "user":
      return (
        <Text>
          <Text color="cyan" bold>❯ </Text>
          <Text bold>{line.text}</Text>
        </Text>
      );
    case "agent":
      return (
        <Text>
          <Text color="cyan">◆ </Text>
          <Text bold>{agentName}: </Text>
          <RichText text={line.text} />
        </Text>
      );
    case "thought":
      return (
        <Text color="gray">
          <RichText text={line.text} />
        </Text>
      );
    case "tool":
    case "obs-ok":
    case "obs-fail":
      // Tool activity renders as step blocks, never as raw lines.
      return <Text dimColor>{line.text.split("\n")[0]}</Text>;
    case "success":
      return <Text color="green" bold>✓ {line.text}</Text>;
    case "error":
      return <Text color="red" bold>{line.text}</Text>;
    case "info":
    default:
      return <Text>{line.text}</Text>;
  }
}

export function App({ runner, agentName, connectionLabel, debugKeys, initialLines, autoMission }: AppProps): React.JSX.Element {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const stdoutCols = (stdout as Partial<NodeJS.WriteStream> | undefined)?.columns;
  const cols = typeof stdoutCols === "number" && stdoutCols > 0 ? stdoutCols : 80;
  // Completed history renders in <Static>: each block prints once and stays in
  // the terminal scrollback, so long sessions are never rewritten each frame.
  // Strictly append-only: never trim, reorder or replace (Static renders by
  // position). The frame top edge opens the column; its walls grow below.
  const [history, setHistory] = useState<Block[]>(() => [
    makeEdge(),
    { type: "line", line: welcomeLine(agentName) },
    ...(initialLines ?? []).map((line) => ({ type: "line" as const, line })),
  ]);
  // The running step lives in the small dynamic area and joins history on completion.
  const [liveStep, setLiveStep] = useState<StepBlock | null>(null);
  const liveStepRef = useRef<StepBlock | null>(null);
  // The agent's own plan (set_plan): a live checklist, never rewritten history.
  const [liveTodos, setLiveTodos] = useState<TodoItem[]>([]);
  const liveTodosRef = useRef<TodoItem[]>([]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  // Waiting indicator: seconds since launch, until the first real response.
  const [thinkSecs, setThinkSecs] = useState(0);
  const [blinkOn, setBlinkOn] = useState(true);
  const runStartRef = useRef(0);
  // Missions typed while one runs wait here, visibly, and start on their own.
  const [queue, setQueue] = useState<string[]>([]);
  const queueRef = useRef<string[]>([]);
  const stoppingRef = useRef(false);
  const [agentState, setAgentState] = useState("idle");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [verbose, setVerboseState] = useState(false);
  // The event callback is captured at submit time: mirror verbose into a ref
  // so mid-mission toggles still apply.
  const verboseRef = useRef(false);
  // ink-text-input inserts our ctrl-combo letter: strip exactly that char back.
  const ctrlPollutionRef = useRef<{ char: string; len: number } | null>(null);
  const setVerbose = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    setVerboseState((prev) => {
      const next = typeof value === "function" ? (value as (p: boolean) => boolean)(prev) : value;
      verboseRef.current = next;
      return next;
    });
  }, []);
  const [streaming, setStreaming] = useState("");
  // Mirror of the live bubble for event-time flushes (refs read fresh inside callbacks).
  const streamingRef = useRef("");
  const [selSugg, setSelSugg] = useState(0);
  const shownSugg = suggestions.slice(0, 2);
  // Image messages resolve async: chain them so two in a row keep order.
  const imageQueue = useRef(Promise.resolve());
  const menuItems = [MENU_CLEAR, MENU_INFO, `${MENU_VERBOSE}: ${verbose ? "on" : "off"}`, MENU_QUIT];

  const appendBlocks = useCallback((next: Block[]) => {
    if (next.length === 0) return;
    setHistory((prev) => [...prev, ...next]);
  }, []);

  const appendLines = useCallback(
    (next: ChatLine[]) => {
      appendBlocks(next.map((line) => ({ type: "line" as const, line })));
    },
    [appendBlocks],
  );

  const handleEvent = useCallback(
    (event: AgentLoopEvent) => {
      if (event.type === "todos") {
        // The agent's own plan: replace the live checklist only.
        liveTodosRef.current = event.items;
        setLiveTodos(event.items);
        return;
      }
      if (event.type === "mission-start") {
        // The decision turn streamed thinking: flush it to history first so
        // nothing displayed ever disappears, then clear the live bubble.
        const said = streamingRef.current.trim();
        streamingRef.current = "";
        setStreaming("");
        if (said !== "") {
          appendLines([makeLine("agent", said.split("\n").slice(0, 3).join("\n").slice(0, 300))]);
        }
        // New mission, new plan: drop any stale checklist.
        liveTodosRef.current = [];
        setLiveTodos([]);
      }
      if (event.type === "mission-completed" || event.type === "mission-interrupted") {
        // Final snapshot: the finished plan joins history once, then clears.
        const done = liveTodosRef.current;
        liveTodosRef.current = [];
        setLiveTodos([]);
        if (done.length > 0) {
          appendLines([
            makeLine(
              "info",
              `Plan final :\n${done
                .map((t) =>
                  t.status === "completed"
                    ? `✓ ${t.content}`
                    : t.status === "in_progress"
                      ? `▶ ${t.content}`
                      : `○ ${t.content}`,
                )
                .join("\n")}`,
            ),
          ]);
        }
      }
      if (event.type === "suggestions") {
        setSuggestions(event.items);
        setSelSugg(0);
        return;
      }
      if (event.type === "state") {
        setAgentState(event.state);
        return;
      }
      if (event.type === "message-delta") {
        streamingRef.current = (streamingRef.current + event.delta).slice(-4000);
        setStreaming(streamingRef.current);
        return;
      }
      if (event.type === "message") {
        streamingRef.current = "";
        setStreaming("");
        if (event.text.includes("![") && event.text.includes("](")) {
          // Sharp original in the native viewer; the art below stays inline.
          // Skipped under test runners — specs must not pop viewer windows.
          if (process.env.VITEST === undefined) void openMessageImages(event.text);
          // Images resolve BEFORE append: history gains complete art, never
          // a placeholder that rewrites (no flash, no reorder).
          imageQueue.current = imageQueue.current
            .then(() => resolveMessageImages(event.text))
            .then((resolved) => appendLines([makeLine("agent", resolved)]))
            .catch(() => appendLines([makeLine("agent", event.text)]));
          return;
        }
      }
      if (event.type === "thought") {
        // Every action is announced: the first line always joins history so
        // work can be followed step by step; verbose shows the full thought.
        if (verboseRef.current) {
          appendLines(eventToLines(event));
        } else {
          const first = event.text.split("\n")[0].slice(0, 160).trim();
          if (first !== "") appendLines([makeLine("thought", first)]);
        }
        return;
      }
      if (event.type === "tool") {
        blockCounter += 1;
        const step: StepBlock = {
          type: "step",
          id: `step-${blockCounter}`,
          tool: event.name,
          args: shortArgs(event.args),
          status: "running",
          output: "",
          durationMs: 0,
        };
        // Never lose a step: flush a stale live step before replacing it.
        if (liveStepRef.current) appendBlocks([liveStepRef.current]);
        liveStepRef.current = step;
        setLiveStep(step);
        return;
      }
      if (event.type === "observation") {
        // The finished step joins history; the live area clears.
        const prev = liveStepRef.current;
        liveStepRef.current = null;
        setLiveStep(null);
        if (!prev) return;
        const status: StepStatus = event.success ? "ok" : "fail";
        appendBlocks([{ ...prev, status, output: event.output, durationMs: event.durationMs }]);
        return;
      }
      appendLines(eventToLines(event));
    },
    [appendLines, appendBlocks],
  );

  const pumpRef = useRef(() => {});
  const launch = useCallback(
    (text: string) => {
      runStartRef.current = Date.now();
      stoppingRef.current = false;
      setThinkSecs(0);
      appendLines([makeLine("user", text)]);
      setInput("");
      setSuggestions([]);
      streamingRef.current = "";
      setStreaming("");
      setRunning(true);
      void runner
        .submitMission(text, handleEvent)
        .catch((err: unknown) =>
          appendLines([makeLine("error", `Mission failed: ${err instanceof Error ? err.message : String(err)}`)]),
        )
        .finally(() => {
          setRunning(false);
          pumpRef.current();
        });
    },
    [appendLines, handleEvent, runner],
  );
  const pumpQueue = useCallback(() => {
    const next = queueRef.current[0];
    if (next === undefined) return;
    queueRef.current = queueRef.current.slice(1);
    setQueue(queueRef.current);
    launch(next);
  }, [launch]);
  pumpRef.current = pumpQueue;

  const submitText = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (clean === "" || menuOpen) return;
      if (running) {
        // Input never blocks: typed missions wait visibly in the queue.
        queueRef.current = [...queueRef.current, clean];
        setQueue(queueRef.current);
        setInput("");
        return;
      }
      launch(clean);
    },
    [launch, menuOpen, running],
  );

  const autoSent = useRef(false);
  useEffect(() => {
    if (autoMission && !autoSent.current) {
      autoSent.current = true;
      submitText(autoMission);
    }
  }, [autoMission, submitText]);

  const handleSubmit = useCallback(
    (value: string) => {
      submitText(value);
    },
    [submitText],
  );

  const handleChange = useCallback(
    (value: string) => {
      // Single 1/2 on an empty input sends the matching suggestion directly.
      if (input === "" && /^[12]$/.test(value) && shownSugg.length >= Number(value)) {
        submitText(shownSugg[Number(value) - 1] ?? "");
        return;
      }
      setInput(value);
    },
    [input, submitText, suggestions],
  );

  const activateMenu = useCallback(
    (index: number) => {
      const item = menuItems[index] ?? "";
      setMenuOpen(false);
      setMenuIndex(0);
      if (item === MENU_CLEAR) {
        // Static renders by position: never replace, append a fresh frame instead.
        appendBlocks([makeEdge(), { type: "line", line: welcomeLine(agentName) }]);
        liveStepRef.current = null;
        setLiveStep(null);
        setSuggestions([]);
      } else if (item === MENU_INFO) {
        appendLines([makeLine("info", `Connected: ${connectionLabel}`)]);
      } else if (item.startsWith(MENU_VERBOSE)) {
        setVerbose((v) => !v);
      } else if (item === MENU_QUIT) {
        exit();
      }
    },
    [agentName, appendLines, connectionLabel, exit, menuItems],
  );

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      setThinkSecs(Math.floor((Date.now() - runStartRef.current) / 1000));
      setBlinkOn((v) => !v);
    }, 500);
    return () => clearInterval(timer);
  }, [running]);

  const swallowCtrlChar = (char: string) => {
    ctrlPollutionRef.current = { char, len: input.length };
    setTimeout(() => {
      const p = ctrlPollutionRef.current;
      ctrlPollutionRef.current = null;
      if (!p) return;
      setInput((prev) => (prev.length === p.len + 1 && prev.endsWith(p.char) ? prev.slice(0, -1) : prev));
    }, 0);
  };

  useInput((inputKey, key) => {
    if (key.ctrl && inputKey === "c") {
      // Ctrl+C stops the running mission; idle Ctrl+C quits as before.
      if (running) {
        if (!stoppingRef.current) {
          stoppingRef.current = true;
          appendLines([makeLine("info", "Stopping…")]);
        }
        runner.cancelMission();
      } else {
        exit();
      }
      return;
    }
    if (debugKeys) {
      appendLines([
        makeLine(
          "info",
          `KEY input=${JSON.stringify(inputKey)} return=${key.return} up=${key.upArrow} down=${key.downArrow} ctrl=${key.ctrl} | running=${running} menu=${menuOpen} sug=${suggestions.length} inputLen=${input.length} sel=${selSugg}`,
        ),
      ]);
    }
    const isF2 = inputKey === "OQ" || inputKey === "\u001bOQ" || inputKey === "\u001b[12~";
    if ((key.ctrl && inputKey === "o") || isF2) {
      setMenuOpen((open) => !open);
      setMenuIndex(0);
      if (key.ctrl) swallowCtrlChar("o");
      return;
    }
    if (key.ctrl && inputKey === "v") {
      setVerbose((v) => !v);
      swallowCtrlChar("v");
      return;
    }
    // Suggestion list navigation (empty input only, so typing is never hijacked).
    if (!menuOpen && !running && suggestions.length > 0 && input === "") {
      if (key.upArrow) {
        setSelSugg((i) => (i + shownSugg.length - 1) % shownSugg.length);
        return;
      }
      if (key.downArrow) {
        setSelSugg((i) => (i + 1) % shownSugg.length);
        return;
      }
      if (key.return) {
        submitText(shownSugg[selSugg] ?? "");
        return;
      }
    }
    if (!menuOpen) return;
    if (key.upArrow) setMenuIndex((i) => (i + menuItems.length - 1) % menuItems.length);
    else if (key.downArrow) setMenuIndex((i) => (i + 1) % menuItems.length);
    else if (key.return) activateMenu(menuIndex);
    else if (key.escape) setMenuOpen(false);
  });

  return (
    <Box flexDirection="column">
      <Static items={history}>
        {(block: Block) =>
          block.type === "edge" ? (
            <Text key={block.id}>{hEdge("┌", "┐", cols)}</Text>
          ) : block.type === "step" ? (
            <Box
              key={block.id}
              width={cols}
              borderStyle="single"
              borderTop={false}
              borderBottom={false}
              paddingX={1}
              marginBottom={1}
            >
              <StepView step={block} verbose={verbose} />
            </Box>
          ) : (
            <Box
              key={block.line.id}
              width={cols}
              borderStyle="single"
              borderTop={false}
              borderBottom={false}
              paddingX={1}
              paddingBottom={block.line.kind === "user" || block.line.kind === "agent" ? 1 : 0}
            >
              <LineView line={block.line} agentName={agentName} />
            </Box>
          )
        }
      </Static>

      <Box borderStyle="single" borderTop={false} borderBottom={false} flexDirection="column" paddingX={1}>
        {running && (
          <Box>
            <Text><Text color="cyan">{blinkOn ? "\u25c6 " : "\u25c7 "}</Text><Text dimColor>Thinking ({thinkSecs}s)</Text></Text>
          </Box>
        )}
        {liveStep && (
          <Box>
            <StepView step={liveStep} verbose={verbose} />
          </Box>
        )}
        {liveTodos.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            {liveTodos.map((t, i) => (
              <Text
                // eslint-disable-next-line react/no-array-index-key
                key={i}
                color={t.status === "completed" ? "green" : t.status === "in_progress" ? "yellow" : "gray"}
              >
                {planMarker(t.status, blinkOn)}
                {t.content}
              </Text>
            ))}
          </Box>
        )}
        {queue.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>Queue ({queue.length}):</Text>
            {queue.map((q, i) => (
              // eslint-disable-next-line react/no-array-index-key
              <Text key={i} dimColor>
                {"  "}
                {i + 1}. {q.slice(0, 100)}
              </Text>
            ))}
          </Box>
        )}
        {streaming !== "" && (
          <Box>
            <Text>
              <Text color="cyan">{blinkOn ? "\u25c6 " : "\u25c7 "}</Text>
              <Text bold>{agentName}: </Text>
              {streaming.split("\n").length > 3 ? <Text dimColor>… </Text> : null}
              <RichText text={streaming.split("\n").slice(-3).join("\n")} />
              <Text dimColor>▍</Text>
            </Text>
          </Box>
        )}
        <Box height={2} />
        {menuOpen && (
          <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} marginTop={1}>
            {menuItems.map((item, i) => (
              <Text key={item} color={i === menuIndex ? "cyan" : undefined} bold={i === menuIndex}>
                {i === menuIndex ? "❯ " : "  "}{item}
              </Text>
            ))}
          </Box>
        )}
        {/* Reserved space: the frame never resizes when suggestions appear/disappear. */}
        <Box flexDirection="column" marginTop={1} height={3}>
          {suggestions.length > 0 && !running ? (
            <>
              <Text dimColor>↑↓ to choose, Enter to send (or type 1-{shownSugg.length}):</Text>
              {shownSugg.map((s, i) => (
                <Text key={i} color="green" bold={i === selSugg} dimColor={i !== selSugg}>
                  {i === selSugg ? "❯ " : "  "}[{i + 1}] {s.slice(0, Math.max(10, cols - 8))}
                </Text>
              ))}
            </>
          ) : null}
        </Box>
        <Box
          borderStyle="single"
          borderLeft={false}
          borderRight={false}
        >
          <Text color="cyan" bold>❯ </Text>
          <TextInput
            value={input}
            onChange={handleChange}
            onSubmit={handleSubmit}
            placeholder={running ? "Working… type to queue, Enter to add" : "Type a mission and press Enter…"}
            focus={!menuOpen}
          />
        </Box>
        <Box justifyContent="space-between">
          <Text>
            <Text bold>{agentName}</Text>
            <Text dimColor> ● {running ? "working" : agentState}</Text>
          </Text>
          <Text dimColor>[+] Options (Ctrl+O)</Text>
        </Box>
      </Box>
      <Text>{hEdge("└", "┘", cols)}</Text>
    </Box>
  );
}
