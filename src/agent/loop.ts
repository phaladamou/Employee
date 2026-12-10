// @ts-nocheck
import path from "node:path";
import type { EmployeeIdentity, EmployeeConfig, EmployeeDatabase, localClient, InferenceClient, AgentState, AgentTurn, Skill } from "../types.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { buildContextMessages } from "./context.js";
import { createBuiltinTools, toolsToInferenceFormat, executeTool } from "./tools.js";
import { claimInboxMessages, markInboxProcessed } from "../state/database.js";
import { ulid } from "ulid";
import { MemoryRetriever } from "../memory/retrieval.js";
import { DEFAULT_MEMORY_BUDGET } from "../types.js";
import { formatMemoryBlock } from "./context.js";
import { createLogger } from "../observability/logger.js";
import { MissionControl } from "../orchestration/mission-control.js";
import { createObservation, formatObservation } from "../orchestration/observation.js";
import { evaluateProgress } from "../orchestration/progress-evaluator.js";
import { truncateText } from "./truncate.js";
import type { Goal } from "../orchestration/task-graph.js";
import { WorkingMemoryManager } from "../memory/working.js";
import { MemoryManager } from "../memory/memory-manager.js";
import { filterRelevantMemories } from "../memory/memory-filter.js";
import { createPlan, getNextTask, markTaskCompleted, isPlanComplete, cleanMissionText, buildConfirmPrompt } from "../orchestration/mission-plan.js";
import { buildArtifactCheckCommand, extractArtifactPaths, judgeMissionDone, parseArtifactCheck } from "../orchestration/mission-judge.js";
import { generateClosingSummary, generateFollowUps } from "../orchestration/suggestions.js";
import type { AgentLoopEventHandler } from "./loop-events.js";

const logger = createLogger("loop");

export interface AgentLoopOptions {
  identity: EmployeeIdentity;
  config: EmployeeConfig;
  db: EmployeeDatabase;
  local: localClient;
  inference: InferenceClient;
  skills?: Skill[];
  onStateChange?: (state: AgentState) => void;
  onTurnComplete?: (turn: AgentTurn) => void;
  onEvent?: AgentLoopEventHandler;
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<void> {
  const { identity, config, db, local, inference, skills, onStateChange, onTurnComplete } = options;
  const emit = options.onEvent;
  // Recent conversation turns give missions their topic ("it", "him", ...).
  const recentTurns = (): AgentTurn[] => {
    try {
      return db.getRecentTurns(6);
    } catch {
      return [];
    }
  };
  const tools = createBuiltinTools(identity.sandboxId);
  const missionControl = new MissionControl(db.raw);

  db.setAgentState("waking");
  onStateChange?.("waking");
  emit?.({ type: "state", state: "waking" });
  db.setAgentState("running");
  onStateChange?.("running");
  emit?.({ type: "state", state: "running" });
  log(config, "[WAKE UP] " + config.name + " is alive.");

  let plan: any = null;
  let missionText = "";
  let lastReply = "";
  let postPlanTools = 0;
  let toolsUsed = 0;
  const closeMissionWithSummary = async (): Promise<void> => {
    const closing = await generateClosingSummary(inference, missionText, lastResults.slice(-5));
    missionControl.completeMission();
    log(config, "[MISSION] Mission completed with closing summary");
    missionCompleted = true;
    emit?.({ type: "mission-completed" });
    if (closing !== "") {
      emit?.({ type: "message", text: closing });
      lastReply = closing;
    }
    await emitSuggestions("completed");
    running = false;
    db.setAgentState("sleeping");
    onStateChange?.("sleeping");
    emit?.({ type: "state", state: "sleeping" });
  };
  let missionCompleted = false;
  const lastResults: string[] = [];
  // Single gate for every close: judge + deterministic artifact check.
  // On failure, pendingInput carries the reason back into the loop.
  const gateClose = async (replyText: string): Promise<boolean> => {
    const judgement = await judgeMissionDone(inference, missionText, lastResults.slice(-5), replyText);
    if (judgement.verdict === "continue") {
      log(config, "[JUDGE] Not done: " + judgement.reason.slice(0, 150));
      pendingInput = {
        content:
          "Judge review: NOT DONE YET. " + judgement.reason +
          "\nKeep working with tools now. Do not write a final summary until every deliverable is proven by tool output.",
        source: "system",
      };
      return false;
    }
    log(config, "[JUDGE] Done: " + judgement.reason.slice(0, 150));
    const artifacts = extractArtifactPaths(missionText);
    if (artifacts.length > 0) {
      try {
        const check = await local.exec(buildArtifactCheckCommand(artifacts), 15000);
        const bad = parseArtifactCheck(check.stdout || "");
        const problems = [
          ...bad.missing.map((p) => "missing " + p),
          ...bad.empty.map((p) => "empty " + p),
        ];
        if (problems.length > 0) {
          log(config, "[ARTIFACTS] Not done: " + problems.join(", ").slice(0, 200));
          pendingInput = {
            content:
              "Verification FAILED: " + problems.join("; ") +
              ". Create/fill these deliverables with tools now, then verify again.",
            source: "system",
          };
          return false;
        }
      } catch (err: any) {
        log(config, "[ARTIFACTS] Check failed, accepting judge verdict: " + String(err?.message || err).slice(0, 120));
      }
    }
    return true;
  };
  const emitSuggestions = async (outcome: "completed" | "unfinished"): Promise<void> => {
    const items = await generateFollowUps(inference, missionText || "(unknown mission)", outcome, lastResults.slice(-3), lastReply, tools.map((t) => t.name));
    if (items.length === 0) return;
    log(config, "[SUGGESTIONS] What's next?\n" + items.map((s, i) => "  " + (i + 1) + ". " + s).join("\n"));
    emit?.({ type: "suggestions", items });
    try {
      const wm = new WorkingMemoryManager(db.raw);
      wm.add({ sessionId: "default", content: "Follow-up suggestions: " + items.join(" | "), contentType: "note", priority: 0.5 });
    } catch {
      // Suggestions display matters; memory persistence is best-effort.
    }
  };
  const initialMessages = claimInboxMessages(db.raw, 10);
  let pendingInput: { content: string; source: string } | undefined;
  let pendingFirstDecision: { thinking: string; toolCalls: any[] } | undefined;

  if (initialMessages.length > 0) {
    const formatted = initialMessages.map((m) => "[Message from " + m.fromAddress + "]: " + m.content).join("\n\n");
    // Agent-first: every message goes to the agent with tools available.
    // The agent itself decides: plain reply (no tools) or mission.
    // Nothing here classifies or imposes; "Mission started" fires only
    // after the agent actually calls a tool.
    const directive =
      "\n\n(Reply in the same language as the user. If this needs no action, just answer directly. " +
      "Only call tools when the user asked for something to be done, checked, found, or verified.)";
    const replySystem = buildSystemPrompt({ identity, config, state: db.getAgentState(), db, tools, skills, isFirstRun: false });
    const replyMessages = buildContextMessages(replySystem, recentTurns(), { content: formatted + directive, source: "inbox" });
    let decisionRes: any;
    try {
      // Stream when the client supports it so UIs render tokens live.
      // Tools are offered: their presence is what lets the agent choose action.
      const decisionTools = toolsToInferenceFormat(tools);
      decisionRes =
        typeof inference.chatStream === "function"
          ? await inference.chatStream(replyMessages, { tools: decisionTools }, (delta: string) =>
              emit?.({ type: "message-delta", delta }),
            )
          : await inference.chat(replyMessages, { tools: decisionTools });
    } catch (err: any) {
      emit?.({ type: "error", message: String(err?.message || err).slice(0, 300) });
      markInboxProcessed(db.raw, initialMessages.map((m) => m.id));
      db.setAgentState("sleeping");
      onStateChange?.("sleeping");
      emit?.({ type: "state", state: "sleeping" });
      log(config, "[LOOP END] Agent loop finished.");
      return;
    }
    const decisionThinking = decisionRes.message?.content || decisionRes.content || "";
    const decisionCalls = decisionRes.toolCalls || [];
    if (decisionCalls.length === 0) {
      // Conversational reply: no plan, no tools, no mission events.
      const replyText = truncateText(decisionThinking || "", 4000) || "(no reply)";
      log(config, "[REPLY] " + replyText.slice(0, 200));
      emit?.({ type: "message", text: replyText });
      // Direct answers get follow-ups too, grounded in the user input.
      missionText = formatted;
      lastReply = replyText;
      await emitSuggestions("completed");
      const replyTurn: AgentTurn = { id: ulid(), timestamp: new Date().toISOString(), state: db.getAgentState(), input: formatted, inputSource: "inbox" as any, thinking: replyText, toolCalls: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, costCents: 0 };
      db.runTransaction(() => { db.insertTurn(replyTurn); });
      markInboxProcessed(db.raw, initialMessages.map((m) => m.id));
      db.setAgentState("sleeping");
      onStateChange?.("sleeping");
      emit?.({ type: "state", state: "sleeping" });
      log(config, "[LOOP END] Agent loop finished.");
      return;
    }
    log(config, "[MISSION] Agent called tools, starting mission");
    const goal: Goal = { id: ulid(), title: cleanMissionText(formatted).substring(0, 100), description: formatted, status: "active", strategy: null, rootTasks: [], createdAt: new Date().toISOString(), deadline: null };
    await missionControl.startMission(goal);
    log(config, "[MISSION CONTROL] Mission started: " + goal.id);
    plan = createPlan(goal.id, goal.description);
    log(config, "[PLAN] Plan created with " + plan.tasks.length + " tasks");
    emit?.({ type: "mission-start", mission: formatted, planTasks: plan.tasks.map((t: any) => t.description) });
    // Mission mail is consumed at start: without this, every future run
    // re-claims old missions and answers a stale bundle.
    markInboxProcessed(db.raw, initialMessages.map((m) => m.id));
    const wm = new WorkingMemoryManager(db.raw);
    wm.add({ sessionId: "default", content: "Mission: " + goal.title, contentType: "goal", priority: 1.0 });
    log(config, "[MEMORY] Mission added to working memory");
    missionText = formatted;
    pendingInput = { content: formatted, source: "inbox" };
    pendingFirstDecision = { thinking: decisionThinking, toolCalls: decisionCalls };
  } else {
    pendingInput = { content: "wakeup", source: "wakeup" };
  }

  let running = true;
  let consecutiveErrors = 0;
  // One tool per turn: real missions (scaffold + write + verify) need room.
  // Override per run with EMPLOYEE_MAX_TURNS for very long tasks.
  const envTurns = Number.parseInt(process.env.EMPLOYEE_MAX_TURNS || "", 10);
  let maxTurns = Number.isFinite(envTurns) && envTurns > 0 ? envTurns : 50;
  // Text turns without tool progress: close before burning budget in circles.
  let idleTexts = 0;
  let stalled = false;
  // Inspection-only execs in a row (ls/find loops): nudge toward writing.
  let inspectStreak = 0;
  // "I'll verify the state" text turns without writing: same nudge.
  let verifyTexts = 0;
  // Stall nudges only fire when the mission asks for creation; read-only
  // missions (list, count, research) must never be told to write.
  const needsCreation = /cré|creat|écris|write|make|fais|faites|génèr|generat|build|construis|implémente|implement|ajoute|modifi|développe|develop|fix|corrige/i.test(missionText);

  while (running && maxTurns > 0) {
    try {
      const systemPrompt = buildSystemPrompt({ identity, config, state: db.getAgentState(), db, tools, skills, isFirstRun: false });

      let memoryBlock: string | undefined;
      try {
        const retriever = new MemoryRetriever(db.raw, DEFAULT_MEMORY_BUDGET);
        let memories = retriever.retrieve("default", pendingInput?.content);
        if (memories.totalTokens > 0) {
          const filtered = filterRelevantMemories(memories, pendingInput?.content || "", 2000);
          memoryBlock = formatMemoryBlock(filtered);
          log(config, "[MEMORY] " + memoryBlock.length + " chars filtered and injected");
        }
      } catch { }

      let messages = buildContextMessages(systemPrompt, recentTurns(), pendingInput);
      if (memoryBlock) messages.splice(1, 0, { role: "system", content: memoryBlock });

      const currentInput = pendingInput;
      pendingInput = undefined;

      let thinking: string;
      let toolCalls: any[];
      if (pendingFirstDecision) {
        // First mission turn replays the decision that started it (no second call).
        thinking = pendingFirstDecision.thinking;
        toolCalls = pendingFirstDecision.toolCalls;
        pendingFirstDecision = undefined;
      } else {
        log(config, "[THINK] Routing inference...");
        const inferenceTools = toolsToInferenceFormat(tools);
        const routerResult = await inference.chat(messages, { tools: inferenceTools });
        thinking = routerResult.message?.content || routerResult.content || "";
        toolCalls = routerResult.toolCalls || [];
      }
      if (thinking.trim() !== "") lastReply = thinking.trim().slice(0, 1500);
      if (toolCalls.length === 0) {
        // Only real writes reset this: mere promises ("I'll create...")
        // without tools are the stall, not progress.
        if (isVerifyThinking(thinking)) verifyTexts += 1;
      }

      const turn: AgentTurn = { id: ulid(), timestamp: new Date().toISOString(), state: db.getAgentState(), input: currentInput?.content, inputSource: currentInput?.source as any, thinking: thinking, toolCalls: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, costCents: 0 };

      if (toolCalls.length > 0) {
        toolsUsed += 1;
        const call = toolCalls[0];
        const toolName = call.function?.name || call.name || "unknown";
        let callArgs: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(call.function?.arguments || "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            callArgs = parsed as Record<string, unknown>;
          }
        } catch {
          callArgs = {};
        }
        log(config, "[TOOL] " + toolName + " " + JSON.stringify(callArgs).slice(0, 200));
        emit?.({ type: "tool", name: toolName, args: callArgs });
        missionControl.reportToolExecuted();
        const callResult = await executeTool(toolName, callArgs, tools, {
          identity, config, db, local, inference,
        } as any);
        const obs = callResult.error
          ? createObservation(toolName, false, {
              stderr: String(callResult.error).slice(0, 2000),
              durationMs: callResult.durationMs,
            })
          : createObservation(toolName, true, {
              stdout: String(callResult.result).slice(0, 4000),
              durationMs: callResult.durationMs,
            });
        missionControl.recordObservation("Tool: " + toolName + " executed");
        log(config, formatObservation(obs));
        emit?.({
          type: "observation",
          tool: toolName,
          success: obs.success,
          output: (obs.stdout || obs.stderr || "(empty)").slice(0, 2000),
          durationMs: obs.durationMs || 0,
        });
        lastResults.push(toolName + ": " + (obs.stdout || obs.stderr || "(empty)"));
        if (obs.success) idleTexts = 0;
        if (lastResults.length > 5) lastResults.shift();
        // Only successful executions advance the plan.
        if (obs.success && plan && plan.tasks.length > 0) {
          const currentTask = plan.tasks.find((t: any) => !t.completed);
          if (currentTask) {
            markTaskCompleted(plan, currentTask.id, "executed");
            log(config, "[TASK COMPLETED] " + currentTask.description);
            emit?.({ type: "task-completed", description: currentTask.description });
          }
        }
        // Feed the real tool result back: without this the next turn is blind.
        const feedback =
          "\n\nLast tool result (" + toolName + ", " + (obs.success ? "ok" : "FAILED") + "):\n" +
          (obs.stdout || obs.stderr || "(empty)");
        const progressEval = evaluateProgress(obs.stdout || "", currentInput?.content || "", obs.success);
        if (progressEval.objectiveSatisfied && plan && isPlanComplete(plan)) {
          // Plan done: allow a couple of extra chained tools, then force an
          // honest close instead of busywork until max turns.
          if (postPlanTools >= 2) {
            if (await gateClose(thinking || "")) {
              await closeMissionWithSummary();
            }
          } else {
            postPlanTools += 1;
            log(config, "[PROGRESS] Plan complete, asking for closing summary...");
            pendingInput = {
              content: buildConfirmPrompt() + feedback,
              source: "system",
            };
          }
        } else {
          log(config, "[PROGRESS] Objective not satisfied, continuing...");
          const nextTask = plan ? getNextTask(plan) : null;
          if (nextTask) {
            log(config, "[TASK] " + nextTask.description);
            pendingInput = { content: "Next task: " + nextTask.description + feedback, source: "system" };
          } else {
            log(config, "[TASK] No remaining tasks");
            pendingInput = { content: "Are all tasks completed?" + feedback, source: "system" };
          }
        }
        // Stall guards: inspections and verify-talk accumulate; only real
        // progress resets. Busywork (mkdir, failed writes, other tools)
        // holds the counters — it must never clear them.
        if (isProgressTurn(toolName, callArgs, obs.success)) {
          inspectStreak = 0;
          verifyTexts = 0;
        } else if (toolName === "exec" && typeof callArgs.command === "string" && isInspectionExec(callArgs.command)) {
          inspectStreak += 1;
        } else if (toolName === "write_file" && !obs.success) {
          inspectStreak += 1;
        }
        if (needsCreation && inspectStreak >= 3 && pendingInput) {
          pendingInput.content =
            "STOP INSPECTING. You have run " + inspectStreak + " inspection commands in a row without creating anything. " +
            "Your NEXT tool call MUST write content: use write_file, or exec with a heredoc (cat > /path <<'EOF' ... EOF). " +
            "Do NOT list, find, cat, or check versions again until you have written something.\n\n" +
            pendingInput.content;
          inspectStreak = 0;
        }
        if (needsCreation && verifyTexts >= 3 && pendingInput) {
          pendingInput.content =
            "STOP VERIFYING AND WRITE. You have said you will 'check the state' " + verifyTexts + " times without writing the missing deliverables. " +
            "The state is known: write the next missing file NOW with write_file or exec heredoc. No more inspection.\n\n" +
            pendingInput.content;
          verifyTexts = 0;
        }
      } else if (plan && (isPlanComplete(plan) || toolsUsed === 0)) {
        // A text turn is a claim, not proof: an independent check decides.
        // CONTINUE feeds back into the loop (bounded by maxTurns).
        // Too many replies without tool progress: stop, don't spin.
        idleTexts += 1;
        if (idleTexts >= 5) {
          stalled = true;
          log(config, "[STALL] 5 text turns without tool progress, stopping.");
          emit?.({ type: "message", text: "Mission stalled: 5 consecutive replies without tool progress. Stopping here to avoid burning budget." });
          await emitSuggestions("unfinished");
          running = false;
          db.setAgentState("sleeping");
          onStateChange?.("sleeping");
          emit?.({ type: "state", state: "sleeping" });
        }
        else if (toolsUsed === 0 || (await gateClose(thinking || ""))) {
          missionControl.completeMission();
          log(config, "[MISSION] Mission completed after observation and verification");
          missionCompleted = true;
          emit?.({ type: "mission-completed" });
          const finalAnswer = truncateText(thinking || "", 4000);
          if (finalAnswer !== "") emit?.({ type: "message", text: finalAnswer });
          await emitSuggestions("completed");
          running = false;
          db.setAgentState("sleeping");
          onStateChange?.("sleeping");
          emit?.({ type: "state", state: "sleeping" });
        }
      }

      db.runTransaction(() => { db.insertTurn(turn); });
      onTurnComplete?.(turn);

      // Thinking shows only alongside tool calls; text-only turns already
      // surface as answer bubbles (no duplicates in verbose mode).
      if (thinking && toolCalls.length > 0) {
        log(config, "[THOUGHT] " + thinking.slice(0, 200));
        emit?.({ type: "thought", text: thinking.slice(0, 500) });
      }

      maxTurns--;
      consecutiveErrors = 0;
    } catch (err: any) {
      consecutiveErrors++;
      log(config, "[ERROR] Turn failed: " + err.message);
      emit?.({ type: "error", message: String(err.message).slice(0, 300) });
      if (consecutiveErrors >= 5) {
        running = false;
        db.setAgentState("sleeping");
        emit?.({ type: "state", state: "sleeping" });
      }
    }
  }

  if (maxTurns === 0) {
    log(config, "[MAX TURNS] Maximum turns reached");
    db.setAgentState("sleeping");
    onStateChange?.("sleeping");
    emit?.({ type: "state", state: "sleeping" });
  }

  if (plan && !missionCompleted && !stalled) {
    if (isPlanComplete(plan)) {
      // Turns ran out on a finished plan: gate the summary close too.
      if (await gateClose(lastReply || "")) {
        await closeMissionWithSummary();
      } else {
        const reason = pendingInput?.content;
        pendingInput = undefined;
        if (reason) emit?.({ type: "message", text: "Mission NOT verified:\n" + reason.slice(0, 800) });
        await emitSuggestions("unfinished");
      }
    } else {
      emit?.({ type: "message", text: "Mission ended: plan still has unfinished tasks after all turns." });
      await emitSuggestions("unfinished");
    }
  }

  const mm = new MemoryManager(db.raw);
  const dedup = mm.deduplicate();
  if (dedup > 0) log(config, "[MEMORY] " + dedup + " duplicates removed");

  log(config, "[LOOP END] Agent loop finished.");
}

const INSPECTION_VERBS = new Set([
  "ls", "find", "pwd", "cat", "head", "tail", "tree", "stat", "file",
  "echo", "which", "whoami", "uname", "env", "printenv", "sleep",
  "true", "false", "test", "[",
  // Each exec is a fresh shell, so `cd` changes nothing persistent.
  "cd", "wc", "grep", "egrep", "sort", "uniq", "diff", "cmp",
  "du", "df", "basename", "dirname",
]);

// Removes shell noise that confuses classifiers: quoted spans, fd
// plumbing (`2>&1`, `>&2`), and bit-bucket redirects (`>/dev/null`).
// The agent's everyday `ls ... 2>&1` must read as a plain `ls`.
function scrubShellNoise(cmd: string): string {
  return cmd
    .replace(/"[^"]*"/g, "")
    .replace(/'[^']*'/g, "")
    .replace(/(\d+)?>&\d+/g, "")
    .replace(/>\s*\/dev\/null/g, "");
}

// True when a command redirects output into a real file: `> f`, `>> f`,
// `> f <<EOF`, `&> f`. Excludes fd plumbing, /dev/null, quoted `>` and
// bare heredocs (`cat <<EOF`) that only print to stdout.
function hasFileRedirect(cmd: string): boolean {
  return />/.test(scrubShellNoise(cmd));
}

// True when an exec only looks without changing anything (ls/find/cat,
// version probes, syntax checks, read-only git), possibly chained.
// Unknown commands get the benefit of the doubt and count as real action.
export function isInspectionExec(command: string): boolean {
  const cmd = command.trim();
  if (cmd === "") return true;
  // A file write is real action, not inspection.
  if (hasFileRedirect(cmd)) return false;
  const segments = scrubShellNoise(cmd).split(/&&|\|\||;|\|/).map((s) => s.trim()).filter((s) => s !== "");
  if (segments.length === 0) return true;
  return segments.every((s) => {
    const parts = s.split(/\s+/);
    const verb = parts[0];
    if (INSPECTION_VERBS.has(verb)) return true;
    if ((verb === "node" || verb === "npm" || verb === "python" || verb === "python3" || verb === "pip") &&
      (parts[1] === "-v" || parts[1] === "--version")) return true;
    if (verb === "node" && parts[1] === "--check") return true;
    if (verb === "git" && ["status", "diff", "log", "show", "ls-files"].includes(parts[1])) return true;
    return false;
  });
}

const CODE_RUNNERS = new Set(["node", "npm", "npx", "python", "python3", "pytest"]);

// True when a tool turn made real progress toward deliverables: a file
// written, content redirected, code executed, or files copied. Everything
// else (inspections, scaffold, failures, other tools) merely holds the
// stall counters — it must never reset them.
export function isProgressTurn(toolName: string, callArgs: Record<string, unknown>, success: boolean): boolean {
  if (!success) return false;
  if (toolName === "write_file") return true;
  if (toolName !== "exec" || typeof callArgs.command !== "string") return false;
  const cmd = callArgs.command.trim();
  if (hasFileRedirect(cmd)) return true;
  return scrubShellNoise(cmd).split(/&&|\|\||;|\|/).some((seg) => {
    const parts = seg.trim().split(/\s+/);
    const verb = parts[0] || "";
    if (CODE_RUNNERS.has(verb) && parts[1] !== "-v" && parts[1] !== "--version") return true;
    if (verb === "cp" || verb === "mv") return true;
    if (verb.startsWith("./") || verb.endsWith(".sh")) return true;
    return false;
  });
}

// True when a text turn promises another state check instead of writing.
// Accent-insensitive: missions (and replies) are often in French.
export function isVerifyThinking(thinking: string): boolean {
  const plain = thinking.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return /verif|actual state|what.{0,15}exists|exists at all|check.{0,25}state|inspect.{0,25}state/i.test(plain);
}

function log(_config: EmployeeConfig, message: string): void { logger.info(message); }
