import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveConfigDir } from "../config/resolve-dir.js";
import type { ModelRef } from "../types.js";

export interface ModelPricing {
  provider: string;
  model_id: string;
  uncached_input: number;
  cached_input: number;
  cache_creation: number | null;
  cache_storage_per_hour: number | null;
  output: number;
  reasoning_billed_as: "output" | "separate" | "input";
  cache: {
    kind: string;
    lifetime_hours_range: [number, number];
    lifetime_note: string;
    min_prefix_tokens: number;
    write_premium: boolean;
    exact_prefix_match: boolean;
  };
  sources: Array<{ title: string; url: string; verified_on: string; note: string }>;
}

export interface PricingTable {
  version: string;
  verified_on: string;
  currency: string;
  unit: string;
  models: Record<string, ModelPricing>;
}

let cached: PricingTable | null = null;

export function loadPricing(configDir?: string | null): PricingTable {
  if (cached) return cached;
  const dir = resolveConfigDir(configDir);
  const raw = JSON.parse(readFileSync(resolve(dir, "pricing.json"), "utf8")) as PricingTable;
  for (const [ref, p] of Object.entries(raw.models)) {
    if (typeof p.uncached_input !== "number" || typeof p.output !== "number") {
      throw new Error(`pricing.json: ${ref} missing required prices`);
    }
  }
  cached = raw;
  return raw;
}

export function resetPricingCache(): void {
  cached = null;
}

export function getModelPricing(ref: ModelRef, table = loadPricing()): ModelPricing {
  const p = table.models[ref];
  if (!p) throw new Error(`No pricing for model ${ref}`);
  return p;
}

/** USD for a call from mutually exclusive token buckets. Missing buckets are skipped (never coerced to 0). */
export function estimateCallUsd(
  ref: ModelRef,
  usage: {
    uncached_input?: number | null;
    cached_input?: number | null;
    cache_write?: number | null;
    output?: number | null;
    reasoning?: number | null;
  },
  table = loadPricing(),
): number | null {
  const p = getModelPricing(ref, table);
  const parts: number[] = [];
  if (usage.uncached_input != null) parts.push((usage.uncached_input / 1_000_000) * p.uncached_input);
  if (usage.cached_input != null) parts.push((usage.cached_input / 1_000_000) * p.cached_input);
  if (usage.cache_write != null && p.cache_creation != null) {
    parts.push((usage.cache_write / 1_000_000) * p.cache_creation);
  }
  if (usage.output != null) parts.push((usage.output / 1_000_000) * p.output);
  if (usage.reasoning != null && p.reasoning_billed_as === "separate") {
    parts.push((usage.reasoning / 1_000_000) * p.output);
  }
  // When reasoning is billed as output, do not add it again if already in output.
  if (parts.length === 0) return null;
  return parts.reduce((a, b) => a + b, 0);
}
