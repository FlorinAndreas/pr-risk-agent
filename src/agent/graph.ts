import {
  Annotation,
  Command,
  END,
  MemorySaver,
  START,
  StateGraph,
  interrupt,
} from "@langchain/langgraph";
import { checkRiskSignals } from "../tools/checkRiskSignals.js";
import { inspectDiffStats } from "../tools/inspectDiffStats.js";
import {
  type ApprovalDecision,
  ApprovalDecisionSchema,
  type DiffStats,
  type FinalStatus,
  type RiskReport,
  type RiskSignal,
} from "../types.js";
import { type LlmCallOptions, generateRiskReport } from "./llm.js";

export const PrRiskState = Annotation.Root({
  diff: Annotation<string>(),
  offline: Annotation<boolean>({
    reducer: (_prev, next) => next,
    default: () => false,
  }),
  stats: Annotation<DiffStats | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  signals: Annotation<RiskSignal[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  draftReport: Annotation<RiskReport | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  approvalDecision: Annotation<ApprovalDecision | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  revisionCount: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  finalStatus: Annotation<FinalStatus>({
    reducer: (_prev, next) => next,
    default: () => "pending",
  }),
  finalReport: Annotation<RiskReport | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
});

export type PrRiskGraphState = typeof PrRiskState.State;

export interface HumanApprovalInterruptPayload {
  type: "human_approval";
  message: string;
  draftReport: RiskReport;
  revisionCount: number;
}

async function analyzeDiffNode(
  state: PrRiskGraphState,
): Promise<Partial<PrRiskGraphState>> {
  const stats = inspectDiffStats(state.diff);
  const signals = checkRiskSignals(state.diff, stats);
  return { stats, signals };
}

async function draftSummaryNode(
  state: PrRiskGraphState,
): Promise<Partial<PrRiskGraphState>> {
  const stats = state.stats ?? inspectDiffStats(state.diff);
  const signals = state.signals;
  const revisionNote =
    state.approvalDecision?.action === "revise" ? state.approvalDecision.note : undefined;

  const draftReport = await generateRiskReport(stats, signals, {
    offline: state.offline,
    revisionNote,
  });

  return { draftReport };
}

async function humanApprovalNode(
  state: PrRiskGraphState,
): Promise<Partial<PrRiskGraphState>> {
  if (!state.draftReport) {
    throw new Error("Cannot request human approval before a draft report exists.");
  }

  const payload: HumanApprovalInterruptPayload = {
    type: "human_approval",
    message:
      "Review the drafted PR risk report and respond with approve, revise (with optional note), or reject.",
    draftReport: state.draftReport,
    revisionCount: state.revisionCount,
  };

  const rawDecision = interrupt(payload);
  const decision = ApprovalDecisionSchema.parse(rawDecision);

  return {
    approvalDecision: decision,
    revisionCount:
      decision.action === "revise" ? state.revisionCount + 1 : state.revisionCount,
  };
}

function routeAfterApproval(state: PrRiskGraphState): "draft_summary" | "finalize" {
  if (state.approvalDecision?.action === "revise") {
    return "draft_summary";
  }
  return "finalize";
}

async function finalizeNode(
  state: PrRiskGraphState,
): Promise<Partial<PrRiskGraphState>> {
  if (state.approvalDecision?.action === "approve" && state.draftReport) {
    return {
      finalStatus: "approved",
      finalReport: state.draftReport,
    };
  }

  return {
    finalStatus: "rejected",
    finalReport: null,
  };
}

export function createPrRiskGraph(checkpointer: MemorySaver = new MemorySaver()) {
  const builder = new StateGraph(PrRiskState)
    .addNode("analyze_diff", analyzeDiffNode)
    .addNode("draft_summary", draftSummaryNode)
    .addNode("human_approval", humanApprovalNode)
    .addNode("finalize", finalizeNode)
    .addEdge(START, "analyze_diff")
    .addEdge("analyze_diff", "draft_summary")
    .addEdge("draft_summary", "human_approval")
    .addConditionalEdges("human_approval", routeAfterApproval, {
      draft_summary: "draft_summary",
      finalize: "finalize",
    })
    .addEdge("finalize", END);

  return builder.compile({ checkpointer });
}

export type CompiledPrRiskGraph = ReturnType<typeof createPrRiskGraph>;

export interface StreamEvent {
  node: string;
  update: unknown;
}

export interface RunResult {
  threadId: string;
  interrupted: boolean;
  interruptPayload: HumanApprovalInterruptPayload | null;
  state: PrRiskGraphState;
}

function extractInterruptPayload(
  chunk: Record<string, unknown>,
): HumanApprovalInterruptPayload | null {
  const raw = chunk.__interrupt__;
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }
  const first = raw[0] as { value?: unknown } | undefined;
  if (!first || typeof first.value !== "object" || first.value === null) {
    return null;
  }
  return first.value as HumanApprovalInterruptPayload;
}

/**
 * Streams graph execution for a PR diff up to the human_approval interrupt.
 */
export async function streamAnalyzePr(
  diff: string,
  options: {
    graph?: CompiledPrRiskGraph;
    threadId?: string;
    offline?: boolean;
    onEvent?: (event: StreamEvent) => void;
  } = {},
): Promise<RunResult> {
  const graph = options.graph ?? createPrRiskGraph();
  const threadId = options.threadId ?? "pr-" + String(Date.now());
  const config = { configurable: { thread_id: threadId } };

  let interruptPayload: HumanApprovalInterruptPayload | null = null;

  const stream = await graph.stream(
    { diff, offline: options.offline ?? false },
    { ...config, streamMode: "updates" },
  );

  for await (const chunk of stream) {
    const record = chunk as Record<string, unknown>;
    const maybeInterrupt = extractInterruptPayload(record);
    if (maybeInterrupt) {
      interruptPayload = maybeInterrupt;
      options.onEvent?.({ node: "__interrupt__", update: maybeInterrupt });
      continue;
    }

    for (const [node, update] of Object.entries(record)) {
      options.onEvent?.({ node, update });
    }
  }

  const snapshot = await graph.getState(config);
  const state = snapshot.values as PrRiskGraphState;

  return {
    threadId,
    interrupted: interruptPayload !== null,
    interruptPayload,
    state,
  };
}

/**
 * Resumes a paused thread at human_approval with approve, revise, or reject.
 */
export async function resumeApproval(
  graph: CompiledPrRiskGraph,
  threadId: string,
  decision: ApprovalDecision,
  options: { onEvent?: (event: StreamEvent) => void } = {},
): Promise<RunResult> {
  const validated = ApprovalDecisionSchema.parse(decision);
  const config = { configurable: { thread_id: threadId } };

  let interruptPayload: HumanApprovalInterruptPayload | null = null;

  const stream = await graph.stream(new Command({ resume: validated }), {
    ...config,
    streamMode: "updates",
  });

  for await (const chunk of stream) {
    const record = chunk as Record<string, unknown>;
    const maybeInterrupt = extractInterruptPayload(record);
    if (maybeInterrupt) {
      interruptPayload = maybeInterrupt;
      options.onEvent?.({ node: "__interrupt__", update: maybeInterrupt });
      continue;
    }

    for (const [node, update] of Object.entries(record)) {
      options.onEvent?.({ node, update });
    }
  }

  const snapshot = await graph.getState(config);
  const state = snapshot.values as PrRiskGraphState;

  return {
    threadId,
    interrupted: interruptPayload !== null,
    interruptPayload,
    state,
  };
}

/**
 * Non-interactive helper used by evals: runs analyze_diff + draft_summary
 * and returns the drafted RiskReport along with parsed stats.
 */
export async function analyzePrDraftOnly(
  diff: string,
  options: { offline?: boolean; requireLlm?: boolean; llm?: LlmCallOptions } = {},
): Promise<{ stats: DiffStats; signals: RiskSignal[]; report: RiskReport }> {
  const stats = inspectDiffStats(diff);
  const signals = checkRiskSignals(diff, stats);
  const report = await generateRiskReport(stats, signals, {
    offline: options.offline ?? false,
    ...(options.requireLlm ? { requireLlm: true } : {}),
    ...(options.llm ? { llm: options.llm } : {}),
  });
  return { stats, signals, report };
}
