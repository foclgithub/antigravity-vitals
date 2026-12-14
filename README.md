# Antigravity Vitals

**Zero-patch, zero-dependency Native Antigravity 2.0 Sidecar UI Plugin (`v0.3.0`)** for real-time per-model throughput (`tok/s`), TTFT latency, context runway, cache efficiency, and local 5h / today / weekly / last-week / all-time daily token telemetry.

> Designed to keep `/Applications/Antigravity.app` (and `app.asar`) completely untouched — preserving official code signatures and auto-updates. All metrics are parsed in read-only mode from local `transcript.jsonl` logs and `conversations/<id>.db` (`gen_metadata` SQLite + built-in pure-JS Protobuf decoder).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/vitals-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./docs/vitals-light.png">
    <img alt="Antigravity Vitals Panel" src="./docs/vitals-dark.png" width="880">
  </picture>
</p>

## Why Antigravity Vitals?

- **Zero Client Modification**: Runs strictly as a native Antigravity 2.0 Sidecar UI plugin inside `~/.gemini/config/plugins/antigravity-vitals`, never patching `app.asar` or breaking macOS/Windows code signatures and automatic updates.
- **Zero External Dependencies**: Uses Node.js built-in modules (`node:sqlite`, `node:http`, `node:test`) and a custom pure-JS Protobuf wire decoder — no `node_modules` required.
- **Read-Only & Local-First**: Reads local session logs and SQLite metadata (`readOnly: true`) with incremental `mtime`/`size` caching; sends zero network telemetry anywhere.

## Key Features

- **Per-Model Breakdown (`byModel`)**: Identifies the model used at each step (e.g., `Orchestrator (Carbon)`, `Orchestrator (Neon)`, `Gemini 4 Carbon / Neon (XHigh / High / Medium)`, `Gemini 4 Argon`, `Gemini 4 Hydrogen`, `Gemini Flash`) across **Session**, **5h Window**, **Today**, **This Week**, **Last Week**, and **All Time** scopes, comparing step share, end-to-end vs. post-TTFT streaming `tok/s`, average TTFT, thinking tokens, and cache reads.
- **Real-Time Throughput, TTFT & Activity Stopwatch**: Live status pill (`Idle` / `Generating` / `Running Tool` with a `200ms` stopwatch), last-step speed, post-TTFT streaming throughput, TTFT latency, and session average `tok/s`.
- **Multi-Segment Context Runway**: Auto-detects the host context budget (`auto` mode from `gen_metadata`), visualizes **Cache Read / Fresh Input / Output** segments with `50%` and `85%` markers, alerts when `>= 85%`, and logs `CHECKPOINT` auto-compaction drops.
- **Cache Efficiency Ring & Thinking Split**: Displays prompt cache read ratio for both the latest step and full session alongside a thinking-token vs. response-text breakdown bar.
- **Blueprint Step Chart & Recent Step Ledger**: Interactive SVG step speed chart (last 14 planner steps color-coded by model family) and per-step ledger table (`Speed`, `Time (TTFT)`, `Output (Think)`, `Context`, `Tools`).
- **Global Usage Summary & Daily History Ledger**: Tracks local tokens across both Desktop (`~/.gemini/antigravity`) and CLI (`~/.gemini/antigravity-cli`) sessions for the **rolling 5h window**, **Today**, **This Week (Mon+)**, **Last Week (Mon–Sun)**, and **All Time**, paired with a stacked daily bar chart (`7D` / `Last Wk` / `30D` / `All`), daily ledger table, and incremental on-disk history cache (`vitals-history-cache.json`).
- **Adaptive Engineering UI**: GitHub Primer (light) and Linear (dark) themes with automatic/manual switching and an English / Chinese UI language toggle.

## Requirements

- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`).
- **Google Antigravity 2.0** desktop client.

## Installation

```bash
git clone https://github.com/foclgithub/antigravity-vitals.git
cd antigravity-vitals

# 1. Verify unit tests pass
npm test

# 2. Install/sync plugin to ~/.gemini/config/plugins/antigravity-vitals
npm run sync
```

Reload Antigravity IDE after syncing, then open **Vitals** from the auxiliary side pane (or navigate to `sidecar://antigravity-vitals/vitals/`).

## CLI & Standalone Preview

You can also inspect telemetry directly from the terminal or launch a standalone `127.0.0.1` web preview:

```bash
# Print telemetry summary (and per-model tables) for the active or latest conversation
node cli.mjs

# Print full history per-model breakdown and all-time daily ledger
node cli.mjs --history

# Query a specific conversation in JSON format
node cli.mjs --conv <conversation-id> --json

# Launch standalone browser dashboard on 127.0.0.1
node cli.mjs --serve 0
```

## License

[MIT](./LICENSE)
