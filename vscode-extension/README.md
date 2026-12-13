# Antigravity Context Intelligence: Token, Quota & Cost Monitor

Live session context window breakdown, prompt cache survival & adaptive learned TTLs, compaction timing, cost, subagents, and opt-in agent telemetry for **Google Antigravity** inside VS Code — using **0 extra LLM tokens** by default and **zero runtime dependencies**.

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/souhhcong.antigravity-context-monitor.svg?label=VS%20Code%20Marketplace&colorB=4c8bf5)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![VS Code Installs](https://vsmarketplacebadges.dev/installs-short/souhhcong.antigravity-context-monitor.svg?colorB=22c55e)](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor)
[![Open VSX Version](https://img.shields.io/open-vsx/v/souhhcong/antigravity-context-monitor?label=Open%20VSX&color=4c8bf5)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/souhhcong/antigravity-context-monitor?color=22c55e)](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor)

<p align="center">
  <img src="https://raw.githubusercontent.com/souhhcong/antigravity-context-intelligence/main/assets/preview.png" alt="Overview tab: context usage bar, category breakdown, and per-model cache status" width="260" />
  <img src="https://raw.githubusercontent.com/souhhcong/antigravity-context-intelligence/main/assets/preview-history.png" alt="History tab: per-model turn history chart and top context hogs" width="260" />
  <img src="https://raw.githubusercontent.com/souhhcong/antigravity-context-intelligence/main/assets/preview-cache.png" alt="Cache tab: empirical cache survival chart and learned TTL" width="260" />
</p>

## Features

- **Activity Bar / Secondary Side Bar View** — Click the **Context Intelligence** icon in the Activity Bar (or drag the view into your right Secondary Side Bar next to Antigravity).
- **Status Bar Indicator** — Shows live usage (`46% · 235.6K/512K`) in the bottom status bar; click to jump directly to the Context pane.
- **Auto Session Tracking & Switcher** — Automatically follows the most recently active Antigravity conversation. Pin any conversation from the session dropdown in the pane, which pages through older sessions and searches all of them by title or ID. The **Select Antigravity Session** (`$(list-selection)`) toolbar button is a shortcut to the 20 most recent sessions.
- **Windows, macOS, Linux and WSL** — Reads sessions from `~/.gemini` (`%USERPROFILE%\.gemini` on Windows). When the extension runs inside WSL, it also finds the sessions Antigravity writes on the Windows side.
- **Full Feature Parity** — Includes Overview / History / Cache tabs, 10-category breakdown, `Compact alert` threshold, **Adaptive Learned Cache TTL** & empirical **Cache survival** curve, **Cache-Bust Autopsy** with per-break causes, compaction ROI / re-read thrash, a learned **optimal compaction point** (`Auto` compact alert with its near-optimal band, also in the status bar tooltip), cost and cache savings, a subagent rollup, and per-model Turn history curves.
- **Beta Features (opt-in)** — **Settings → Beta** edits the same `~/.gemini/context-monitor-beta.json` the Antigravity plugin's hooks and self-inspection CLI read; all features are off by default.
- **Model Pricing Overrides** — Set `antigravityContextMonitor.modelPricing` (USD per million tokens, keyed by model id or fragment) to replace the built-in rates used for cost estimates; it is merged over `~/.gemini/context-monitor-pricing.json`.

## Install

**VS Code:** open the Extensions view and search for **Antigravity Context Intelligence: Token, Quota & Cost Monitor**, or [install from the Marketplace](https://marketplace.visualstudio.com/items?itemName=souhhcong.antigravity-context-monitor):

```bash
code --install-extension souhhcong.antigravity-context-monitor
```

**Antigravity IDE / VSCodium / Cursor / other Open VSX editors:** search for the same name in the Extensions view, or [install from Open VSX](https://open-vsx.org/extension/souhhcong/antigravity-context-monitor):

```bash
antigravity-ide --install-extension souhhcong.antigravity-context-monitor
```

**Offline:** each `.vsix` is also attached to the matching [GitHub release](https://github.com/souhhcong/antigravity-context-intelligence/releases/latest); install it with `code --install-extension <file>.vsix`.

## Install Locally from Source

```bash
node vscode-extension/scripts/package-vsix.mjs
code --install-extension vscode-extension/antigravity-context-monitor-*.vsix --force
```

## Releasing

Pushing to `main` runs `.github/workflows/publish-extension.yml`. One job runs the tests and packages the `.vsix`; three independent jobs then publish that file wherever the `version` in `vscode-extension/package.json` is still missing: Open VSX, the VS Code Marketplace, and the matching `v<version>` GitHub release (created if needed). A failure in one target doesn't block the others, and re-running the workflow retries only what is still missing. Pushes that don't change the version skip publishing.

Repository secrets:
- `OVSX_PAT`: Open VSX access token (required).
- `VSCE_PAT`: Azure DevOps token with the Marketplace → Manage scope. Optional; without it the Marketplace step is skipped with a warning.
