# RESULTS.md

Held-out runs only (A / B / Best × 5 tasks from `HELDOUT.md`).
Metrics derived from Harbor `result.json`, exported Copperline traces, and pinned Pi message-end usage.
Only the first completed official trial per task is included; post-fix jobs must be reported separately.
Missing trials are not scored as successful. Passed counts use the official total; pass rate uses attempted trials only. Missing attempts are listed below.
Missing provider usage is reported as `unknown` — never fabricated.

| Config | Passed | Pass rate | Cost / pass (est. USD) | Cached in | Uncached in | Output | Cache hit rate | Median latency (ms) | Median wall (s) | Switches |
|--------|--------|-----------|-------------------------|-----------|-------------|--------|----------------|---------------------|-----------------|----------|
| A | 0/5 | 0 | unknown | 1462901 | 494909 | 64304 | 0.747213 | unknown | 299.1 | 0 |
| B | 0/5 | 0 | unknown | 0 | 0 | 0 | unknown | unknown | 246.9 | 0 |
| Best | 1/5 | 0.2 | 0.331277 | 2936449 | 729656 | 39625 | 0.800972 | 2242 | 1152 | 12 |

## Failure classes

- **A**: {"passed": 0, "task_failure": 0, "provider_failure": 0, "quota_limited": 5, "policy_blocked": 0, "infrastructure_failure": 0, "unknown": 0} (total estimated commercial cost: 0.35312)
- **B**: {"passed": 0, "task_failure": 0, "provider_failure": 0, "quota_limited": 5, "policy_blocked": 0, "infrastructure_failure": 0, "unknown": 0} (total estimated commercial cost: 0)
- **Best**: {"passed": 1, "task_failure": 0, "provider_failure": 0, "quota_limited": 4, "policy_blocked": 0, "infrastructure_failure": 0, "unknown": 0} (total estimated commercial cost: 0.331277)

## Trials

### Config A
Attempted 5/5 official tasks.

| Task | Class | Passed | Est. cost | Switches | Exception |
|------|-------|--------|-----------|----------|-----------|
| swe-rebench/copier-org__copier-2646 | quota_limited | False | 0.055187 | 0 |  |
| swe-rebench/nesquena__hermes-webui-330_interface | quota_limited | False | 0.0586296 | 0 |  |
| swe-rebench/olofk__fusesoc-776_interface | quota_limited | False | 0.0441817 | 0 |  |
| swe-rebench/pyinfra-dev__pyinfra-1679_interface | quota_limited | False | 0.137049 | 0 |  |
| swe-rebench/sigma67__ytmusicapi-909_interface | quota_limited | False | 0.058072 | 0 |  |

### Config B
Attempted 5/5 official tasks.

| Task | Class | Passed | Est. cost | Switches | Exception |
|------|-------|--------|-----------|----------|-----------|
| swe-rebench/copier-org__copier-2646 | quota_limited | False | 0 | 0 |  |
| swe-rebench/nesquena__hermes-webui-330_interface | quota_limited | False | 0 | 0 |  |
| swe-rebench/olofk__fusesoc-776_interface | quota_limited | False | 0 | 0 |  |
| swe-rebench/pyinfra-dev__pyinfra-1679_interface | quota_limited | False | 0 | 0 |  |
| swe-rebench/sigma67__ytmusicapi-909_interface | quota_limited | False | 0 | 0 |  |

### Config Best
Attempted 5/5 official tasks.

| Task | Class | Passed | Est. cost | Switches | Exception |
|------|-------|--------|-----------|----------|-----------|
| swe-rebench/copier-org__copier-2646 | quota_limited | False | 0.0929198 | 3 |  |
| swe-rebench/nesquena__hermes-webui-330_interface | quota_limited | False | 0.0801928 | 1 |  |
| swe-rebench/olofk__fusesoc-776_interface | passed | True | 0.0785454 | 6 |  |
| swe-rebench/pyinfra-dev__pyinfra-1679_interface | quota_limited | False | 0.0228416 | 1 |  |
| swe-rebench/sigma67__ytmusicapi-909_interface | quota_limited | False | 0.056777 | 1 |  |

## Pins

- Harbor: **0.20.0**
- Pi: **@earendil-works/pi-coding-agent@1.8.0**
- Dataset: `swe-rebench/swe-rebench-leaderboard` @ `sha256:ebe7444e313a0d8db94fa541139826eaebe2b0abcd4900c6f73e750494910dca`
- Best engine: **rules** (frozen 2026-12-12T15:16:54.729302Z)

Notes: reference cost estimates use provider-reported usage and the job pricing snapshot when available. Actual billed spend must be verified separately on provider dashboards.

## Interpretation

All 15 original trials were attempted; 14 were classified quota-limited. B reported zero usage and cannot establish model quality. Best ran first, followed by A and B, so shared quotas and order confound comparison. Best recorded 181 decisions (51 OpenRouter, 130 Google), 12 switches, and five distinct receipts. Their pinned-A counterfactual totals $1.198894 versus $0.33127663 routed (72.37% lower); this is not an observed baseline and uses conservative cache assumptions. The actual A estimate was $0.353120 (Best 6.19% lower), with no passes, so comparative cost per pass is undefined. Best median trial wall time was 1152 s versus 299.1 s for A. Actual billed spend is not independently verified; only free endpoints were intended. No post-fix results are included.
