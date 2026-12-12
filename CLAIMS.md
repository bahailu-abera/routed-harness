# CLAIMS.md

Evidence scope: development and tuning, not held-out effectiveness.

| Claim | Confidence | Evidence / limitation |
|---|---|---|
| Two interchangeable non-LLM engines recommend model and effort independently of policy | High | src/engines, src/router/decide.ts, unit tests |
| Missing floor fields and attempted untrusted downgrades have regression coverage | High for tested cases | tests/policy.test.ts, tests/router-more.test.ts; not a proof of all enforcement paths |
| Usage normalization handles tested cache aliases and Pi usage dialect | High for tested cases | tests/pricing.test.ts; historical correction in traces/ACCOUNTING_CORRECTION.md |
| Session state is isolated in tested cases | High for tested cases | tests/session-isolation.test.ts; not a reproduction of transaction pooling |
| Actual cross-provider model changes occur inside a session | High | traces/compat-g2g.jsonl (forced smoke), infra-smoke-v3 turn 3 (runtime decision); no general solve-quality claim |
| Gemini compatibility repair is narrowly scoped | Medium | tests/gemini-compat.test.ts, compatibility traces; reasoning impact unknown |
| Retry state survives Harbor resumes | High for observed trial | infra-smoke-v3 turns 25–27; classification and receipt aggregation still incomplete |
| Execution resource guards operate in Pi 1.8.0 and Harbor | High for tested cases | 17 Python tests, offline Pi probe, infra-smoke-v3 completed with 1.04 MiB raw log and no running containers |
| Full project unit suite passes | High | user terminal output: 78 TypeScript tests, typecheck passed, 12 Dec 2026 |
| Cache-aware cost estimates and subtask usage aggregation are implemented | Medium | economics and receipt tests; incomplete cross-resume aggregation and historical usage caveats |
| Best improves held-out pass rate or cost per pass versus A/B | Not established | No held-out results yet |

These claims refer to the available pre-freeze evidence. Final effectiveness claims must rest on the original held-out trials, not tuning or post-fix reruns.
