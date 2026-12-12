import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { loadPolicy, loadModelsConfig, resetPolicyCache } from "../src/policy/load.js";
import { loadPricing, resetPricingCache } from "../src/economics/pricing.js";
import { CacheTracker } from "../src/economics/cache.js";
describe("active evaluation pool", () => {
  it("aligns policy and pricing with distinct providers and 3x rates", () => {
    resetPolicyCache(); resetPricingCache();
    const dir = resolve(process.cwd(), "config");
    const m = loadModelsConfig(dir); const p = loadPolicy(dir); const prices = loadPricing(dir).models;
    const a = m.pool.strong.ref; const b = m.pool.economy.ref;
    expect(p.allowed_models).toEqual([a,b]);
    expect(p.tiers[3]).toBe(a); expect(p.tiers[1]).toBe(b);
    expect(m.pool.strong.provider).not.toBe(m.pool.economy.provider);
    expect(prices[a].uncached_input / prices[b].uncached_input).toBeGreaterThanOrEqual(3);
    expect(prices[a].output / prices[b].output).toBeGreaterThanOrEqual(3);
    const tracker = new CacheTracker();
    tracker.recordCall("test", b as never, 5000);
    expect(tracker.get("test", b as never)?.warm).toBe(false);
  });
});
