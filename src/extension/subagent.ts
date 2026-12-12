/**
 * Fresh-context sub-task tool. Spawns a child `pi -p` with a written spec only —
 * not the parent's conversation.
 *
 * Recursion is prevented via trusted env COPPERLINE_SUBAGENT_DEPTH (not model args).
 */

import { runBoundedChild } from "./bounded-child.js";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChildUsageRollup } from "../context/session-state.js";
import { pricingRefFromActual } from "../economics/model-ref.js";
import { estimateCallUsd } from "../economics/pricing.js";
import { normalizeUsage } from "../economics/usage.js";
import type { ModelRef } from "../types.js";

const MAX_DEPTH = 1;
const DEPTH_ENV = "COPPERLINE_SUBAGENT_DEPTH";

export interface SubtaskSpec {
  objective: string;
  relevant_files: string[];
  constraints: string[];
  expected_output: string;
  acceptance_criteria: string[];
  necessary_context: string;
}

export function formatSpec(spec: SubtaskSpec): string {
  return [
    "# Sub-task specification",
    "",
    "## Objective",
    spec.objective,
    "",
    "## Relevant files",
    ...spec.relevant_files.map((f) => `- ${f}`),
    "",
    "## Constraints",
    ...spec.constraints.map((c) => `- ${c}`),
    "",
    "## Expected output",
    spec.expected_output,
    "",
    "## Acceptance criteria",
    ...spec.acceptance_criteria.map((a) => `- ${a}`),
    "",
    "## Necessary context",
    spec.necessary_context,
    "",
    "Do not invent files outside the list. Return a concise result.",
    "Do not call copperline_subtask.",
  ].join("\n");
}

/** Trusted depth from environment — never trust model-supplied depth. */
export function trustedSubagentDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[DEPTH_ENV];
  const n = raw == null || raw === "" ? 0 : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function assertCanSpawnSubagent(env: NodeJS.ProcessEnv = process.env): void {
  const depth = trustedSubagentDepth(env);
  if (depth >= MAX_DEPTH) {
    throw new Error(`Sub-task refused: trusted recursion limit (depth=${depth})`);
  }
}

/** Aggregate child decision traces into a rollup for the parent receipt/budget. */
export function aggregateChildTraces(
  tracesDir: string,
  childTaskId: string,
  latency_ms: number | null,
): ChildUsageRollup {
  const path = resolve(tracesDir, `${childTaskId}.jsonl`);
  let estimated_cost_usd: number | null = 0;
  let decisions = 0;
  let model: ModelRef | null = null;
  let usage = null as ChildUsageRollup["usage"];

  if (existsSync(path)) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let row: {
        authorized?: { model?: string };
        actual_provider?: string | null;
        actual_model?: string | null;
        actual_usage?: Record<string, unknown> | null;
        estimated_cost_usd?: number | null;
      };
      try {
        row = JSON.parse(line) as typeof row;
      } catch {
        continue;
      }
      decisions += 1;
      const fallback = (row.authorized?.model ?? "unknown") as ModelRef;
      const ref = pricingRefFromActual(row.actual_provider, row.actual_model, fallback);
      model = ref;
      const norm = normalizeUsage(row.actual_usage ?? null);
      usage = norm;
      const cost =
        row.estimated_cost_usd ??
        estimateCallUsd(ref, {
          uncached_input: norm.uncached_input,
          cached_input: norm.cached_input,
          output: norm.output,
          reasoning: norm.reasoning,
        });
      if (cost != null && estimated_cost_usd != null) estimated_cost_usd += cost;
      else if (cost == null) estimated_cost_usd = null;
    }
  } else {
    estimated_cost_usd = null;
  }

  return {
    task_id: childTaskId,
    model,
    latency_ms,
    estimated_cost_usd,
    usage,
    decisions,
  };
}

export function registerSubtaskTool(
  pi: {
    registerTool: (def: Record<string, unknown>) => void;
    appendUsage?: (r: Record<string, unknown>) => void;
  },
  opts?: {
    onChildComplete?: (rollup: ChildUsageRollup) => void;
  },
): void {
  pi.registerTool({
    name: "copperline_subtask",
    label: "Copperline sub-task",
    description:
      "Delegate a bounded sub-task to a fresh Pi session with a written spec (no parent history).",
    parameters: {
      type: "object",
      properties: {
        objective: { type: "string" },
        relevant_files: { type: "array", items: { type: "string" } },
        constraints: { type: "array", items: { type: "string" } },
        expected_output: { type: "string" },
        acceptance_criteria: { type: "array", items: { type: "string" } },
        necessary_context: { type: "string" },
        model: { type: "string", description: "Optional provider/model override" },
      },
      required: ["objective", "expected_output"],
    },
    async execute(_id: string, params: SubtaskSpec & { model?: string }, signal?: AbortSignal) {
      try {
        assertCanSpawnSubagent(process.env);
      } catch (err) {
        return {
          content: [{ type: "text", text: String(err) }],
          details: { error: "trusted_recursion_limit" },
          isError: true,
        };
      }

      const parentDepth = trustedSubagentDepth(process.env);
      const childDepth = parentDepth + 1;

      const spec = formatSpec({
        objective: params.objective,
        relevant_files: params.relevant_files ?? [],
        constraints: [...(params.constraints ?? []), "Do not call copperline_subtask."],
        expected_output: params.expected_output,
        acceptance_criteria: params.acceptance_criteria ?? [],
        necessary_context: params.necessary_context ?? "",
      });

      const dir = mkdtempSync(join(tmpdir(), "copperline-sub-"));
      const promptFile = join(dir, "spec.md");
      writeFileSync(promptFile, spec, "utf8");

      const model = params.model ?? process.env.COPPERLINE_SUBTASK_MODEL ?? "copperline/auto";
      const childTaskId = `${process.env.COPPERLINE_TASK_ID ?? "local"}-sub-${Date.now()}`;
      const tracesDir = process.env.COPPERLINE_TRACES_DIR ?? resolve(process.cwd(), "traces");

      const args = [
        "-p",
        "--no-session",
        "-e",
        process.env.COPPERLINE_EXTENSION ?? "./src/extension/index.ts",
        "--model",
        model,
        // Child extension omits copperline_subtask when depth env is set (see register).
        `Read ${promptFile} and complete the sub-task. Do not call copperline_subtask.`,
      ];

      const started = Date.now();
      const result = await runBoundedChild("pi", args, {
        env: {
          ...process.env,
          COPPERLINE_ROUTING: process.env.COPPERLINE_ROUTING ?? "on",
          COPPERLINE_TASK_ID: childTaskId,
          COPPERLINE_TRACES_DIR: tracesDir,
          [DEPTH_ENV]: String(childDepth),
        },
        cwd: process.cwd(),
        signal,
      });

      const latency_ms = Date.now() - started;
      const rollup = aggregateChildTraces(tracesDir, childTaskId, latency_ms);
      opts?.onChildComplete?.(rollup);

      if (typeof pi.appendUsage === "function" && rollup.usage) {
        try {
          pi.appendUsage({
            kind: "subagent",
            provider: (rollup.model ?? model).split("/")[0] ?? "unknown",
            model: (rollup.model ?? model).split("/").slice(1).join("/") || model,
            usage: {
              input: rollup.usage.uncached_input ?? 0,
              output: rollup.usage.output ?? 0,
              cacheRead: rollup.usage.cached_input ?? 0,
              cacheWrite: 0,
              totalTokens:
                (rollup.usage.uncached_input ?? 0) +
                (rollup.usage.cached_input ?? 0) +
                (rollup.usage.output ?? 0),
              cost: { total: rollup.estimated_cost_usd ?? 0 },
            },
            note: `child_task=${childTaskId};decisions=${rollup.decisions}`,
          });
        } catch {
          // optional
        }
      }

      return {
        content: [
          {
            type: "text",
            text: [result.stdout, result.stderr].filter(Boolean).join("\n") || `(exit ${result.code})`,
          },
        ],
        details: {
          exitCode: result.code,
          termination: result.termination ?? null,
          latency_ms,
          model,
          spec_path: promptFile,
          rollup,
          trusted_depth: childDepth,
        },
        isError: result.code !== 0,
      };
    },
  });
}
