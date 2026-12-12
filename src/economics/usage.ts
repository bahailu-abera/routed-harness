import type { NormalizedUsage } from "../types.js";

/**
 * Normalize provider / Pi usage into mutually exclusive buckets.
 * Never invents counts; missing fields become null and are listed in unknown_fields.
 *
 * Two dialects:
 *
 * 1. **Pi Usage** (`@earendil-works/pi-ai` Usage): `input` is already *uncached*
 *    input. `cacheRead` / `cacheWrite` are separate. Telemetry: "usage.input" =
 *    "Uncached input tokens." Do **not** subtract cacheRead from input.
 *
 * 2. **Raw OpenAI-style** totals: `prompt_tokens` / `input_tokens` often include
 *    cached tokens. When a cached_* field is present, uncached = total − cached.
 *
 * Reasoning tokens (Pi): subset of `output` when reported; we record the
 * breakdown but pricing must not double-count when billed as output.
 */

export type UsageDialect = "pi" | "openai_total" | "unknown";

export function detectUsageDialect(raw: Record<string, unknown>): UsageDialect {
  // Pi assistant message usage always carries cacheRead/cacheWrite keys (numbers),
  // and usually a nested cost object with the same shape.
  const hasPiCacheKeys = "cacheRead" in raw || "cacheWrite" in raw;
  const cost = raw.cost;
  const hasPiCost =
    !!cost &&
    typeof cost === "object" &&
    ("cacheRead" in (cost as object) || "cacheWrite" in (cost as object));
  if (hasPiCacheKeys || hasPiCost) return "pi";

  const hasOpenAiTotal =
    "prompt_tokens" in raw ||
    "input_tokens" in raw ||
    "promptTokens" in raw ||
    ("input" in raw && ("cached_tokens" in raw || "cache_read_tokens" in raw));
  if (hasOpenAiTotal) return "openai_total";

  return "unknown";
}

export function normalizeUsage(raw: Record<string, unknown> | null | undefined): NormalizedUsage {
  if (!raw || typeof raw !== "object") {
    return {
      uncached_input: null,
      cached_input: null,
      cache_write: null,
      output: null,
      reasoning: null,
      raw: {},
      unknown_fields: ["usage"],
      dialect: "unknown",
    };
  }

  const num = (...keys: string[]): number | null => {
    for (const k of keys) {
      const v = raw[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    }
    return null;
  };

  const details =
    raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object"
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : {};

  const dialect = detectUsageDialect(raw);

  const cached =
    num("cached_input", "cached_tokens", "cache_read_tokens", "cacheRead", "cache_read") ??
    (typeof details.cached_tokens === "number" ? details.cached_tokens : null);

  const cache_write = num("cache_write", "cacheWrite", "cache_creation_tokens", "cache_write_tokens");

  const inputField = num("input", "input_tokens", "prompt_tokens", "promptTokens");
  let uncached = num("uncached_input", "uncached_tokens");

  if (dialect === "pi") {
    // Pi: `input` is already uncached. Never subtract cacheRead.
    if (uncached == null) uncached = num("input");
  } else if (dialect === "openai_total") {
    // OpenAI-style: total input includes cached; derive uncached when possible.
    if (uncached == null && inputField != null && cached != null) {
      uncached = Math.max(0, inputField - cached);
    } else if (uncached == null && inputField != null && cached == null) {
      const hasAnyCacheKey =
        "cached_tokens" in raw ||
        "cache_read_tokens" in raw ||
        "cacheRead" in raw ||
        "cached_tokens" in details;
      uncached = hasAnyCacheKey ? null : inputField;
    }
  } else {
    // Unknown shape: prefer explicit uncached; else treat lone input as uncached
    // only when no cache key exists under any name.
    if (uncached == null) {
      const hasAnyCacheKey =
        "cached_tokens" in raw ||
        "cache_read_tokens" in raw ||
        "cacheRead" in raw ||
        "cache_read" in raw ||
        "cached_tokens" in details;
      if (inputField != null && !hasAnyCacheKey) uncached = inputField;
      else if (inputField != null && cached != null) {
        // Ambiguous total-vs-uncached: leave null rather than invent a split.
        uncached = null;
      }
    }
  }

  const output = num("output", "output_tokens", "completion_tokens", "completionTokens");
  const reasoning = num("reasoning", "reasoning_tokens", "thinking_tokens");

  const unknown_fields: string[] = [];
  if (uncached == null) unknown_fields.push("uncached_input");
  if (
    cached == null &&
    ("cache_read_tokens" in raw || "cached_tokens" in raw || "cacheRead" in raw)
  ) {
    unknown_fields.push("cached_input");
  }
  if (output == null) unknown_fields.push("output");

  return {
    uncached_input: uncached,
    cached_input: cached,
    cache_write,
    output,
    reasoning,
    raw: { ...raw },
    unknown_fields,
    dialect,
  };
}

/**
 * Regression: a provider that renamed cached_tokens → cache_read_tokens must
 * still populate cached_input, never dump the whole prompt into uncached_input.
 */
export function cachedFieldIsHonored(raw: Record<string, unknown>): boolean {
  const n = normalizeUsage(raw);
  if ("cache_read_tokens" in raw && typeof raw.cache_read_tokens === "number") {
    return n.cached_input === raw.cache_read_tokens;
  }
  if ("cached_tokens" in raw && typeof raw.cached_tokens === "number") {
    return n.cached_input === raw.cached_tokens;
  }
  return true;
}

/** Observed Pi 1.8.0 Usage object from traces/compat-g2g.jsonl (phantom-cache-bill). */
export const PI_COMPAT_G2G_USAGE_FIXTURE = {
  input: 253,
  output: 11,
  cacheRead: 1024,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 1288,
} as const;
