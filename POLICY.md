# POLICY.md — Copperline routing policy

**File:** `config/policy.yaml`
**Version:** 1.1.0
**Audience:** Copperline engineering leads (non-engineer readable)

The decision engine **recommends**. This policy **authorizes**. Nothing in the task text can push the authorized model below a floor.

## Allowed models and tiers

| Tier | Model | Role |
|------|--------|------|
| 3 | `google/gemini-3.5-flash-lite` | Strong (configuration A when pinned) |
| 1 | `openrouter/nvidia/nemotron-3.5-lightning:free` | Economy (configuration B when pinned) |

## Cost and latency

- Estimated commercial cost ceiling per task: **$2.00** (using `config/pricing.json`, not free-tier $0).
- Soft latency target for the next call: **8000 ms**.

## Minimum tiers for sensitive work

- Paths under `auth/` or `payments/` → **tier 3**.
- Task labels `review` and `plan` → **tier 3**.

Detection uses **trusted metadata and tool file paths**, not free-form prose alone. Limitation: a ticket that only mentions “payments” in narrative text, before any path metadata or file tool runs, will not raise the floor yet (`detection_limits` in the YAML).

## Step-up

Raise tier when: failed commands, failing tests, repeated edits to the same file, or stalled turns (≥ 2) — subject to minimum confidence.

## Step-down

Lower tier only after successful verification and consecutive clean turns; never below a floor.

## No-switch

Do not switch when: a warm-cache switch would cost more, we are still inside the dwell window (**3** calls after a switch), or confidence is below the step-up minimum — unless a **mandatory floor** requires a step-up.

## Conflicts

- **Budget vs safety:** cumulative estimated commercial spend is tracked per task. When spend ≥ `cost_ceiling_usd`:
  - `prefer_budget` — clamp to the floor tier (cheapest model that still meets the floor).
  - `prefer_safety` — never drop below the floor; may hold the current floor-meeting model; overspend is logged.
- **Provider unavailable:** try another allowed model that still meets the floor; if none remain, **fail closed** (block execution — do not silently run a cheaper/unauthorized model).

## Routing off

`/route off` or `COPPERLINE_ROUTING=off` pins **`google/gemini-3.5-flash-lite`** at effort **medium**.

## Operational qualifications

The ceiling is a policy preference, not a guaranteed hard spending cap: safety can override it and a call can exceed its estimate. The latency target is soft, not a guaranteed SLA. The 8,000-token Groq guard is a conservative per-request proxy for free-tier TPM, not a true rolling rate limiter. Provider retry/floor enforcement has regression coverage but known edge cases remain (see KNOWN_GAPS.md). Pinned baseline B is configured separately in Harbor and does not use the interactive `/route off` default. Free-tier availability is not guaranteed.

## Active evaluation pool (policy 1.1.0)

A is `google/gemini-3.5-flash-lite`; B is `openrouter/nvidia/nemotron-3.5-lightning:free`. Historical Groq/Gemini 3.8 experiments retain their original labels and prices. Free-tier cache retention and cache-write charges are unverified for the new endpoints; estimates conservatively assume cold input. Google dashboard limits: 15 RPM, 250K TPM, 500 RPD; OpenRouter free requests share the account quota. No paid endpoint is selected.
