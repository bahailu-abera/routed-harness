# Admission

World: `software/aberabahailu4-copperline-agent-platform` 1.0.0 (sent as `software/copperline-agent-platform`),
world hash `sha256:3961611fed1195218304ccbf9c1546cbadf560236b53c921428cc24e9aaf4bc1`, saved as a world v2 draft on 2026-12-09.
Project card checks on 2026-12-09: all six pass (the world compiles, is in `software`, has observability,
12 of 6 components, 3 of 3 scenarios admitted, 3 sealed halves complete); the card reads "ready to submit".

| Incident | Cause | Draft id and version | Draft hash | Admission result | Date passed |
|---|---|---|---|---|---|
| floorless-reviews | plugin: policy field renamed, floor read as 0 | `aberabahailu4-floorless-reviews` 1.0.1 | `sha256:21b5839b18384bab1e4f5d299aee1fc1f15b0fe6f68287fc9063eeab90ea1d84` | admitted | 2026-12-09 |
| phantom-cache-bill | provider: API v2 renames the cache-read usage field | `aberabahailu4-phantom-cache-bill` 1.0.0 | `sha256:21258a6a4b737f22666ebfb0b293ff4c8825b642ae6b22437ccfb49142356672` | admitted | 2026-12-09 |
| pooled-policy-leak | plugin: policy-service team scope leaks across a transaction-mode pool | `aberabahailu4-pooled-policy-leak` 1.0.0 | `sha256:6f8e405f7ce6c0b4a8973c0f28a4c71ddbc1851efa64abdcc3072a9e476d44cc` | admitted | 2026-12-09 |

## Withdrawn: stamped-prompts (Pi: per-request timestamp at the top of the prompt)

Kept in `interim/retired/stamped-prompts/` and not part of the submission. Its fault
(`pi-sessions` `prompt_prefix_changed`) has no action in the sim that undoes it, so no fix check could
be false at the page and true only after a correct fix:

| Version | Fix check | Admission result |
|---|---|---|
| 1.0.0 (`sha256:dc31aa86…`) | none | failed `no_symptom_checks` |
| 1.0.1 (`sha256:248904da…`) | `pi-sessions` `state.paused == true` | failed `clean_world_shows_symptom` (a healthy world is not paused) |
| 1.0.2 (`sha256:8da76f27…`) | `cost-meter` `derive.over_budget == false` | failed `symptom_not_observed` (still under budget at the 11:00 page) |
