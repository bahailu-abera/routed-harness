import { describe, expect, it, beforeEach } from "vitest";
import { resolve } from "node:path";
import { estimateCallUsd, loadPricing, resetPricingCache } from "../src/economics/pricing.js";
import { normalizeUsage, cachedFieldIsHonored } from "../src/economics/usage.js";
import { CacheTracker } from "../src/economics/cache.js";
import { estimateStayVsSwitch } from "../src/economics/estimate.js";

const configDir = resolve(process.cwd(), "tests/fixtures/legacy-config");

beforeEach(() => resetPricingCache());

describe("pricing", () => {
  it("loads verified commercial rates", () => {
    const t = loadPricing(configDir);
    expect(t.models["google/gemini-3.8-flash"].uncached_input).toBe(0.75);
    expect(t.models["google/gemini-3.8-flash"].cached_input).toBe(0.075);
    expect(t.models["groq/openai/gpt-oss-20b"].uncached_input).toBe(0.17);
    // Official Groq model page + Pi 1.8.0 embedded groq.json: cacheRead $0.09 (not 50% of 0.17).
    expect(t.models["groq/openai/gpt-oss-20b"].cached_input).toBe(0.09);
  });

  it("estimates without double-counting cached tokens", () => {
    const usd = estimateCallUsd("google/gemini-3.8-flash", {
      uncached_input: 1000,
      cached_input: 9000,
      output: 500,
    }, loadPricing(configDir));
    // 1000*0.75 + 9000*0.075 + 500*3.75  all / 1e6
    expect(usd).toBeCloseTo((1000 * 0.75 + 9000 * 0.075 + 500 * 3.75) / 1e6, 10);
  });
});

describe("usage normalization", () => {
  it("honors cache_read_tokens (phantom-cache-bill / OpenAI-total dialect)", () => {
    const raw = { input_tokens: 6000, cache_read_tokens: 4200, output_tokens: 500 };
    expect(cachedFieldIsHonored(raw)).toBe(true);
    const n = normalizeUsage(raw);
    expect(n.dialect).toBe("openai_total");
    expect(n.cached_input).toBe(4200);
    expect(n.uncached_input).toBe(1800);
    expect(n.output).toBe(500);
  });

  it("does not invent counts when usage is missing", () => {
    const n = normalizeUsage(undefined);
    expect(n.uncached_input).toBeNull();
    expect(n.cached_input).toBeNull();
    expect(n.cache_write).toBeNull();
    expect(n.unknown_fields).toContain("usage");
  });

  it("keeps cached_tokens name working", () => {
    const n = normalizeUsage({ prompt_tokens: 1000, cached_tokens: 700, completion_tokens: 50 });
    expect(n.cached_input).toBe(700);
    expect(n.uncached_input).toBe(300);
  });

  it("Pi Usage: input is already uncached (compat-g2g phantom-cache-bill fixture)", () => {
    // Exact observed object from traces/compat-g2g.jsonl (Groq call after Gemini).
    const raw = {
      input: 253,
      output: 11,
      cacheRead: 1024,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 1288,
    };
    const n = normalizeUsage(raw);
    expect(n.dialect).toBe("pi");
    expect(n.uncached_input).toBe(253);
    expect(n.cached_input).toBe(1024);
    expect(n.cache_write).toBe(0);
    expect(n.output).toBe(11);
    expect(n.reasoning).toBe(0);
    // Must NOT subtract: 253 - 1024 → 0 was the bug.
    expect(n.uncached_input).not.toBe(0);
  });

  it("Pi Usage: reasoning is recorded but is a subset of output", () => {
    const n = normalizeUsage({
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 20,
      totalTokens: 150,
    });
    expect(n.reasoning).toBe(20);
    expect(n.output).toBe(50);
    const usd = estimateCallUsd("groq/openai/gpt-oss-20b", n, loadPricing(configDir));
    // reasoning_billed_as=output → do not add reasoning again.
    expect(usd).toBeCloseTo((100 * 0.17 + 50 * 0.36) / 1e6, 10);
  });
});

describe("cache economics", () => {
  it("prices a warm stay cheaper than a cross-model switch", () => {
    const tracker = new CacheTracker();
    tracker.recordCall("s1", "google/gemini-3.8-flash", 20_000, 1_000);
    const est = estimateStayVsSwitch({
      session_id: "s1",
      current: "google/gemini-3.8-flash",
      candidate: "groq/openai/gpt-oss-20b",
      prefix_tokens: 20_000,
      tracker,
      now: 1_000 + 60_000,
    });
    expect(est.cache_warm).toBe(true);
    expect(est.stay_usd).not.toBeNull();
    expect(est.switch_usd).not.toBeNull();
    expect(est.switch_usd!).toBeGreaterThan(est.stay_usd!);
  });

  it("expires warmth after documented lifetime (groq 2h)", () => {
    const tracker = new CacheTracker();
    const t0 = 1_000;
    tracker.recordCall("s1", "groq/openai/gpt-oss-20b", 5000, t0);
    const warm = tracker.get("s1", "groq/openai/gpt-oss-20b", t0 + 30 * 60_000);
    expect(warm?.warm).toBe(true);
    const cold = tracker.get("s1", "groq/openai/gpt-oss-20b", t0 + 3 * 3_600_000);
    expect(cold?.warm).toBe(false);
  });

  it("invalidates on compaction", () => {
    const tracker = new CacheTracker();
    tracker.recordCall("s1", "google/gemini-3.8-flash", 10_000);
    tracker.invalidateSession("s1");
    expect(tracker.get("s1", "google/gemini-3.8-flash")?.warm).toBe(false);
  });

  it("does not leak cache state across sessions", () => {
    const tracker = new CacheTracker();
    tracker.recordCall("sA", "google/gemini-3.8-flash", 10_000);
    expect(tracker.get("sB", "google/gemini-3.8-flash")).toBeNull();
  });
});
