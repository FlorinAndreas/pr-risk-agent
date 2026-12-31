import { Eval } from "braintrust";
import { analyzePrDraftOnly } from "../src/agent/graph.js";
import type { LlmCallOptions } from "../src/agent/llm.js";
import type { ReportSource, RiskReport } from "../src/types.js";
import type { EvalCase } from "./dataset.js";
import { fileCitationAccuracy, requiredSignalsCaught, riskLevelAccuracy } from "./scorers.js";

export type EvalMode = "offline" | "live";

export const DEFAULT_THRESHOLD = 0.9;

export interface CaseResult {
  id: string;
  title: string;
  expectedRisk: string;
  predictedRisk: string;
  riskScore: number;
  signalScore: number;
  citationScore: number;
  average: number;
  source: ReportSource;
  durationMs: number;
  report: RiskReport;
}

export interface EvalSummary {
  cases: number;
  avgRisk: number;
  avgSignal: number;
  avgCitation: number;
  overall: number;
}

export interface RunCasesOptions {
  mode: EvalMode;
  /** Max cases in flight at once (live mode). Default 1. */
  concurrency?: number;
  llm?: LlmCallOptions;
  onCaseDone?: (result: CaseResult, done: number, total: number) => void;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Runs every case through analyze + draft. Offline mode never calls an LLM.
 * Live mode requires an LLM config and records each report's source.
 */
export async function runCases(
  cases: readonly EvalCase[],
  options: RunCasesOptions,
): Promise<CaseResult[]> {
  let done = 0;
  return mapWithConcurrency(cases, options.concurrency ?? 1, async (item) => {
    const started = Date.now();
    const { stats, report } = await analyzePrDraftOnly(item.diff, {
      offline: options.mode === "offline",
      ...(options.mode === "live" ? { requireLlm: true } : {}),
      ...(options.llm ? { llm: options.llm } : {}),
    });
    const diffFiles = stats.files.map((f) => f.path);
    const risk = riskLevelAccuracy(report, item.expected);
    const signals = requiredSignalsCaught(report, item.expected);
    const citations = fileCitationAccuracy(report, diffFiles);

    const result: CaseResult = {
      id: item.id,
      title: item.title,
      expectedRisk: item.expected.riskLevel,
      predictedRisk: report.riskLevel,
      riskScore: risk.score,
      signalScore: signals.score,
      citationScore: citations.score,
      average: (risk.score + signals.score + citations.score) / 3,
      source: report.source,
      durationMs: Date.now() - started,
      report,
    };
    done += 1;
    options.onCaseDone?.(result, done, cases.length);
    return result;
  });
}

export function summarize(rows: readonly CaseResult[]): EvalSummary {
  const count = rows.length;
  const avg = (pick: (r: CaseResult) => number): number =>
    count === 0 ? 0 : rows.reduce((sum, r) => sum + pick(r), 0) / count;
  const avgRisk = avg((r) => r.riskScore);
  const avgSignal = avg((r) => r.signalScore);
  const avgCitation = avg((r) => r.citationScore);
  return { cases: count, avgRisk, avgSignal, avgCitation, overall: (avgRisk + avgSignal + avgCitation) / 3 };
}

export function formatPct(value: number): string {
  return (value * 100).toFixed(1) + "%";
}

export function formatTable(
  rows: readonly CaseResult[],
  summary: EvalSummary,
  threshold: number,
  options: { showSource?: boolean } = {},
): string[] {
  const width = options.showSource ? 100 : 82;
  const lines: string[] = [];
  lines.push(
    "Case ID".padEnd(36) +
      "Expected".padEnd(10) +
      "Pred".padEnd(10) +
      "Risk".padEnd(8) +
      "Signals".padEnd(10) +
      "Cite".padEnd(8) +
      (options.showSource ? "Source" : ""),
  );
  lines.push("-".repeat(width));
  for (const row of rows) {
    lines.push(
      row.id.padEnd(36) +
        row.expectedRisk.padEnd(10) +
        row.predictedRisk.padEnd(10) +
        row.riskScore.toFixed(2).padEnd(8) +
        row.signalScore.toFixed(2).padEnd(10) +
        row.citationScore.toFixed(2).padEnd(8) +
        (options.showSource ? row.source.mode : ""),
    );
  }
  lines.push("-".repeat(width));
  lines.push("riskLevelAccuracy:     " + formatPct(summary.avgRisk));
  lines.push("requiredSignalsCaught: " + formatPct(summary.avgSignal));
  lines.push("fileCitationAccuracy:  " + formatPct(summary.avgCitation));
  lines.push("Overall score:         " + formatPct(summary.overall) + " (threshold: " + formatPct(threshold) + ")");
  return lines;
}

export interface GateResult {
  passed: boolean;
  failures: string[];
  fallbacks: CaseResult[];
}

/**
 * Pass/fail decision. In live mode any offline-fallback case fails the run,
 * because its scores came from the offline analyzer, not the model.
 */
export function evaluateGate(
  rows: readonly CaseResult[],
  summary: EvalSummary,
  threshold: number,
  options: { failOnFallback: boolean },
): GateResult {
  const failures: string[] = [];
  const fallbacks = rows.filter((r) => r.source.mode === "offline-fallback");

  if (options.failOnFallback && fallbacks.length > 0) {
    failures.push(
      String(fallbacks.length) +
        " of " +
        String(rows.length) +
        " case(s) fell back to the offline analyzer, so this is not a valid live result:",
    );
    for (const row of fallbacks) {
      const reason = row.source.mode === "offline-fallback" ? row.source.reason : "";
      failures.push("  - " + row.id + ": " + reason);
    }
  }

  if (summary.overall < threshold) {
    failures.push(
      "Overall score " + formatPct(summary.overall) + " is below threshold " + formatPct(threshold) + ".",
    );
  }

  return { passed: failures.length === 0, failures, fallbacks };
}

/**
 * Parses an eval threshold such as "0.9". Returns the default when unset.
 * Throws on anything outside 0..1.
 */
export function parseThreshold(raw: string | undefined, fallback = DEFAULT_THRESHOLD): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('EVAL_THRESHOLD must be a number between 0 and 1 (for example 0.9), got "' + raw + '".');
  }
  return value;
}

/**
 * Logs already-computed results to Braintrust. Reuses the reports instead of
 * calling the LLM a second time.
 */
export async function logToBraintrust(
  cases: readonly EvalCase[],
  rows: readonly CaseResult[],
  meta: { mode: EvalMode; model?: string; experimentName?: string },
): Promise<void> {
  const projectName = process.env.BRAINTRUST_PROJECT?.trim() || "pr-risk-agent";
  const byId = new Map(rows.map((r) => [r.id, r]));
  await Eval(projectName, {
    ...(meta.experimentName ? { experimentName: meta.experimentName } : {}),
    metadata: { mode: meta.mode, ...(meta.model ? { model: meta.model } : {}) },
    data: () =>
      cases.map((item) => ({
        input: { id: item.id, title: item.title, diff: item.diff },
        expected: item.expected,
      })),
    task: async (input: { id: string; title: string; diff: string }): Promise<RiskReport> => {
      const row = byId.get(input.id);
      if (!row) {
        throw new Error("No result for case " + input.id);
      }
      return row.report;
    },
    scores: [
      ({ input }) => ({ name: "riskLevelAccuracy", score: byId.get(input.id)?.riskScore ?? 0 }),
      ({ input }) => ({ name: "requiredSignalsCaught", score: byId.get(input.id)?.signalScore ?? 0 }),
      ({ input }) => ({ name: "fileCitationAccuracy", score: byId.get(input.id)?.citationScore ?? 0 }),
    ],
  });
}
