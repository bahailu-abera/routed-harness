#!/usr/bin/env bash
# Cross-provider forced-sequence integration inside routed-harness-pi.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

PROMPT='Use the bash tool exactly once with command: echo step1. After you see the tool result, use bash exactly once with command: echo step2. After that second result, reply with exactly: DONE and the two outputs. Do not edit files. Do not run any other commands.'
PROMPT_REV='Use the bash tool exactly once with command: echo rev1. After you see the tool result, use bash exactly once with command: echo rev2. After that second result, reply with exactly: DONE and the two outputs. Do not edit files. Do not run any other commands.'

run_one() {
  local seq="$1"
  local task="$2"
  local prompt="$3"
  echo "=== Running sequence=${seq} task=${task} ==="
  docker compose run --rm \
    -e "COPPERLINE_FORCE_SEQUENCE=${seq}" \
    -e "COPPERLINE_TASK_ID=${task}" \
    -e COPPERLINE_CONFIG_DIR=/workspace/config \
    -e COPPERLINE_TRACES_DIR=/workspace/traces \
    -e COPPERLINE_ENGINE=rules \
    pi bash -lc "pi -p --no-session -e /workspace/src/extension/index.ts --model copperline/auto $(printf '%q' "$prompt")"
  echo "=== Trace: traces/${task}.jsonl ==="
  if [[ -f "traces/${task}.jsonl" ]]; then
    node -e '
      const fs=require("fs");
      const lines=fs.readFileSync(process.argv[1],"utf8").trim().split(/\n+/).filter(Boolean).map(l=>JSON.parse(l));
      for (const r of lines) {
        const a=`${r.actual_provider}/${r.actual_model}`;
        const c=r.compatibility||{};
        console.log(JSON.stringify({
          decision_id:r.decision_id,
          authorized:r.authorized?.model,
          actual:a,
          switched:r.authorized?.switched,
          repair:c.compatibility_repair_applied,
          repaired_fc:c.repaired_function_call_count,
          response_status:c.response_status,
          notes:(c.notes||[]).slice(0,3),
          errors:r.errors||[],
        }));
      }
    ' "traces/${task}.jsonl"
  else
    echo "MISSING TRACE FILE traces/${task}.jsonl" >&2
    return 1
  fi
}

run_one "groq,google,groq" "compat-g2g" "$PROMPT"
run_one "google,groq,google" "compat-g2g-rev" "$PROMPT_REV"
echo "=== Done ==="
