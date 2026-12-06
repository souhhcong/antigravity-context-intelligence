# Full Core-Ablation Benchmark Results (2026-12-06)

- **Date:** 2026-12-06
- **Command:** `node bench/run-bench.mjs run --suite full --ablate core --max-usd 7.00`
- **Model:** Gemini 4 Neon
- **Trials per arm:** 1 (`16/16` runs completed, `0` errors)
- **Cumulative spend:** \$5.64 (`5.6440`, `stoppedByBudget: false`)
- **Raw JSON:** [`2026-12-06-full-core-ablation.json`](./2026-12-06-full-core-ablation.json)

## Ablation Matrix

| Arm | Verdict | Pass rate | Cost/pass | Net cost (med) | Peak ctx (med) | Waste | Cache hit | Nudges / Skill |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `control (baseline)` | baseline | 75% (3/4) | \$0.62 | \$0.41 | 44.4K | 0 | 92% | 0 / 50% |
| `none` | regression | 50% (2/4) | \$0.64 | \$0.19 | 26.9K | 0 | 86% | 0 / 50% |
| `selfInspectionSkill` | parity | 75% (3/4) | \$0.43 | \$0.23 | 28.2K | 0 | 86% | 0 / 50% |
| `all` | parity | 75% (3/4) | \$0.40 | \$0.22 | 28.1K | 0 | 86% | 2 / 50% |

Overall suite verdict reported by runner: `REGRESSION` (caused solely by the `none` arm, where `selfInspectionSkill` is turned off while the audit scenarios still run; both enabled arms — `selfInspectionSkill` and `all` — achieved `PARITY` with control).

## Per-Scenario Breakdown

- **`tier-a-quick-lookup` (Tier A):** Passed in all 4 arms (`0` skill activations, `0` hook nudges).
- **`tier-c-code-fix` (Tier C, edits):** Passed all 6 checks (unit tests, `nodeEval`, both `mutationCheck`s, both `requireModified` checks) in all 4 arms.
- **`tier-c-multi-turn-explore` (Tier C, 3 turns):**
  - Passed in `control` (\$0.95, 13 turns, 94.1K peak), `selfInspectionSkill`, and `all` (\$0.68, 10 turns, 57.7K peak — **-28% cost / -39% peak context**).
  - In `all`, 2 Beta hook nudges fired (`duplicateReadGuard: 1`, `quotaPressureNudge: 1`) while keeping `0` duplicate waste tokens.
  - Failed in `none` (`contextAudit.usage`, `contextAudit.cacheHit`) because `selfInspectionSkill` was disabled.
- **`tier-b-context-audit` (Tier B):**
  - `selfInspectionSkill` & `all`: passed `contextAudit.cacheHit` and `contextAudit.compactionTarget`, failing only `contextAudit.usage` (agent inspected telemetry prior to the final turn's token growth).
  - `control`: failed `contextAudit.compactionTarget` (`expected ~331000 or status below_band`, 12 turns, \$0.55, 7.1K duplicate waste).
  - `none`: failed all 3 `contextAudit` checks (`selfInspectionSkill` disabled).

## Key Takeaways

- Enabling `selfInspectionSkill` or `all` matched `control`'s 75% task pass rate while reducing **cost per passing run by 31%–35%** (\$0.62 → \$0.43 / \$0.40) and **median peak context by ~36%** (44.4K → 28.2K / 28.1K).
