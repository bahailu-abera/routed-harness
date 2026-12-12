import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { resolveConfigDir } from "../config/resolve-dir.js";
import { type Policy, PolicySchema } from "./schema.js";

let cached: Policy | null = null;

export function loadPolicy(configDir?: string | null): Policy {
  if (cached) return cached;
  const dir = resolveConfigDir(configDir);
  const text = readFileSync(resolve(dir, "policy.yaml"), "utf8");
  const raw = parseYaml(text);
  const parsed = PolicySchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid policy.yaml (refusing silent defaults): ${msg}`);
  }
  cached = parsed.data;
  return cached;
}

export function resetPolicyCache(): void {
  cached = null;
}

export function loadModelsConfig(configDir?: string | null): {
  version: string;
  virtual_model: { provider: string; id: string; name: string };
  pool: Record<string, { ref: string; provider: string; model_id: string; tier: number; default_effort: string; role: string }>;
} {
  const dir = resolveConfigDir(configDir);
  return JSON.parse(readFileSync(resolve(dir, "models.json"), "utf8"));
}
