import { describe, expect, it, vi } from "vitest";
import {
  type LlmConfig,
  generateRiskReport,
  resolveLlmConfig,
  retryDelayMs,
  GROQ_DEFAULT_MODEL,
} from "../src/agent/llm.js";
import { analyzePrDraftOnly } from "../src/agent/graph.js";
import { checkRiskSignals } from "../src/tools/checkRiskSignals.js";
import { inspectDiffStats } from "../src/tools/inspectDiffStats.js";
import { ReportSourceSchema, RiskReportSchema } from "../src/types.js";

const DIFF = [
  "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
  "--- a/.github/workflows/ci.yml",
  "+++ b/.github/workflows/ci.yml",
  "@@ -1,3 +1,5 @@",
  " name: CI",
  "-on: pull_request",
  "+on:",
  "+  pull_request_target:",
  " jobs:",
].join("\n");

const CONFIG: LlmConfig = { apiKey: "test-key", baseUrl: "http://llm.test/v1", model: "test-model" };
const noSleep = async (): Promise<void> => {};

function chatResponse(content: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const body = status === 200 ? JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }) : "error";
  return new Response(body, { status, headers });
}

function inputs() {
  const stats = inspectDiffStats(DIFF);
  return { stats, signals: checkRiskSignals(DIFF, stats) };
}

describe("report source tagging", () => {
  it("tags offline reports as offline", async () => {
    const { stats, signals } = inputs();
    const report = await generateRiskReport(stats, signals, { offline: true });
    expect(report.source).toEqual({ mode: "offline" });
    expect(() => RiskReportSchema.parse(report)).not.toThrow();
  });

  it("tags successful LLM reports with the model and drops invented file paths", async () => {
    const { stats, signals } = inputs();
    const fetchImpl = vi.fn(async () =>
      chatResponse({
        riskLevel: "high",
        summary: "Workflow now runs on pull_request_target.",
        citedFiles: [".github/workflows/ci.yml", "src/invented.ts"],
        recommendedChecks: ["Use pull_request instead."],
      }),
    );
    const report = await generateRiskReport(stats, signals, {
      llm: { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(report.source).toEqual({
      mode: "llm",
      model: "test-model",
      filledFromOffline: [],
      droppedCitedFiles: ["src/invented.ts"],
    });
    expect(report.citedFiles).toEqual([".github/workflows/ci.yml"]);
    expect(report.summary).toBe("Workflow now runs on pull_request_target.");
  });

  it("records which fields were filled from the offline analyzer", async () => {
    const { stats, signals } = inputs();
    const fetchImpl = async () => chatResponse({ riskLevel: "high", summary: "Risky.", citedFiles: [] });
    const report = await generateRiskReport(stats, signals, {
      llm: { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep },
    });
    expect(report.source.mode).toBe("llm");
    if (report.source.mode === "llm") {
      expect(report.source.filledFromOffline).toEqual(["citedFiles", "recommendedChecks"]);
    }
  });

  it("tags a failed LLM call as offline-fallback with the reason", async () => {
    const { stats, signals } = inputs();
    const fetchImpl = vi.fn(async () => chatResponse(null, 500));
    const sleep = vi.fn(noSleep);
    const report = await generateRiskReport(stats, signals, {
      llm: { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch, sleep, maxRetries: 2 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(report.source).toEqual({
      mode: "offline-fallback",
      model: "test-model",
      reason: "LLM API returned HTTP 500 (after 3 attempts)",
    });
    expect(report.riskLevel).toBe("high");
  });

  it("treats an invalid riskLevel as a fallback, not an LLM result", async () => {
    const { stats, signals } = inputs();
    const fetchImpl = async () => chatResponse({ riskLevel: "critical", summary: "x" });
    const report = await generateRiskReport(stats, signals, {
      llm: { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep },
    });
    expect(report.source).toMatchObject({ mode: "offline-fallback", reason: "LLM response had no valid riskLevel" });
  });

  it("does not retry non-retryable errors such as 401", async () => {
    const { stats, signals } = inputs();
    const fetchImpl = vi.fn(async () => chatResponse(null, 401));
    const report = await generateRiskReport(stats, signals, {
      llm: { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(report.source).toMatchObject({ mode: "offline-fallback", reason: "LLM API returned HTTP 401" });
  });

  it("retries a 429 using Retry-After and then succeeds", async () => {
    const { stats, signals } = inputs();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(chatResponse(null, 429, { "retry-after": "3" }))
      .mockResolvedValueOnce(chatResponse({ riskLevel: "high", summary: "ok", citedFiles: [".github/workflows/ci.yml"], recommendedChecks: ["a"] }));
    const sleep = vi.fn(noSleep);
    const report = await generateRiskReport(stats, signals, {
      llm: { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch, sleep },
    });
    expect(sleep).toHaveBeenCalledWith(3000);
    expect(report.source.mode).toBe("llm");
  });

  it("throws when an LLM is required but no key is configured", async () => {
    const saved = { ...process.env };
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await expect(analyzePrDraftOnly(DIFF, { requireLlm: true })).rejects.toThrow(/GROQ_API_KEY or OPENAI_API_KEY/);
    } finally {
      process.env = saved;
    }
  });

  it("rejects unknown source modes in the schema", () => {
    expect(() => ReportSourceSchema.parse({ mode: "cached" })).toThrow();
    expect(() => ReportSourceSchema.parse({ mode: "llm", model: "m" })).toThrow();
  });
});

describe("LLM config and backoff", () => {
  it("defaults Groq to its OpenAI-compatible endpoint and current production model", () => {
    expect(resolveLlmConfig({ GROQ_API_KEY: "gsk_test" })).toEqual({
      apiKey: "gsk_test",
      baseUrl: "https://api.groq.com/openai/v1",
      model: GROQ_DEFAULT_MODEL,
    });
    expect(resolveLlmConfig({ GROQ_API_KEY: "gsk_test", LLM_MODEL: "qwen/qwen3.8-27b" })?.model).toBe("qwen/qwen3.8-27b");
    expect(resolveLlmConfig({})).toBeNull();
  });

  it("backs off exponentially, honors Retry-After, and caps at 60s", () => {
    expect(retryDelayMs(0, null)).toBe(2000);
    expect(retryDelayMs(2, null)).toBe(8000);
    expect(retryDelayMs(10, null)).toBe(60000);
    expect(retryDelayMs(0, "1.5")).toBe(1500);
    expect(retryDelayMs(0, "999")).toBe(60000);
  });
});
