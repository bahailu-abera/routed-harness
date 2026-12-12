/**
 * Copperline routing extension for Pi 1.8.0.
 *
 * Loads as: pi -e ./src/extension/index.ts --model copperline/auto
 *
 * Routing uses registerVirtualModel. Policy authorizes; engines only recommend.
 * Cross-provider switches execute per-call. Gemini thought-signature gaps for
 * foreign tool replay are repaired in before_provider_request (native Google only).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { globalCacheTracker } from "../economics/cache.js";
import {
  emptyRepairStats,
  getLastCompatibilityStats,
  isGoogleGenerativeAiPayload,
  isNativeGoogleGenerativeAiModel,
  recordCompatibilityResponseStatus,
  recordCompatibilityStats,
  repairGeminiThoughtSignatures,
} from "../compatibility/gemini.js";
import { estimateStayVsSwitch } from "../economics/estimate.js";
import { parseRef, pricingRefFromActual } from "../economics/model-ref.js";
import { estimateCallUsd } from "../economics/pricing.js";
import { normalizeUsage } from "../economics/usage.js";
import { createEngine } from "../engines/weighted.js";
import {
  complexityFromText,
  looksLikeCommandFailure,
  looksLikeTestFailure,
  pathsFromToolArgs,
  sensitiveFromPaths,
} from "../engines/signals.js";
import { DecisionLog } from "../observability/decision-log.js";
import { buildReceipt } from "../observability/receipt.js";
import { computeFloor } from "../policy/enforce.js";
import { resolveConfigDir } from "../config/resolve-dir.js";
import { applyProviderFailureToRecord } from "../policy/provider-errors.js";
import { loadModelsConfig, loadPolicy } from "../policy/load.js";
import { decide, RoutingBlockedError } from "../router/decide.js";
import { globalSessionStore } from "../context/session-state.js";
import { isForceSequenceAllowed } from "./force-sequence.js";
import { trustedSubagentDepth } from "./subagent.js";
import type { Effort, ModelRef } from "../types.js";

export { isForceSequenceAllowed } from "./force-sequence.js";

type PiApi = {
  registerVirtualModel: (def: Record<string, unknown>) => void;
  registerCommand: (name: string, opts: Record<string, unknown>) => void;
  registerTool?: (def: Record<string, unknown>) => void;
  on: (event: string, handler: (...args: never[]) => unknown) => void;
  appendUsage?: (record: Record<string, unknown>) => void;
  setModel?: (model: unknown) => Promise<boolean>;
};

type RouteCtx = {
  modelRegistry: {
    find: (provider: string, id: string) => { provider: string; id: string; api?: string } | undefined;
  };
  model?: { provider?: string; id?: string; api?: string };
  getContextUsage?: () => { tokens?: number | null } | undefined;
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
  };
  ui?: {
    notify?: (msg: string, level?: string) => void;
    setStatus?: (id: string, text: string) => void;
  };
};

/** Experiment-only forced physical refs, e.g. groq,google,groq — still floor-checked. */
function forcedSequenceRefs(modelsCfg: {
  pool: Record<string, { ref: string }>;
}): ModelRef[] | null {
  if (!isForceSequenceAllowed()) return null;
  const raw = process.env.COPPERLINE_FORCE_SEQUENCE?.trim();
  if (!raw) return null;
  const map: Record<string, ModelRef> = {
    groq: modelsCfg.pool.economy.ref as ModelRef,
    economy: modelsCfg.pool.economy.ref as ModelRef,
    google: modelsCfg.pool.strong.ref as ModelRef,
    gemini: modelsCfg.pool.strong.ref as ModelRef,
    strong: modelsCfg.pool.strong.ref as ModelRef,
  };
  return raw.split(",").map((tok) => {
    const t = tok.trim().toLowerCase();
    return map[t] ?? (tok.trim() as ModelRef);
  });
}

function findPhysical(ctx: RouteCtx, ref: ModelRef) {
  const { provider, id } = parseRef(ref);
  return ctx.modelRegistry.find(provider, id);
}

/** Pi 1.8.0 ReadonlySessionManager exposes getSessionId(). */
function sessionIdFrom(ctx: RouteCtx): string {
  const sm = ctx.sessionManager;
  if (sm && typeof sm.getSessionId === "function") {
    try {
      const id = sm.getSessionId();
      if (id) return id;
    } catch {
      // fall through
    }
  }
  return process.env.COPPERLINE_SESSION_ID ?? "unknown-session";
}

async function awaitProviderBackoff(
  store: { provider_backoff_until_ms: Map<string, number> },
  model: ModelRef,
): Promise<void> {
  const until = store.provider_backoff_until_ms.get(model);
  if (until == null) return;
  const wait = until - Date.now();
  if (wait <= 0) {
    store.provider_backoff_until_ms.delete(model);
    return;
  }
  await new Promise((r) => setTimeout(r, wait));
  store.provider_backoff_until_ms.delete(model);
}

export default function copperlineRouter(pi: PiApi): void {
  const configDir = resolveConfigDir();
  const policy = loadPolicy(configDir);
  const models = loadModelsConfig(configDir);
  const engineName =
    process.env.COPPERLINE_ENGINE === "weighted" || process.env.COPPERLINE_ENGINE === "rules"
      ? process.env.COPPERLINE_ENGINE
      : policy.engine;
  const engine = createEngine(engineName);
  const strong = models.pool.strong.ref as ModelRef;
  const log = new DecisionLog(
    DecisionLog.defaultPath(process.env.COPPERLINE_TASK_ID ?? "local"),
  );
  const forceSeq = forcedSequenceRefs(models);
  let forceSeqIndex = 0;

  // Child agents (trusted depth >= 1) must not register the subtask tool.
  if (typeof pi.registerTool === "function" && trustedSubagentDepth() < 1) {
    import("./subagent.js")
      .then((m) =>
        m.registerSubtaskTool(pi as never, {
          onChildComplete: (rollup) => {
            const psid = process.env.COPPERLINE_SESSION_ID;
            if (!psid) return;
            const store = globalSessionStore.getOrCreate(
              psid,
              process.env.COPPERLINE_TASK_ID ?? psid,
            );
            store.child_rollups.push(rollup);
            if (rollup.estimated_cost_usd != null) {
              store.spend_usd += rollup.estimated_cost_usd;
            }
            globalSessionStore.persist(psid);
          },
        }),
      )
      .catch((err: unknown) => {
        console.error("copperline: subtask tool not registered", err);
      });
  }

  pi.registerVirtualModel({
    provider: models.virtual_model.provider,
    id: models.virtual_model.id,
    name: models.virtual_model.name,
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 200_000,
    maxTokens: 16_384,
    async route(
      request: {
        reason: string;
        thinkingLevel: string;
        state?: {
          previous_model: ModelRef | null;
          previous_tier: number | null;
          calls_since_switch: number;
          deferred_target?: ModelRef | null;
        };
        messages: Array<{ role: string; content?: unknown; toolName?: string; isError?: boolean }>;
        previous?: { model: { provider: string; id: string }; thinkingLevel?: string };
      },
      ctx: RouteCtx,
    ) {
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid, process.env.COPPERLINE_TASK_ID ?? sid);
      process.env.COPPERLINE_SESSION_ID = sid;

      const signals = store.signals;
      signals.context_tokens = ctx.getContextUsage?.()?.tokens ?? signals.context_tokens;
      signals.turn_index += 1;
      signals.calls_since_switch =
        request.state?.calls_since_switch ?? store.signals.calls_since_switch;

      for (let i = request.messages.length - 1; i >= 0; i--) {
        const msg = request.messages[i]!;
        if (msg.role === "user") {
          const c = msg.content;
          signals.latest_user_text =
            typeof c === "string"
              ? c
              : Array.isArray(c)
                ? c
                    .map((b: { type?: string; text?: string }) =>
                      b.type === "text" ? (b.text ?? "") : "",
                    )
                    .join("\n")
                : "";
          signals.task_complexity = complexityFromText(signals.latest_user_text);
          break;
        }
      }

      const previous_model =
        request.state?.previous_model ??
        (request.previous
          ? (`${request.previous.model.provider}/${request.previous.model.id}` as ModelRef)
          : store.previous_model);

      const { authorized, record } = decide({
        policy,
        engine,
        signals,
        session_id: sid,
        task_id: store.task_id,
        previous_model,
        previous_tier: request.state?.previous_tier ?? store.previous_tier,
        routing_enabled: store.routing_enabled,
        tracker: globalCacheTracker,
        unavailable_models: store.unavailable_models,
        spend_so_far_usd: store.spend_usd,
        route_reason: request.reason,
      });

      // Experiment force sequence: may override dwell/engine, but never below mandatory floor.
      // After override, recompute stay/switch cost + explanation for the *executed* model.
      if (forceSeq && forceSeqIndex < forceSeq.length) {
        const forced = forceSeq[forceSeqIndex]!;
        const forcedTier =
          Number(Object.entries(policy.tiers).find(([, m]) => m === forced)?.[0] ?? "0");
        const { floor } = computeFloor(policy, signals);
        if (forcedTier >= floor || forced === authorized.model) {
          if (forced !== authorized.model) {
            const switched = previous_model !== forced;
            authorized.rules_applied.push(`force_sequence:${forced}`);
            authorized.switched = switched;
            authorized.model = forced;
            authorized.tier = forcedTier || authorized.tier;
            authorized.cost = estimateStayVsSwitch({
              session_id: sid,
              current: previous_model ?? forced,
              candidate: forced,
              prefix_tokens: signals.context_tokens,
              tracker: globalCacheTracker,
            });
            authorized.explanation = switched
              ? `Force-sequence switch to ${forced} (tier ${authorized.tier}); floor=${floor}; engine suggested ${record.recommendation.model}.`
              : `Force-sequence stay on ${forced} (tier ${authorized.tier}); floor=${floor}.`;
            record.authorized = authorized;
          }
          forceSeqIndex += 1;
        } else {
          record.errors.push(
            `force_sequence_blocked_by_floor:${forced}:need_tier>=${floor}`,
          );
        }
      }

      store.deferred_target = null;

      const physical = findPhysical(ctx, authorized.model);
      if (!physical) {
        record.errors.push(`model_not_in_catalog:${authorized.model}`);
        store.unavailable_models.add(authorized.model);
        throw new RoutingBlockedError(
          `Copperline: authorized model ${authorized.model} not in catalog`,
          `model_not_in_catalog:${authorized.model}`,
        );
      }

      store.pending = record;
      store.pending_started_at_ms = Date.now();
      store.previous_model = authorized.model;
      store.previous_tier = authorized.tier;
      const calls_since_switch = authorized.switched
        ? 0
        : (signals.calls_since_switch ?? 0) + 1;
      store.signals.calls_since_switch = calls_since_switch;

      // Honor Retry-After / exponential backoff before re-hitting the same model.
      await awaitProviderBackoff(store, authorized.model);

      globalSessionStore.persist(sid);

      ctx.ui?.setStatus?.(
        "copperline",
        `route: ${authorized.model} t${authorized.tier}${authorized.switched ? " (switch)" : ""}`,
      );

      return {
        model: physical,
        thinkingLevel: authorized.effort as Effort,
        state: {
          previous_model: authorized.model,
          previous_tier: authorized.tier,
          calls_since_switch,
        },
      };
    },
  });

  // Gemini thought-signature repair for cross-provider tool replay (native Google only).
  // Note: with virtual models, ctx.model stays copperline/auto (api=pi-virtual); the
  // physical target is the last route decision in session store (+ payload shape).
  pi.on(
    "before_provider_request",
    ((event: { payload: unknown }, ctx: RouteCtx) => {
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid);
      const authorizedRef = store.pending?.authorized.model ?? store.previous_model;
      const physical = authorizedRef ? findPhysical(ctx, authorizedRef) : undefined;
      const model = physical ?? ctx.model;

      const isNative =
        isNativeGoogleGenerativeAiModel(model) ||
        // Fallback when registry lookup fails but payload is already Google GenAI-shaped
        // and the authorized ref is our google pool model (never Vertex in this repo).
        (!!authorizedRef &&
          authorizedRef.startsWith("google/") &&
          !String(model?.api ?? "").includes("vertex") &&
          isGoogleGenerativeAiPayload(event.payload));

      if (!isNative) {
        recordCompatibilityStats({
          ...emptyRepairStats(),
          physical_provider: model?.provider ?? ctx.model?.provider ?? null,
          physical_model: model?.id ?? ctx.model?.id ?? null,
          transport: "skipped",
          notes: ["non_native_google_transport"],
        });
        return;
      }

      const { payload, stats } = repairGeminiThoughtSignatures(event.payload, {
        provider: model?.provider ?? "google",
        model: model?.id ?? authorizedRef?.replace(/^google\//, "") ?? null,
      });
      if (ctx.model?.api === "pi-virtual") {
        stats.notes.push("resolved_via_virtual_route");
      }
      recordCompatibilityStats(stats);
      return payload;
    }) as never,
  );

  pi.on(
    "after_provider_response",
    ((event: { status: number }, ctx: RouteCtx) => {
      recordCompatibilityResponseStatus(event.status);
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid);
      store.last_provider_http_status = event.status;
    }) as never,
  );

  // Tool results → session signals (with proper resets for de-escalation)
  pi.on(
    "tool_result",
    ((
      event: {
        toolName: string;
        isError?: boolean;
        content?: unknown;
        args?: Record<string, unknown>;
        input?: Record<string, unknown>;
      },
      ctx: RouteCtx,
    ) => {
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid);
      const text =
        typeof event.content === "string"
          ? event.content
          : JSON.stringify(event.content ?? "");
      store.signals.last_tool_names = [
        ...store.signals.last_tool_names.slice(-20),
        event.toolName,
      ];

      const toolArgs = (event.args ?? event.input ?? {}) as Record<string, unknown>;
      const paths = pathsFromToolArgs(toolArgs);
      store.signals.sensitive_paths_seen = [
        ...new Set([...store.signals.sensitive_paths_seen, ...sensitiveFromPaths(paths)]),
      ];

      for (const p of paths) {
        if (event.toolName === "edit" || event.toolName === "write") {
          const n = (store.edit_paths.get(p) ?? 0) + 1;
          store.edit_paths.set(p, n);
          store.signals.repeated_edits = Math.max(...store.edit_paths.values(), 0);
        }
      }

      if (looksLikeCommandFailure(event.toolName, !!event.isError, text)) {
        store.signals.failed_commands += 1;
        store.signals.clean_turns = 0;
        store.signals.stalled_turns += 1;
      } else if (looksLikeTestFailure(text)) {
        store.signals.failing_tests += 1;
        store.signals.clean_turns = 0;
        store.signals.stalled_turns += 1;
      } else if (!event.isError && /\b(PASS|passed|\bok\b|tests?\s+passed)\b/i.test(text)) {
        store.signals.successful_verifications += 1;
        store.signals.clean_turns += 1;
        store.signals.stalled_turns = 0;
        store.signals.failing_tests = 0;
        store.signals.failed_commands = 0;
      } else if (!event.isError) {
        // Successful non-test tool progress clears stall, but not failure counters
        // until verification succeeds.
        store.signals.stalled_turns = 0;
      }
    }) as never,
  );

  pi.on(
    "message_end",
    ((
      event: {
        message?: {
          role?: string;
          provider?: string;
          model?: string;
          usage?: Record<string, unknown>;
          stopReason?: string;
          error?: unknown;
          errorMessage?: string;
        };
      },
      ctx: RouteCtx,
    ) => {
      const msg = event.message;
      if (!msg || msg.role !== "assistant") return;
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid);
      const pending = store.pending;
      if (!pending) return;

      const usage = normalizeUsage(msg.usage ?? null);
      pending.actual_provider = msg.provider ?? null;
      pending.actual_model = msg.model ?? null;
      pending.actual_usage = usage;

      if (store.pending_started_at_ms != null) {
        pending.latency_ms = Date.now() - store.pending_started_at_ms;
      }

      const costKey = pricingRefFromActual(
        pending.actual_provider,
        pending.actual_model,
        pending.authorized.model,
      );
      pending.estimated_cost_usd = estimateCallUsd(costKey, {
        uncached_input: usage.uncached_input,
        cached_input: usage.cached_input,
        cache_write: usage.cache_write,
        output: usage.output,
        reasoning: usage.reasoning,
      });
      if (pending.estimated_cost_usd != null) {
        store.spend_usd += pending.estimated_cost_usd;
      }

      const compat = getLastCompatibilityStats();
      const httpStatus =
        store.last_provider_http_status ?? compat.response_status ?? null;
      pending.compatibility = {
        compatibility_repair_applied: compat.compatibility_repair_applied,
        physical_provider: pending.actual_provider ?? compat.physical_provider,
        physical_model: pending.actual_model ?? compat.physical_model,
        repaired_function_call_count: compat.repaired_function_call_count,
        original_signature_preserved: compat.original_signature_preserved,
        response_status: httpStatus,
        notes: compat.notes,
      };

      applyProviderFailureToRecord({
        policy,
        store,
        session_id: sid,
        pending,
        httpStatus,
        stopReason: msg.stopReason ?? null,
        error: { message: msg.errorMessage, error: msg.error },
      });

      const prefix =
        (usage.uncached_input ?? 0) + (usage.cached_input ?? 0) ||
        store.signals.context_tokens ||
        0;
      // Don't poison cache tracker with zero-token failed calls.
      if (pending.outcome !== "provider_error") {
        globalCacheTracker.recordCall(sid, pending.authorized.model, prefix);
      }

      store.records.push(pending);
      log.append(pending);
      store.pending = null;
      store.pending_started_at_ms = null;
      store.last_provider_http_status = null;
      globalSessionStore.persist(sid);
    }) as never,
  );

  pi.on(
    "session_compact",
    ((_e: unknown, ctx: RouteCtx) => {
      const sid = sessionIdFrom(ctx);
      globalCacheTracker.invalidateSession(sid);
    }) as never,
  );

  pi.on(
    "session_start",
    ((_e: unknown, ctx: RouteCtx) => {
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid, process.env.COPPERLINE_TASK_ID ?? sid);
      store.records = log.readSession(sid);
      process.env.COPPERLINE_SESSION_ID = sid;
    }) as never,
  );

  pi.on(
    "agent_settled",
    ((_e: unknown, ctx: RouteCtx) => {
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid);
      // Flush a pending call that never got message_end (hard provider abort).
      if (store.pending) {
        const pending = store.pending;
        applyProviderFailureToRecord({
          policy,
          store,
          session_id: sid,
          pending,
          httpStatus: store.last_provider_http_status,
          stopReason: "error",
          error: "flushed_on_agent_settled",
        });
        store.records.push(pending);
        log.append(pending);
        store.pending = null;
        store.pending_started_at_ms = null;
        store.last_provider_http_status = null;
        globalSessionStore.persist(sid);
      }
      const history = log.readSession(sid);
      if (history.length === 0 && store.child_rollups.length === 0) return;
      const receipt = buildReceipt(
        store.task_id,
        history,
        strong,
        Date.now() - store.started_at_ms,
        store.child_rollups,
      );
      const receiptPath = DecisionLog.defaultPath(store.task_id).replace(
        /\.jsonl$/,
        ".receipt.json",
      );
      mkdirSync(dirname(receiptPath), { recursive: true });
      writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    }) as never,
  );

  // Pi 1.8.0: handler(args: string, ctx)
  pi.registerCommand("route", {
    description: "Copperline routing status, why, on, off",
    handler: async (args: string, ctx: RouteCtx) => {
      const sid = sessionIdFrom(ctx);
      const store = globalSessionStore.getOrCreate(sid);
      const action = (args ?? "").trim().toLowerCase();

      if (action === "off") {
        store.routing_enabled = false;
        globalSessionStore.persist(sid);
        ctx.ui?.notify?.(
          `Routing OFF. Pinned to ${policy.pinned_when_disabled} (${policy.pinned_effort_when_disabled}).`,
          "info",
        );
        return;
      }
      if (action === "on") {
        store.routing_enabled = true;
        globalSessionStore.persist(sid);
        ctx.ui?.notify?.("Routing ON. Policy + engine will authorize each call.", "info");
        return;
      }
      if (action === "why") {
        const last = store.records.at(-1) ?? store.pending;
        if (!last) {
          ctx.ui?.notify?.("No routing decisions yet.", "info");
          return;
        }
        ctx.ui?.notify?.(
          [
            `Latest decision ${last.decision_id}`,
            `Engine ${last.engine_name}@${last.engine_version}: ${last.recommendation.reasoning}`,
            `Authorized: ${last.authorized.model} (tier ${last.authorized.tier})`,
            `Actual: ${last.actual_provider ?? "?"}/${last.actual_model ?? "?"}`,
            `Rules: ${last.authorized.rules_applied.join(", ")}`,
            `Stay est: ${last.authorized.cost.stay_usd ?? "unknown"} | Switch est: ${last.authorized.cost.switch_usd ?? "unknown"}`,
            `Spend: $${store.spend_usd.toFixed(6)} / ceiling $${policy.cost_ceiling_usd}`,
            `Cache warm: ${last.authorized.cost.cache_warm}`,
            `Latency: ${last.latency_ms ?? "unknown"} ms`,
            last.authorized.explanation,
            last.errors.length ? `Errors: ${last.errors.join("; ")}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          "info",
        );
        return;
      }

      const recent = store.records
        .slice(-5)
        .map(
          (r) =>
            `${r.ts} ${r.authorized.model} t${r.authorized.tier} actual=${r.actual_provider ?? "?"}/${r.actual_model ?? "?"} ${r.authorized.switched ? "SWITCH" : "stay"}`,
        )
        .join("\n");

      ctx.ui?.notify?.(
        [
          `Copperline router ${store.routing_enabled ? "ON" : "OFF"}`,
          `Policy ${policy.version} | engine ${engine.name}@${engine.version}`,
          `Session ${sid}`,
          `Previous: ${store.previous_model ?? "none"}`,
          `Spend: $${store.spend_usd.toFixed(6)} / $${policy.cost_ceiling_usd}`,
          `Deferred: ${store.deferred_target ?? "none"}`,
          `Recent:`,
          recent || "(none)",
        ].join("\n"),
        "info",
      );
    },
  });
}
