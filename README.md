<div align="center">

<img src="assets/logo.svg" alt="Antigravity Context Intelligence logo" width="76" height="76" />

# Antigravity Context Intelligence

**Live context window telemetry, cache forensics, compaction economics, and opt-in agent guardrails for Google Antigravity — in your side pane, using 0 extra LLM tokens.**

[![Tests](https://github.com/souhhcong/antigravity-context-intelligence/actions/workflows/test.yml/badge.svg)](https://github.com/souhhcong/antigravity-context-intelligence/actions/workflows/test.yml)
[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/souhhcong.antigravity-context-monitor.svg?label=VS%20Code%20Marketplace&colorB=4c8bf5)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![VS Code Installs](https://vsmarketplacebadges.dev/installs-short/souhhcong.antigravity-context-monitor.svg?colorB=22c55e)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![Open VSX Version](https://img.shields.io/open-vsx/v/souhhcong/antigravity-context-monitor?label=Open%20VSX&color=4c8bf5)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/souhhcong/antigravity-context-monitor?color=22c55e)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-22c55e)](#)
[![LLM Overhead](https://img.shields.io/badge/LLM_overhead-0_tokens-4c8bf5)](#how-it-works)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa)](LICENSE)

<br />

<img src="assets/preview.png" alt="Context Intelligence Overview tab" width="270" />
<img src="assets/preview-history.png" alt="Context Intelligence History tab" width="270" />
<img src="assets/preview-cache.png" alt="Context Intelligence Cache tab" width="270" />

</div>

---

## Features

- **Tabs** — **Overview** (active context and cache), **History** (**Turn history** and **Top context hogs**), **Cache** (an empirical **Cache survival** chart with self-eviction and effort-switch detection) and **Settings** (**Updates**, and **Beta** opt-in agent features).
- **Category breakdown** — Sorted largest-first across **Assistant**, **Thinking**, **Files**, **Terminal**, **Skills**, **Web**, **MCP tools**, **System prompt**, **Summary** (after `/compact`), **User messages**, and **Free space** with linked hover highlighting.
- **`Compact alert`** — A token (`128K`–`512K`) or percentage (`75%`–`85%`) threshold that marks the usage bar and Turn history and shows `Compact ready` when reached.
- **`Auto` compaction point** — Learns your post-compaction base, growth per turn and recovery cost from your own transcripts, then picks the cheapest point to compact using the cycle-cost model from LangWatch's *Context Tax* study (price-weighted when model prices are known). It shows a near-optimal band, is capped at 85% of the window, and says `Cheap to compact` when the cache is cold or much of the context is reclaimable. Hover the button for the numbers behind it.
- **Turn history** — Per-model sparkline with a clickable legend for Orchestrator sessions.
- **Top context hogs** — Up to 8 largest file reads, shell outputs, web searches, edits and plans; hover one to find its turn.
- **Cache telemetry** — Hit rate, cached prefix, a learned per-model cache TTL (or a manual `5m`–`1h` override), and saved vs. wasted re-prefill tokens per cache bust.
- **Why did my cache break?** — Misses name their likely cause on hover: a loaded `SKILL.md`, a tool-set change, a harness message, a rewind, a model switch, compaction, or TTL expiry judged against the model's effective TTL.
- **Compaction ROI** — Hover a compaction to see `412K → 18K (−96%) · 3 files re-read (+19K)`, counting files re-read in the 10 turns after compacting. Many re-reads mean you compacted too early.
- **Cost & savings** — Estimated session cost, cache savings, and Orchestrator delegation savings. Override rates (USD per million tokens) in `~/.gemini/context-monitor-pricing.json` or the file named by `AGY_CTX_PRICING_FILE`.
- **Subagents** — A rollup of `invoke_subagent` children (tokens, cache %, cost) kept apart from the parent's context bar. Rollups past 24 children say which totals are partial; children that start on an inherited context of 150K+ or run 72+ turns are flagged.
- **Context ceiling** — Click the window limit to choose **Auto** (where Antigravity compacts on its own, honoring `AGY_CLI_AUTO_COMPACT_OVERRIDE`) or fixed ceilings (`128K`, `200K`, `256K`, `400K`, `512K`, `1M`, `2M`).
- **Native theme** — Follows Antigravity's light/dark tokens and typography.

## Install

```bash
agy plugin install https://github.com/souhhcong/antigravity-context-intelligence
```

Then open the **+** menu in Antigravity's right-hand pane and select **Context**.

### Updating

**Check for updates** under **Settings** is on by default: the pane asks GitHub for the latest release every 6 hours and, when one is newer, shows a banner with an **Update** button. Uncheck it to stop the check. **Update** re-runs `agy plugin install` for that release, which replaces the installed copy, and reloads the pane once the new version is running. To update by hand, run the install command again. A plugin installed as a symlink to a local checkout is never replaced: update it with `git pull`.

**On v1.3.1 or earlier?** Those versions have no update check, so update once by hand by running the install command above again. It replaces your installed copy; from then on, the pane offers each new release.

### Antigravity IDE / VS Code

The IDE doesn't host aux-pane sidecars, so a companion extension in [`vscode-extension/`](vscode-extension/README.md) reuses the same parser and UI, with a Status Bar indicator and session switcher. Install **Antigravity Context Intelligence** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor) or [Open VSX](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor):

```bash
antigravity-ide --install-extension souhhcong.antigravity-context-monitor
```

The IDE updates the extension from the Marketplace or Open VSX on its own, so the extension's pane has no update check. Each `.vsix` is also attached to the [latest release](https://github.com/souhhcong/antigravity-context-intelligence/releases/latest), or build one with `node vscode-extension/scripts/package-vsix.mjs`; a `.vsix` installed from a file doesn't update itself.

## How It Works

A read-only local Node sidecar (`sidecars/context_monitor/main.mjs`) with zero npm dependencies finds the active conversation's transcript, parses its per-step token counts, and attributes context growth across categories. It makes **zero** LLM calls and **zero** network requests, except the GitHub release check that **Check for updates** makes (on by default; uncheck it under **Settings** to turn it off).

## Agent Self-Inspection Skill

The plugin bundles a `context-intelligence` skill ([`skills/context-intelligence/SKILL.md`](skills/context-intelligence/SKILL.md)) that lets the agent inspect its own context, cache, compaction status and top hogs via a local CLI. It stays out of the prompt until needed and is a [Beta feature](#beta-features-opt-in).

`bench/run-bench.mjs` compares transcripts or runs budgeted A/B scenarios with and without the plugin; run `node bench/run-bench.mjs --help` for details.

## Beta Features (opt-in)

Open **Settings → Beta** to feed the same telemetry back to the agent. All six are **off by default**: until one is checked, the lifecycle hooks (`hooks.json`) answer `{}` and inject **0 tokens**.

| Feature | Flag | Hook | What the agent gets |
| :--- | :--- | :--- | :--- |
| Compaction nudge | `compactionNudge` | `PreInvocation` | When context is `Cheap to compact` or `Compact ready`, a note to wrap up the current step and suggest `/compact`. |
| Duplicate read guard | `duplicateReadGuard` | `PreToolUse` (`read_file\|view_file`) | A re-read of an unchanged range still in context is blocked once; a retry goes through. |
| Runaway output alert | `runawayOutputAlert` | `PreInvocation` | When one tool step adds 25K+ tokens, a nudge toward filtered or paged output. |
| Heavy-context subagent nudge | `heavyContextSubagentNudge` | `PreInvocation` | At 150K+ context growing 5K+ per turn, a suggestion to delegate read-only work to a subagent. |
| Quota pressure nudge | `quotaPressureNudge` | `PreInvocation` | When the model group has 20% or less of its 5h or weekly quota left, a note to keep steps lean. |
| Self-inspection CLI | `selfInspectionSkill` | — | Unlocks the `context-intelligence` skill's CLI. |

Each nudge fires at most once per compaction cycle and starts with `[Context Intelligence]`. Settings live in `~/.gemini/context-monitor-beta.json` (override with `AGY_CTX_BETA_CONFIG`).

## FAQ

**Why do models in Orchestrator mode have separate caches?** They share the conversation text, but the prompt (KV) cache is model-specific, so each model keeps its own cached prefix and TTL.

**Why do context tokens drop when switching to the execution model?** It can't consume the planner's thinking blocks and strips them; the gap grows with thinking and resets after `/compact`.

**Does `Compact alert` run `/compact`?** No. It is a reminder only; plugins can't trigger `/compact`.

## Development

```bash
node --test
agy plugin validate --strict .
```

`test/update-e2e.test.mjs` checks **Update** end to end against the real GitHub release and `agy`, in a throwaway `HOME`. It needs network access, so it runs only when asked:

```bash
AGY_E2E=1 node --test test/update-e2e.test.mjs
```

## License

[MIT](LICENSE) © 2026 souhhcong
