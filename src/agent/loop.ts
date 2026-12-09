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
import { judgeMissionDone } from "../orchestration/mission-judge.js";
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
            await closeMissionWithSummary();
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
        let proceedToClose = idleTexts < 5;
        if (toolsUsed > 0) {
          const judgement = await judgeMissionDone(inference, missionText, lastResults.slice(-5), thinking || "");
          if (judgement.verdict === "continue") {
            proceedToClose = false;
            log(config, "[JUDGE] Not done: " + judgement.reason.slice(0, 150));
            pendingInput = {
              content:
                "Judge review: NOT DONE YET. " + judgement.reason +
                "\nKeep working with tools now. Do not write a final summary until every deliverable is proven by tool output.",
              source: "system",
            };
          }
        }
        if (proceedToClose) {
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
      // Turns ran out on a finished plan: close with a real summary instead
      // of leaving the mission hanging.
      await closeMissionWithSummary();
    } else {
      await emitSuggestions("unfinished");
    }
  }

  const mm = new MemoryManager(db.raw);
  const dedup = mm.deduplicate();
  if (dedup > 0) log(config, "[MEMORY] " + dedup + " duplicates removed");

  log(config, "[LOOP END] Agent loop finished.");
}

function log(_config: EmployeeConfig, message: string): void { logger.info(message); }
