import { describe, it, expect } from "vitest";
import { runBoundedChild } from "../src/extension/bounded-child.js";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  COPPERLINE_SUBTASK_MAX_OUTPUT_BYTES: "4096",
  COPPERLINE_SUBTASK_TIMEOUT_SECONDS: "1",
};
delete env.COPPERLINE_EXECUTION_GUARD;
const opts = { cwd: process.cwd(), env };

describe("bounded subtask execution", () => {
  it("keeps normal output and exit status", async () => {
    const result = await runBoundedChild(process.execPath, ["-e", "console.log('ok')"], opts);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ok");
  });
  it("caps stdout and stderr together", async () => {
    const result = await runBoundedChild(process.execPath, ["-e", "process.stdout.write(Buffer.alloc(100000, 65)); setInterval(()=>{},1000)"], opts);
    expect(result.code).toBe(125);
    expect(result.termination).toBe("output_limit");
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(4096);
  });
  it("terminates a hanging process", async () => {
    const result = await runBoundedChild(process.execPath, ["-e", "setInterval(()=>{},1000)"], opts);
    expect(result.code).toBe(124);
    expect(result.termination).toBe("timeout");
  });
  it("supports cancellation", async () => {
    const controller = new AbortController();
    const resultPromise = runBoundedChild(process.execPath, ["-e", "setInterval(()=>{},1000)"], { ...opts, signal: controller.signal });
    controller.abort();
    const result = await resultPromise;
    expect(result.code).toBe(130);
  });
  it("handles spawn failures instead of hanging", async () => {
    const result = await runBoundedChild("/nonexistent/copperline-test-command", [], opts);
    expect(result.code).toBe(127);
    expect(result.stderr).toContain("ENOENT");
  });
});
