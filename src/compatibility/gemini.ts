/**
 * Narrow Gemini thought-signature compatibility for cross-provider tool replay.
 *
 * Google documents `skip_thought_signature_validator` for historical functionCall
 * parts transferred from models that do not emit Gemini thought signatures.
 * Pi 1.8.0 strips foreign signatures in google-shared resolveThoughtSignature(),
 * so unsigned FC parts hit Gemini 3 as 400s. We repair the serialized native
 * Google Generative AI payload in before_provider_request only.
 *
 * With registerVirtualModel, ctx.model remains the virtual model (api=pi-virtual)
 * during before_provider_request — resolve the physical Google target from the
 * last route decision / payload shape, never assume ctx.model is physical.
 *
 * Docs: https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures
 * Sentinel Base64 (TYPE_BYTES): c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=
 *
 * Warning: Google states the sentinel can negatively affect reasoning performance.
 */

export const SKIP_THOUGHT_SIGNATURE_LITERAL = "skip_thought_signature_validator";

/** Base64 encoding of the literal sentinel (Google TYPE_BYTES / Pi base64 check). */
export const SKIP_THOUGHT_SIGNATURE_B64 = "c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=";

export interface CompatibilityRepairStats {
  compatibility_repair_applied: boolean;
  physical_provider: string | null;
  physical_model: string | null;
  repaired_function_call_count: number;
  original_signature_preserved: number;
  parallel_groups_seen: number;
  transport: "google-generative-ai" | "skipped" | "unknown";
  response_status: number | null;
  notes: string[];
}

export function emptyRepairStats(): CompatibilityRepairStats {
  return {
    compatibility_repair_applied: false,
    physical_provider: null,
    physical_model: null,
    repaired_function_call_count: 0,
    original_signature_preserved: 0,
    parallel_groups_seen: 0,
    transport: "unknown",
    response_status: null,
    notes: [],
  };
}

export function isNativeGoogleGenerativeAiModel(model: {
  provider?: string;
  api?: string;
  id?: string;
} | null | undefined): boolean {
  if (!model) return false;
  if (model.provider !== "google") return false;
  const api = String(model.api ?? "").toLowerCase();
  // Issue #4032: do not apply Vertex-shared conversion tricks to Vertex.
  if (api.includes("vertex")) return false;
  // Native Gemini Developer API transports used by Pi google provider.
  if (api === "" || api.includes("google-generative-ai") || api.includes("gemini")) {
    return true;
  }
  // Fall back: google provider without vertex in api id.
  return !api.includes("vertex");
}

export function isGoogleGenerativeAiPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as Record<string, unknown>;
  // Pi google-generative-ai buildParams → { model, contents, config }
  if (!Array.isArray(p.contents)) return false;
  if (typeof p.model !== "string") return false;
  // OpenAI-style payloads use messages[], not contents[]
  if (Array.isArray(p.messages)) return false;
  return true;
}

function getSignature(part: Record<string, unknown>): string | undefined {
  const a = part.thoughtSignature;
  const b = part.thought_signature;
  if (typeof a === "string" && a.length > 0) return a;
  if (typeof b === "string" && b.length > 0) return b;
  return undefined;
}

function setSignature(part: Record<string, unknown>, value: string): void {
  // Pi/@google/genai use camelCase on the SDK params object.
  part.thoughtSignature = value;
  // Keep snake_case in sync if it was already present.
  if ("thought_signature" in part) {
    part.thought_signature = value;
  }
}

function isFunctionCallPart(part: unknown): part is Record<string, unknown> {
  if (!part || typeof part !== "object") return false;
  const p = part as Record<string, unknown>;
  return typeof p.functionCall === "object" && p.functionCall !== null;
}

function isSentinel(sig: string): boolean {
  return sig === SKIP_THOUGHT_SIGNATURE_LITERAL || sig === SKIP_THOUGHT_SIGNATURE_B64;
}

/**
 * Repair missing thought signatures on foreign/historical functionCall parts.
 *
 * Parallel FC groups: only the first call requires a signature (Google docs).
 * We never inject into FC2+ of a parallel group. We never overwrite genuine
 * signatures. Idempotent if the sentinel is already present.
 */
export function repairGeminiThoughtSignatures(
  payload: unknown,
  meta?: { provider?: string | null; model?: string | null },
): { payload: unknown; stats: CompatibilityRepairStats } {
  const stats = emptyRepairStats();
  stats.physical_provider = meta?.provider ?? null;
  stats.physical_model = meta?.model ?? null;

  if (!isGoogleGenerativeAiPayload(payload)) {
    stats.transport = "skipped";
    stats.notes.push("not_native_google_generative_ai_payload");
    return { payload, stats };
  }

  stats.transport = "google-generative-ai";
  const original = payload as {
    model: string;
    contents: Array<{ role?: string; parts?: unknown[] }>;
    config?: Record<string, unknown>;
    [key: string]: unknown;
  };
  if (!stats.physical_model) stats.physical_model = original.model;

  // Deep-clone contents only. Never structuredClone the full payload: Google's
  // config.abortSignal must remain the live AbortSignal reference.
  const contents = structuredClone(original.contents);

  for (const content of contents) {
    const parts = content.parts;
    if (!Array.isArray(parts)) continue;

    let i = 0;
    while (i < parts.length) {
      const part = parts[i];
      if (!isFunctionCallPart(part)) {
        i += 1;
        continue;
      }

      // Collect consecutive functionCall parts = one parallel group / step.
      const groupStart = i;
      while (i < parts.length && isFunctionCallPart(parts[i])) i += 1;
      const group = parts.slice(groupStart, i) as Record<string, unknown>[];
      stats.parallel_groups_seen += 1;

      const first = group[0]!;
      const existing = getSignature(first);
      if (existing) {
        if (isSentinel(existing)) {
          // Already repaired — idempotent.
          stats.notes.push("sentinel_already_present");
        } else {
          stats.original_signature_preserved += 1;
        }
        // Do not touch remaining parallel members (may legitimately omit signatures).
        continue;
      }

      // First FC unsigned → treat as historical/foreign transfer; apply sentinel.
      setSignature(first, SKIP_THOUGHT_SIGNATURE_B64);
      stats.repaired_function_call_count += 1;
      stats.compatibility_repair_applied = true;
    }
  }

  if (stats.compatibility_repair_applied) {
    stats.notes.push(
      "applied_skip_thought_signature_validator_b64;may_degrade_gemini_reasoning",
    );
  }

  // Preserve config (incl. abortSignal) and any other top-level fields by reference.
  const root = { ...original, contents };
  return { payload: root, stats };
}

/** Last repair stats for correlation into decision records (process-local). */
let lastStats: CompatibilityRepairStats = emptyRepairStats();

export function getLastCompatibilityStats(): CompatibilityRepairStats {
  return { ...lastStats, notes: [...lastStats.notes] };
}

export function recordCompatibilityStats(stats: CompatibilityRepairStats): void {
  lastStats = { ...stats, notes: [...stats.notes] };
}

export function recordCompatibilityResponseStatus(status: number): void {
  lastStats = { ...lastStats, response_status: status };
}
