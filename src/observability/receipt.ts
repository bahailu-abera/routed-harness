import type { ChildUsageRollup } from "../context/session-state.js";
import { pricingRefFromActual } from "../economics/model-ref.js";
import { estimateCallUsd } from "../economics/pricing.js";
import type { DecisionRecord, ModelRef } from "../types.js";

export interface TaskReceipt {
  task_id: string;
  model_mix: Record<string, number>;
  total_estimated_usd: number | null;
  uncached_input_usd: number | null;
  cached_input_usd: number | null;
  output_usd: number | null;
  cache_hit_rate: number | null;
  switches: number;
  median_latency_ms: number | null;
  wall_clock_ms: number | null;
  pinned_A_estimate_usd: number | null;
  pinned_A_label: "estimate_not_observed";
  decisions: number;
  child_cost_usd: number | null;
  child_tasks: number;
  budget_spend_usd: number | null;
}

export function buildReceipt(
  task_id: string,
  records: DecisionRecord[],
  pinnedAModel: ModelRef,
  wall_clock_ms: number | null,
  child_rollups: ChildUsageRollup[] = [],
): TaskReceipt {
  const mix: Record<string, number> = {};
  let switches = 0;
  let cached = 0;
  let uncached = 0;
  const latencies: number[] = [];
  let total: number | null = 0;
  let uncachedUsd: number | null = 0;
  let cachedUsd: number | null = 0;
  let outputUsd: number | null = 0;
  let pinnedAUsd: number | null = 0;
  let sawUsage = false;

  for (const r of records) {
    const m =
      r.actual_provider && r.actual_model
        ? pricingRefFromActual(r.actual_provider, r.actual_model, r.authorized.model)
        : (r.actual_model ?? r.authorized.model);
    mix[m] = (mix[m] ?? 0) + 1;
    if (r.authorized.switched) switches += 1;
    if (r.latency_ms != null) latencies.push(r.latency_ms);

    const u = r.actual_usage;
    if (u) {
      sawUsage = true;
      if (u.cached_input != null) cached += u.cached_input;
      if (u.uncached_input != null) uncached += u.uncached_input;
      if (u.cache_write != null) uncached += u.cache_write;

      const costKey = pricingRefFromActual(
        r.actual_provider,
        r.actual_model,
        r.authorized.model,
      );
      const callCost = estimateCallUsd(costKey, {
        uncached_input: u.uncached_input,
        cached_input: u.cached_input,
        output: u.output,
        cache_write: u.cache_write,
        reasoning: u.reasoning,
      });
      if (callCost != null && total != null) total += callCost;
      else if (callCost == null) total = null;

      const uOnly = estimateCallUsd(costKey, { uncached_input: u.uncached_input, cache_write: u.cache_write });
      const cOnly = estimateCallUsd(costKey, { cached_input: u.cached_input });
      const oOnly = estimateCallUsd(costKey, { output: u.output });
      if (uOnly != null && uncachedUsd != null) uncachedUsd += uOnly;
      if (cOnly != null && cachedUsd != null) cachedUsd += cOnly;
      if (oOnly != null && outputUsd != null) outputUsd += oOnly;

      const inputAll =
        u.uncached_input != null || u.cached_input != null
          ? (u.uncached_input ?? 0) + (u.cached_input ?? 0) + (u.cache_write ?? 0)
          : null;
      const aCost = estimateCallUsd(pinnedAModel, {
        uncached_input: inputAll,
        cached_input: 0,
        output: u.output,
      });
      if (aCost != null && pinnedAUsd != null) pinnedAUsd += aCost;
      else if (aCost == null) pinnedAUsd = null;
    } else {
      total = null;
      pinnedAUsd = null;
    }
  }

  let childCost: number | null = 0;
  for (const c of child_rollups) {
    if (c.estimated_cost_usd != null && childCost != null) childCost += c.estimated_cost_usd;
    else if (c.estimated_cost_usd == null) childCost = null;
    if (c.model) mix[`child:${c.model}`] = (mix[`child:${c.model}`] ?? 0) + 1;
    if (c.latency_ms != null) latencies.push(c.latency_ms);
  }
  if (child_rollups.length === 0) childCost = 0;

  if (total != null && childCost != null) total += childCost;
  else if (childCost == null) total = null;

  latencies.sort((a, b) => a - b);
  const median =
    latencies.length === 0
      ? null
      : latencies.length % 2 === 1
        ? latencies[(latencies.length - 1) / 2]!
        : (latencies[latencies.length / 2 - 1]! + latencies[latencies.length / 2]!) / 2;

  const denom = cached + uncached;
  return {
    task_id,
    model_mix: mix,
    total_estimated_usd: sawUsage || total !== 0 || child_rollups.length > 0 ? total : null,
    uncached_input_usd: uncachedUsd,
    cached_input_usd: cachedUsd,
    output_usd: outputUsd,
    cache_hit_rate: denom > 0 ? cached / denom : null,
    switches,
    median_latency_ms: median,
    wall_clock_ms,
    pinned_A_estimate_usd: pinnedAUsd,
    pinned_A_label: "estimate_not_observed",
    decisions: records.length,
    child_cost_usd: childCost,
    child_tasks: child_rollups.length,
    budget_spend_usd: total,
  };
}
