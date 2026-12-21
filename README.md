<div align="center">

<img src="assets/logo.svg" alt="Antigravity Context Intelligence logo" width="76" height="76" />

# Antigravity Context Intelligence

[Website](https://souhhcong.github.io/antigravity-context-intelligence/) · [Agent guide](https://souhhcong.github.io/antigravity-context-intelligence/llms.txt)

**See what fills your Google Antigravity context window, why your prompt cache missed, when to compact, and what each session costs. 0 extra LLM tokens by default.**

[![Tests](https://github.com/souhhcong/antigravity-context-intelligence/actions/workflows/test.yml/badge.svg)](https://github.com/souhhcong/antigravity-context-intelligence/actions/workflows/test.yml)
[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/souhhcong.antigravity-context-monitor.svg?label=VS%20Code%20Marketplace&colorB=4c8bf5)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![VS Code Installs](https://vsmarketplacebadges.dev/installs-short/souhhcong.antigravity-context-monitor.svg?colorB=22c55e)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![Open VSX Version](https://img.shields.io/open-vsx/v/souhhcong/antigravity-context-monitor?label=Open%20VSX&color=4c8bf5)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/souhhcong/antigravity-context-monitor?color=22c55e)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-zero-22c55e)](#)
[![LLM Overhead](https://img.shields.io/badge/LLM_overhead-0_tokens-4c8bf5)](docs/MANUAL.md#how-it-works)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa)](LICENSE)

<br />

<img src="assets/preview.png" alt="Context Intelligence Overview tab" width="270" />
<img src="assets/preview-history.png" alt="Context Intelligence History tab" width="270" />
<img src="assets/preview-cache.png" alt="Context Intelligence Cache tab" width="270" />

</div>

---

## Highlights

- **Context & Hogs** — 10-category token breakdown, per-model turn history, and top 8 context hogs.
- **Cache Forensics** — Hit rate, learned TTL, empirical survival curve, and per-miss bust causes.
- **Compaction Economics** — Learned `Auto` compaction target, `Compact alert` thresholds, and post-compaction ROI.
- **Cost, Quota & Subagents** — Session cost, cache/Orchestrator savings, and isolated subagent rollups.
- **Opt-in Agent Guardrails** — 6 off-by-default hooks & self-inspection CLI under **Settings → Beta**.

## Install

**Antigravity plugin:**

```bash
agy plugin install https://github.com/souhhcong/antigravity-context-intelligence
```

Open **Plugins → Context** via **Toggle Side Panels** or **Toggle Overview Panel** in Antigravity (see [Updating](docs/MANUAL.md#updating) for auto-updates).

**Antigravity CLI (`/statusline` + Interactive TUI):** pair the 1–2 line `/statusline` radar inside `agy` with the 4-tab companion TUI in a split pane or tmux popup ([CLI guide](docs/MANUAL.md#cli-statusline--tui)):

```bash
# Inside agy: register the compact statusline
/statusline node ~/.gemini/config/plugins/context-intelligence/cli/statusline.mjs

# Inside agy: launch the 4-tab TUI directly (0 LLM turns, auto-opens in tmux/Zellij/WezTerm/Kitty/iTerm2/Ghostty/Terminal)
/context-intelligence:tui

# Or launch manually in any split pane
node ~/.gemini/config/plugins/context-intelligence/cli/tui.mjs
```

**Antigravity IDE / VS Code:** install **Antigravity Context Intelligence: Token, Quota & Cost Monitor** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor) or [Open VSX](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor) ([extension docs](vscode-extension/README.md)):

```bash
antigravity-ide --install-extension souhhcong.antigravity-context-monitor
```

## Manual

Deep-dive reference in [`docs/MANUAL.md`](docs/MANUAL.md):

- [Telemetry, Tabs & Ceilings](docs/MANUAL.md#telemetry--tabs)
- [Cache Forensics & Compaction](docs/MANUAL.md#cache--compaction)
- [Cost, Pricing & Subagents](docs/MANUAL.md#cost--subagents)
- [Beta Guardrails & Self-Inspection](docs/MANUAL.md#beta-features-opt-in)
- [How It Works & Updating](docs/MANUAL.md#how-it-works)
- [FAQ & Development](docs/MANUAL.md#faq)

## License

[MIT](LICENSE) © 2026 souhhcong
