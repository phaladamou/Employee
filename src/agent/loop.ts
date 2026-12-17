import path from "node:path";
import type { EmployeeIdentity, EmployeeConfig, EmployeeDatabase, localClient, InferenceClient, AgentState, AgentTurn, Skill } from "../types.js";
import type { ToolCallResult } from "../types.js";
import { cachedRead, createReadCache, storeRead } from "./read-cache.js";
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
import { truncateText } from "./truncate.js";
import type { Goal } from "../orchestration/task-graph.js";
import { WorkingMemoryManager } from "../memory/working.js";
import { MemoryManager } from "../memory/memory-manager.js";
import { filterRelevantMemories } from "../memory/memory-filter.js";
import { verifyArtifacts } from "../orchestration/verify.js";
import { generateFollowUps } from "../orchestration/suggestions.js";
import type { AgentLoopEventHandler } from "./loop-events.js";
import { imageDataUrl, thumbDataUrl, visionModel } from "./vision.js";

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
  /** Cooperative cancel (e.g. Ctrl+C): checked at each turn boundary. */
  shouldCancel?: () => boolean;
}

interface SessionState {
  todos: Array<{ content: string; status: string }>;
  finish?: { status: string; summary: string };
}

function formatTodos(todos: Array<{ content: string; status: string }>): string {
  if (!todos || todos.length === 0) return "";
  return (
    "Your plan:\n" +
    todos
      .map((t) => `- [${t.status === "completed" ? "x" : t.status === "in_progress" ? ">" : " "}] ${t.content}`)
      .join("\n")
  );
}

/** True when a tool turn produced a usable inspect list (excludes ERROR strings). */
const EXEC_STOPWORDS = new Set(
  "the and for with from into that this then than when what where which while exec cmd command powershell object select format table list brief full show".split(
    " ",
  ),
);

/** Distinctive tokens of a shell command: the same question asked twice shares them. */
export function execSig(cmd: string): string[] {
  return [
    ...new Set(
      cmd
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 3 && !EXEC_STOPWORDS.has(t)),
    ),
  ].sort();
}

export function isUsefulInspectResult(toolName: string, stdout: string, success: boolean): boolean {
  return (
    toolName === "inspect" &&
    success &&
    !stdout.startsWith("ERROR") &&
    !stdout.includes("No named on-screen elements")
  );
}

const PRE_CAPTURE_STEER =
  "\n(Prefer exec, inspect or key from what you already have (exec ~1s, inspect ~20s — only for click coordinates) \\u2014 screenshot only to read unknown content.)";

export async function runAgentLoop(options: AgentLoopOptions): Promise<void> {
  const { identity, config, db, local, inference, skills, onStateChange, onTurnComplete } = options;
  const emit = options.onEvent;
  // Recent conversation turns give missions their topic ("it", "him", ...).
  // Token frugality: only the newest 2 ride full; older ones are trimmed
  // (their detail already served). Order is chronological, oldest first.
  const recentTurns = (): AgentTurn[] => {
    try {
      const turns = db.getRecentTurns(6);
      return turns.map((t, i) =>
        i >= turns.length - 2
          ? t
          : { ...t, input: (t.input || "").slice(0, 800), thinking: (t.thinking || "").slice(0, 300) },
      );
    } catch {
      return [];
    }
  };
  const tools = createBuiltinTools(identity.sandboxId);
  const missionControl = new MissionControl(db.raw);
  // Agent-owned session: set_plan/finish tools read and write it.
  const session: SessionState = { todos: [] };

  db.setAgentState("waking");
  onStateChange?.("waking");
  emit?.({ type: "state", state: "waking" });
  db.setAgentState("running");
  onStateChange?.("running");
  emit?.({ type: "state", state: "running" });
  log(config, "[WAKE UP] " + config.name + " is alive.");

  let missionText = "";
  let lastReply = "";
  const lastResults: string[] = [];
  // Hidden failsafe: the agent is never told a turn budget and no budget
  // is imposed on its decisions; this only stops a runaway loop from
  // burning API budget forever.
  const envFailsafe = Number.parseInt(process.env.EMPLOYEE_FAILSAFE_TURNS || "", 10);
  const failsafeTurns = Number.isFinite(envFailsafe) && envFailsafe > 0 ? envFailsafe : 150;
  // Graceful landing: shortly before the hidden fuse, the agent is asked to
  // conclude itself. No numbers and no budget words ever reach it or the UI.
  const wrapTurns = Math.max(10, failsafeTurns - 10);
  let wrapSent = false;

  // Fire-and-forget: follow-ups never hold the run open, so the next
  // mission can start the instant the answer is delivered.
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

  // Simple final check, then deliver: the result is shown honestly,
  // never used to block the agent's own decision.
  const runVerification = async (): Promise<void> => {
    try {
      const { checked, problems } = await verifyArtifacts(local, missionText);
      if (checked === 0) {
        emit?.({ type: "verify", text: "Vérification: aucun livrable nommé dans la mission." });
      } else if (problems.length === 0) {
        emit?.({ type: "verify", text: `Vérification: ${checked} livrable(s) nommé(s) présent(s).` });
      } else {
        emit?.({ type: "verify", text: "Vérification: manquants — " + problems.join("; ") });
      }
    } catch (err: any) {
      emit?.({ type: "verify", text: "Vérification impossible: " + String(err?.message || err).slice(0, 200) });
    }
  };

  const closeAsFinished = async (): Promise<void> => {
    const fin = session.finish as { status: string; summary: string };
    missionControl.completeMission();
    log(config, "[MISSION] Agent finished: " + fin.status);
    emit?.({ type: "mission-completed" });
    emit?.({ type: "message", text: truncateText(fin.summary, 4000) });
    await runVerification();
    void emitSuggestions(fin.status === "done" ? "completed" : "unfinished").catch(() => {});
    running = false;
    db.setAgentState("sleeping");
    onStateChange?.("sleeping");
    emit?.({ type: "state", state: "sleeping" });
  };

  // Silent landing shared by the hidden fuse and operator cancel: no counts,
  // no security language — the honest state is shown instead.
  const closeAsInterrupted = async (): Promise<void> => {
    emit?.({ type: "mission-interrupted" });
    await runVerification();
    void emitSuggestions("unfinished").catch(() => {});
    running = false;
    db.setAgentState("sleeping");
    onStateChange?.("sleeping");
    emit?.({ type: "state", state: "sleeping" });
  };

  const initialMessages = claimInboxMessages(db.raw, 10);
  let pendingInput: { content: string; source: "inbox" | "system" | "wakeup"; images?: string[] } | undefined;
  let pendingFirstDecision: { thinking: string; toolCalls: any[] } | undefined;
  let streamedFirst = "";
  let missionActive = false;
  if (initialMessages.length > 0) {
    const formatted = initialMessages.map((m) => "[Message from " + m.fromAddress + "]: " + m.content).join("\n\n");
    const directive =
      "\n\n(Reply in the same language as the user. If this needs no action, just answer directly. Only call tools when the user asked for something to be done, checked, found, or verified. If action is needed, open with exec, inspect or key (exec is fast, ~1s; inspect is slow, ~20s — only for exact click coordinates) — screenshot only to read unknown content.)";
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
      const raw = String(err?.message || err);
      // Billing/auth failures are diagnosed and guided, never dumped raw:
      // the user must know what to do (top up / fix the key).
      if (/402|401|insufficient|balance|unauthorized|invalid_api_key|authentication/i.test(raw)) {
        emit?.({
          type: "message",
          text:
            "Je ne peux pas démarrer : l'API d'inférence refuse la requête (" +
            raw.slice(0, 160) +
            "). Vérifie le solde et la clé API sur la plateforme de ton fournisseur (ex. platform.deepseek.com), puis renvoie ta mission.",
        });
      } else {
        emit?.({ type: "error", message: raw.slice(0, 300) });
      }
      markInboxProcessed(db.raw, initialMessages.map((m) => m.id));
      db.setAgentState("sleeping");
      onStateChange?.("sleeping");
      emit?.({ type: "state", state: "sleeping" });
      log(config, "[LOOP END] Agent loop finished.");
      return;
    }
    const decisionThinking = decisionRes.message?.content || decisionRes.content || "";
    if (typeof inference.chatStream === "function") {
      streamedFirst = decisionThinking.split("\n")[0].trim().slice(0, 160);
    }
    let decisionCalls = decisionRes.toolCalls || [];
    if (decisionCalls.length === 0) {
      // One silent second chance: models sometimes announce action but emit
      // no tool call. The agent still owns the call — a second tool-less
      // reply stands as the final conversational answer.
      try {
        const retry = await inference.chat(
          [
            ...replyMessages,
            { role: "assistant", content: decisionThinking || "(empty reply)" },
            {
              role: "user",
              content:
                "[system] You replied without calling any tool. If this request needs action (do, check, find, verify), call the tools NOW. If it needs no action, just reply NO_ACTION.",
            },
          ],
          { tools: toolsToInferenceFormat(tools) },
        );
        if ((retry.toolCalls || []).length > 0) {
          decisionCalls = retry.toolCalls || [];
        }
      } catch {
        // Retry failed: the original reply stands.
      }
    }
    if (decisionCalls.length === 0) {
      // Conversational reply: no plan, no tools, no mission events.
      const replyText = truncateText(decisionThinking || "", 4000) || "(no reply)";
      log(config, "[REPLY] " + replyText.slice(0, 200));
      emit?.({ type: "message", text: replyText });
      // Direct answers get follow-ups too, grounded in the user input.
      missionText = formatted;
      lastReply = replyText;
      void emitSuggestions("completed").catch(() => {});
      const replyTurn: AgentTurn = { id: ulid(), timestamp: new Date().toISOString(), state: db.getAgentState(), input: formatted, inputSource: "inbox" as any, thinking: replyText, toolCalls: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, costCents: 0 };
      db.runTransaction(() => { db.insertTurn(replyTurn); });
      markInboxProcessed(db.raw, initialMessages.map((m) => m.id));
      db.setAgentState("sleeping");
      onStateChange?.("sleeping");
      emit?.({ type: "state", state: "sleeping" });
      log(config, "[LOOP END] Agent loop finished.");
      return;
    }
    // Action needed: the agent takes the mission. No system plan — it plans itself.
    log(config, "[MISSION] Agent called tools; mission starts.");
    const goal: Goal = {
      id: ulid(),
      title: formatted.substring(0, 100),
      description: formatted,
      status: "active",
      strategy: null,
      rootTasks: [],
      createdAt: new Date().toISOString(),
      deadline: null,
    };
    await missionControl.startMission(goal);
    emit?.({ type: "mission-start", mission: formatted, planTasks: [] });
    markInboxProcessed(
      db.raw,
      initialMessages.map((m) => m.id),
    );
    try {
      const wm = new WorkingMemoryManager(db.raw);
      // One live mission at a time: retire previous missions' goals and stale
      // follow-ups (newest kept) so dead missions can't steer the new one.
      const stamp = new Date(Date.now() - 60000).toISOString().slice(0, 19).replace("T", " ");
      let keptSuggestions = false;
      for (const e of wm.getBySession("default")) {
        if (e.content.startsWith("Mission: ")) {
          wm.update(e.id, { expiresAt: stamp });
        } else if (e.content.startsWith("Follow-up suggestions: ")) {
          if (keptSuggestions) wm.update(e.id, { expiresAt: stamp });
          keptSuggestions = true;
        }
      }
      wm.clearExpired();
      wm.add({ sessionId: "default", content: "Mission: " + formatted.slice(0, 500), contentType: "note", priority: 0.9 });
    } catch {
      // Working-memory note is best-effort; mission flow continues.
    }
    missionText = formatted;
    missionActive = true;
    pendingInput = { content: formatted, source: "inbox" };
    pendingFirstDecision = { thinking: decisionThinking, toolCalls: decisionCalls };
  } else {
    pendingInput = { content: "wakeup", source: "wakeup" };
  }

  let running = true;
  let consecutiveErrors = 0;
  let turns = 0;
  // Repetition mirror (facts only, never a block): identical calls are
  // counted so the agent can SEE it is re-reading instead of acting.
  const repeatTracker = new Map<string, number>();
  // Stall mirror: turns spent without the active plan item advancing.
  let lastActiveSig = "";
  let stallCount = 0;
  // Echo mirror: normalized recent outputs; re-seeing one means no new info.
  const recentOutputs: string[] = [];
  const recentShapes: string[] = [];
  const execSigSets: string[][] = [];
  // Churn mirror: set_plan rewrites without anything getting finished.
  let setPlanCalls = 0;
  let completedAtLastSetPlan = 0;
  // Progress mirror: completed count frozen while tools keep running.
  let lastDoneCount = 0;
  let noProgressTurns = 0;
  // Read cache: unchanged files are served from memory, never re-read.
  const readCache = createReadCache();
  // Vision: a fresh screenshot is attached in FULL to the NEXT view only,
  // then consumed — re-sending megabytes every turn is how credits evaporate.
  // A tiny thumbnail stays attached afterwards so the agent keeps recognizing
  // the screen state instead of re-capturing out of doubt.
  let lastShot: string | undefined;
  let lastThumb: string | undefined;
  let shotPending = false;
  let pendingHasFull = false;
  let failedHadShot = false;
  let shotCount = 0;
  let shotChurnNoted = false;
  let shotOsNoted = false;
  let prevToolName = "";
  let prevToolOk = false;
  let prevToolOut = "";
  const gotoMissByQuery = new Map<string, number>();
  let prevUsefulInspect = false;
  const takeImages = (): { images: string[] } | Record<string, never> => {
    if (shotPending && lastShot !== undefined) {
      shotPending = false;
      pendingHasFull = true;
      return { images: [lastShot] };
    }
    pendingHasFull = false;
    if (lastThumb !== undefined) return { images: [lastThumb] };
    return {};
  };
  // Failure mirror: tools keep failing without any plan to show stalling.
  const recentSuccess: boolean[] = [];
  // Delivery mirror: full summaries given but the mission never ends.
  let substantialTalks = 0;
  // Oscillation mirror: alternating between the same 1-2 tools with no
  // plan progress means the goal state is probably already reached.
  const recentTools: string[] = [];
  let oscillationNotedKey = "";
  let cycleNotedKey = "";
  // Narration echo cut: an identical announcement is shown once (the full
  // thinking is still saved in the turn).
  let lastThoughtFirst = streamedFirst;
  let lastShownTool = "";
  let lastShownTodos = "";
  const emitThoughtOnce = (text: string, tool: string): void => {
    const first = text.split("\n")[0].trim().slice(0, 160);
    if (first === "") return;
    const todosSig = session.todos.map((t) => t.status).join(",");
    if (first === lastThoughtFirst) return;
    // Same tool with no plan movement: the announcement would restate the
    // last one, so stay silent — the step line already shows the action.
    if (tool === lastShownTool && todosSig === lastShownTodos) return;
    lastThoughtFirst = first;
    lastShownTool = tool;
    lastShownTodos = todosSig;
    log(config, "[THOUGHT] " + text.slice(0, 500));
    emit?.({ type: "thought", text: text.slice(0, 500) });
  };

  while (running) {
    if (options.shouldCancel?.()) {
      // Operator cancel lands at the next turn boundary, silently.
      log(config, "[CANCEL] Operator cancelled, stopping at turn boundary.");
      await closeAsInterrupted();
      break;
    }
    if (!wrapSent && missionActive && turns >= wrapTurns) {
      // The agent authors its own ending: conclude, verify, finish.
      wrapSent = true;
      const wrap =
        "Conclude now: do one last verification pass over what exists, then call finish " +
        "(done if delivered, stuck with the reason if not). Do not start new exploration.";
      pendingInput = pendingInput
        ? {
            content: wrap + "\n\n" + pendingInput.content,
            source: pendingInput.source,
            ...(pendingInput.images !== undefined ? { images: pendingInput.images } : {}),
          }
        : { content: wrap, source: "system" };
    }
    if (turns >= failsafeTurns) {
      // Hard stop stays silent: no turn counts, no security language.
      // The mission closes as interrupted and the honest state is shown.
      log(config, "[FAILSAFE] Hidden turn fuse tripped, stopping.");
      await closeAsInterrupted();
      break;
    }
    try {
      failedHadShot = false;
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
      failedHadShot = pendingHasFull;
      pendingInput = undefined;
      log(config, "[TURN] " + currentInput?.source + ": " + (currentInput?.content || "").slice(0, 200));

      let thinking: string;
      let toolCalls: any[];
      if (pendingFirstDecision) {
        thinking = pendingFirstDecision.thinking;
        toolCalls = pendingFirstDecision.toolCalls;
        pendingFirstDecision = undefined;
      } else {
        log(config, "[THINK] Routing inference...");
        const inferenceTools = toolsToInferenceFormat(tools);
        const turnImages = currentInput?.images ?? [];
        const override = turnImages.length > 0 ? visionModel() : "";
        const routerResult = await inference.chat(
          messages,
          override !== "" ? { tools: inferenceTools, model: override } : { tools: inferenceTools },
        );
        thinking = routerResult.message?.content || "";
        toolCalls = routerResult.toolCalls || [];
      }
      if (thinking.trim() !== "") lastReply = thinking.trim().slice(0, 1500);
      const turn: AgentTurn = { id: ulid(), timestamp: new Date().toISOString(), state: db.getAgentState(), input: currentInput?.content, inputSource: currentInput?.source as any, thinking: thinking, toolCalls: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, costCents: 0 };

      if (toolCalls.length > 0) {
        if (options.shouldCancel?.()) {
          // Cancelled mid-thinking: drop the decided tools, stop now.
          log(config, "[CANCEL] Operator cancelled during thinking, dropping tools.");
          await closeAsInterrupted();
          break;
        }
        if (!missionActive) {
          // Wakeup run doing real work: it becomes a mission.
          missionActive = true;
          missionText = "(scheduled wakeup)";
          const goal: Goal = {
            id: ulid(),
            title: missionText,
            description: missionText,
            status: "active",
            strategy: null,
            rootTasks: [],
            createdAt: new Date().toISOString(),
            deadline: null,
          };
          await missionControl.startMission(goal);
          emit?.({ type: "mission-start", mission: missionText, planTasks: [] });
        }
        const call = toolCalls[0];
        const toolName = call.function?.name || call.name || "unknown";
        let callArgs: Record<string, unknown> = {};
        try {
          const rawArgs = call.function?.arguments ?? call.arguments ?? "{}";
          const parsed: unknown = typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : rawArgs;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            callArgs = parsed as Record<string, unknown>;
          }
        } catch {
          callArgs = {};
        }
        log(config, "[TOOL] " + toolName + " " + JSON.stringify(callArgs).slice(0, 200));
        emit?.({ type: "tool", name: toolName, args: callArgs });
        missionControl.reportToolExecuted();
        const allCheckedBefore = session.todos.length > 0 && session.todos.every((t) => t.status === "completed");

        let callResult: ToolCallResult;
        let servedFromCache = false;
        if (toolName === "read_file" && typeof callArgs.path === "string") {
          const hit = cachedRead(readCache, callArgs.path);
          if (hit !== undefined) {
            servedFromCache = true;
            callResult = { id: "cache", name: toolName, arguments: callArgs, result: hit, durationMs: 0 };
          } else {
            callResult = await executeTool(toolName, callArgs, tools, { identity, config, db, local, inference, session } as any);
            if (!callResult.error) storeRead(readCache, callArgs.path, callResult.result);
          }
        } else {
          callResult = await executeTool(toolName, callArgs, tools, { identity, config, db, local, inference, session } as any);
        }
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
        log(config, "[OBSERVATION] " + formatObservation(obs).slice(0, 300));
        emit?.({
          type: "observation",
          tool: toolName,
          success: obs.success,
          output: (obs.stdout || obs.stderr || "(empty)").slice(0, 2000),
          durationMs: obs.durationMs || 0,
        });
        lastResults.push(toolName + ": " + (obs.stdout || obs.stderr || "(empty)").slice(0, 500));
        if (lastResults.length > 5) lastResults.shift();

        if (toolName === "set_plan" && obs.success) {
          emit?.({ type: "todos", items: session.todos });
        }
        if (toolName === "finish" && obs.success && session.finish) {
          // Persist the delivery as the turn text so resumed sessions replay it.
          turn.thinking = (session.finish as { summary: string }).summary || thinking;
          db.runTransaction(() => {
            db.insertTurn(turn);
          });
          onTurnComplete?.(turn);
          emitThoughtOnce(thinking, "finish");
          turns += 1;
          consecutiveErrors = 0;
          await closeAsFinished();
          continue;
        }
        const repeatKey = toolName + " " + JSON.stringify(callArgs);
        const repeatCount = (repeatTracker.get(repeatKey) || 0) + 1;
        repeatTracker.set(repeatKey, repeatCount);
        let feedback =
          "\n\nLast tool result (" + toolName + ", " + (obs.success ? "ok" : "FAILED") + "):\n" + (obs.stdout || obs.stderr || "(empty)");
        if (servedFromCache) {
          feedback +=
            "\n[Cache: this file is unchanged since your last read, so this is the memoized content \u2014 re-reading it teaches nothing new. Stop checking and finish.]";
        }
        if (repeatCount >= 2) {
          feedback +=
            "\nNote: this exact call has now run " +
            repeatCount +
            " times — its answer is already above and will not change by asking again. Your method: use what you already have, deliver your answer and call finish. Repeat a call only when something actually changed since.";
        }
        if (allCheckedBefore && toolName !== "finish") {
          feedback +=
            "\nNote: every plan item is already checked, yet you called " +
            toolName +
            " instead of finish. Your method: deliver and call finish now \u2014 no more tools.";
        }
        if (toolName === "set_plan" && obs.success) {
          setPlanCalls += 1;
          const completedNow = session.todos.filter((t) => t.status === "completed").length;
          if (setPlanCalls >= 2 && completedNow <= completedAtLastSetPlan) {
            feedback +=
              "\nNote: you rewrote the plan without finishing anything since the last rewrite. " +
              "Your method: work the plan instead of rewriting it; call set_plan only to check items off.";
          }
          completedAtLastSetPlan = completedNow;
        }
        const doneNow = session.todos.filter((t) => t.status === "completed").length;
        if (session.todos.length > 0) {
          if (doneNow === lastDoneCount) {
            noProgressTurns += 1;
          } else {
            noProgressTurns = 0;
            lastDoneCount = doneNow;
          }
          if (noProgressTurns >= 10) {
            feedback +=
              "\nNote: no plan item has been checked off for " +
              noProgressTurns +
              " turns (" +
              doneNow +
              "/" +
              session.todos.length +
              " done). " +
              "Your method: stop re-verifying, change approach or call finish(stuck) with the reason.";
          }
        }
        const activeSig = session.todos
          .filter((t) => t.status === "in_progress")
          .map((t) => t.content)
          .join("|");
        if (activeSig === "") {
          stallCount = 0;
        } else if (activeSig === lastActiveSig) {
          stallCount += 1;
        } else {
          lastActiveSig = activeSig;
          stallCount = 1;
        }
        if (stallCount >= 8) {
          feedback +=
            "\nNote: the active plan item has not advanced for " +
            stallCount +
            " turns. Your method: finish it and check it off, or call finish(stuck) with the reason.";
        }
        const normOut = (obs.stdout || obs.stderr || "").replace(/\s+/g, " ").trim().slice(0, 500);
        const shapeOut = normOut.replace(/\d[\d,._]*/g, "#");
        if (normOut !== "" && recentOutputs.includes(normOut)) {
          feedback +=
            "\nNote: this exact result was already seen above — no new information. " +
            "Your method: verify once per deliverable, then deliver or call finish.";
        } else if (shapeOut !== "" && recentShapes.includes(shapeOut)) {
          feedback +=
            "\nNote: a same-shaped result was already seen above (only numbers differ) — no new information. " +
            "Your method: one check per question is enough; deliver what you have or call finish.";
        } else if (normOut !== "") {
          recentOutputs.push(normOut);
          if (recentOutputs.length > 6) recentOutputs.shift();
          recentShapes.push(shapeOut);
          if (recentShapes.length > 6) recentShapes.shift();
        }
        if (toolName === "exec" && obs.success) {
          const sig = execSig(String(callArgs.command ?? ""));
          if (sig.length > 0) {
            let asked = 1;
            let shared: string[] = [];
            for (const prior of execSigSets) {
              const common = sig.filter((t) => prior.includes(t));
              if (common.length >= 2 || (common.length === sig.length && common.length === prior.length)) {
                asked += 1;
                shared = common;
              }
            }
            execSigSets.push(sig);
            if (execSigSets.length > 20) execSigSets.shift();
            if (asked >= 2) {
              feedback +=
                "\nNote: same question as above (" +
                shared.join(", ") +
                "): check #" +
                asked +
                ". Your method: one check per question is enough; deliver what you have or call finish.";
            }
          }
        }
        if (toolName !== "finish" && /d\u00e9j\u00e0|already/i.test(thinking + " " + (obs.stdout || ""))) {
          feedback +=
            "\nNote: you just said the state is ALREADY reached, yet you acted again. " +
            "Your method: if the mission goal is truly satisfied, verify it once and call finish \u2014 do not launch, foreground, or re-check it.";
        }
        recentTools.push(toolName);
        if (recentTools.length > 6) recentTools.shift();
        if (recentTools.length >= 6 && toolName !== "finish") {
          const distinctTools = [...new Set(recentTools)];
          const planStalled = session.todos.length === 0 || noProgressTurns >= 6;
          const oscKey = distinctTools.slice().sort().join(",");
          if (distinctTools.length <= 2 && planStalled && oscKey !== oscillationNotedKey) {
            oscillationNotedKey = oscKey;
            feedback +=
              "\nNote: your last 6 tools only alternate between " +
              distinctTools.join(" and ") +
              " with no plan progress. Your method: the goal state is probably already reached \u2014 verify it once, then report and call finish instead of acting again.";
          }
          const cycKey = recentTools.slice(0, 3).join(",");
          if (recentTools.slice(3, 6).join(",") === cycKey && planStalled && cycKey !== cycleNotedKey) {
            cycleNotedKey = cycKey;
            feedback +=
              "\nNote: you are repeating the same tool cycle (" +
              recentTools.slice(0, 3).join(" > ") +
              ") with no plan progress. Your method: this loop answers nothing new — verify the goal state once, then call finish or change approach entirely.";
          }
        }
        if (
          toolName === "exec" &&
          prevToolName === "chrome_ask" &&
          prevToolOk &&
          /now on tab|already on tab/i.test(prevToolOut) &&
          /tasklist|mainwindowtitle|get-process|window title/i.test(String(callArgs.command ?? ""))
        ) {
          feedback +=
            "\nNote: chrome_ask already verified this — Chrome answered directly. " +
            "Your method: trust its RESULT and call finish — do not re-check with tasklist.";
        }
        if (toolName === "chrome_ask" && obs.success && /now on tab/i.test(obs.stdout || "")) {
          feedback +=
            "\nNote: Chrome already answered — the tab is active and verified. " +
            "Your method: your next tool is finish. Never call chrome_ask again for this, and do not re-announce it.";
        }
        if (toolName === "chrome_ask" && obs.success && /tab not found/i.test(obs.stdout || "")) {
          const missQuery = String(callArgs.query ?? "").slice(0, 60) || "(empty)";
          const misses = (gotoMissByQuery.get(missQuery) || 0) + 1;
          gotoMissByQuery.set(missQuery, misses);
          if (misses >= 2) {
            feedback +=
              "\nNote: chrome_ask missed \"" + missQuery + "\" twice: the tab does not exist. " +
              "Your method: OPEN the page with chrome_ask action=open — never search for it again.";
          }
        }
        recentSuccess.push(obs.success);
        if (recentSuccess.length > 5) recentSuccess.shift();
        if (substantialTalks >= 1) {
          feedback +=
            "\nNote: you already delivered a full answer above. " +
            "Your method: if it was complete, call finish now \u2014 stop acting.";
        }
        const recentFails = recentSuccess.filter((ok) => !ok).length;
        if (recentSuccess.length >= 4 && recentFails >= 4) {
          feedback +=
            "\nNote: " +
            recentFails +
            " of your last " +
            recentSuccess.length +
            " tools failed. Your method: stop retrying variants of the same failing approach \u2014 change approach or call finish(stuck) with the reason.";
        }
        const todos = formatTodos(session.todos);
        if (toolName === "screenshot" && obs.success) {
          if (!shotOsNoted) {
            shotOsNoted = true;
            feedback +=
              "\nNote: capture taken \u2014 before any NEXT one, ask the OS what's on screen (tasklist /v window titles = free, instant) instead of capturing to confirm. Screenshot only to READ content or AIM.";
          }
          const shotPath = /Screenshot saved: (\S+)/.exec(obs.stdout || "")?.[1];
          const dataUrl = shotPath !== undefined ? imageDataUrl(shotPath) : undefined;
          if (dataUrl !== undefined) {
            if (lastShot !== undefined) {
              feedback +=
                "\n[Vision: new full capture attached to your NEXT view only \u2014 the old one is now a small thumbnail reference. Study the full view now.]";
            }
            lastShot = dataUrl;
            lastThumb = shotPath !== undefined ? thumbDataUrl(shotPath) : undefined;
            shotPending = true;
            shotCount += 1;
            if (shotCount >= 6 && !shotChurnNoted) {
              shotChurnNoted = true;
              feedback +=
                "\nNote: " +
                shotCount +
                " captures this mission and counting — each one costs a full vision turn. " +
                "Your method: if the goal state is already visible, deliver and call finish; " +
                "otherwise click from the grid you have, don't shoot the same screen again.";
            }
          } else {
            feedback += "\n[Vision: the screenshot file could not be read back — describe it by path only.]";
          }
        }
        if (toolName === "screenshot" && obs.success && prevUsefulInspect) {
          feedback +=
            "\nNote: your last inspect already listed exact centers (taskbar first) — click one from that list instead of capturing again. " +
            "Re-capture only if the target is truly absent from it \\u2014 for tabs, never capture: cycle or jump by hotkey and read the window title.";
        }
        prevUsefulInspect = isUsefulInspectResult(toolName, obs.stdout || "", obs.success);
        prevToolName = toolName;
        prevToolOk = obs.success;
        prevToolOut = (obs.stdout || "").slice(0, 200);
        pendingInput = {
          content: (todos !== "" ? todos + "\n" : "") + "Continue." + (shotCount === 0 ? PRE_CAPTURE_STEER : "") + feedback,
          source: "system",
          ...takeImages(),
        };
      } else {
        // The agent is talking, not acting: show it and continue.
        let declaredDone = false;
        if ((thinking || "").trim() !== "") {
          const talkText = thinking.trim();
          if (talkText.endsWith("\u2705") && missionActive) {
            // The agent declared itself done: reflect it back and let it
            // conclude — ending the mission stays its own decision.
            log(config, "[DELIVERED] Response ended with done marker, mirroring back.");
            declaredDone = true;
          }
          if (talkText.length > 200) {
            substantialTalks += 1;
            if (substantialTalks >= 2 && missionActive) {
              // Delivered twice without finishing: the mission is over de facto.
              // Close it with its own words — the user can continue in one click.
              log(config, "[DELIVERED] Two full answers without finish, auto-closing as delivered.");
              session.finish = { status: "done", summary: truncateText(talkText, 4000) };
              await closeAsFinished();
            } else {
              emit?.({ type: "message", text: truncateText(thinking, 4000) });
            }
          } else {
            emit?.({ type: "message", text: truncateText(thinking, 4000) });
          }
        }
        if (!missionActive) {
          // Plain wakeup with nothing to do: answer once, then sleep.
          db.runTransaction(() => {
            db.insertTurn(turn);
          });
          onTurnComplete?.(turn);
          running = false;
          db.setAgentState("sleeping");
          onStateChange?.("sleeping");
          emit?.({ type: "state", state: "sleeping" });
          break;
        }
        const todos = formatTodos(session.todos);
        let cont = "Continue." + (missionActive && shotCount === 0 ? PRE_CAPTURE_STEER : "");
        if (declaredDone) {
          cont +=
            "\nNote: you ended with \u2705 (mission complete by your own rule) yet the mission stays open. " +
            "Your method: if it is truly complete, call finish now \u2014 no more tools; if something is missing, say what and do only that.";
        }
        if (substantialTalks >= 1) {
          cont +=
            "\nNote: you already delivered a full answer above. " +
            "Your method: if it was complete, call finish now \u2014 do not repeat it.";
        }
        pendingInput = {
          content: (todos !== "" ? todos + "\n" : "") + cont,
          source: "system",
          ...takeImages(),
        };
      }

      db.runTransaction(() => {
        db.insertTurn(turn);
      });
      onTurnComplete?.(turn);
      if (thinking && toolCalls.length > 0) {
        // prevToolName holds this turn's tool here (set at the branch end).
        emitThoughtOnce(thinking, prevToolName);
      }
      turns += 1;
      consecutiveErrors = 0;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(config, "[ERROR] Turn failed, entering recovery: " + msg.slice(0, 200));
      consecutiveErrors += 1;
      // The failed view never arrived: if it carried the screenshot, offer it
      // once more on retry instead of leaving the agent blind.
      if (failedHadShot && lastShot !== undefined) shotPending = true;
      if (consecutiveErrors >= 5) {
        log(config, "[ERROR] Too many consecutive failures, stopping.");
        emit?.({ type: "error", message: "Too many consecutive failures, stopping." });
        running = false;
        db.setAgentState("sleeping");
        onStateChange?.("sleeping");
        emit?.({ type: "state", state: "sleeping" });
      } else {
        pendingInput = {
          content: "Last turn errored: " + msg.slice(0, 300) + ". Recover and continue.",
          source: "system",
          ...takeImages(),
        };
      }
    }
  }

  const mm = new MemoryManager(db.raw);
  const dedup = mm.deduplicate();
  if (dedup > 0) log(config, "[MEMORY] " + dedup + " duplicates removed");

  log(config, "[LOOP END] Agent loop finished.");
}

function log(_config: EmployeeConfig, message: string): void {
  logger.info(message);
}

