---
name: context-intelligence
description: >-
  Inspects the active Antigravity session's live context window, prompt cache
  health, optimal compaction timing, top context hogs, stale/duplicate file
  reads, cost/quota, and subagent footprint using a local zero-network CLI.
  Use when the user asks about context usage, cache hits, compaction timing,
  token waste, cost, or subagent footprint, or before large multi-file
  explorations in long sessions to check headroom and avoid redundant reads.
---

# Context Intelligence

Inspect live session telemetry locally using [inspect.mjs](./scripts/inspect.mjs) (zero network calls, zero extra LLM requests).

## Quick Inspection

Run from the skill directory (or resolve the path to `./scripts/inspect.mjs` relative to this `SKILL.md`) with your current `Conversation ID` and `App Data Directory` from `<user_information>`:

```bash
node ./scripts/inspect.mjs --conversation "<conversation-id>" --app-data-dir "<app-data-dir>"
```

- Passing `--conversation` and `--app-data-dir` works inside Antigravity's standard terminal sandbox without directory listings.
- Outside a sandbox, omitting `--conversation` inspects the most recent session that has a model turn. The report names the session it read; pass your own ID to be sure it is yours.
- To drill into one area without spending extra tokens, add `--section hogs|waste|cache|compaction|subagents|cost|all` or `--json`.
- If the CLI replies that self-inspection is turned off, do not retry: tell the user they can enable it under **Settings → Beta** in the **Context** side pane or in the CLI TUI (`/context-intelligence:tui`, tab `4` → Settings).

## Acting on the Telemetry

- **Compaction (`compact_ready` or `good_window`):** Finish the current small step, persist important state in a concise note or artifact if needed, avoid starting broad new explorations, and recommend `/compact` to the user.
- **Reclaimable waste (`stale` or `duplicate` file reads):** Do not re-read files already live in context. Use targeted `StartLine`/`EndLine` ranges or grep searches instead of full-file reads.
- **High context (`>= 150K`) or rapid growth before broad work:** Delegate read-only codebase research to a fresh `research` subagent rather than filling the main context window.
- **Subagent flags (`heavy-start` `>= 150K` or `long-run` `>= 72` turns):** Prefer fresh subagent workspaces (`inherit` only when actually needed) instead of cloning bloated contexts.
- **Cache state (`cold` vs `warm`):** A `cold` cache means compacting or pausing incurs no extra cache-miss penalty; a `warm` cache benefits from staying focused and avoiding unnecessary prefix churn.
