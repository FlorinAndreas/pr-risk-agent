import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type LlmCallOptions, resolveLlmConfig } from "../src/agent/llm.js";
import { EVAL_DATASET, type EvalCase } from "./dataset.js";
import {
  type CaseResult,
  evaluateGate,
  formatPct,
  formatTable,
  logToBraintrust,
  parseThreshold,
  runCases,
  summarize,
} from "./harness.js";

export const MISSING_KEY_MESSAGE = [
  "eval:live needs an LLM API key, and none is set.",
  "Set GROQ_API_KEY (free key at https://console.groq.com/keys) or OPENAI_API_KEY, then run:",
  "  GROQ_API_KEY=gsk_... npm run eval:live",
].join("\n");

export interface LiveEvalDeps {
  env: NodeJS.ProcessEnv;
  cases?: readonly EvalCase[];
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  error?: (line: string) => void;
  now?: () => Date;
  /** Where to write the JSON results. Defaults to evals/results/live-<timestamp>.json. */
  writeResults?: (path: string, json: string) => Promise<void>;
  logBraintrust?: typeof logToBraintrust;
}

async function defaultWriteResults(path: string, json: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, json, "utf8");
}

function parseConcurrency(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 1;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 8) {
    throw new Error('EVAL_CONCURRENCY must be a whole number from 1 to 8, got "' + raw + '".');
  }
  return value;
}

function sourceDetail(row: CaseResult): Record<string, unknown> {
  return { ...row.source };
}

/**
 * Runs the 20 eval cases against a real model. Returns the process exit code:
 * 0 when every case came from the LLM and the score meets the threshold.
 */
export async function runLiveEval(deps: LiveEvalDeps): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const env = deps.env;
  const cases = deps.cases ?? EVAL_DATASET;

  const config = resolveLlmConfig(env);
  if (!config) {
    error(MISSING_KEY_MESSAGE);
    return 1;
  }

  let threshold: number;
  let concurrency: number;
  try {
    threshold = parseThreshold(env.EVAL_THRESHOLD);
    concurrency = parseConcurrency(env.EVAL_CONCURRENCY);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const llm: LlmCallOptions = {
    config,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  };

  log("=== pr-risk-agent Live Eval (" + String(cases.length) + " cases) ===");
  log("Model: " + config.model + " via " + config.baseUrl);
  log("Concurrency: " + String(concurrency) + " | Threshold: " + formatPct(threshold) + "\n");

  const startedAt = (deps.now ?? (() => new Date()))();
  const rows = await runCases(cases, {
    mode: "live",
    concurrency,
    llm,
    onCaseDone: (row, done, total) => {
      log("[" + String(done) + "/" + String(total) + "] " + row.id + " -> " + row.source.mode);
    },
  });
  const summary = summarize(rows);
  log("");
  for (const line of formatTable(rows, summary, threshold, { showSource: true })) {
    log(line);
  }

  const dropped = rows.reduce(
    (n, r) => n + (r.source.mode === "llm" ? r.source.droppedCitedFiles.length : 0),
    0,
  );
  const filled = rows.filter((r) => r.source.mode === "llm" && r.source.filledFromOffline.length > 0);
  log("Cited files not in the diff (dropped before scoring): " + String(dropped));
  log("Cases with fields filled from offline: " + String(filled.length));

  const gate = evaluateGate(rows, summary, threshold, { failOnFallback: true });

  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const resultsPath = join("evals", "results", "live-" + stamp + ".json");
  const results = {
    mode: "live",
    model: config.model,
    baseUrl: config.baseUrl,
    startedAt: startedAt.toISOString(),
    threshold,
    concurrency,
    passed: gate.passed,
    summary,
    droppedCitedFiles: dropped,
    fallbackCases: gate.fallbacks.map((r) => r.id),
    cases: rows.map((r) => ({
      id: r.id,
      expectedRisk: r.expectedRisk,
      predictedRisk: r.predictedRisk,
      riskScore: r.riskScore,
      signalScore: r.signalScore,
      citationScore: r.citationScore,
      average: r.average,
      durationMs: r.durationMs,
      source: sourceDetail(r),
    })),
  };
  try {
    await (deps.writeResults ?? defaultWriteResults)(resultsPath, JSON.stringify(results, null, 2) + "\n");
    log("Results written to " + resultsPath);
  } catch (err) {
    error("Could not write results file: " + (err instanceof Error ? err.message : String(err)));
  }

  if (env.BRAINTRUST_API_KEY?.trim()) {
    log("\nBRAINTRUST_API_KEY detected — logging live experiment to Braintrust...");
    await (deps.logBraintrust ?? logToBraintrust)(cases, rows, {
      mode: "live",
      model: config.model,
      experimentName: "live-" + config.model.replace(/[^a-zA-Z0-9.-]/g, "-") + "-" + stamp,
    });
  }

  if (!gate.passed) {
    error("\nLive eval FAILED:\n" + gate.failures.join("\n"));
    return 1;
  }

  log("\nLive eval PASSED.");
  return 0;
}
