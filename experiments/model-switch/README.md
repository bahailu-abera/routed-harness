# Model-switch integration experiment

Verifies that a mid-run route change selects a different physical provider/model
on the **next** LLM call (Pi 1.8.0 `registerVirtualModel` contract).

## Command (inside `routed-harness-pi` container)

```bash
docker compose run --rm pi bash -lc '
  export COPPERLINE_CONFIG_DIR=/workspace/config
  export COPPERLINE_TRACES_DIR=/workspace/traces
  export COPPERLINE_TASK_ID=switch-exp
  pi -p --no-session \
    -e /workspace/src/extension/index.ts \
    --model copperline/auto \
    "Echo hello. Then run the bash command: false. Then explain the exit code."
'
```

## What to check

1. `traces/switch-exp.jsonl` contains at least one decision with `authorized.switched: true`
   after the failed bash (step-up), or status line shows a tier change.
2. `actual_provider` / `actual_model` on the following record match the authorized model —
   not merely the virtual id `copperline/auto`.
3. A `/route why` in interactive mode explains the latest decision.

Do not treat `model_select` alone as proof; correlate with `actual_*` fields after the call.
