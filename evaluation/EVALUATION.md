# Harbor held-out evaluation (Week 1)

Pins: Harbor **0.20.0**, Pi **@earendil-works/pi-coding-agent@1.8.0**, dataset
`swe-rebench/swe-rebench-leaderboard` @ sha256 pinned in `evaluation/dataset_pin.json`.

HELDOUT.md short IDs are mapped to Harbor includes `swe-rebench/<id>` (860-task package dataset).

Do **not** launch `--all-heldout` until preflight passes and Best is frozen.

## Exact commands

### 1. Preflight validation

```bash
cd /home/bahailu/Documents/routed-harness
export PYTHONPATH=.
python3 evaluation/preflight.py
```

### 2. Harbor integration smoke test (install-only, one tuning task)

```bash
export PYTHONPATH=.
python3 evaluation/run_harbor.py --config Best --tuning --tasks TUNING.md \
  --task a2aproject__a2a-python-472 --install-only -n 1
# Expect /logs/agent/copperline-loaded.json inside the trial after install.
```

### 3. Tuning runs (Rules vs Weighted — NOT held-out)

```bash
export PYTHONPATH=.
python3 evaluation/run_harbor.py --config Best --tuning --tasks TUNING.md --engine rules -n 1
python3 evaluation/run_harbor.py --config Best --tuning --tasks TUNING.md --engine weighted \
  --job-name tuning-best-weighted -n 1
python3 evaluation/generate_results.py --include-tuning
```

### 4. Freeze Best

```bash
# After comparing tuning artifacts, pick one engine:
python3 evaluation/run_harbor.py --freeze-best rules --freeze-notes "selected from TUNING.md"
# or: --freeze-best weighted ...
cat evaluation/BEST_ENGINE.json
```

### 5. Run A on one held-out task

```bash
export PYTHONPATH=.
python3 evaluation/run_harbor.py --config A \
  --task nesquena__hermes-webui-330_interface -n 1
```

### 6. Run B on one held-out task

```bash
export PYTHONPATH=.
python3 evaluation/run_harbor.py --config B \
  --task nesquena__hermes-webui-330_interface -n 1
```

### 7. Run Best on one held-out task

```bash
export PYTHONPATH=.
python3 evaluation/run_harbor.py --config Best \
  --task nesquena__hermes-webui-330_interface -n 1
```

### 8. Run all 15 held-out trials

```bash
export PYTHONPATH=.
python3 evaluation/run_harbor.py --all-heldout -n 1
# Equivalent: A then B then Best, each with all five HELDOUT.md IDs.
```

### 9. Resume interrupted trials

```bash
# Does not overwrite completed trials. Default clears CancelledError only.
python3 evaluation/run_harbor.py --resume runs/harbor-a/heldout-a
python3 evaluation/run_harbor.py --resume runs/harbor-b/heldout-b
python3 evaluation/run_harbor.py --resume runs/harbor-best/heldout-best
```

### 10. Generate final results

```bash
export PYTHONPATH=.
python3 evaluation/generate_results.py --out RESULTS.md
```

## Provider / compatibility preflight (local Docker, not Harbor)

```bash
# Physical providers + thought-signature repair (already evidenced in traces/)
docker compose run --rm \
  -e COPPERLINE_FORCE_SEQUENCE=groq,google,groq \
  -e COPPERLINE_TASK_ID=compat-g2g \
  -e COPPERLINE_CONFIG_DIR=/workspace/config \
  -e COPPERLINE_TRACES_DIR=/workspace/traces \
  pi bash -lc 'pi -p --no-session -e /workspace/src/extension/index.ts --model copperline/auto \
  "Use bash once: echo step1. Then bash once: echo step2. Then DONE."'
```

## Infrastructure retries

See `evaluation/INFRA_RETRIES.md`. Held-out runs use `--max-retries 0`.
