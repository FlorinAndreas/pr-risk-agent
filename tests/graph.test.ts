import { describe, expect, it } from "vitest";
import {
  createPrRiskGraph,
  resumeApproval,
  streamAnalyzePr,
} from "../src/agent/graph.js";

const SAMPLE_HIGH_DIFF = [
  "diff --git a/.github/workflows/pr.yml b/.github/workflows/pr.yml",
  "--- a/.github/workflows/pr.yml",
  "+++ b/.github/workflows/pr.yml",
  "@@ -1,3 +1,5 @@",
  " name: PR",
  "+on: pull_request_target",
  "+permissions: write-all",
].join("\n");

describe("LangGraph PR-risk workflow with human_approval interrupt", () => {
  it("pauses at human_approval and finalizes after approve", async () => {
    const graph = createPrRiskGraph();
    const visitedNodes: string[] = [];

    const paused = await streamAnalyzePr(SAMPLE_HIGH_DIFF, {
      graph,
      threadId: "thread-approve-1",
      offline: true,
      onEvent: ({ node }) => visitedNodes.push(node),
    });

    expect(paused.interrupted).toBe(true);
    expect(paused.interruptPayload?.type).toBe("human_approval");
    expect(paused.interruptPayload?.draftReport.riskLevel).toBe("high");
    expect(paused.state.finalStatus).toBe("pending");
    expect(paused.state.finalReport).toBeNull();
    expect(visitedNodes).toContain("analyze_diff");
    expect(visitedNodes).toContain("draft_summary");
    expect(visitedNodes).toContain("__interrupt__");

    const resumed = await resumeApproval(graph, "thread-approve-1", {
      action: "approve",
    });

    expect(resumed.interrupted).toBe(false);
    expect(resumed.state.finalStatus).toBe("approved");
    expect(resumed.state.finalReport?.riskLevel).toBe("high");
    expect(resumed.state.finalReport?.citedFiles).toContain(".github/workflows/pr.yml");
  });

  it("re-drafts with reviewer feedback on revise and pauses again before final approval", async () => {
    const graph = createPrRiskGraph();

    const firstPause = await streamAnalyzePr(SAMPLE_HIGH_DIFF, {
      graph,
      threadId: "thread-revise-1",
      offline: true,
    });
    expect(firstPause.interrupted).toBe(true);
    expect(firstPause.state.revisionCount).toBe(0);

    const revisedPause = await resumeApproval(graph, "thread-revise-1", {
      action: "revise",
      note: "Confirm whether fork PRs trigger this workflow.",
    });

    expect(revisedPause.interrupted).toBe(true);
    expect(revisedPause.state.revisionCount).toBe(1);
    expect(revisedPause.interruptPayload?.draftReport.revisionNote).toBe(
      "Confirm whether fork PRs trigger this workflow.",
    );
    expect(revisedPause.interruptPayload?.draftReport.summary).toContain(
      "Confirm whether fork PRs trigger this workflow.",
    );
    expect(revisedPause.state.finalStatus).toBe("pending");

    const approved = await resumeApproval(graph, "thread-revise-1", {
      action: "approve",
    });

    expect(approved.interrupted).toBe(false);
    expect(approved.state.finalStatus).toBe("approved");
    expect(approved.state.finalReport?.revisionNote).toBe(
      "Confirm whether fork PRs trigger this workflow.",
    );
  });

  it("marks finalStatus as rejected and keeps finalReport null on reject", async () => {
    const graph = createPrRiskGraph();

    const paused = await streamAnalyzePr(SAMPLE_HIGH_DIFF, {
      graph,
      threadId: "thread-reject-1",
      offline: true,
    });
    expect(paused.interrupted).toBe(true);

    const rejected = await resumeApproval(graph, "thread-reject-1", {
      action: "reject",
      note: "False alarm for internal-only test branch.",
    });

    expect(rejected.interrupted).toBe(false);
    expect(rejected.state.finalStatus).toBe("rejected");
    expect(rejected.state.finalReport).toBeNull();
  });
});
