import { Eval } from "braintrust";
import { analyzePrDraftOnly } from "../src/agent/graph.js";
import { inspectDiffStats } from "../src/tools/inspectDiffStats.js";
import type { RiskReport } from "../src/types.js";
import { EVAL_DATASET, type EvalCase } from "./dataset.js";
import {
  fileCitationAccuracy,
  requiredSignalsCaught,
  riskLevelAccuracy,
} from "./scorers.js";

const MIN_OVERALL_SCORE = 0.9;

interface CaseScoreRow {
  id: string;
  expectedRisk: string;
  predictedRisk: string;
  riskScore: number;
  signalScore: number;
  citationScore: number;
  average: number;
}

async function runBraintrustEval(): Promise<void> {
  const projectName = process.env.BRAINTRUST_PROJECT?.trim() || "pr-risk-agent";
  await Eval(projectName, {
    data: () =>
      EVAL_DATASET.map((item: EvalCase) => ({
        input: { id: item.id, title: item.title, diff: item.diff },
        expected: item.expected,
      })),
    task: async (input: { id: string; title: string; diff: string }): Promise<RiskReport> => {
      const { report } = await analyzePrDraftOnly(input.diff);
      return report;
    },
    scores: [
      ({ output, expected }) => riskLevelAccuracy(output, expected),
      ({ output, expected }) => requiredSignalsCaught(output, expected),
      ({ input, output }) => {
        const diffFiles = inspectDiffStats(input.diff).files.map((f) => f.path);
        return fileCitationAccuracy(output, diffFiles);
      },
    ],
  });
}

async function runLocalEval(): Promise<{
  rows: CaseScoreRow[];
  avgRisk: number;
  avgSignal: number;
  avgCitation: number;
  overall: number;
}> {
  const rows: CaseScoreRow[] = [];

  for (const item of EVAL_DATASET) {
    const { stats, report } = await analyzePrDraftOnly(item.diff);
    const diffFiles = stats.files.map((f) => f.path);

    const risk = riskLevelAccuracy(report, item.expected);
    const signals = requiredSignalsCaught(report, item.expected);
    const citations = fileCitationAccuracy(report, diffFiles);
    const average = (risk.score + signals.score + citations.score) / 3;

    rows.push({
      id: item.id,
      expectedRisk: item.expected.riskLevel,
      predictedRisk: report.riskLevel,
      riskScore: risk.score,
      signalScore: signals.score,
      citationScore: citations.score,
      average,
    });
  }

  const count = rows.length;
  const avgRisk = rows.reduce((sum, r) => sum + r.riskScore, 0) / count;
  const avgSignal = rows.reduce((sum, r) => sum + r.signalScore, 0) / count;
  const avgCitation = rows.reduce((sum, r) => sum + r.citationScore, 0) / count;
  const overall = (avgRisk + avgSignal + avgCitation) / 3;

  return { rows, avgRisk, avgSignal, avgCitation, overall };
}

function formatPct(value: number): string {
  return (value * 100).toFixed(1) + "%";
}

async function main(): Promise<void> {
  const hasBraintrustKey = Boolean(process.env.BRAINTRUST_API_KEY?.trim());
  const { rows, avgRisk, avgSignal, avgCitation, overall } = await runLocalEval();

  console.log("=== pr-risk-agent Eval Suite (" + String(rows.length) + " cases) ===\n");
  console.log(
    "Case ID".padEnd(36) +
      "Expected".padEnd(10) +
      "Pred".padEnd(10) +
      "Risk".padEnd(8) +
      "Signals".padEnd(10) +
      "Cite".padEnd(8),
  );
  console.log("-".repeat(82));

  for (const row of rows) {
    console.log(
      row.id.padEnd(36) +
        row.expectedRisk.padEnd(10) +
        row.predictedRisk.padEnd(10) +
        row.riskScore.toFixed(2).padEnd(8) +
        row.signalScore.toFixed(2).padEnd(10) +
        row.citationScore.toFixed(2).padEnd(8),
    );
  }

  console.log("-".repeat(82));
  console.log("riskLevelAccuracy:     " + formatPct(avgRisk));
  console.log("requiredSignalsCaught: " + formatPct(avgSignal));
  console.log("fileCitationAccuracy:  " + formatPct(avgCitation));
  console.log("Overall score:         " + formatPct(overall) + " (threshold: " + formatPct(MIN_OVERALL_SCORE) + ")");

  if (hasBraintrustKey) {
    console.log("\nBRAINTRUST_API_KEY detected — logging experiment to Braintrust...");
    await runBraintrustEval();
  } else {
    console.log("\nBRAINTRUST_API_KEY not set — ran locally without remote Braintrust upload.");
  }

  if (overall < MIN_OVERALL_SCORE) {
    console.error(
      "\nEval FAILED: overall score " +
        formatPct(overall) +
        " is below threshold " +
        formatPct(MIN_OVERALL_SCORE),
    );
    process.exit(1);
  }

  console.log("\nEval PASSED.");
}

main().catch((err: unknown) => {
  console.error("Eval runner error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
