import { describe, expect, it } from "vitest";
import type { RiskSignal } from "../src/types.js";
import { EVAL_DATASET } from "../evals/dataset.js";
import { parseThreshold } from "../evals/harness.js";
import { MISSING_KEY_MESSAGE, runLiveEval } from "../evals/liveRunner.js";

const noSleep = async (): Promise<void> => {};

/** OpenAI-compatible fake that answers from the tool signals it is given. */
function fakeLlm(options: { failWhenFileIs?: string } = {}): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    const payload = JSON.parse(body.messages[1]?.content ?? "{}") as {
      diffStats: { files: Array<{ path: string }> };
      detectedSignals: RiskSignal[];
    };
    const files = payload.diffStats.files.map((f) => f.path);
    if (options.failWhenFileIs && files.includes(options.failWhenFileIs)) {
      return new Response("upstream error", { status: 503 });
    }
    const signals = payload.detectedSignals;
    const riskLevel = signals.some((s) => s.severity === "high")
      ? "high"
      : signals.some((s) => s.severity === "medium")
        ? "medium"
        : "low";
    const cited = signals.length > 0 ? Array.from(new Set(signals.map((s) => s.file))) : files.slice(0, 1);
    const content = JSON.stringify({ riskLevel, summary: "Fake review.", citedFiles: cited, recommendedChecks: ["Run CI."] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;
}

function harness(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch) {
  const out: string[] = [];
  const err: string[] = [];
  const written: Array<{ path: string; json: string }> = [];
  const run = () =>
    runLiveEval({
      env,
      ...(fetchImpl ? { fetchImpl } : {}),
      sleep: noSleep,
      log: (l) => out.push(l),
      error: (l) => err.push(l),
      now: () => new Date("2026-12-31T12:00:00.000Z"),
      writeResults: async (path, json) => {
        written.push({ path, json });
      },
    });
  return { run, out, err, written };
}

describe("eval:live", () => {
  it("exits non-zero with a clear message when no key is set", async () => {
    const h = harness({});
    expect(await h.run()).toBe(1);
    expect(h.err.join("\n")).toBe(MISSING_KEY_MESSAGE);
    expect(MISSING_KEY_MESSAGE).toContain("GROQ_API_KEY");
    expect(h.written).toHaveLength(0);
  });

  it("passes when every case comes from the LLM and writes a results file", async () => {
    const h = harness({ GROQ_API_KEY: "gsk_test", LLM_MODEL: "fake-model" }, fakeLlm());
    expect(await h.run()).toBe(0);
    expect(h.out.join("\n")).toContain("Live eval PASSED.");
    expect(h.written).toHaveLength(1);
    expect(h.written[0]?.path).toMatch(/evals[\\/]results[\\/]live-2026-12-31T12-00-00-000Z\.json$/);
    const results = JSON.parse(h.written[0]?.json ?? "{}") as {
      model: string;
      passed: boolean;
      cases: Array<{ source: { mode: string } }>;
    };
    expect(results.model).toBe("fake-model");
    expect(results.passed).toBe(true);
    expect(results.cases).toHaveLength(EVAL_DATASET.length);
    expect(results.cases.every((c) => c.source.mode === "llm")).toBe(true);
  });

  it("fails and lists the case when any case fell back to offline", async () => {
    const target = EVAL_DATASET[0];
    const failingFile = target?.diff.split("\n")[0]?.split(" b/")[1] ?? "";
    expect(failingFile).not.toBe("");
    const h = harness({ GROQ_API_KEY: "gsk_test" }, fakeLlm({ failWhenFileIs: failingFile }));
    expect(await h.run()).toBe(1);
    const errors = h.err.join("\n");
    expect(errors).toContain("fell back to the offline analyzer");
    expect(errors).toContain(String(target?.id));
    expect(errors).toContain("HTTP 503");
    const results = JSON.parse(h.written[0]?.json ?? "{}") as { passed: boolean; fallbackCases: string[] };
    expect(results.passed).toBe(false);
    expect(results.fallbackCases).toContain(target?.id);
  });

  it("uses EVAL_THRESHOLD for the live gate", async () => {
    const h = harness({ GROQ_API_KEY: "gsk_test", EVAL_THRESHOLD: "1.5" }, fakeLlm());
    expect(await h.run()).toBe(1);
    expect(h.err.join("\n")).toContain("EVAL_THRESHOLD must be a number between 0 and 1");
    expect(parseThreshold(undefined)).toBe(0.9);
    expect(parseThreshold("0.75")).toBe(0.75);
  });
});
