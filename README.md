<p align="center">
  <img src="docs/assets/banner.png" alt="Employee — Build AI workers, not chatbots." width="100%">
</p>

<p align="center">
  <a href="https://github.com/phaladamou/employee/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/phaladamou/employee/ci.yml?branch=main&label=ci" alt="CI status"></a>
  <img src="https://img.shields.io/badge/status-developer%20preview-orange" alt="Status: developer preview">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick Start</strong></a>
  ·
  <a href="DOCUMENTATION.md">Docs</a>
  ·
  <a href="#roadmap">Roadmap</a>
  ·
  <a href="#contributing">Contributing</a>
</p>

Employee is an open-source **runtime for autonomous AI workers** — entities that receive missions, plan, use tools, observe results, recover from failures, verify their work, and remember.

The goal is not another chatbot. It's a worker you can brief and leave alone.

> **Demo:** GIF coming soon — a mission briefing turning into tool calls and a completion report.

## Quick Start

Prerequisites: Node.js 20 or 22, and an API key for any OpenAI-compatible provider (DeepSeek by default).

Run it — no clone, no global install:

```bash
npx --yes -p employee-agent employee-tui
```

Put your key in a `.env` file in the folder you launch from (Employee also reads `~/.Employee/.env` as a fallback):

```text
EMPLOYEE_API_KEY=your-key-here
```

To use another provider, set `EMPLOYEE_MODEL` and `EMPLOYEE_BASE_URL` too — see `.env.example` for OpenAI, OpenRouter, and Ollama examples.

Employee is general-purpose by default. Optionally set `EMPLOYEE_MANDATE` in `.env` to describe its ongoing responsibilities; each request remains a separate mission. A mandate does not grant additional tools or permissions.

Then type a mission, for example:

```text
Va sur Gmail dans mon Chrome
```

Without a key Employee starts in degraded mode and will tell you what is missing instead of working.

### For contributors

```bash
git clone https://github.com/phaladamou/employee.git
cd employee
npm install
cp .env.example .env
npm run demo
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
- **Terminal images** — `![alt](path)` in replies renders PNG/JPEG right in the TUI (ANSI art, works everywhere).
- **Chrome Bridge** — Employee *talks* to Chrome through a small extension (list tabs, activate one, open a page). No simulated mouse or keyboard, no closing or relaunching Chrome. See [Chrome](#chrome-optional).
- **Convergence guards** — repeated identical tool calls and already-answered questions are steered back to finishing instead of looping.

## Chrome (optional)

Employee communicates with Chrome instead of piloting it. Install the companion extension once:

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked**.
4. Select the `extension` folder — it ships inside the npm package (`extension/` next to `dist/`; in this repo, `employee/extension`). If it is not connected, Employee tells you the exact folder on your machine.
5. Leave Chrome open as usual.

The extension connects to Employee on `ws://127.0.0.1:17891` — this machine only. Employee can ask Chrome to list its tabs, activate the tab matching a word (for example "gmail"), or open a page, reusing an existing tab when one matches. If Chrome is closed or the extension is missing, Employee says so plainly and stops — it never falls back to clicking, screenshotting, or restarting Chrome.

## Costs — read this first

Employee is autonomous: **every thinking turn is a paid API call on your own key**, and vision turns (screenshots) cost more. Long or looping missions can spend real money quickly.

- Start with small missions and watch your provider balance.
- Stop any time with `Ctrl+C`.
- A hidden failsafe stops a mission after 150 tool turns by default. Lower it in `.env` to cap a mission harder, for example `EMPLOYEE_FAILSAFE_TURNS=30`.
- This is a safety net, not a billing guarantee: you are responsible for your provider spend.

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

Model-agnostic inference layer — one OpenAI-compatible client serves every provider, configured through `EMPLOYEE_BASE_URL` / `EMPLOYEE_MODEL` / `EMPLOYEE_API_KEY`:

| Provider | Mode |
|---|---|
| DeepSeek | API (default demo) |
| OpenAI, OpenRouter, Together… | API (set base URL + model) |
| Ollama | Local (`http://localhost:11434/v1`, in progress) |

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
├── State (Database)
└── Runtime Infrastructure (Heartbeat, Observability, Identity, Security, Local Environment)
```

The runtime comes first; roles (CEO, engineer, researcher) are built on top of it later.

## Roadmap

**Done:** agent loop, inference, mission classification, Mission Control, multi-task plans, working memory + filtering + dedup, tool execution, structured observations, progress tracking, basic verification, environment awareness, terminal UI, Chrome Bridge extension, agent-owned `finish`, convergence guards against repeated calls.

**In progress:** stronger recovery, capability system, resource budgets, persistent mission state, robust verification, parallel tasks, long-running missions, procedural memory.

**Next:** role system, custom profiles, specialized capabilities, multi-employee collaboration, experience-based adaptation, advanced planning, mission scheduling, worker-to-worker communication.

## Status

Developer Preview — experimental. APIs, architecture, and behavior will change. The goal at this stage is a solid runtime, not perfection.

## Contributing

Early stage, and happy to get issues, experiments, architecture discussions, and technical feedback.

## License

MIT
