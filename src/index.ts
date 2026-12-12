/** Library entry for unit tests and tooling (extension entry is `src/extension/index.ts`). */
export { resolveConfigDir } from "./config/resolve-dir.js";
export { loadPricing, estimateCallUsd } from "./economics/pricing.js";
export { normalizeUsage } from "./economics/usage.js";
export { CacheTracker } from "./economics/cache.js";
export { estimateStayVsSwitch } from "./economics/estimate.js";
export { loadPolicy } from "./policy/load.js";
export { enforcePolicy, computeFloor } from "./policy/enforce.js";
export { createEngine } from "./engines/weighted.js";
export { decide } from "./router/decide.js";
export { buildReceipt } from "./observability/receipt.js";
