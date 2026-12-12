# DESIGN.md — Copperline router (Pi 1.8.0)

## Engines and interface

Both engines implement `DecisionEngine.recommend(signals, policy) → {model, effort, confidence, reasoning, signals, suggested_tier}`.

- **rules** (`src/engines/rules.ts`): deterministic step-up/step-down from failures, stalls, complexity.
- **weighted** (`src/engines/weighted.ts`): configurable feature weights → score → tier.

`config/policy.yaml` `engine:` selects which one runs. Swapping engines never changes floor enforcement (`src/policy/enforce.ts`).

## Routing levels

1. **In-session (LLM call):** Pi virtual model `copperline/auto` (`registerVirtualModel`). Each provider request calls `route()`; policy authorizes the physical model. State (previous model, dwell) is stored on the session branch — same mechanism as `jev-router`.
2. **Sub-task:** `copperline_subtask` tool spawns `pi -p` with a written spec only (no parent history). Depth capped at 1. Child usage is intended for `pi.appendUsage` / receipt aggregation.

## Switch-cost model

Before an optional switch, `estimateStayVsSwitch` prices the next call if staying (warm cache read when the tracker says the current model is warm) vs switching (full uncached input on the candidate; no cross-model cache). Prices come from `config/pricing.json` (commercial published rates; free-tier inference). Estimates are logged; after the call, provider usage is normalized and compared.

## What a switch loses

- Prompt cache for the previous model (another model cannot read it).
- Provider-specific reasoning/tool formatting continuity (Pi drops foreign thinking blocks after a switch — observed limitation; we do not rewrite Pi’s context assembly).

## Compaction

`session_compact` invalidates warm-cache estimates for that session id. Compaction is treated as a cache reset.

## Does `setModel` / virtual route take effect on the next call?

Virtual `route()` runs **before each provider request** in the agent loop (`user` / `continuation` / `retry`). That is the authoritative switch point in 1.8.0. Experiment: `experiments/model-switch/`. Verification: correlate `authorized.model` with `actual_provider`/`actual_model` on the next decision record.

**Per-call cross-provider routing:** switches execute immediately on `continuation` (no blanket deferral). Floors, budget, hysteresis, and cache economics still apply independently.

## Gemini thought-signature compatibility

Pi 1.8.0 strips foreign `thoughtSignature` values in `google-shared` (`resolveThoughtSignature` keeps only same-provider/model valid Base64). When Groq (or another non-Gemini model) previously emitted a function call and Gemini must replay it, Google returns 400 unless a compatibility sentinel is present.

**Repair path (narrow):** `before_provider_request` → `src/compatibility/gemini.ts` mutates only the serialized native Google Generative AI payload `{ model, contents, config }` (not Vertex). Unsigned first functionCall parts in a parallel group get `thoughtSignature: c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=` (`skip_thought_signature_validator`). Genuine signatures, FC2+ parallel omissions, function responses, conversation text, and Pi’s stored history are untouched. Groq/OpenAI payloads are skipped.

**Observability** on each decision record `compatibility`: `compatibility_repair_applied`, `physical_provider`, `physical_model`, `repaired_function_call_count`, `original_signature_preserved`, `response_status`, `notes`. No credentials, private reasoning, or full payloads are logged.

**Caveat:** Google documents that the sentinel can degrade reasoning quality; leave measurement to Harbor/benchmarks. Integration: `experiments/cross-provider-compat/`.

## Harbor (0.20.0)

Custom agent `evaluation.harbor_pi_agent:CopperlinePi` subclasses Harbor’s installed Pi agent:

- Installs `@earendil-works/pi-coding-agent@1.8.0` (not mariozechner@latest).
- **A/B:** `load_extension=false`, physical pool models, `COPPERLINE_ROUTING=off`.
- **Best:** uploads `src/`+`config/` to `/opt/copperline`, `pi -e … --model copperline/auto`, marker file `/logs/agent/copperline-loaded.json`.
- Injects both Google and Groq API keys when routing so virtual-model switches authenticate.

Runner: `evaluation/run_harbor.py` + `evaluation/jobs/{A,B,Best}.yaml`.

## Execution and recovery

Harbor validates `/testbed` (or a discovered repository), then configures the bounded shell and Pi supervisor (`evaluation/execution_guard.py`). The host checks disk space and performs scoped cleanup (`evaluation/execution_host.py`). Timeout and output limits apply equally to A/B/Best. Child processes are bounded by `src/extension/bounded-child.ts`. Retry counters, provider availability, cooldowns and turn index survive resumes in session-specific state files. The execution status records the latest attempt, not the full task history. Remaining gaps: non-atomic persistence, incomplete receipts across resumes and imperfect quota classification (see KNOWN_GAPS.md). No policy or routing changes should be made during the original held-out evaluation.

## Active evaluation pool (policy 1.1.0)

A is `google/gemini-3.5-flash-lite`; B is `openrouter/nvidia/nemotron-3.5-lightning:free`. Historical Groq/Gemini 3.8 experiments retain their original labels and prices. Free-tier cache retention and cache-write charges are unverified for the new endpoints; estimates conservatively assume cold input. Google dashboard limits: 15 RPM, 250K TPM, 500 RPD; OpenRouter free requests share the account quota. No paid endpoint is selected.
