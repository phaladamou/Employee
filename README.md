# Employee

> **Build AI workers, not chatbots.**

[![Status](https://img.shields.io/badge/status-developer%20preview-orange)](https://github.com/phaladamou/employee)
[![CI](https://github.com/phaladamou/employee/actions/workflows/ci.yml/badge.svg)](https://github.com/phaladamou/employee/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)

Employee is an open-source **runtime for autonomous AI workers** — entities that receive missions, plan, use tools, observe results, recover from failures, verify their work, and remember.

The goal is not another chatbot. It's a worker you can brief and leave alone.

> **Demo:** GIF coming soon — a mission briefing turning into tool calls and a completion report.

## Quick Start

Prerequisites: Node.js 20 or 22, and a DeepSeek API key.

```bash
git clone https://github.com/phaladamou/employee.git
cd employee
npm install
npx tsc
```

```bash
# macOS / Linux
export DEEPSEEK_API_KEY="your-key"
# Windows (PowerShell)
$env:DEEPSEEK_API_KEY = "your-key"
```

```bash
node test-agent.mjs
```

You should see the worker wake up, take a mission, and work through it:

```text
[WAKE UP] Employee is alive.
[MISSION] Input classified as mission
[PLAN] Plan created with 3 tasks
[TASK] List files in src/agent
[TOOL] exec
[OBSERVATION] tool: exec, success: true
[TASK COMPLETED] List files in src/agent
[PROGRESS] Objective not satisfied, continuing...
[TASK] Read key files
...
[MISSION] Mission completed
State: sleeping
```

## How It Works

```text
MISSION → CLASSIFY → PLAN → THINK → TOOL → OBSERVATION → PROGRESS → COMPLETED
```

Every cycle the worker reasons, acts through tools, reads back structured observations (never trusting its own text as proof that something happened), re-evaluates progress, and keeps going until the objective is actually satisfied — then verifies and sleeps.

## Features

- **Mission Control** — missions are classified, identified, planned, tracked, and completed under observation.
- **Multi-task plans** — missions decompose into sequential tasks with progress evaluation between them.
- **Working memory** — relevant context is filtered and injected; the model never drowns in history.
- **Persistent memory** — episodic, semantic, and procedural stores with relevance filtering and deduplication.
- **Structured observations** — tool results come back as data, keeping THINK / ACTION / OBSERVATION separate.
- **Progress tracking** — objectives are re-checked, so work continues across tasks until truly done.
- **Environment awareness** — detects the execution environment and shell behavior instead of assuming an OS.
- **Tool execution** — shell commands, filesystem operations, memory operations, and registered tools.

## Why Not a Chatbot?

| Chatbot | Employee |
|---|---|
| Answers a message | Pursues a mission |
| Generates a response | Executes actions |
| Mostly reactive | Goal-oriented |
| Short-lived context | Persistent state and memory |
| Text in → text out | Mission → Action → Observation |
| Claims completion | Uses execution evidence |
| One interaction | Multi-step execution |

## Models

Model-agnostic inference layer:

| Provider | Mode |
|---|---|
| DeepSeek | API (default demo) |
| OpenAI | API |
| Anthropic | API |
| Ollama | Local (in progress) |

## Architecture

```text
Employee
│
├── Agent (Loop, Context, Policy, Tools, Inference Bridge)
├── Orchestration (Mission Control, Planner, Task Graph, Workspace, Attention, Health Monitor)
├── Memory (Working, Episodic, Semantic, Procedural)
├── Skills
├── Registry (Agent Cards, Discovery, Capabilities)
├── Self Modification (Audit, Code, Upstream)
├── Replication (Lifecycle, Lineage, Health, Spawn)
├── State (Database)
└── Runtime Infrastructure (Heartbeat, Observability, Identity, Security, Local Environment)
```

The runtime comes first; roles (CEO, engineer, researcher) are built on top of it later.

## Roadmap

**Done:** agent loop, inference, mission classification, Mission Control, multi-task plans, working memory + filtering + dedup, tool execution, structured observations, progress tracking, basic verification, environment awareness.

**In progress:** stronger recovery, capability system, resource budgets, persistent mission state, robust verification, parallel tasks, long-running missions, procedural memory.

**Next:** role system, custom profiles, specialized capabilities, multi-employee collaboration, experience-based adaptation, advanced planning, mission scheduling, worker-to-worker communication.

## Status

Developer Preview — experimental. APIs, architecture, and behavior will change. The goal at this stage is a solid runtime, not perfection.

## Contributing

Early stage, and happy to get issues, experiments, architecture discussions, and technical feedback.

## License

MIT
