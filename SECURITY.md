# Security Policy

## Supported versions

Security fixes go into the latest release only. Update the Antigravity plugin, `agy` CLI integration and VS Code / Open VSX extension to the newest version before reporting.

| Version | Supported |
| --- | --- |
| 1.5.x (latest) | Yes |
| < 1.5 | No |

## Reporting a vulnerability

Report vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/souhhcong/antigravity-context-intelligence/security/advisories/new). Do not open a public issue.

Please include:

- the affected surface (Antigravity plugin, sidecar, CLI statusline/TUI, hooks, or VS Code extension) and version;
- steps to reproduce, or a proof of concept;
- the impact you expect (for example, data read outside the session directory or command execution).

You will get a reply in the advisory thread. Once a fix ships, the advisory is published with credit unless you prefer otherwise.

## Scope

Default telemetry reads local Antigravity session data and makes no extra LLM calls. The opt-in agent guardrail hooks under **Settings → Beta** run locally inside Antigravity. Reports about reading data beyond what a feature needs, about hooks executing unintended commands, or about the webview bridge are in scope.
