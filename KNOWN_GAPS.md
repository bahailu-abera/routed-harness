# KNOWN_GAPS.md

1. **Gemini thought-signature compatibility sentinel:** Cross-provider tool replay (e.g. Groq→Gemini mid-continuation) is repaired in `before_provider_request` via Google’s documented `skip_thought_signature_validator` (Base64 `c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=`), applied only to unsigned first functionCall parts on native Google Generative AI payloads — not Vertex (#4032). With virtual models, `ctx.model` stays `copperline/auto` (`api=pi-virtual`); physical targeting uses the last route decision + payload shape. Google warns the sentinel can negatively affect Gemini reasoning performance; measure impact in benchmarks. Genuine native signatures and parallel FC2+ omissions are preserved. Pi 1.8.0 `after_provider_response` may omit status on some successful Google streams (`response_status` null); HTTP 400s are recorded. See `src/compatibility/gemini.ts` and `experiments/cross-provider-compat/`.
2. **Harbor held-out runs not executed yet** — `HELDOUT.md` committed (5 official IDs). Dataset `swe-rebench/swe-rebench-leaderboard` pinned in `evaluation/dataset_pin.json`. Runner supports 15-trial `--all-heldout`, resume, and `generate_results.py`. Do not start full held-out until preflight + Best freeze.
3. **Stock Harbor Pi package** installs `@mariozechner/pi-coding-agent@latest`; our adapter installs `@earendil-works/pi-coding-agent@1.8.0`.
4. **Child usage roll-up** aggregates child `traces/<childTaskId>.jsonl` into parent receipt/budget via trusted `onChildComplete`. If the child writes no traces (crash before flush), child cost is recorded as unknown/null rather than invented.
5. **Session id** uses Pi 1.8.0 `ctx.sessionManager.getSessionId()`; falls back to `COPPERLINE_SESSION_ID` / `unknown-session`.
6. **Implicit Gemini cache** TTL is best-effort; estimates use the short end of the documented range. Historical `traces/*.jsonl` may contain pre-fix Pi usage splits (`uncached_input=0` when `raw.input` was already uncached); recalculate from `actual_usage.raw` per `traces/ACCOUNTING_CORRECTION.md` (accounting-only; no routing change).
7. **OpenRouter** is backup-only in `models.json`.
8. **Retired** `stamped-prompts` under `interim/retired/`.
9. Confirm `swe-rebench` resolves on the Harbor registry before scoring.
10. **`/route` command** uses Pi 1.8.0 signature `handler(args: string, ctx)` (verified against installed `types.d.ts` / `examples/extensions/commands.ts`).

## Additional gaps observed in the latest tuning run

- `infra-smoke-v3` completed with reward 0 and final 429 retry exhaustion, not a demonstrated model-quality failure alone. Free-tier capacity limits may prevent all 15 held-out trials from completing. Report unattempted and quota-limited trials separately; do not substitute tuning runs. A per-task call cap is permitted by the tutor if necessary, but is not yet implemented as a common A/B/Best cap.
- Provider error detail can be lost because Pi's `errorMessage` is not consistently passed to classification. Retry-After parsing, 503 handling and consecutive retry reset require further validation. No guarantee of correct recovery from all provider failures.
- Durable retry state survives resumes (observed), but snapshot writes are not atomic and receipt history/start time/child totals may be incomplete after a restart.
- The reporting script needs trial-level filtering, trace deduplication, terminal provider-error classification, duration extraction and complete cost-per-pass accounting. Treat unverified totals as unknown. Blocked decisions may not reach the JSONL writer.
- Policy enforcement has known edge cases involving final eligibility, effort and fail-closed handling; sensitive path recognition and progress signals are heuristic. The budget and latency targets are not hard guarantees. Child override authorization requires further review.
- Operational guards are resource controls, not a complete filesystem sandbox; cleanup cannot be guaranteed after a host crash or SIGKILL. Only Best's full Harbor trial has been verified with the updated guards. A/B use the same guard path but full runs remain pending.
- Original interim probability predictions and play records are missing from the provided files; recover them from the actual interim submission if available, rather than writing new predictions as if they were original.

## Active evaluation pool (policy 1.1.0)

A is `google/gemini-3.5-flash-lite`; B is `openrouter/nvidia/nemotron-3.5-lightning:free`. Historical Groq/Gemini 3.8 experiments retain their original labels and prices. Free-tier cache retention and cache-write charges are unverified for the new endpoints; estimates conservatively assume cold input. Google dashboard limits: 15 RPM, 250K TPM, 500 RPD; OpenRouter free requests share the account quota. No paid endpoint is selected.
