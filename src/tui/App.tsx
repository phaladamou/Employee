import { useCallback, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";

import type { AgentLoopEvent } from "../agent/loop-events.js";
import { eventToLines, makeLine, type ChatLine } from "./lines.js";
import { parseInlineMarkdown } from "./markdown.js";

export interface TuiRunner {
  submitMission(mission: string, onEvent: (event: AgentLoopEvent) => void): Promise<void>;
}

interface AppProps {
  runner: TuiRunner;
  agentName: string;
  connectionLabel: string;
  debugKeys?: boolean;
}

const MAX_BLOCKS = 150;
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

type Block = StepBlock | LineBlock;

let blockCounter = 0;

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
function StepView({ step }: { step: StepBlock }): React.JSX.Element {
  if (step.status === "running") {
    return (
      <Box flexDirection="column">
        <Text>
          <Text color="yellow">⚙ {step.tool}</Text>
          <Text dimColor> {step.args} …</Text>
        </Text>
      </Box>
    );
  }
  if (step.status === "fail") {
    const firstLine = step.output.split("\n")[0]?.slice(0, 120) ?? "";
    return <Text color="red">✗ {step.tool} · {step.durationMs}ms · {firstLine}</Text>;
  }
  return <Text dimColor>✓ {step.tool} · {step.durationMs}ms</Text>;
}

/** LLM prose only (agent + thoughts): headers, bold, italic, code, strike. */
function RichText({ text }: { text: string }): React.JSX.Element {
  const lines = text.split("\n");
  return (
    <Text>
      {lines.map((content, li) => {
        const header = /^#{1,3}\s+(.*)$/.exec(content);
        return (
          <Text key={li}>
            {header ? (
              <Text bold>{header[1]}</Text>
            ) : (
              parseInlineMarkdown(content).map((seg, si) => (
                <Text
                  key={si}
                  bold={seg.bold || undefined}
                  italic={seg.italic || undefined}
                  strikethrough={seg.strike || undefined}
                  color={seg.code ? "yellow" : undefined}
                >
                  {seg.text}
                </Text>
              ))
            )}
            {li < lines.length - 1 ? "\n" : ""}
          </Text>
        );
      })}
    </Text>
  );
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
          <Text bold>{agentName}: </Text>
          <RichText text={line.text} />
        </Text>
      );
    case "thought":
      return (
        <Text dimColor italic>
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

function BlockView({ block, agentName }: { block: Block; agentName: string }): React.JSX.Element {
  if (block.type === "step") {
    return (
      <Box>
        <StepView step={block} />
      </Box>
    );
  }
  return (
    <Box marginBottom={block.line.kind === "user" ? 1 : 0}>
      <LineView line={block.line} agentName={agentName} />
    </Box>
  );
}

export function App({ runner, agentName, connectionLabel, debugKeys }: AppProps): React.JSX.Element {
  const { exit } = useApp();
  // Append-only history: printed once, never re-rendered.
  const [staticBlocks, setStaticBlocks] = useState<Block[]>(() => [
    { type: "line", line: welcomeLine(agentName) },
  ]);
  // The only live history element: the currently running step.
  const [runningStep, setRunningStep] = useState<StepBlock | null>(null);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [agentState, setAgentState] = useState("idle");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [verbose, setVerboseState] = useState(false);
  // The event callback is captured at submit time: mirror verbose into a ref
  // so mid-mission toggles still apply.
  const verboseRef = useRef(false);
  const setVerbose = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    setVerboseState((prev) => {
      const next = typeof value === "function" ? (value as (p: boolean) => boolean)(prev) : value;
      verboseRef.current = next;
      return next;
    });
  }, []);
  const [streaming, setStreaming] = useState("");
  const [selSugg, setSelSugg] = useState(0);
  const menuItems = [MENU_CLEAR, MENU_INFO, `${MENU_VERBOSE}: ${verbose ? "on" : "off"}`, MENU_QUIT];

  const appendStatic = useCallback((next: Block[]) => {
    if (next.length === 0) return;
    setStaticBlocks((prev) => [...prev, ...next].slice(-MAX_BLOCKS));
  }, []);

  const appendLines = useCallback(
    (next: ChatLine[]) => {
      appendStatic(next.map((line) => ({ type: "line" as const, line })));
    },
    [appendStatic],
  );

  const handleEvent = useCallback(
    (event: AgentLoopEvent) => {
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
        setStreaming((prev) => (prev + event.delta).slice(-4000));
        return;
      }
      if (event.type === "message") {
        setStreaming("");
      }
      if (event.type === "thought") {
        // Verbose filters at append time: history stays append-only.
        if (verboseRef.current) appendLines(eventToLines(event));
        return;
      }
      if (event.type === "tool") {
        blockCounter += 1;
        setRunningStep({
          type: "step",
          id: `step-${blockCounter}`,
          tool: event.name,
          args: shortArgs(event.args),
          status: "running",
          output: "",
          durationMs: 0,
        });
        return;
      }
      if (event.type === "observation") {
        // Fold the finished step into history as one summary line.
        setRunningStep((current) => {
          if (current) {
            const done: StepBlock = {
              ...current,
              status: event.success ? "ok" : "fail",
              output: event.output,
              durationMs: event.durationMs,
            };
            appendStatic([done]);
          }
          return null;
        });
        return;
      }
      appendLines(eventToLines(event));
    },
    [appendLines, appendStatic],
  );

  const submitText = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (clean === "" || running || menuOpen) return;
      appendLines([makeLine("user", clean)]);
      setInput("");
      setSuggestions([]);
      setStreaming("");
      setRunning(true);
      void runner
        .submitMission(clean, handleEvent)
        .catch((err: unknown) =>
          appendLines([makeLine("error", `Mission failed: ${err instanceof Error ? err.message : String(err)}`)]),
        )
        .finally(() => setRunning(false));
    },
    [appendLines, handleEvent, menuOpen, runner, running],
  );

  const handleSubmit = useCallback(
    (value: string) => {
      submitText(value);
    },
    [submitText],
  );

  const handleChange = useCallback(
    (value: string) => {
      // Single 1/2/3 on an empty input sends the matching suggestion directly.
      if (input === "" && /^[123]$/.test(value) && suggestions.length >= Number(value)) {
        submitText(suggestions[Number(value) - 1] ?? "");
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
        setStaticBlocks([{ type: "line", line: welcomeLine(agentName) }]);
        setRunningStep(null);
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

  useInput((inputKey, key) => {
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
      return;
    }
    if (key.ctrl && inputKey === "v") {
      setVerbose((v) => !v);
      return;
    }
    // Suggestion list navigation (empty input only, so typing is never hijacked).
    if (!menuOpen && !running && suggestions.length > 0 && input === "") {
      if (key.upArrow) {
        setSelSugg((i) => (i + suggestions.length - 1) % suggestions.length);
        return;
      }
      if (key.downArrow) {
        setSelSugg((i) => (i + 1) % suggestions.length);
        return;
      }
      if (key.return) {
        submitText(suggestions[selSugg] ?? "");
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
    <Box flexDirection="column" height="100%">
      <Box justifyContent="space-between" borderStyle="single" borderTop={false} borderLeft={false} borderRight={false}>
        <Text>
          <Text bold>{agentName}</Text>
          <Text dimColor> ● {running ? "working" : agentState}</Text>
        </Text>
        <Text dimColor>[+] Options (Ctrl+O)</Text>
      </Box>

      <Box flexDirection="column" flexGrow={1} paddingX={1} paddingY={1}>
        <Static items={staticBlocks}>
          {(block) => <BlockView key={block.type === "step" ? block.id : block.line.id} block={block} agentName={agentName} />}
        </Static>
        {runningStep && <StepView step={runningStep} />}
        {streaming !== "" && (
          <Box>
            <Text>
              <Text bold>{agentName}: </Text>
              <RichText text={streaming} />
              <Text dimColor>▍</Text>
            </Text>
          </Box>
        )}
        {menuOpen && (
          <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} marginTop={1}>
            {menuItems.map((item, i) => (
              <Text key={item} color={i === menuIndex ? "cyan" : undefined} bold={i === menuIndex}>
                {i === menuIndex ? "❯ " : "  "}{item}
              </Text>
            ))}
          </Box>
        )}
      </Box>

      {suggestions.length > 0 && !running && (
        <Box flexDirection="column" paddingX={1}>
          <Text dimColor>↑↓ to choose, Enter to send (or type 1-{suggestions.length}):</Text>
          {suggestions.map((s, i) => (
            <Text key={i} color="green" bold={i === selSugg} dimColor={i !== selSugg}>
              {i === selSugg ? "❯ " : "  "}[{i + 1}] {s}
            </Text>
          ))}
        </Box>
      )}

      <Box borderStyle="single" borderBottom={false} borderLeft={false} borderRight={false} paddingX={1}>
        <Text color="cyan" bold>❯ </Text>
        {running ? (
          <Text dimColor>Working… (input paused)</Text>
        ) : (
          <TextInput
            value={input}
            onChange={handleChange}
            onSubmit={handleSubmit}
            placeholder="Type a mission and press Enter…"
            focus={!menuOpen}
          />
        )}
      </Box>
    </Box>
  );
}
