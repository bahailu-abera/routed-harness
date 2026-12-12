import { describe, expect, it } from "vitest";
import {
  SKIP_THOUGHT_SIGNATURE_B64,
  SKIP_THOUGHT_SIGNATURE_LITERAL,
  isGoogleGenerativeAiPayload,
  isNativeGoogleGenerativeAiModel,
  repairGeminiThoughtSignatures,
} from "../src/compatibility/gemini.js";

function googlePayload(contents: unknown[]) {
  return {
    model: "gemini-3.8-flash",
    contents,
    config: { temperature: 0 },
  };
}

describe("gemini compatibility targeting", () => {
  it("targets native google generative AI only, not vertex", () => {
    expect(
      isNativeGoogleGenerativeAiModel({
        provider: "google",
        api: "google-generative-ai",
        id: "gemini-3.8-flash",
      }),
    ).toBe(true);
    expect(
      isNativeGoogleGenerativeAiModel({
        provider: "google",
        api: "google-vertex",
        id: "gemini-3.8-flash",
      }),
    ).toBe(false);
    expect(isNativeGoogleGenerativeAiModel({ provider: "groq", api: "openai", id: "x" })).toBe(
      false,
    );
    // Virtual model wrapper must not be treated as native Google.
    expect(
      isNativeGoogleGenerativeAiModel({
        provider: "copperline",
        api: "pi-virtual",
        id: "auto",
      }),
    ).toBe(false);
  });

  it("recognizes Google payloads and rejects OpenAI/Groq shapes", () => {
    expect(isGoogleGenerativeAiPayload(googlePayload([]))).toBe(true);
    expect(
      isGoogleGenerativeAiPayload({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).toBe(false);
  });
});

describe("thought signature repair", () => {
  it("repairs foreign unsigned function calls with the Base64 sentinel", () => {
    const payload = googlePayload([
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "bash", args: { command: "false" }, id: "1" },
          },
        ],
      },
      {
        role: "user",
        parts: [{ functionResponse: { name: "bash", response: { output: "1" } } }],
      },
    ]);
    const { payload: out, stats } = repairGeminiThoughtSignatures(payload, {
      provider: "google",
      model: "gemini-3.8-flash",
    });
    const parts = (out as { contents: Array<{ parts: Array<Record<string, unknown>> }> })
      .contents[0]!.parts;
    expect(parts[0]!.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE_B64);
    expect(stats.compatibility_repair_applied).toBe(true);
    expect(stats.repaired_function_call_count).toBe(1);
    expect(Buffer.from(SKIP_THOUGHT_SIGNATURE_B64, "base64").toString("utf8")).toBe(
      SKIP_THOUGHT_SIGNATURE_LITERAL,
    );
  });

  it("preserves native signed function calls", () => {
    const payload = googlePayload([
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "bash", args: { command: "ls" }, id: "1" },
            thoughtSignature: "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/==",
          },
        ],
      },
    ]);
    const { payload: out, stats } = repairGeminiThoughtSignatures(payload);
    const part = (out as { contents: Array<{ parts: Array<Record<string, unknown>> }> })
      .contents[0]!.parts[0]!;
    expect(part.thoughtSignature).toBe("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/==");
    expect(stats.compatibility_repair_applied).toBe(false);
    expect(stats.original_signature_preserved).toBe(1);
  });

  it("does not inject into parallel FC2+ when first is signed", () => {
    const payload = googlePayload([
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "a", args: {}, id: "1" },
            thoughtSignature: "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/==",
          },
          { functionCall: { name: "b", args: {}, id: "2" } },
        ],
      },
    ]);
    const { payload: out, stats } = repairGeminiThoughtSignatures(payload);
    const parts = (out as { contents: Array<{ parts: Array<Record<string, unknown>> }> })
      .contents[0]!.parts;
    expect(parts[0]!.thoughtSignature).toMatch(/^AbCd/);
    expect(parts[1]!.thoughtSignature).toBeUndefined();
    expect(stats.repaired_function_call_count).toBe(0);
    expect(stats.parallel_groups_seen).toBe(1);
  });

  it("repairs only the first FC in an unsigned parallel group", () => {
    const payload = googlePayload([
      {
        role: "model",
        parts: [
          { functionCall: { name: "a", args: {}, id: "1" } },
          { functionCall: { name: "b", args: {}, id: "2" } },
        ],
      },
    ]);
    const { payload: out, stats } = repairGeminiThoughtSignatures(payload);
    const parts = (out as { contents: Array<{ parts: Array<Record<string, unknown>> }> })
      .contents[0]!.parts;
    expect(parts[0]!.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE_B64);
    expect(parts[1]!.thoughtSignature).toBeUndefined();
    expect(stats.repaired_function_call_count).toBe(1);
  });

  it("handles multiple historical turns and preserves function responses", () => {
    const payload = googlePayload([
      {
        role: "model",
        parts: [{ functionCall: { name: "bash", args: { command: "echo 1" }, id: "1" } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "bash",
              id: "1",
              response: { output: "1", exitCode: 0 },
            },
          },
        ],
      },
      {
        role: "model",
        parts: [{ functionCall: { name: "bash", args: { command: "echo 2" }, id: "2" } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "bash",
              id: "2",
              response: { output: "2", exitCode: 0 },
            },
          },
        ],
      },
    ]);
    const { payload: out, stats } = repairGeminiThoughtSignatures(payload);
    const contents = (out as { contents: Array<{ parts: Array<Record<string, unknown>> }> })
      .contents;
    expect(contents[0]!.parts[0]!.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE_B64);
    expect(contents[2]!.parts[0]!.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE_B64);
    expect(contents[1]!.parts[0]!.functionResponse).toEqual({
      name: "bash",
      id: "1",
      response: { output: "1", exitCode: 0 },
    });
    expect(stats.repaired_function_call_count).toBe(2);
  });

  it("is idempotent when sentinel already present", () => {
    const payload = googlePayload([
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "bash", args: {}, id: "1" },
            thoughtSignature: SKIP_THOUGHT_SIGNATURE_B64,
          },
        ],
      },
    ]);
    const once = repairGeminiThoughtSignatures(payload);
    const twice = repairGeminiThoughtSignatures(once.payload);
    expect(twice.stats.repaired_function_call_count).toBe(0);
    expect(twice.stats.notes).toContain("sentinel_already_present");
  });

  it("leaves Groq/OpenAI payloads unchanged", () => {
    const groq = {
      model: "openai/gpt-oss-20b",
      messages: [
        { role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: "bash", arguments: "{}" } }] },
      ],
    };
    const { payload, stats } = repairGeminiThoughtSignatures(groq);
    expect(payload).toEqual(groq);
    expect(stats.compatibility_repair_applied).toBe(false);
    expect(stats.transport).toBe("skipped");
  });

  it("does not mutate the caller's original payload object (session history safe)", () => {
    const original = googlePayload([
      {
        role: "model",
        parts: [{ functionCall: { name: "bash", args: { command: "x" }, id: "1" } }],
      },
    ]);
    const snapshot = JSON.stringify(original);
    repairGeminiThoughtSignatures(original);
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it("preserves config.abortSignal by reference (no structuredClone of signal)", () => {
    const signal = { addEventListener() {}, removeEventListener() {} };
    const payload = {
      model: "gemini-3.8-flash",
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { name: "bash", args: {}, id: "1" } }],
        },
      ],
      config: { abortSignal: signal, temperature: 0 },
    };
    const { payload: out } = repairGeminiThoughtSignatures(payload);
    const cfg = (out as { config: { abortSignal: unknown } }).config;
    expect(cfg.abortSignal).toBe(signal);
  });
});
