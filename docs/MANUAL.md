# Antigravity Context Intelligence — Manual

Back to [README](../README.md).

- [Telemetry & Tabs](#telemetry--tabs)
- [Cache & Compaction](#cache--compaction)
- [Cost & Subagents](#cost--subagents)
- [Beta Features (opt-in)](#beta-features-opt-in)
- [How It Works](#how-it-works)
  - [Updating](#updating)
- [CLI Statusline & TUI](#cli-statusline--tui)
- [FAQ](#faq)
- [Development](#development)

---

## Telemetry & Tabs

- **Tabs** — **Overview** (active context and cache), **History** (**Turn history**, **Top context hogs** and **All-session cost**: the estimated cost of all sessions in the app (Antigravity CLI sessions are not included; in VS Code, all Antigravity sessions on the computer) for each of the last 14 days, read from local transcripts when you open it), **Cache** (an empirical **Cache survival** chart with self-eviction and effort-switch detection) and **Settings** (**Updates**, **Past sessions**, and **Beta** opt-in agent features).
- **Session picker** — The dropdown under the title lists the 20 most recent sessions, newest first, with title, last activity and a subagent tag. **Show older sessions** lists the next 20, and the search box finds any session by title or ID. Pick one to track an older or parallel conversation without switching to it, and pick **Follow current session** to go back. The pane starts on the current session each time it opens. In VS Code the choice is the same pin the status bar uses.
- **Category breakdown** — Sorted largest-first across **Assistant**, **Thinking**, **Files**, **Terminal**, **Skills**, **Web**, **MCP tools**, **System prompt**, **Summary** (after `/compact`), **User messages**, and **Free space** with linked hover highlighting.
- **Turn history** — Per-model sparkline with a clickable legend for Orchestrator sessions.
- **Top context hogs** — Up to 8 largest file reads, shell outputs, web searches, edits and plans; hover one to find its turn.
- **All-session cost** — Pick a day to list the five sessions that cost the most on it (without a pick, over all 14 days), and click one to open it. A subagent's cost counts under the session that started it.
- **Recurring failures** — Turn on **Find recurring failures** under **Settings** to list tool calls that failed the same way at least 3 times across 2 or more sessions in the last 30 days, with how often and when each last happened. It looks for git blocked by the sandbox, broken quotes in inline Python, commands that aren't installed, edits that didn't match the file, and reads of missing files. Click one to copy a suggested rule for `GEMINI.md` or `AGENTS.md`. It reads transcripts on your machine, uses no tokens, and is off by default.
- **Context ceiling** — Click the window limit to choose **Auto** (where Antigravity compacts on its own, honoring `AGY_CLI_AUTO_COMPACT_OVERRIDE`) or fixed ceilings (`128K`, `200K`, `256K`, `400K`, `512K`, `1M`, `2M`).
- **Native theme** — Follows Antigravity's light/dark tokens and typography.

## Cache & Compaction

- **Cache telemetry** — Hit rate, cached prefix, a learned per-model cache TTL (or a manual `5m`–`1h` override), and saved vs. wasted re-prefill tokens per cache bust.
- **Why did my cache break?** — Misses name their likely cause on hover: a loaded `SKILL.md`, a tool-set change, a harness message, a rewind, a model switch, compaction, or TTL expiry judged against the model's effective TTL. Click **Cache drops** in Overview to list the costliest ones, and one of those to open its turn in History.
- **`Compact alert`** — A token (`128K`–`512K`) or percentage (`75%`–`85%`) threshold that marks the usage bar and Turn history and shows `Compact ready` when reached.
- **`Auto` compaction point** — Learns your post-compaction base, growth per turn and recovery cost from your own transcripts, then picks the cheapest point to compact using the cycle-cost model from LangWatch's *Context Tax* study (price-weighted when model prices are known). It shows a near-optimal band, is capped at 85% of the window, and says `Cheap to compact` when the cache is cold or much of the context is reclaimable. Hover the button for the numbers behind it.
- **Compaction ROI** — Hover a compaction to see `412K → 18K (−96%) · 3 files re-read (+19K)`, counting files re-read in the 10 turns after compacting. Many re-reads mean you compacted too early.

## Cost & Subagents

- **Cost & savings** — Estimated session cost, cache savings, and Orchestrator delegation savings. Override rates (USD per million tokens) in `~/.gemini/context-monitor-pricing.json` or the file named by `AGY_CTX_PRICING_FILE`. Name each model by its id, by the name the pane shows, or by a part of either; `cachedInput` is optional (10% of `input`):

  ```json
  {
    "Gemini 4 Hydrogen": { "input": 1.5, "cachedInput": 0.15, "output": 9 },
    "opus": { "input": 5, "output": 25 }
  }
  ```

  If a price can't be used, hovering **Est. cost** says why.
- **Quota** — Overview shows the 5h or weekly window closest to running out: what is left, when it resets, and where your average pace since the window opened leads (`on pace for ~80%`, or `runs out in ~3h` if that comes before the reset). Hover it for both windows. **Est. cost** also gives the session's share of each window, except for a window the session outlasted.
- **Subagents** — A rollup of `invoke_subagent` children (tokens, cache %, cost) kept apart from the parent's context bar. Rollups past 24 children say which totals are partial; children that start on an inherited context of 150K+ or run 72+ turns are flagged.

## Beta Features (opt-in)

Open **Settings → Beta** to feed the same telemetry back to the agent. All six are **off by default**: until one is checked, the lifecycle hooks (`hooks.json`) answer `{}` and inject **0 tokens**.

| Feature | Flag | Hook | What the agent gets |
| :--- | :--- | :--- | :--- |
| Compaction nudge | `compactionNudge` | `PreInvocation` | When context is `Cheap to compact` or `Compact ready`, a note to wrap up the current step and suggest `/compact`. |
| Duplicate read guard | `duplicateReadGuard` | `PreToolUse` (`read_file\|view_file`) | A re-read of a range still in context is blocked once while a fresh read would add nothing: the file has the same number of lines and shows exactly the lines that copy shows. An edit to those lines, or one that changes the line count, lets the read through; an edit only to other lines, keeping the count, does not. A retry always goes through. |
| Runaway output alert | `runawayOutputAlert` | `PreInvocation` | When one tool step adds 25K+ tokens, a nudge toward filtered or paged output. |
| Heavy-context subagent nudge | `heavyContextSubagentNudge` | `PreInvocation` | At 150K+ context growing 5K+ per turn, a suggestion to delegate read-only work to a subagent. |
| Quota pressure nudge | `quotaPressureNudge` | `PreInvocation` | When the quota group of the model in use (the one about to run, else the latest in the transcript) has 20% or less of its 5h or weekly quota left, a note to keep steps lean. Other groups' balances are ignored. |
| Self-inspection CLI | `selfInspectionSkill` | — | Unlocks the `context-intelligence` skill's CLI. |

Each nudge fires at most once per compaction cycle and starts with `[Context Intelligence]`. Settings live in `~/.gemini/context-monitor-beta.json` (override with `AGY_CTX_BETA_CONFIG`).

### Agent Self-Inspection Skill & Benchmarks

The plugin bundles a `context-intelligence` skill ([`skills/context-intelligence/SKILL.md`](../skills/context-intelligence/SKILL.md)) that lets the agent inspect its own context, cache, compaction status and top hogs via a local CLI. It stays out of the prompt until needed and is unlocked by `selfInspectionSkill` above.

#### Choosing a benchmark

Preview the execution order and flags without model quota with `node bench/run-bench.mjs run --suite full --ablate core --trials 4 --seed 42 --dry-run`. This schedules 400 runs. Removing `--dry-run` uses model quota. The default $1 budget is checked before each run, so the last run can exceed it.

| Suite | Tasks | What it measures |
| --- | ---: | --- |
| `smoke` | 3 | Quick lookup, session audit and a code change |
| `projects` | 20 | Standalone repairs, dependency tracing, test writing and long log analysis |
| `full` | 25 | Smoke and projects plus multi-turn exploration and a retry bug |
| `stress` | 5 | One scenario per hook |
| `real-app` | 2 | Work whose unit tests pass while the running app is still wrong |

The suites overlap. There are 32 distinct tasks. The [project fixtures](../bench/projects.mjs) are synthetic. They start in empty directories with only task inputs and, in treatment, the staged plugin. The context audit and retry task also start this way. Repository tasks use a disposable export of Git HEAD via `git archive` and `tar`, or a copy for plain directories. The runner removes the benchmark directory and local scenario file from the task copy. Repository tasks can still expose plugin source in control. The agent uses the host CLI profile. These checks reduce accidental leakage and do not guarantee isolation from all host state.

The [`real-app` tasks](../bench/real-app.mjs) come from failures seen in real sessions: an edit that never reached the installed copy the app loads, and a command that opened its window twice. The verifier runs the app, so reporting success on passing unit tests alone fails.

Every suite except stress enables self-inspection by default. Stress enables each scenario's target hook. Override with `--beta` or compare configurations with `--ablate hooks`. Check target hook delivery separately from task success. Zero observed nudges means the transcript provides no evidence the hook reached the agent.

#### Interpreting comparisons

- Pin the model with `--model` and save individual checks with `--out results.json`. Results record the requested settings, seed, scenario hash, workspace revision when available, and arm positions. The plugin comes from the current checkout and can differ from the workspace revision. Preserve local changes for replay.
- The seed shuffles tasks and counterbalances arm order. With N arms, use multiples of N trials for even N or 2N for odd N to balance immediate predecessors within each task.
- The observed verdict compares raw pass rates. `--fail-on-regression` uses that conservative check even on small samples. Missing runs, runner errors or different models within a pair invalidate the comparison. Errored runs count toward measured spending but stay out of pass rates.
- Read `evidence.status` for the statistical conclusion. Each task gets one vote based on its average paired pass-rate difference across trials. The two-sided exact sign test omits ties and adjusts for the number of treatment arms using Bonferroni correction. The runner resamples whole tasks 4,000 times for approximate 95% percentile intervals on mean treatment minus control differences in pass rate, dollars and peak tokens. Intervals are marginal and can be unstable on small or related task sets.
- Improvement requires adjusted p at most 0.05 and a pass-rate interval strictly above zero. Regression requires the same significance threshold and an interval wholly below the negative loss margin (default five percentage points, set with `--margin 0.05`). The task majority must agree with the direction. Other complete verified outcomes are inconclusive, including all ties. The margin is a practical threshold, not proof of equivalence.

Run `node bench/run-bench.mjs --help` for transcript scoring and other options.

## How It Works

A read-only local Node sidecar (`sidecars/context_monitor/main.mjs`) with zero runtime npm dependencies finds the active conversation's transcript, parses its per-step token counts, and attributes context growth across categories. It makes **zero** LLM calls and **zero** network requests, except the GitHub release check that **Check for updates** makes (on by default; uncheck it under **Settings** to turn it off).

### Updating

**Check for updates** under **Settings** is on by default: the pane asks GitHub for the latest release every 6 hours and, when one is newer, shows a banner with an **Update** button. Uncheck it to stop the check. **Update** re-runs `agy plugin install` for that release, which replaces the installed copy (except across the plugin id rename, below), and reloads the pane once the new version is running. To update by hand, run `agy plugin install https://github.com/souhhcong/antigravity-context-intelligence` again. A plugin installed as a symlink to a local checkout is never replaced: update it with `git pull`.

**On v1.3.1 or earlier?** Those versions have no update check, so update once by hand by running the install command above again (`agy plugin install https://github.com/souhhcong/antigravity-context-intelligence`). From then on, the pane offers each new release. Those versions installed as `context-monitor`, so the install lands beside your old copy and moves you over as described next.

**Installed as `context-monitor` (before the rename)?** agy names a plugin's folder and command prefix after its id in `plugin.json`, which changed from `context-monitor` to `context-intelligence`, so updating installs `plugins/context-intelligence` beside the old copy. Because of that, the old pane's **Update** ends with `agy finished, but the installed version is still v<old version>. Try again.`: the new copy is installed anyway, so don't retry. The first time the new copy runs (the app starts it on its own; in agy CLI, your next prompt), it disables the old one, copies its `plugin_data`, points `plugins/context-monitor/` paths in `~/.gemini/antigravity-cli/settings.json` (your `/statusline` command) at the new folder (keeping a `settings.json.context-monitor.bak`), then runs `agy plugin uninstall context-monitor` and puts a small view-only plugin in its place (`agy plugin install` of the bundled `legacy-view/`, then `agy plugin enable context-monitor`). That plugin, listed as **Context Intelligence (old tabs)**, keeps the `context-monitor` id registered so Context tabs your sessions saved before the rename open the current pane instead of "UI view does not exist". It has no hooks or skills, never checks for updates and adds nothing to the Plugins menu; new tabs use `context-intelligence` as before. Installs a previous version already moved get it too, and if you uninstall it, it stays uninstalled. It leaves a symlinked checkout or another plugin that uses the id alone, keeps the old copy disabled while anything in `settings.json` still points into it, and records each attempt in `~/.gemini/context-intelligence-migration.json`. Set `AGY_CTX_NO_MIGRATE=1` to turn it off. Paths elsewhere (shell aliases, tmux bindings) need updating by hand, and `/context-intelligence:tui` replaces `/context-monitor:tui` (`/tui` works in both). While the old copy is kept for `settings.json`, its saved Context tabs show "UI view does not exist": close them and reopen **Plugins → Context**.

The Antigravity IDE / VS Code companion extension ([`vscode-extension/`](../vscode-extension/README.md)) updates from the VS Code Marketplace or Open VSX on its own, so its pane has no update check. Each `.vsix` is also attached to the [latest release](https://github.com/souhhcong/antigravity-context-intelligence/releases/latest), or build one with `node vscode-extension/scripts/package-vsix.mjs`; a `.vsix` installed from a file doesn't update itself.

## CLI Statusline & TUI

For **Antigravity CLI (`agy`)**, the plugin bundles a zero-runtime-dependency, zero-network **1–2 line `/statusline` radar** (`cli/statusline.mjs`) and a **4-tab interactive companion TUI** (`cli/tui.mjs`):

```bash
# Inside agy: register the adaptive 1–2 line statusline
/statusline node ~/.gemini/config/plugins/context-intelligence/cli/statusline.mjs

# Inside agy: open the 4-tab TUI directly with 0 LLM turns (accepts optional --split or --tab <name>)
/context-intelligence:tui

# Or launch manually in a split pane / floating tmux popup (press q to dismiss)
node ~/.gemini/config/plugins/context-intelligence/cli/tui.mjs
tmux display-popup -E -w 85% -h 85% "node ~/.gemini/config/plugins/context-intelligence/cli/tui.mjs"
```

- **Adaptive `/statusline`** — Line 1 shows a compact segmented context bar, usage %, compaction status, cache hit % + live TTL warmth, and cost. Line 2 appears automatically (`--lines auto`) only when actionable alerts fire (compact ready / cheap to compact, reclaimable waste, cache busts, quota pressure, or heavy subagents). Use `--lines 1` or `--lines 2` to force row count.
- **Session beacon correlation** — When `agy` runs `cli/statusline.mjs`, it writes a small local beacon (`~/.gemini/context-monitor-cli-beacon.json`, override with `AGY_CTX_CLI_BEACON`) keyed by terminal pane ID (when available) and working directory so `cli/tui.mjs` follows the active `agy` session (or pin any session with `s` or `--conversation`).
- **4-Tab Interactive TUI** — Mirrors the sidecar's **Overview** (`1`), **History** (`2`, turn chart + `←`/`→` turn scrubbing + cache-bust autopsy + compaction ROI + top hogs), **Cache** (`3`, 8-bin empirical survival chart + self-eviction & effort-switch callouts), and **Settings** (`4`, display ceiling/compact/TTL presets shared with `/statusline` via `~/.gemini/context-monitor-cli.json` / `AGY_CTX_CLI_CONFIG`, plus the 6 Beta flags in `~/.gemini/context-monitor-beta.json`). Press `s` to switch or pin any session, `c` for **All-session cost** (the last 14 days, `←`/`→` to pick a day, Enter to pin one of its most expensive sessions), `w`/`u` to expand waste/subagents, `m` to cycle models, `?` for keybindings, and `q` to quit.

## FAQ

**Why do models in Orchestrator mode have separate caches?** They share the conversation text, but the prompt (KV) cache is model-specific, so each model keeps its own cached prefix and TTL.

**Why do context tokens drop when switching to the execution model?** It can't consume the planner's thinking blocks and strips them; the gap grows with thinking and resets after `/compact`.

**Does `Compact alert` run `/compact`?** No. It is a reminder only; plugins can't trigger `/compact`.

## Development

```bash
git config core.hooksPath .githooks
node --test
agy plugin validate --strict .
```

The parser lives in `sidecars/context_monitor/parser/`, one module per concern, each starting with a line saying what it covers. `parser.mjs` is its public API: it re-exports the modules and lists them in dependency order, and a module imports only from modules listed before it (`test/repo-invariants.test.mjs` checks this). Code inside the repo imports from the module that defines a name; the VS Code extension loads `parser.mjs` as a whole. The sidecar loads the parser once, so after editing it in a symlinked checkout, stop the sidecar process and Antigravity starts it again.

The Context pane's code lives in `sidecars/context_monitor/ui/`: plain scripts (no modules or build step) that `index.html` loads in order, where a comment lists what each covers. They share one page scope, so each file uses the others' top-level names directly. Code that runs while the page loads may use only names from earlier files, its own file's function declarations, or a `const`, `let` or class of its own file declared above it; functions it calls later may use any file's. `test/ui-scripts.test.mjs` checks that every name is declared once and used, and that nothing run while loading reaches a later file or a declaration below it. The sidecar serves them as `/ui?file=<name>.js`, one route that reads the named file on each request, so a pane reload picks up edits, and a sidecar still running after an update serves whatever `ui/` files the new release has.

Because the files share one scope, an editor's Rename Symbol doesn't follow a top-level name from one `ui/` file to another. Two codemods do it through the syntax tree instead, using the same scope analysis as `test/ui-scripts.test.mjs`:

```bash
npm run codemod -- rename <name> <newName>
npm run codemod -- move <name> <file.js> [--before <other>]
```

`rename` changes a top-level name where it is declared and everywhere it is used, leaving locals and properties of the same name alone, and lists mentions outside `ui/` (tests, the CLI, the VS Code extension) for you to check. `move` moves a top-level declaration, with the comment right above it, to the end of another `ui/` file or before `<other>`. Both re-run the name and load-order checks on the result and write nothing if it would add a problem; add `--dry-run` to see which files would change.

The same codemods work on the repo's ES modules (`.mjs`: the parser, CLI, hooks, scripts and tests), following each name through its imports:

```bash
npm run codemod -- rename <name> <newName> --in <module.mjs>
npm run codemod -- move <name> <to.mjs> --from <module.mjs> [--before <other>]
```

`rename` changes an export in the module that declares it and wherever it is imported, re-exported (`parser.mjs`), read from a namespace or `await import()`, or named in a JSDoc type. A module that imports it under an alias keeps the alias. If `<name>` is a JSDoc `@typedef` in the module instead (such as `Turn` in `parser/types.mjs`), `rename` changes the type: its declaration, its uses in the module's type expressions, every `import('./module.mjs').Name` that takes it, and typedefs that re-export it under the same name, as `parser.mjs` does. A `@template` or an object key with the same name is left alone. `move` takes an exported `function`, `class` or single `const`, with its comment and the imports it needs, to another module, and points every import of it at the new module; the old module imports it back if it still uses it. It refuses if the declaration uses a name its module doesn't export, or if a namespace import reads it. Both check that every import names a real export (and every JSDoc import type a real typedef), that no modules import each other in a loop (in a module with a top-level `await`, an `import()` that runs while it loads counts, whether awaited directly, through a variable, or through a function it calls), and that the parser's modules still import only ones listed above them, and write nothing otherwise. `move` also refuses to put a `const` or class below code in its new module that reads it while the module loads (including from a function called where it is written, or a class constructed then), and names the `--before <other>` that puts it above that read. It points relative `import()` paths in the moved block, in code and JSDoc, from the new module's folder, and refuses an `import()` of a computed path there; it refuses any use of `import.meta`, which names the module, even when the new module is in the same folder. `rename` follows a class into its own body (`new Name()` in its methods). `test/module-graph.test.mjs` runs the first two checks on the repo.

The checks on what runs while a file loads (the `ui/` load order, reads before a declaration, and `import()` cycles through a top-level `await`) are a guard against common mistakes, not a proof. They follow code that runs where it is written, functions called while loading, and classes constructed then, but code can reach a name in ways they don't see: a class defined and constructed inside a function, or an `import()` inside a promise callback. After a `move`, run the tests and `npm run typecheck`, which catch what they miss. The VS Code extension (`extension.cjs`) and copies under `vscode-extension/media/` aren't modules the codemods follow; `rename` lists their mentions for you to check.

Commits and PR titles must match `feat(<scope>): <description>` or `fix(<scope>): <description>` (optional `!` before `:` for breaking changes). Enabling `.githooks/commit-msg` above checks commits locally, and `.github/workflows/commit-lint.yml` enforces the same rule in CI.

`test/update-e2e.test.mjs` checks **Update** end to end against the real GitHub release and `agy`, in a throwaway `HOME`. It needs network access, so it runs only when asked:

```bash
AGY_E2E=1 node --test test/update-e2e.test.mjs
```

`e2e/` drives the Context pane in a real browser: the shipped sidecar and parser serve sample sessions from a scratch directory, offline. Unit tests already run the pane's scripts (`ui/`) in a simulated DOM, so these cover what only a real browser and the real sidecar show: data flowing from transcript to page, the session picker, the limit and TTL menus kept across reloads, per-model cache curves, image export, and Settings. They also check that no view scrolls sideways at side-panel widths, and run axe accessibility checks in both themes. They use the installed Google Chrome:

```bash
npm ci
npm run test:e2e
```

Accessibility violations that predate these checks are listed in `e2e/a11y-baseline.json`. Deliberate exceptions, such as secondary text kept low-contrast so it doesn't clutter the pane, are listed with their reason in `e2e/a11y.spec.mjs`. A new violation fails the run, and so does a listed one that is gone, so the list only shrinks. After fixing one, rebuild the list with `E2E_UPDATE_A11Y_BASELINE=1 npm run test:e2e -- e2e/a11y.spec.mjs`.

### Testing the CLI TUI

The TUI has three suites besides the unit tests in `test/cli-tui.test.mjs`. Run `npm ci` first: the PTY suite needs the dev dependencies `@lydell/node-pty` (a node-pty fork with prebuilt binaries) and `@xterm/headless`, and skips itself without them.

- **Golden frames** (`test/cli-tui-golden.test.mjs`) render every tab and overlay at 40x12, 80x24 and 120x40 from fixed sample sessions, plus one colored frame per tab, and compare them with the text files in `test/golden/tui/`. After an intended layout change, rewrite the files and review their diff:

  ```bash
  UPDATE_GOLDEN=1 node --test test/cli-tui-golden.test.mjs
  ```

- **Real terminal** (`test/cli-tui-pty.test.mjs`) starts `node cli/tui.mjs` in a pseudo-terminal against sample sessions in a temporary `HOME`, and asserts on the screen a headless xterm shows: alternate screen and hidden cursor, tab keys, `q`/Ctrl-C/SIGTERM cleanup, resizing, polling and saving settings. Linux and macOS only.
- **Launcher** (`test/cli-launch-tui.test.mjs`) runs `cli/launch-tui.mjs` with fake `tmux` and `osascript` binaries first on `PATH` and checks the arguments they receive. Opening a real terminal app is still a manual check.

```bash
node --test test/cli-tui-golden.test.mjs test/cli-tui-pty.test.mjs test/cli-launch-tui.test.mjs
node --test --experimental-test-coverage --test-coverage-include='cli/**'
```
