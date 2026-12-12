import type { ModelRef } from "../types.js";
import { loadPricing } from "./pricing.js";

/**
 * Map provider-reported identity to a pricing/policy model ref.
 * Prefers exact keys in pricing.json; falls back to provider/modelId.
 */
export function pricingRefFromActual(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  fallback: ModelRef,
): ModelRef {
  if (!provider || !modelId) return fallback;
  const candidates = [
    `${provider}/${modelId}`,
    // Groq sometimes reports model as openai/gpt-oss-20b already
    modelId.includes("/") ? modelId : null,
    modelId.startsWith(`${provider}/`) ? modelId : null,
  ].filter(Boolean) as string[];

  const table = loadPricing();
  if (provider === "openrouter" && fallback.endsWith(":free") && fallback === `${provider}/${modelId}:free` && fallback in table.models) return fallback;
  for (const c of candidates) {
    if (c in table.models) return c as ModelRef;
  }
  // Prefer known pool refs that share the model id suffix
  for (const key of Object.keys(table.models)) {
    if (key.endsWith(`/${modelId}`) || key === modelId || key.endsWith(modelId)) {
      return key as ModelRef;
    }
  }
  return `${provider}/${modelId}` as ModelRef;
}

export function tierOfModel(
  tiers: Record<string, string>,
  model: ModelRef,
): number {
  for (const [t, m] of Object.entries(tiers)) {
    if (m === model) return Number(t);
  }
  return 0;
}

export function parseRef(ref: ModelRef): { provider: string; id: string } {
  const i = ref.indexOf("/");
  if (i < 0) return { provider: ref, id: ref };
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

export function sameProvider(a: ModelRef, b: ModelRef): boolean {
  return parseRef(a).provider === parseRef(b).provider;
}
