# Antigravity Context Monitor for VS Code

Live session context window breakdown, prompt cache hit rates & 5-minute TTLs, and turn history for **Google Antigravity** inside VS Code — using **0 extra LLM tokens** and **zero npm dependencies**.

## Features

- **Activity Bar / Secondary Side Bar View** — Click the **Context Monitor** icon in the Activity Bar (or drag the view into your right Secondary Side Bar next to Antigravity).
- **Status Bar Indicator** — Shows live usage (`24% · 235.6K/1M`) in the bottom status bar; click to jump directly to the monitor.
- **Auto Session Tracking & Switcher** — Automatically follows the most recently active Antigravity conversation, or use the **Select Antigravity Session** (`$(list-selection)`) toolbar button to pin any conversation.
- **Full Feature Parity** — Includes Overview / History tabs, 10-category breakdown, `Compact alert` threshold, per-model Cache TTLs, and separate per-model Turn history curves.

## Install

Download `antigravity-context-monitor-1.2.1.vsix` from the [latest release](https://github.com/souhhcong/antigravity-context-monitor/releases/latest), then:

```bash
code --install-extension antigravity-context-monitor-1.2.1.vsix --force
```

In Antigravity IDE, use **Extensions → … → Install from VSIX…**, or the `antigravity-ide --install-extension` CLI.

## Install Locally from Source

```bash
node vscode-extension/scripts/package-vsix.mjs
code --install-extension vscode-extension/antigravity-context-monitor-1.2.1.vsix --force
```

## Releasing

Pushing to `main` runs `.github/workflows/publish-extension.yml`. When the `version` in `vscode-extension/package.json` is not on Open VSX yet, it publishes there and attaches the `.vsix` to the matching `v<version>` GitHub release, creating that release if needed. Pushes that don't change the version skip publishing. It needs an `OVSX_PAT` repository secret.
