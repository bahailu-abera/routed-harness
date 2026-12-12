# The Routed Harness

TRP2 Week 1 — cache-aware, policy-constrained model routing for **Pi 1.8.0**.

## Pins

| Piece | Version / note |
|-------|----------------|
| Pi | **1.8.0** (`@earendil-works/pi-coding-agent`) |
| Runtime | Node.js 24 (Docker image `routed-harness-pi`) |
| Harbor | **0.20.0** (`harbor --version`) |
| Adapter | Custom: `evaluation.harbor_pi_agent:CopperlinePi` (wraps Harbor’s installed Pi agent; pins Earendil package and optional `-e` extension) |

Stock Harbor Pi installs `@mariozechner/pi-coding-agent@latest`. Our adapter installs `@earendil-works/pi-coding-agent@1.8.0` and, for **Best** only, uploads `src/` + `config/` into the task container and loads `-e /opt/copperline/src/extension/index.ts`. Load evidence: `/logs/agent/copperline-loaded.json`.

## Install / run the plugin (dev Docker)

```bash
docker compose run --rm pi bash -lc '
  export COPPERLINE_CONFIG_DIR=/workspace/config
  export COPPERLINE_TRACES_DIR=/workspace/traces
  pi -e /workspace/src/extension/index.ts --model copperline/auto
'
```

Env: `COPPERLINE_CONFIG_DIR`, `COPPERLINE_TRACES_DIR`, `COPPERLINE_TASK_ID`, `COPPERLINE_ROUTING=off|on`, `COPPERLINE_ENGINE=rules|weighted`.

API keys in `.env` (never commit): `GEMINI_API_KEY`, `GROQ_API_KEY`.

## Unit tests

```bash
npm ci
npm run typecheck
npm run test
```

## Verify model switching

See `experiments/model-switch/README.md`. Correlate `authorized.model` with `actual_provider` / `actual_model` in `traces/*.jsonl`.

Cross-provider continuation (Groq ↔ Gemini) uses `src/compatibility/gemini.ts` in `before_provider_request` to apply Google’s thought-signature compatibility sentinel on native Generative AI payloads only. Forced-sequence experiment: `experiments/cross-provider-compat/`.

## Harbor evaluation (A / B / Best)

Official held-out IDs: `HELDOUT.md`. Dataset: `swe-rebench/swe-rebench-leaderboard` (pinned in `evaluation/dataset_pin.json`). Full command book: `evaluation/EVALUATION.md`.

```bash
export PYTHONPATH=.
python3 evaluation/preflight.py
python3 evaluation/run_harbor.py --config A --tasks HELDOUT.md --dry-run
# After tuning + freeze Best:
python3 evaluation/run_harbor.py --freeze-best rules --freeze-notes "from TUNING.md"
# Do not run --all-heldout until preflight + freeze complete.
python3 evaluation/run_harbor.py --all-heldout -n 1
python3 evaluation/generate_results.py --out RESULTS.md
```

Job YAMLs: `evaluation/jobs/{A,B,Best}.yaml`. A and B set `load_extension=false`. Best loads Copperline + thought-signature compatibility.

## Pi commands

`/route`, `/route why`, `/route off`, `/route on`

## Status

Implemented and unit-tested: pricing, usage normalization, cache economics, policy floors, both engines, virtual-model routing, traces/receipts, commands, sub-task tool, Harbor adapter + A/B/Best runners.

Verified live (dev container): extension load, Groq routing + usage in `traces/load-check.jsonl`, Groq→Gemini→Groq and Gemini→Groq→Gemini tool replay in `traces/compat-g2g.jsonl` / `traces/compat-g2g-rev.jsonl` (sentinel repair applied when replaying foreign function calls into Gemini).

Not yet claimed: Harbor held-out pass rates / costs (`RESULTS.md` empty until runs complete). Sentinel reasoning-quality impact is left to benchmarks (Google warns of possible degradation).

## Execution reliability (verified on 12 December 2026)

The Harbor adapter validates the repository working directory, configures Pi's bounded shell, supervises subprocess output and runtime, checks free disk space, and attempts scoped cleanup of abandoned trial containers. Defaults: 60-second Bash timeout, 256 KiB Bash output, 32 MiB cumulative Pi log, 20-minute Pi attempt timeout, 180-second subtask timeout and 20 GiB free disk minimum. These are operational limits, not a security sandbox. A/B/Best use the same shell safeguards.

```bash
python3 -m unittest -v evaluation.test_execution_guard
npm run typecheck && npm test
docker run --rm --pull never --network none -v "$PWD/evaluation:/guard:ro" routed-harness-pi python3 /guard/verify_pi_guard.py
```

Observed locally: 17 Python and 78 TypeScript tests passed; the offline Pi 1.8.0 RPC probe passed. Harbor tuning job `infra-smoke-v3` completed in 10m33s (agent execution 7m43s), reward 0, no Harbor exception, 27 routing decisions, one provider switch, 1.04 MiB raw log and no surviving running containers. Its final three calls returned HTTP 429; this is not a successful coding result. See FAILURES.md and KNOWN_GAPS.md.

Actual spend is intended to remain $0 using free routes; commercial reference spend is an estimate, not realized savings. Check provider dashboards and verify the active free routes before evaluation. Do not include API keys, Pi source, dependency trees or uncurated raw logs in Git. Install Harbor 0.20.0 separately (for example `uv tool install 'harbor==0.20.0'`). Credit: Pi/Earendil, Harbor, SWE-rebench, provider APIs, and AI assistance for implementation and review.

The current reporting script is provisional: deduplicate traces and verify trial-level usage, durations and failure classifications before publishing held-out metrics. Do not count tuning results as held-out evidence.

## Quick start

Install the pinned Pi runtime and plugin dependencies:

    docker compose build pi

Launch Pi with the Copperline routing extension:

    docker compose run --rm pi -e /workspace/src/extension/index.ts --model copperline/auto

Run a pinned baseline through Harbor on the official task list:

    PYTHONPATH=. python3 evaluation/run_harbor.py --config A --tasks HELDOUT.md -n 1

The Best configuration requires the routing engine to be
selected and frozen before held-out evaluation.

## Credits and ownership

- Pi (@earendil-works/pi-coding-agent 1.8.0):
  underlying coding-agent runtime and extension interface.
- Harbor 0.20.0: benchmark execution framework.
- SWE-rebench: evaluation dataset and task verification.
- Pi extension examples and pi-jev-router:
  architectural references for model routing and extensions.

Copperline-specific implementation includes the decision
engines, policy enforcement, switch-cost estimation,
usage normalization, session state, routing observability,
provider compatibility handling, execution safeguards,
and evaluation reporting.

Pi is installed as a dependency rather than vendored
into this repository. AI coding assistants were used
during implementation and debugging.

## Active evaluation pool (policy 1.1.0)

A is `google/gemini-3.5-flash-lite`; B is `openrouter/nvidia/nemotron-3.5-lightning:free`. Historical Groq/Gemini 3.8 experiments retain their original labels and prices. Free-tier cache retention and cache-write charges are unverified for the new endpoints; estimates conservatively assume cold input. Google dashboard limits: 15 RPM, 250K TPM, 500 RPD; OpenRouter free requests share the account quota. No paid endpoint is selected.
