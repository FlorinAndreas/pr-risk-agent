import type { RiskLevel, RiskReport, RiskSignalId } from "../src/types.js";

const RISK_ORDER: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

export interface ScorerResult {
  name: string;
  score: number;
  metadata?: Record<string, unknown>;
}

/**
 * Exact match = 1.0, adjacent tier (low<->medium or medium<->high) = 0.5,
 * opposite tier (low<->high) = 0.0.
 */
export function riskLevelAccuracy(
  output: Pick<RiskReport, "riskLevel">,
  expected: { riskLevel: RiskLevel },
): ScorerResult {
  const distance = Math.abs(RISK_ORDER[output.riskLevel] - RISK_ORDER[expected.riskLevel]);
  const score = distance === 0 ? 1 : distance === 1 ? 0.5 : 0;
  return {
    name: "riskLevelAccuracy",
    score,
    metadata: {
      predicted: output.riskLevel,
      expected: expected.riskLevel,
    },
  };
}

/**
 * Measures fraction of expected risk signals detected by the agent.
 * When no signals are expected (low-risk PR), returns 1.0 if zero signals
 * were raised and 0.0 if false-positive signals were emitted.
 */
export function requiredSignalsCaught(
  output: Pick<RiskReport, "signals">,
  expected: { requiredSignals: RiskSignalId[] },
): ScorerResult {
  const detectedIds = new Set(output.signals.map((s) => s.id));

  if (expected.requiredSignals.length === 0) {
    const score = detectedIds.size === 0 ? 1 : 0;
    return {
      name: "requiredSignalsCaught",
      score,
      metadata: {
        expected: [],
        detected: Array.from(detectedIds),
      },
    };
  }

  const caught = expected.requiredSignals.filter((id) => detectedIds.has(id));
  const score = caught.length / expected.requiredSignals.length;
  return {
    name: "requiredSignalsCaught",
    score,
    metadata: {
      expected: expected.requiredSignals,
      caught,
      missing: expected.requiredSignals.filter((id) => !detectedIds.has(id)),
    },
  };
}

/**
 * Verifies every file cited in output.citedFiles actually exists in the diff.
 * Catches hallucinated file paths.
 */
export function fileCitationAccuracy(
  output: Pick<RiskReport, "citedFiles">,
  diffFiles: string[],
): ScorerResult {
  const validSet = new Set(diffFiles);
  if (output.citedFiles.length === 0) {
    return {
      name: "fileCitationAccuracy",
      score: diffFiles.length === 0 ? 1 : 0,
      metadata: {
        citedFiles: [],
        hallucinated: [],
      },
    };
  }

  const validCited = output.citedFiles.filter((file) => validSet.has(file));
  const hallucinated = output.citedFiles.filter((file) => !validSet.has(file));
  const score = validCited.length / output.citedFiles.length;

  return {
    name: "fileCitationAccuracy",
    score,
    metadata: {
      citedFiles: output.citedFiles,
      hallucinated,
    },
  };
}
