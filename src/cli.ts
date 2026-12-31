import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { createPrRiskGraph, resumeApproval, streamAnalyzePr } from "./agent/graph.js";
import { describeReportSource, resolveLlmConfig } from "./agent/llm.js";
import type { ApprovalDecision, RiskReport } from "./types.js";

interface CliArgs {
  diffPath: string;
  threadId: string;
  autoApprove: boolean;
  offline: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let diffPath = "";
  let threadId = "pr-" + String(Date.now());
  let autoApprove = false;
  let offline = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--diff" && argv[i + 1]) {
      diffPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--thread" && argv[i + 1]) {
      threadId = argv[i + 1] ?? threadId;
      i += 1;
    } else if (arg === "--auto-approve") {
      autoApprove = true;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    }
  }

  if (!diffPath) {
    printUsage();
    process.exit(1);
  }

  return { diffPath, threadId, autoApprove, offline };
}

function printUsage(): void {
  console.log(
    "Usage: npm run analyze -- --diff <path-to-diff> [--thread <id>] [--auto-approve] [--offline]",
  );
}

function printReport(report: RiskReport): void {
  console.log("\n=== Drafted PR Risk Report ===");
  console.log("Source: " + describeReportSource(report.source));
  console.log("Risk Level: " + report.riskLevel.toUpperCase());
  console.log("Summary: " + report.summary);
  console.log("Cited Files: " + (report.citedFiles.join(", ") || "none"));

  if (report.signals.length > 0) {
    console.log("Signals:");
    for (const signal of report.signals) {
      console.log(
        "  - [" +
          signal.severity.toUpperCase() +
          "] " +
          signal.id +
          " (" +
          signal.file +
          "): " +
          signal.message,
      );
    }
  } else {
    console.log("Signals: none");
  }

  console.log("Recommended Checks:");
  for (const check of report.recommendedChecks) {
    console.log("  - " + check);
  }
}

async function promptDecision(): Promise<ApprovalDecision> {
  const rl = createInterface({ input, output });
  try {
    const answer = (
      await rl.question("\nHuman approval required — choose [approve / revise / reject]: ")
    )
      .trim()
      .toLowerCase();

    if (answer === "approve" || answer === "a") {
      return { action: "approve" };
    }
    if (answer === "reject" || answer === "x") {
      const note = (await rl.question("Optional rejection reason: ")).trim();
      return { action: "reject", ...(note ? { note } : {}) };
    }
    if (answer === "revise" || answer === "r") {
      const note = (await rl.question("Revision note for the agent: ")).trim();
      return { action: "revise", ...(note ? { note } : {}) };
    }

    console.log("Unrecognized input; defaulting to reject for safety.");
    return { action: "reject", note: "Unrecognized reviewer input" };
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const diff = await readFile(args.diffPath, "utf8");
  const llm = args.offline ? null : resolveLlmConfig();

  console.log("Starting pr-risk-agent");
  console.log("  Diff: " + args.diffPath);
  console.log("  Thread: " + args.threadId);
  console.log(
    "  Mode: " + (llm ? "LLM (" + llm.model + ")" : "deterministic offline analyzer"),
  );

  const graph = createPrRiskGraph();
  let result = await streamAnalyzePr(diff, {
    graph,
    threadId: args.threadId,
    offline: args.offline,
    onEvent: ({ node }) => {
      console.log("[stream] node=" + node);
    },
  });

  while (result.interrupted && result.interruptPayload) {
    printReport(result.interruptPayload.draftReport);

    if (args.autoApprove) {
      console.log("\n[--auto-approve] Approving drafted report automatically.");
      result = await resumeApproval(
        graph,
        args.threadId,
        { action: "approve" },
        {
          onEvent: ({ node }) => {
            console.log("[stream] node=" + node);
          },
        },
      );
      break;
    }

    if (!process.stdin.isTTY) {
      console.log("\nPaused at human_approval interrupt (non-interactive shell).");
      console.log(
        "Thread ID: " +
          args.threadId +
          " | Final status: " +
          result.state.finalStatus +
          " | Re-run in a TTY or pass --auto-approve to finalize.",
      );
      return;
    }

    const decision = await promptDecision();
    result = await resumeApproval(graph, args.threadId, decision, {
      onEvent: ({ node }) => {
        console.log("[stream] node=" + node);
      },
    });
  }

  console.log("\n=== Final Status: " + result.state.finalStatus.toUpperCase() + " ===");
  if (result.state.finalReport) {
    console.log("Approved risk level: " + result.state.finalReport.riskLevel.toUpperCase());
    console.log("Report source: " + describeReportSource(result.state.finalReport.source));
  } else {
    console.log("No report was finalized (rejected).");
  }
}

main().catch((err: unknown) => {
  console.error("Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
