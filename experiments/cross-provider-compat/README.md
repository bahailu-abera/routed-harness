# Cross-provider continuation (thought-signature repair)

Verifies genuine per-call Groq ↔ Gemini routing inside one Pi 1.8.0 session, with
`src/compatibility/gemini.ts` repairing missing thought signatures on native
Google Generative AI payloads via `before_provider_request`.

## Forced sequence (Groq → Gemini → Groq)

```bash
docker compose run --rm \
  -e COPPERLINE_FORCE_SEQUENCE=groq,google,groq \
  -e COPPERLINE_TASK_ID=compat-g2g \
  -e COPPERLINE_CONFIG_DIR=/workspace/config \
  -e COPPERLINE_TRACES_DIR=/workspace/traces \
  pi bash -lc '
  pi -p --no-session \
    -e /workspace/src/extension/index.ts \
    --model copperline/auto \
    "Use the bash tool exactly once with command: echo step1. After you see the tool result, use bash exactly once with command: echo step2. After that second result, reply with exactly: DONE and the two outputs. Do not edit files. Do not run any other commands."
'
```

## Reverse (Gemini → Groq → Gemini)

```bash
docker compose run --rm \
  -e COPPERLINE_FORCE_SEQUENCE=google,groq,google \
  -e COPPERLINE_TASK_ID=compat-g2g-rev \
  -e COPPERLINE_CONFIG_DIR=/workspace/config \
  -e COPPERLINE_TRACES_DIR=/workspace/traces \
  pi bash -lc '
  pi -p --no-session \
    -e /workspace/src/extension/index.ts \
    --model copperline/auto \
    "Use the bash tool exactly once with command: echo rev1. After you see the tool result, use bash exactly once with command: echo rev2. After that second result, reply with exactly: DONE and the two outputs. Do not edit files. Do not run any other commands."
'
```

## What to check in traces

1. `actual_provider` / `actual_model` follow the forced physical sequence (not only virtual recommendations).
2. At least one Gemini call has `compatibility.compatibility_repair_applied: true` when consuming a prior Groq tool call.
3. `compatibility.response_status` is 200 (or absent of 400 thought_signature errors).
4. Session completes without Gemini `thought_signature` 400s.
5. Groq requests show `compatibility.notes` containing `non_native_google_transport` and no repair.

Google warns the sentinel can degrade Gemini reasoning; measure that in benchmarks.
