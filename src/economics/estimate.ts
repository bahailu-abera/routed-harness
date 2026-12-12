import type { CostEstimate, ModelRef } from "../types.js";
import { CacheTracker } from "./cache.js";
import { estimateCallUsd, getModelPricing } from "./pricing.js";

export function estimateStayVsSwitch(args: {
  session_id: string;
  current: ModelRef;
  candidate: ModelRef;
  prefix_tokens: number | null;
  tracker: CacheTracker;
  now?: number;
}): CostEstimate {
  const now = args.now ?? Date.now();
  const notes: string[] = [];
  const prefix = args.prefix_tokens;
  const currentPricing = getModelPricing(args.current);
  const candidatePricing = getModelPricing(args.candidate);

  const currentCache = args.tracker.get(args.session_id, args.current, now);
  const sameModel = args.current === args.candidate;
  const warm =
    !!currentCache?.warm &&
    (prefix == null || prefix >= currentPricing.cache.min_prefix_tokens);

  let stay_usd: number | null = null;
  let switch_usd: number | null = null;

  if (prefix != null) {
    if (warm) {
      const cached = Math.min(prefix, currentCache?.prefix_tokens ?? prefix);
      const uncached = Math.max(0, prefix - cached);
      stay_usd = estimateCallUsd(args.current, {
        uncached_input: uncached,
        cached_input: cached,
        output: 0,
      });
      notes.push("stay assumes warm cache read on current model");
    } else {
      stay_usd = estimateCallUsd(args.current, {
        uncached_input: prefix,
        cached_input: 0,
        output: 0,
      });
      notes.push("stay assumes cold cache on current model");
    }

    if (sameModel) {
      switch_usd = stay_usd;
      notes.push("candidate is current model");
    } else {
      // Another model cannot reuse this model's cache.
      const write =
        candidatePricing.cache.write_premium && candidatePricing.cache_creation != null
          ? (prefix / 1_000_000) * candidatePricing.cache_creation
          : 0;
      const base = estimateCallUsd(args.candidate, {
        uncached_input: prefix,
        cached_input: 0,
        output: 0,
      });
      switch_usd = base == null ? null : base + write;
      notes.push("switch assumes full uncached input on candidate (no shared cache across models)");
      if (write > 0) notes.push("includes documented cache-creation premium");
      else notes.push("candidate has no cache-write premium in pricing.json");
    }
  } else {
    notes.push("prefix_tokens unknown; stay/switch estimates unavailable");
  }

  const premium_usd =
    stay_usd != null && switch_usd != null ? switch_usd - stay_usd : null;

  return {
    stay_usd,
    switch_usd,
    premium_usd,
    prefix_tokens: prefix,
    cache_warm: warm,
    cache_age_ms: currentCache ? now - currentCache.last_compatible_at_ms : null,
    stay_assumes_cache_read: warm && !sameModel ? false : warm,
    switch_assumes_cache_write: !sameModel && !!candidatePricing.cache.write_premium,
    notes,
  };
}
