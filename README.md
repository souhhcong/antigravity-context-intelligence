<div align="center">

<img src="assets/logo.svg" alt="Antigravity Context Monitor logo" width="76" height="76" />

# Antigravity Context Monitor

**Live session context window telemetry for Google Antigravity — in your side pane, using 0 extra LLM tokens.**

[![Tests](https://github.com/souhhcong/antigravity-context-monitor/actions/workflows/test.yml/badge.svg)](https://github.com/souhhcong/antigravity-context-monitor/actions/workflows/test.yml)
[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/souhhcong.antigravity-context-monitor.svg?label=VS%20Code%20Marketplace&colorB=4c8bf5)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![VS Code Installs](https://vsmarketplacebadges.dev/installs-short/souhhcong.antigravity-context-monitor.svg?colorB=22c55e)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![Open VSX Version](https://img.shields.io/open-vsx/v/souhhcong/antigravity-context-monitor?label=Open%20VSX&color=4c8bf5)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/souhhcong/antigravity-context-monitor?color=22c55e)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-22c55e)](#)
[![LLM Overhead](https://img.shields.io/badge/LLM_overhead-0_tokens-4c8bf5)](#how-it-works)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa)](LICENSE)

<br />

<img src="assets/preview.png" alt="Context Monitor Overview tab" width="270" />
<img src="assets/preview-history.png" alt="Context Monitor History tab" width="270" />
<img src="assets/preview-cache.png" alt="Context Monitor Cache tab" width="270" />

</div>

---

## Features

- **Clean 3-Tab Layout (`Overview` / `History` / `Cache`)** — Keeps **Overview** focused on active context and cache stats, **History** on **Turn history** and **Top context hogs**, and **Cache** on an empirical binned **Cache survival** step chart (with scale break after 5m, longest hit, and self-eviction / effort-switch detection).
- **Clean Category Breakdown** — Automatically sorts active categories largest-first across **Assistant**, **Thinking**, **Files**, **Terminal**, **Skills**, **Web**, **MCP tools**, **System prompt**, **Summary** (after `/compact`), **User messages**, and **Free space** with linked hover highlighting.
- **`Compact alert` Threshold** — Set a token (`128K`–`512K`) or percentage (`75%`–`85%`) reminder to show a marker on the usage bar, a reference line in Turn history, and a `Compact ready` indicator when reached.
- **Multi-Model Turn History** — Interactive SVG sparkline with separate per-model series lines and a clickable legend to isolate models in Orchestrator sessions, plus zero-shift hover inspection.
- **Top Context Hogs** — Ranks up to 8 largest individual file reads, shell outputs, web searches, edits, and plans in the session.
- **Live Cache Telemetry** — Tracks prompt cache hit rate, cached prefix, **Adaptive Learned Cache TTL** (automatically learns fixed cutoffs vs. variable LRU eviction per model from local transcripts, with manual `5m`–`1h` overrides), **Cache-Bust Autopsy** (saved vs. wasted re-prefill tokens and sparkline bust markers for TTL expiry, prefix mutation, model switches, and compaction), new input, last output, and total output using **0 extra LLM tokens**.
- **Configurable Context Ceiling** — Click the window limit (e.g. `1M`) to switch between **Auto** (model maximum) and fixed ceilings (`128K`, `200K`, `256K`, `400K`, `512K`, `1M`, `2M`).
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

### Antigravity IDE / VS Code Extension

The VS Code Antigravity extension does not currently host aux-pane sidecars, so a companion extension in [`vscode-extension/`](vscode-extension/README.md) reuses the same parser and UI, with a Status Bar indicator and session switcher.

Install it from the **[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)** or **[Open VSX](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)** (Antigravity IDE, VSCodium, Cursor), or search for **Antigravity Context & Cache Monitor** in the Extensions view:

```bash
code --install-extension souhhcong.antigravity-context-monitor             # VS Code
antigravity-ide --install-extension souhhcong.antigravity-context-monitor  # Antigravity IDE
```

Each `.vsix` is also attached to the matching [GitHub release](https://github.com/souhhcong/antigravity-context-monitor/releases/latest).

Or build it from source:

```bash
node vscode-extension/scripts/package-vsix.mjs
code --install-extension vscode-extension/antigravity-context-monitor-*.vsix --force
```

It automatically follows your newest active Antigravity session.

## How It Works

Antigravity Context Monitor runs a lightweight, read-only local Node sidecar (`sidecars/context_monitor/main.mjs`) with zero external npm dependencies:

1. Locates the active conversation's `transcript_full.jsonl` (falling back to `transcript.jsonl`) inside Antigravity's local data directory.
2. Parses step-level token counts (`input_tokens`, `cache_read_tokens`, `output_tokens`) and attributes context growth across categories while preserving exact token sums and handling compaction drops.
3. Caches parsed snapshots by file stat ETag so polling stays fast and lightweight.
4. Makes **zero** outbound network requests and **zero** LLM calls.

## FAQ

### If conversation context is shared between models in Orchestrator mode, why are there separate prompt caches?

The **conversation text** is shared, while the **server-side prompt cache (KV cache)** is separate per model. Think of context as one shared notebook on the table—both models read from and write to the same conversation history—whereas prompt caching is each model's own 5-minute short-term memory of the internal neural-network state (KV tensors) from pages it already processed. Because different models have different weights, one model cannot reuse another model's KV cache, so each model keeps its own cached prefix and independent ~5-minute TTL.

### Why do context tokens spike on the planning model and drop on the execution model?

During plan-execute handoffs, the planning model keeps its own prior thinking/thought-signature blocks intact so its prefix cache stays hot across switches. The execution model cannot consume another model's thought blocks and strips them (alongside minor differences in plan vs. execution tool/system prompts), so its input count drops on handoff and rises again when switching back. That gap grows as thinking accumulates and resets after `/compact`.

### Does Cache TTL reset on every message turn?

Yes. Each new turn for a model refreshes that model's timer (and `/compact` resets caches to `Reset`). Because providers vary and rarely publish exact TTL rules—some use fixed cutoffs (5m, 15m, 1h) while others use capacity-based LRU caches—Antigravity Context Monitor automatically learns each model's effective TTL window and variance from prefix-retention gaps across your recent local transcripts (starting from a 5m prior until enough boundary samples are observed), or lets you pin a manual window (`5m`–`1h`).

### Does `Compact alert` trigger `/compact` automatically?

No—it is a visual threshold and reminder only (showing a marker on the usage bar, a reference line in **Turn history**, and a `Compact ready` badge when reached). Antigravity's plugin and sidecar APIs do not currently allow plugins to invoke `/compact` or override the built-in compaction threshold programmatically.

## Development & Testing

```bash
# Run unit tests (Node built-in test runner)
node --test

# Validate plugin manifest & structure strictly
agy plugin validate --strict .
```

## License

[MIT](LICENSE) © 2026 souhhcong
