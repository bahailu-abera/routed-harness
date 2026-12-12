# Memo — Copperline VP of Engineering

**Recommendation: keep the routed harness in a controlled engineering pilot, not a broad rollout.**

The prototype selects a model and reasoning effort for each Pi request and supports fresh, written-spec subtasks. Two interchangeable decision engines recommend actions; a separate policy is intended to enforce sensitive-work floors, budget preferences and switching rules. Engineers can inspect decisions with `/route` and disable routing with `/route off`.

Development tests cover policy validation, cache accounting, session isolation and execution safeguards. A real Harbor tuning trial demonstrated an in-session provider switch, durable retry counters and bounded execution. It did not solve the task: the verifier returned zero and the run ended with provider rate-limit errors. No original held-out comparisons have been completed yet. We cannot claim improved accuracy or cost savings.

Free-tier usage is a testing constraint, not a business model. Commercial reference costs must be calculated from actual reported usage, including cached and uncached input, with failures included. The current reporting and recovery gaps must be addressed or disclosed before interpreting costs.

I recommend retaining the pinned-model escape hatch, completing the frozen A/B/Best evaluation as far as quotas permit, and reporting missing and quota-limited results explicitly. A broader deployment decision should depend on those original results, confirmed policy enforcement, and reliable receipts. If the router is fixed after evaluation, retain the original measurements and report the new runs separately.
