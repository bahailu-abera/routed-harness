# FAILURES.md

Observed during development and tuning only; no held-out outcomes are claimed here.

| Incident | Evidence | Response / remaining issue |
|---|---|---|
| Installer PATH / setup timeout | initial tuning / install-smoke-v2 | NVM environment restored in each shell; bounded bootstrap; install-smoke-v3 completed |
| Pricing path resolved to `/config/pricing.json` | tuning-weighted-smoke-v4 | Central config resolution; v5 emitted traces |
| Root filesystem listing inflated context; HTTP 413 | tuning-weighted-smoke-v5, turn 2 ~13,022 estimated tokens | Validated repository cwd; v6 turn 2 ~2,991; per-request capacity guard |
| Gemini daily quota exhausted | tuning-weighted-smoke-v6, explicit 20 RPD error | Free-tier constraint; classification and recovery remain incomplete |
| Retry reset across Node restarts | infra-smoke-v1, repeated retry 1/2 and turn 1 | Durable session state; v3 turns 25–27 show increasing retry counts |
| Recursive `grep -R "TaskStore" -n ..` hung outside repository | infra-smoke-v2, ~15.36 GB raw log, disk full, abandoned containers | Bounded shell, log supervisor, disk preflight, scoped cleanup; offline tests and v3 completed |
| Provider 503 followed by 429 exhaustion | infra-smoke-v3, turns 9 and 25–27; reward 0 | Retry persistence verified; exact final quota type not established; fallback to small-capacity Groq impractical at ~51K context |

## Connection to interim scenarios

The admitted scenarios are floorless-reviews (missing/renamed floor), phantom-cache-bill (renamed cache field) and pooled-policy-leak (cross-team policy scope). These motivated regression tests for floor validation, usage normalization and session isolation respectively. The session-isolation test is an analogue, not a reproduction of the database pooling incident. Original probability predictions are absent from the supplied interim file; no retrospective probability or prediction match is asserted. The retired stamped-prompts scenario was not admitted.
