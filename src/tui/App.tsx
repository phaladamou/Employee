import { useCallback, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";

import type { AgentLoopEvent } from "../agent/loop-events.js";
import { eventToLines, makeLine, type ChatLine } from "./lines.js";

export interface TuiRunner {
  submitMission(mission: string, onEvent: (event: AgentLoopEvent) => void): Promise<void>;
}

interface AppProps {
  runner: TuiRunner;
  agentName: string;
  connectionLabel: string;
}

const MAX_BLOCKS = 150;
const MENU_ITEMS = ["Clear chat", "Connection info", "Quit"] as const;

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
    `Salut, je suis ${agentName}. Je suis réveillé et prêt à travailler. Quelle est ma mission ?`,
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

function LineView({ line }: { line: ChatLine }): React.JSX.Element {
  switch (line.kind) {
    case "user":
      return (
        <Text>
          <Text color="cyan" bold>❯ </Text>
          <Text bold>{line.text}</Text>
        </Text>
      );
    case "thought":
      return <Text dimColor italic>{line.text}</Text>;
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

export function App({ runner, agentName, connectionLabel }: AppProps): React.JSX.Element {
  const { exit } = useApp();
  const [blocks, setBlocks] = useState<Block[]>(() => [
    { type: "line", line: welcomeLine(agentName) },
  ]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [agentState, setAgentState] = useState("idle");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);

  const appendBlocks = useCallback((next: Block[]) => {
    if (next.length === 0) return;
    setBlocks((prev) => [...prev, ...next].slice(-MAX_BLOCKS));
  }, []);

  const appendLines = useCallback(
    (next: ChatLine[]) => {
      appendBlocks(next.map((line) => ({ type: "line" as const, line })));
    },
    [appendBlocks],
  );

  const handleEvent = useCallback(
    (event: AgentLoopEvent) => {
      if (event.type === "suggestions") {
        setSuggestions(event.items);
        return;
      }
      if (event.type === "state") {
        setAgentState(event.state);
        return;
      }
      if (event.type === "tool") {
        blockCounter += 1;
        appendBlocks([
          {
            type: "step",
            id: `step-${blockCounter}`,
            tool: event.name,
            args: shortArgs(event.args),
            status: "running",
            output: "",
            durationMs: 0,
          },
        ]);
        return;
      }
      if (event.type === "observation") {
        // Collapse the matching running step into its one-line summary.
        setBlocks((prev) => {
          const idx = prev.map((b) => b.type).lastIndexOf("step");
          if (idx === -1) return prev;
          const target = prev[idx];
          if (target.type !== "step" || target.status !== "running") return prev;
          const updated: StepBlock = {
            ...target,
            status: event.success ? "ok" : "fail",
            output: event.output,
            durationMs: event.durationMs,
          };
          return [...prev.slice(0, idx), updated, ...prev.slice(idx + 1)];
        });
        return;
      }
      appendLines(eventToLines(event));
    },
    [appendBlocks, appendLines],
  );

  const handleSubmit = useCallback(
    (value: string) => {
      const text = value.trim();
      if (text === "" || running || menuOpen) return;
      appendLines([makeLine("user", text)]);
      setInput("");
      setSuggestions([]);
      setRunning(true);
      void runner
        .submitMission(text, handleEvent)
        .catch((err: unknown) =>
          appendLines([makeLine("error", `Mission failed: ${err instanceof Error ? err.message : String(err)}`)]),
        )
        .finally(() => setRunning(false));
    },
    [appendLines, handleEvent, menuOpen, runner, running],
  );

  const handleChange = useCallback(
    (value: string) => {
      // Single 1/2/3 on an empty input fills the matching suggestion.
      if (input === "" && /^[123]$/.test(value) && suggestions.length >= Number(value)) {
        setInput(suggestions[Number(value) - 1] ?? "");
        return;
      }
      setInput(value);
    },
    [input, suggestions],
  );

  const activateMenu = useCallback(
    (index: number) => {
      const item = MENU_ITEMS[index];
      setMenuOpen(false);
      setMenuIndex(0);
      if (item === "Clear chat") {
        setBlocks([{ type: "line", line: welcomeLine(agentName) }]);
        setSuggestions([]);
      } else if (item === "Connection info") {
        appendLines([makeLine("info", `Connected: ${connectionLabel}`)]);
      } else if (item === "Quit") {
        exit();
      }
    },
    [agentName, appendLines, connectionLabel, exit],
  );

  useInput((inputKey, key) => {
    const isF2 = inputKey === "OQ" || inputKey === "\u001bOQ" || inputKey === "\u001b[12~";
    if ((key.ctrl && inputKey === "o") || isF2) {
      setMenuOpen((open) => !open);
      setMenuIndex(0);
      return;
    }
    if (!menuOpen) return;
    if (key.upArrow) setMenuIndex((i) => (i + MENU_ITEMS.length - 1) % MENU_ITEMS.length);
    else if (key.downArrow) setMenuIndex((i) => (i + 1) % MENU_ITEMS.length);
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
        {blocks.map((block) =>
          block.type === "step" ? (
            <Box key={block.id}>
              <StepView step={block} />
            </Box>
          ) : (
            <Box key={block.line.id} marginBottom={block.line.kind === "user" ? 1 : 0}>
              <LineView line={block.line} />
            </Box>
          ),
        )}
        {menuOpen && (
          <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} marginTop={1}>
            {MENU_ITEMS.map((item, i) => (
              <Text key={item} color={i === menuIndex ? "cyan" : undefined} bold={i === menuIndex}>
                {i === menuIndex ? "❯ " : "  "}{item}
              </Text>
            ))}
          </Box>
        )}
      </Box>

      {suggestions.length > 0 && !running && (
        <Box paddingX={1}>
          <Text dimColor>
            Suggestions (type 1-{suggestions.length} to fill):{" "}
            {suggestions.map((s, i) => `[${i + 1}] ${s}`).join("   ")}
          </Text>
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
