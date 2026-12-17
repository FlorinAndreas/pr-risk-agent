import { describe, expect, it } from "vitest";
import {
  fileCitationAccuracy,
  requiredSignalsCaught,
  riskLevelAccuracy,
} from "../evals/scorers.js";

describe("eval scorers", () => {
  it("scores exact, adjacent, and opposite risk levels", () => {
    expect(riskLevelAccuracy({ riskLevel: "high" }, { riskLevel: "high" }).score).toBe(1);
    expect(riskLevelAccuracy({ riskLevel: "medium" }, { riskLevel: "high" }).score).toBe(0.5);
    expect(riskLevelAccuracy({ riskLevel: "low" }, { riskLevel: "high" }).score).toBe(0);
  });

  it("scores required signal recall and penalizes false positives on low-risk PRs", () => {
    const partial = requiredSignalsCaught(
      {
        signals: [
          {
            id: "pull_request_target_trigger",
            severity: "high",
            file: ".github/workflows/ci.yml",
            message: "msg",
            evidence: "on: pull_request_target",
          },
        ],
      },
      {
        requiredSignals: ["pull_request_target_trigger", "broad_workflow_permissions"],
      },
    );
    expect(partial.score).toBe(0.5);

    const cleanLow = requiredSignalsCaught(
      { signals: [] },
      { requiredSignals: [] },
    );
    expect(cleanLow.score).toBe(1);

    const falsePositiveLow = requiredSignalsCaught(
      {
        signals: [
          {
            id: "prod_code_without_tests",
            severity: "medium",
            file: "src/app.ts",
            message: "msg",
            evidence: "ev",
          },
        ],
      },
      { requiredSignals: [] },
    );
    expect(falsePositiveLow.score).toBe(0);
  });

  it("catches hallucinated file citations", () => {
    const valid = fileCitationAccuracy(
      { citedFiles: ["src/api/orders.ts"] },
      ["src/api/orders.ts", "tests/orders.test.ts"],
    );
    expect(valid.score).toBe(1);

    const hallucinated = fileCitationAccuracy(
      { citedFiles: ["src/api/orders.ts", "src/does-not-exist.ts"] },
      ["src/api/orders.ts"],
    );
    expect(hallucinated.score).toBe(0.5);
    expect(hallucinated.metadata?.hallucinated).toEqual(["src/does-not-exist.ts"]);
  });
});
