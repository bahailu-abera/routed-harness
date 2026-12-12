# Memo — Copperline VP of Engineering

**Recommendation: retain a controlled engineering pilot; do not roll out broadly to all 220 engineers.**

The prototype selects a model and reasoning effort per Pi call, with written-spec fresh subtasks available. Two interchangeable engines recommend actions; a separate policy applies sensitive-work floors, cost preferences and switching rules. Engineers can inspect routing with `/route` and return to pinned operation with `/route off`.

On the five original held-out tasks, the frozen Rules router solved one (20%); both pinned baselines solved zero. All 15 trials were attempted, but 14 were classified as quota-limited failures. The economy baseline reported no tokens. Best ran first, so shared provider quotas and execution order undermine a fair comparison.

Best recorded 12 switches, 181 decisions and an 80.10% cache-hit rate. Its estimated commercial cost was $0.3313 versus $0.3531 for pinned A, 6.19% lower. Its receipt counterfactual estimated $1.1989 for pinned A on the routed workload, implying 72.37% savings under those assumptions, not measured savings. Best was slower in median trial wall time (19.2 versus 5.0 minutes). Actual billed spend has not been independently verified. These results establish operational promise, not general quality or cost superiority.

Before expansion, require quota-controlled paired trials, independent receipt reconciliation, targeted tests of sensitive-path floors and child routing, and a context-compatibility review. The Google signature repair changes outgoing requests and may affect reasoning. Keep the pinned escape hatch and fail-closed safety policy. Monitor completion rate, cost per successful task, latency, provider errors and floor violations. Preserve original results and label any later fixes separately. Proceed to broader deployment only after these gates demonstrate reliable quality and acceptable cost under realistic capacity.
