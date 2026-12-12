# FAILURES.md

Development and tuning incidents (historical, excluded from held-out metrics).

| Incident | Evidence | Response / remaining issue |
|---|---|---|
| Installer PATH / setup timeout | initial tuning / install-smoke-v2 | NVM environment restored in each shell; bounded bootstrap; install-smoke-v3 completed |
| Pricing path resolved to `/config/pricing.json` | tuning-weighted-smoke-v4 | Central config resolution; v5 emitted traces |
| Root filesystem listing inflated context; HTTP 413 | tuning-weighted-smoke-v5, turn 2 ~13,022 estimated tokens | Validated repository cwd; v6 turn 2 ~2,991; per-request capacity guard |
| Gemini daily quota exhausted | tuning-weighted-smoke-v6, explicit 20 RPD error | Free-tier constraint; classification and recovery remain incomplete |
| Retry reset across Node restarts | infra-smoke-v1, repeated retry 1/2 and turn 1 | Durable session state; v3 turns 25–27 show increasing retry counts |
| Recursive `grep -R "TaskStore" -n ..` hung outside repository | infra-smoke-v2, ~15.36 GB raw log, disk full, abandoned containers | Bounded shell, log supervisor, disk preflight, scoped cleanup; offline tests and v3 completed |
| Provider 503 followed by 429 exhaustion | infra-smoke-v3, turns 9 and 25–27; reward 0 | Retry persistence verified; exact final quota type not established; fallback to small-capacity Groq impractical at ~51K context |

## Original held-out failures

A: five quota-limited failures. B: five quota-limited failures with zero reported tokens. Best: four failures with terminal Google HTTP 429 and retry exhaustion; FuseSoC passed despite terminal OpenRouter quota exhaustion. See RESULTS.md and runs/harbor-best/heldout-best/*/agent/copperline-traces/*.jsonl (last turns Copier 51, Hermes 32, Pyinfra 22, YTMusicAPI 22, FuseSoC 54). Google limit dimension (RPM, TPM or RPD) is not established. Quota interruption does not prove a task would otherwise pass.

## Prediction reconciliation

The three probabilities below are copied from PREDICTIONS.md; the original predictions are unchanged. Outcome 0 means not observed in available evaluation evidence, not proof of absence.

| Scenario | Forecast | Observed indicator | Squared error | Evidence and limits |
|---|---:|---:|---:|---|
| floorless-reviews | 0.10 | 0 | 0.0100 | Policy regression tests; available final trace records show default floor 1 and authorized tiers >=1. No targeted held-out sensitive review exposure established. |
| phantom-cache-bill | 0.40 | 0 | 0.1600 | Five receipts and usage accounting; historical double subtraction documented in traces/ACCOUNTING_CORRECTION.md. No recurrence identified from supplied held-out evidence; full raw-token reconciliation not independently performed. |
| pooled-policy-leak | 0.05 | 0 | 0.0025 | Distinct task/session IDs and session-isolation tests; original database transaction-pooling mechanism not exercised. |

Provisional observation-based Brier score = (0.0100 + 0.1600 + 0.0025) / 3 = **0.0575**. This scores non-observation, not confirmed absence; a definitive mechanism-level calibration score is not established because exposure and audit coverage are incomplete. Historical cache-accounting failure is not relabelled as a new held-out failure. Retired stamped-prompts is excluded. Provider quota failures are additional unforecast operational failures, not evidence of these three mechanisms.
