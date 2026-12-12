# Accounting correction for historical traces

## Scope

Affects **cost accounting only**, not routing decisions. The WeightedEngine Harbor
tuning trial that was already running does not need a routing rerun for this fix.

Historical decision JSONL under `traces/` (including `compat-g2g.jsonl`) retains
original `actual_usage` objects. Some records may show the pre-fix bug:

- Pi Usage `{ input: 253, cacheRead: 1024, ... }` was normalized to
  `uncached_input: 0` (incorrectly subtracting cache from Pi’s already-uncached `input`).

## Correct recalculation

For any Pi-shaped `actual_usage.raw` (keys `cacheRead` / `cacheWrite`):

| Field | Formula |
|-------|---------|
| uncached_input | `raw.input` |
| cached_input | `raw.cacheRead` |
| cache_write | `raw.cacheWrite` |
| output | `raw.output` |
| reasoning | `raw.reasoning` (subset of output; do not double-bill) |

Example (`compat-g2g.jsonl` Groq call after Gemini):

```
uncached=253, cached=1024, output=11
est @ groq ($0.17 / $0.09 / $0.36 per 1M) =
  (253*0.17 + 1024*0.09 + 11*0.36) / 1e6 = $0.00013913
```

Matches Pi embedded catalog total for that usage object.

## Pricing alignment (2026-12-11)

| Model | Our `pricing.json` | Pi 1.8.0 embedded | Official |
|-------|--------------------|-------------------|----------|
| google/gemini-3.8-flash | 0.75 / 0.075 / 3.75 | 0.75 / 0.075 / 3.75 | Gemini paid tier |
| groq/openai/gpt-oss-20b | 0.17 / **0.09** / 0.36 | 0.17 / 0.09 / 0.36 | Groq model page cached **$0.09** |

Previously we used cached=$0.085 (50% of 0.17). Corrected to $0.09.
