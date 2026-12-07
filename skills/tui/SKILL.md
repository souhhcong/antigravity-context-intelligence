---
name: tui
description: >-
  Opens the Context Intelligence interactive 4-tab TUI for the current
  Antigravity CLI session.
---

# Context Intelligence TUI

Normally intercepted directly by the plugin's `PreInvocation` hook (0 LLM turns). If hooks are disabled, launch the TUI from this skill's directory (or resolve `../../cli/launch-tui.mjs` relative to this `SKILL.md`) with your current `Conversation ID` and `App Data Directory` from `<user_information>`:

```bash
node ../../cli/launch-tui.mjs --conversation "<conversation-id>" --app-data-dir "<app-data-dir>"
```
