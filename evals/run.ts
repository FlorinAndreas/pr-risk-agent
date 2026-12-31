import { EVAL_DATASET } from "./dataset.js";
import {
  DEFAULT_THRESHOLD,
  evaluateGate,
  formatTable,
  logToBraintrust,
  runCases,
  summarize,
} from "./harness.js";

/**
 * Offline eval: deterministic, no API keys, no network. This is what CI runs.
 * For a real model, use `npm run eval:live`.
 */
async function main(): Promise<void> {
  const rows = await runCases(EVAL_DATASET, { mode: "offline" });
  const summary = summarize(rows);

  console.log("=== pr-risk-agent Eval Suite (" + String(rows.length) + " cases, offline) ===\n");
  for (const line of formatTable(rows, summary, DEFAULT_THRESHOLD)) {
    console.log(line);
  }

  if (process.env.BRAINTRUST_API_KEY?.trim()) {
    console.log("\nBRAINTRUST_API_KEY detected — logging experiment to Braintrust...");
    await logToBraintrust(EVAL_DATASET, rows, { mode: "offline" });
  } else {
    console.log("\nBRAINTRUST_API_KEY not set — ran locally without remote Braintrust upload.");
  }

  const gate = evaluateGate(rows, summary, DEFAULT_THRESHOLD, { failOnFallback: false });
  if (!gate.passed) {
    console.error("\nEval FAILED:\n" + gate.failures.join("\n"));
    process.exit(1);
  }

  console.log("\nEval PASSED.");
}

main().catch((err: unknown) => {
  console.error("Eval runner error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
