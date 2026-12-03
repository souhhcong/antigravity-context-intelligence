<div align="center">

<img src="assets/logo.svg" alt="Antigravity Context Monitor logo" width="76" height="76" />

# Antigravity Context Monitor

**Live session context window telemetry for Google Antigravity — in your side pane, using 0 extra LLM tokens.**

[![Tests](https://github.com/souhhcong/antigravity-context-monitor/actions/workflows/test.yml/badge.svg)](https://github.com/souhhcong/antigravity-context-monitor/actions/workflows/test.yml)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-22c55e)](#)
[![LLM Overhead](https://img.shields.io/badge/LLM_overhead-0_tokens-4c8bf5)](#how-it-works)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa)](LICENSE)

<br />

<img src="assets/preview.png" alt="Context Monitor side pane preview" width="420" />

</div>

---

## Features

- **Real-time Context Meter (0 Token Overhead)** — Reads Antigravity's local session transcript directly on disk instead of burning model turns.
- **Clean Category Breakdown** — Automatically sorts active categories largest-first across **Assistant**, **Thinking**, **Files**, **Terminal**, **Skills**, **Web**, **MCP tools**, **System prompt**, **User messages**, and **Free space** with linked hover highlighting.
- **Top Context Hogs** — Ranks the largest individual file reads, shell outputs, web searches, edits, and plans in the session so you can see exactly what inflated context.
- **Live Prompt Cache TTL** — Tracks a live 5-minute countdown since the last model turn alongside prompt cache hit rate, cached prefix, new input, output totals, peak context, and transcript size.
- **Orchestrator Model Tracking** — Automatically detects plan-execute sessions (e.g. `Gemini 4 Neon · Hydrogen`) and shows which model ran each individual turn.
- **Interactive Turn History Sparkline** — Hover any turn along the timeline to inspect its exact token count, delta, cache rate, output tokens, and compaction events.
- **Configurable Context Ceiling** — Click the window limit (e.g. `1M`) to switch between **Auto** (model maximum) and fixed ceilings (`128K`, `200K`, `250K · Compact`, `256K`, `400K`, `512K`, `1M`, `2M`).
- **Native Antigravity Theme** — Adapts seamlessly to Antigravity's light/dark theme tokens and typography (`Google Sans Flex`).

## Quick Install

### Via Antigravity CLI

```bash
agy plugin install https://github.com/souhhcong/antigravity-context-monitor
```

### Manual Install

```bash
git clone https://github.com/souhhcong/antigravity-context-monitor.git ~/.gemini/config/plugins/context-monitor
```

Once installed, open the **+** menu in Antigravity's right-hand auxiliary pane and select **Context**.

## How It Works

Antigravity Context Monitor runs a lightweight, read-only local Node sidecar (`sidecars/context_monitor/main.mjs`) with zero external npm dependencies:

1. Locates the active conversation's `transcript_full.jsonl` (falling back to `transcript.jsonl`) inside Antigravity's local data directory.
2. Parses step-level token counts (`input_tokens`, `cache_read_tokens`, `output_tokens`) and attributes context growth across categories while preserving exact token sums and handling compaction drops.
3. Caches parsed snapshots by file stat ETag so polling stays fast and lightweight.
4. Makes **zero** outbound network requests and **zero** LLM calls.

## Development & Testing

```bash
# Run unit tests (Node built-in test runner)
node --test

# Validate plugin manifest & structure strictly
agy plugin validate --strict .
```

## License

[MIT](LICENSE) © 2026 souhhcong
