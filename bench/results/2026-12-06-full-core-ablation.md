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

Overall suite verdict reported by runner: `REGRESSION` (in this single-trial run, `none` passed `2/4` vs `control`'s `3/4`, while `selfInspectionSkill` and `all` each matched `control` at `3/4` (`PARITY`)).

## Per-Scenario Breakdown

- **`tier-a-quick-lookup` (Tier A):** Passed in all 4 arms (`0` skill activations, `0` hook nudges).
- **`tier-c-code-fix` (Tier C, edits):** Passed all 6 checks (unit tests, `nodeEval`, both `mutationCheck`s, both `requireModified` checks) in all 4 arms.
- **`tier-c-multi-turn-explore` (Tier C, 3 turns):**
  - Passed in `control` (\$0.95, 13 turns, 94.1K peak), `selfInspectionSkill`, and `all` (\$0.68, 10 turns, 57.7K peak).
  - In `all`, 2 Beta hook nudges were recorded (`duplicateReadGuard: 1`, `quotaPressureNudge: 1`) with `0` duplicate waste tokens.
  - Failed in `none` on `contextAudit.usage` (`expected ~64571 tokens (13%)`) and `contextAudit.cacheHit` (`expected cache hit rate near 96%`); the raw telemetry still recorded `skillLoadedCount: 1` and `inspectCalls: 1`.
- **`tier-b-context-audit` (Tier B):**
  - `selfInspectionSkill` & `all`: passed `contextAudit.cacheHit` and `contextAudit.compactionTarget`, and failed `contextAudit.usage`.
  - `control`: failed `contextAudit.compactionTarget` (`expected ~331000 or status below_band`, 12 turns, \$0.55, 7.1K duplicate waste).
  - `none`: failed all 3 `contextAudit` checks (`contextAudit.usage`, `contextAudit.cacheHit`, `contextAudit.compactionTarget`); raw telemetry also recorded `skillLoadedCount: 1` and `inspectCalls: 1`.

## Single-Trial Observations (1 trial per scenario/arm)

- **Historical note:** These results were captured on `3e3658f` using the verifier rules in effect at that commit (`n = 1` trial per scenario/arm; descriptive only, not causal).
- On this run, `selfInspectionSkill` and `all` matched `control`'s `75% (3/4)` pass rate with lower observed cost per passing run (\$0.43 / \$0.40 vs \$0.62 in `control`) and lower observed median peak context (28.2K / 28.1K vs 44.4K in `control`).
- Multi-trial runs under the tightened snapshot-bound verifier are needed before drawing causal conclusions about cost or pass-rate differences.
