# Failure Predictions

These predictions are recorded before the first held-out evaluation. They are informed by the interim scenarios, implementation review, unit tests and observed tuning runs.

| Scenario | Probability | Reason |
|---|---:|---|
| floorless-reviews | 0.10 | Policy validation and minimum-tier enforcement reduce the likelihood of a missing or renamed policy field silently lowering the required model tier. Residual risk remains in fallback and authorization paths. |
| phantom-cache-bill | 0.40 | Providers expose different token-usage formats, and incorrect cache accounting has already been observed during development. Usage normalization reduces this risk, but provider schema differences and resumed sessions remain potential sources of error. |
| pooled-policy-leak | 0.05 | Routing state is isolated by session ID, with dedicated isolation tests and durable state persistence. The original transaction-pooling mechanism is not used by the current implementation, although session identity and persistence errors remain possible. |

## Evaluation method

Each prediction will be compared against the observed occurrence of its specific failure mechanism during the evaluation.

An observed failure is assigned 1; a failure not observed is assigned 0. Insufficient evidence will be disclosed rather than treated as proof of absence.

Brier score = mean of (predicted probability − observed outcome)² across the three scenarios.

Observed outcomes, supporting traces, and explanations will be recorded in FAILURES.md.

These are pre-held-out forecasts, not claims that the implementation is immune to these failures.
