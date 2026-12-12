# CLAIMS.md

Confidence applies to the stated scope, not general production effectiveness.

| Claim | Confidence | Evidence / limitation |
|---|---|---|
| Two interchangeable non-LLM engines recommend model and effort separately from policy. | High | src/engines, src/router/decide.ts; 84 TypeScript tests and typecheck passed before freeze. Rules selected for interpretability, not demonstrated superiority. |
| Policy validation and floor enforcement cover tested missing fields and attempted downgrades. | High for tested cases | tests/policy.test.ts, tests/router-more.test.ts; sensitive held-out coverage not established. |
| In-session cross-provider routing operates in Harbor. | High | Best traces: 181 decisions (51 OpenRouter, 130 Google), 12 recorded switches, five receipts; actual physical model fields identify both providers. Decisions include errors. Earlier forced smoke: traces/compat-g2g.jsonl. |
| Runtime signals influence recommendations and provider fallback. | High for observed cases | Best FuseSoC turn 54: failed command and repeated edits recommend tier 3; unavailable Google triggers floor-1 Nemotron fallback. Hermes turn 32 includes stalled turns. Low/high authorizations recorded. Not proof of reliable recovery or successful effort application on every call. |
| Cache accounting and receipt generation work for observed trials. | Medium | tests/pricing.test.ts; five Best receipts, 80.10% observed cache-hit rate, $0.331277 estimated cost. Historical normalization correction remains disclosed; full independent reconciliation not performed. |
| Receipt counterfactual indicates lower estimated cost. | Medium, conditional | Five distinct receipts: pinned-A estimate $1.198894, routed $0.33127663, 72.37% reduction; conservative cold-cache counterfactual is not a measured saving. |
| Best had better observed outcomes than A/B in this run. | High for descriptive result; low for causal claim | RESULTS.md: 1/5 versus 0/5 each, Best estimated cost 6.19% below A. Fourteen quota-limited failures, B zero usage, sequential shared quotas and five tasks prevent causal inference. Cost per pass comparison undefined for A/B. |
| Session isolation and retry persistence cover tested cases. | Medium | tests/session-isolation.test.ts, infra-smoke-v3, held-out retry exhaustion records; not a reproduction of database transaction pooling. |
| Context compatibility is implemented but not fully validated. | Medium | src/compatibility/gemini.ts, tests/gemini-compat.test.ts; Copier turn 51 records 21 repaired function calls and 26 preserved signatures. Request repair may affect reasoning; no proof of semantic equivalence. |
| Fresh written-spec child routing and usage roll-up are implemented. | Medium for implementation; unestablished for effectiveness | Child execution and receipt tests; all five official receipts record zero child tasks. |
| Production readiness or general accuracy/cost advantage. | Not established | Quotas, limited sample, context repair and incomplete targeted validation; controlled pilot only. |
