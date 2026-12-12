# Infrastructure retry policy (Harbor 0.20.0)

**Benchmark rule:** Do **not** silently retry failed *task* outcomes to improve pass rate.
Harbor `--max-retries` / `-r` defaults to **0** for held-out A/B/Best runs from `run_harbor.py`.

## What is *not* retried (Harbor default excludes)

These exception types are in Harbor’s default `retry.exclude_exceptions` and must not be
retried even if someone raises `-r`:

- `AgentTimeoutError`
- `VerifierTimeoutError`
- `RewardFileNotFoundError`
- `RewardFileEmptyError`
- `VerifierOutputParseError`
- `ApiUsageLimitError`
- `AgentSafetyRefusalError`
- `AgentAuthenticationError`
- `ModelNotFoundError`

## Allowed infrastructure resume only

Use `harbor job resume -p <job_dir>` to continue an **interrupted** job (e.g. host reboot,
CancelledError). Resume does not re-run completed trials.

Optional filter before resume (Harbor default):

```bash
harbor job resume -p runs/harbor-a/heldout-a -f CancelledError
```

Document any additional `-f` filters used in `runs/*/runner-meta.json`.

## Rate limits

- Initial concurrency: `-n 1` (one trial at a time across the job).
- Provider rate-limit / auth failures are **not** auto-retried by the runner.
- Operators may pause and resume after backing off; do not bump `-r` for score hunting.

## Distinction of failures (RESULTS generator)

| Class | How detected |
|-------|----------------|
| Task failure (completed, reward 0 / failed verify) | Trial finished; verifier reward present and not passing |
| Provider failure | `exception_info.exception_type` mentions auth/rate/model/API |
| Infrastructure failure | CancelledError, environment/build errors, missing trial result |
