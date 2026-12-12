import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { resolveConfigDir } from "../src/config/resolve-dir.js";
import { pricingRefFromActual } from "../src/economics/model-ref.js";
import { loadPricing, resetPricingCache } from "../src/economics/pricing.js";
import { loadModelsConfig, loadPolicy, resetPolicyCache } from "../src/policy/load.js";

const repoConfig = resolve(process.cwd(), "config");
const originalCwd = process.cwd();
const originalEnv = process.env.COPPERLINE_CONFIG_DIR;

function restoreEnv(): void {
  if (originalEnv === undefined) delete process.env.COPPERLINE_CONFIG_DIR;
  else process.env.COPPERLINE_CONFIG_DIR = originalEnv;
}

beforeEach(() => {
  resetPricingCache();
  resetPolicyCache();
  restoreEnv();
  process.chdir(originalCwd);
});

afterEach(() => {
  resetPricingCache();
  resetPolicyCache();
  restoreEnv();
  process.chdir(originalCwd);
});

describe("resolveConfigDir", () => {
  it("prefers an explicit directory over env and cwd", () => {
    process.env.COPPERLINE_CONFIG_DIR = "/tmp/should-not-win";
    expect(resolveConfigDir(repoConfig)).toBe(resolve(repoConfig));
  });

  it("uses COPPERLINE_CONFIG_DIR when no explicit dir is supplied", () => {
    process.env.COPPERLINE_CONFIG_DIR = repoConfig;
    const outside = mkdtempSync(resolve(tmpdir(), "copperline-cfg-"));
    try {
      process.chdir(outside);
      expect(resolveConfigDir()).toBe(resolve(repoConfig));
    } finally {
      process.chdir(originalCwd);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("falls back to process.cwd()/config", () => {
    delete process.env.COPPERLINE_CONFIG_DIR;
    expect(resolveConfigDir()).toBe(resolve(process.cwd(), "config"));
  });
});

describe("config loading outside the Copperline repository", () => {
  it("loads pricing, policy, and models via COPPERLINE_CONFIG_DIR when cwd has no config/", () => {
    process.env.COPPERLINE_CONFIG_DIR = repoConfig;
    const outside = mkdtempSync(resolve(tmpdir(), "copperline-outside-"));
    try {
      process.chdir(outside);
      expect(resolve(process.cwd(), "config")).not.toBe(repoConfig);

      const pricing = loadPricing();
      expect(pricing.models["google/gemini-3.8-flash"]).toBeDefined();
      expect(pricing.models["groq/openai/gpt-oss-20b"].cached_input).toBe(0.09);

      const policy = loadPolicy();
      expect(policy.engine).toBeTruthy();
      expect(policy.allowed_models.length).toBeGreaterThan(0);
      expect(policy.tiers).toBeDefined();

      const models = loadModelsConfig();
      expect(models.virtual_model.id).toBeTruthy();
      expect(models.pool.strong.ref).toBeTruthy();
    } finally {
      process.chdir(originalCwd);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("pricingRefFromActual (loadPricing with no args) works outside the repo when env is set", () => {
    process.env.COPPERLINE_CONFIG_DIR = repoConfig;
    const outside = mkdtempSync(resolve(tmpdir(), "copperline-modelref-"));
    try {
      process.chdir(outside);
      const ref = pricingRefFromActual("groq", "openai/gpt-oss-20b", "copperline/auto" as never);
      expect(ref).toBe("groq/openai/gpt-oss-20b");
    } finally {
      process.chdir(originalCwd);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("fails with ENOENT on cwd/config when env is unset and cwd is outside the repo", () => {
    delete process.env.COPPERLINE_CONFIG_DIR;
    const outside = mkdtempSync(resolve(tmpdir(), "copperline-noenv-"));
    try {
      process.chdir(outside);
      expect(() => loadPricing()).toThrow(/ENOENT|pricing\.json/);
    } finally {
      process.chdir(originalCwd);
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
