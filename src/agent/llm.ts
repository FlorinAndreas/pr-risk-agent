import {
  type DiffStats,
  type RiskLevel,
  type RiskReport,
  RiskReportSchema,
  type RiskSignal,
} from "../types.js";

export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const OPENAI_DEFAULT_MODEL = "gpt-4o-mini";
export const GROQ_DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
/**
 * Groq production model. Groq retired llama-3.3-70b-versatile on its free and
 * developer tiers in August 2026 and recommends openai/gpt-oss-120b instead.
 */
export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-120b";

export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const openAiKey = env.OPENAI_API_KEY?.trim();
  const groqKey = env.GROQ_API_KEY?.trim();

  if (openAiKey) {
    return {
      apiKey: openAiKey,
      baseUrl: (env.LLM_BASE_URL?.trim() || OPENAI_DEFAULT_BASE_URL).replace(/\/$/, ""),
      model: env.LLM_MODEL?.trim() || OPENAI_DEFAULT_MODEL,
    };
  }

  if (groqKey) {
    return {
      apiKey: groqKey,
      baseUrl: (env.LLM_BASE_URL?.trim() || GROQ_DEFAULT_BASE_URL).replace(/\/$/, ""),
      model: env.LLM_MODEL?.trim() || GROQ_DEFAULT_MODEL,
    };
  }

  return null;
}

/** Options for the LLM call. Everything is injectable so tests never touch the network. */
export interface LlmCallOptions {
  /** Use this config instead of reading OPENAI_API_KEY / GROQ_API_KEY from the environment. */
  config?: LlmConfig;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Retries after the first attempt for HTTP 429/5xx and network errors. Default 4. */
  maxRetries?: number;
  /** Per-request timeout. Default 60s. */
  timeoutMs?: number;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_BACKOFF_MS = 60_000;

/**
 * Delay before retry number `attempt` (0-based). Honors a Retry-After header in
 * seconds when present, otherwise exponential backoff from 2s, capped at 60s.
 */
export function retryDelayMs(attempt: number, retryAfter: string | null): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.ceil(seconds * 1000), MAX_BACKOFF_MS);
    }
  }
  return Math.min(2000 * 2 ** attempt, MAX_BACKOFF_MS);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function determineRiskLevel(signals: RiskSignal[]): RiskLevel {
  if (signals.some((s) => s.severity === "high")) {
    return "high";
  }
  if (signals.some((s) => s.severity === "medium")) {
    return "medium";
  }
  return "low";
}

function buildRecommendedChecks(stats: DiffStats, signals: RiskSignal[]): string[] {
  const checks = new Set<string>();

  for (const signal of signals) {
    switch (signal.id) {
      case "pull_request_target_trigger":
        checks.add(
          "Replace pull_request_target with pull_request unless fork-safe isolation is proven.",
        );
        break;
      case "broad_workflow_permissions":
        checks.add("Scope workflow permissions to least privilege (e.g. contents: read).");
        break;
      case "hardcoded_secret":
        checks.add("Remove hardcoded credential, rotate the exposed secret, and read from env/secrets.");
        break;
      case "auth_change_without_tests":
        checks.add("Add unit/integration tests covering authorized and unauthorized requests.");
        break;
      case "destructive_sql_migration":
        checks.add("Verify backup, expand-and-contract rollout plan, and rollback script before deploy.");
        break;
      case "sql_injection_risk":
        checks.add("Replace interpolated SQL strings with parameterized queries or query builder bindings.");
        break;
      case "exposed_admin_endpoint":
        checks.add("Attach admin authentication and authorization middleware before exposing the route.");
        break;
      case "infra_iam_policy_change":
        checks.add("Review IAM actions and resources for least privilege and run a CDK/Terraform diff.");
        break;
      case "major_dependency_bump":
        checks.add("Review major-version release notes, breaking changes, and run full test + build suite.");
        break;
      case "api_contract_change":
        checks.add("Verify API schema backwards compatibility and update consumer contract tests.");
        break;
      case "retry_or_timeout_change":
        checks.add("Verify retry backoff bounds and downstream latency budgets under failure conditions.");
        break;
      case "cache_key_change":
        checks.add("Check cache invalidation strategy and cold-cache database load during rollout.");
        break;
      case "prod_code_without_tests":
        checks.add("Add targeted unit or integration tests covering the modified production paths.");
        break;
      case "large_unreviewed_refactor":
        checks.add("Split into smaller reviewable commits or walk through high-risk modules with a reviewer.");
        break;
    }
  }

  if (checks.size === 0) {
    if (stats.hasTestsChanged) {
      checks.add("Run CI typecheck, unit tests, and build to confirm green status.");
    } else {
      checks.add("Run standard CI verification (typecheck and build).");
    }
  }

  return Array.from(checks);
}

/**
 * Deterministic offline analyzer used when no LLM API key is configured
 * or when offline mode is explicitly requested.
 */
export function buildDeterministicReport(
  stats: DiffStats,
  signals: RiskSignal[],
  revisionNote?: string,
): RiskReport {
  const riskLevel = determineRiskLevel(signals);
  const diffFiles = stats.files.map((f) => f.path);

  const signalFiles = Array.from(new Set(signals.map((s) => s.file))).filter((file) =>
    diffFiles.includes(file),
  );
  const citedFiles = signalFiles.length > 0 ? signalFiles : diffFiles.slice(0, 5);

  const signalList = signals.map((s) => s.id).join(", ");
  let summary: string;

  if (riskLevel === "high") {
    summary =
      "High-risk PR touching " +
      String(stats.totalFiles) +
      " file(s) (+" +
      String(stats.totalAdditions) +
      "/-" +
      String(stats.totalDeletions) +
      "). Detected " +
      String(signals.length) +
      " risk signal(s): " +
      signalList +
      ". Manual security/reliability review is required before merge.";
  } else if (riskLevel === "medium") {
    summary =
      "Medium-risk PR touching " +
      String(stats.totalFiles) +
      " file(s) (+" +
      String(stats.totalAdditions) +
      "/-" +
      String(stats.totalDeletions) +
      "). Flagged: " +
      signalList +
      ". Verify the recommended checks before merging.";
  } else {
    summary =
      "Low-risk PR touching " +
      String(stats.totalFiles) +
      " file(s) (+" +
      String(stats.totalAdditions) +
      "/-" +
      String(stats.totalDeletions) +
      "). No high- or medium-severity static risk signals were detected" +
      (stats.hasTestsChanged ? ", and test files are updated." : ".");
  }

  const recommendedChecks = buildRecommendedChecks(stats, signals);

  if (revisionNote && revisionNote.trim().length > 0) {
    const cleanNote = revisionNote.trim();
    summary += " Reviewer note incorporated: " + cleanNote;
    recommendedChecks.push("Address reviewer note: " + cleanNote);
  }

  return RiskReportSchema.parse({
    riskLevel,
    summary,
    signals,
    citedFiles,
    recommendedChecks,
    ...(revisionNote ? { revisionNote: revisionNote.trim() } : {}),
    source: { mode: "offline" },
  });
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

/**
 * POSTs to an OpenAI-compatible /chat/completions endpoint and returns the
 * message content. Retries rate limits (429), 5xx and network errors with backoff.
 */
export async function requestChatCompletion(
  config: LlmConfig,
  body: Record<string, unknown>,
  options: LlmCallOptions = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? 4;
  const timeoutMs = options.timeoutMs ?? 60_000;

  let lastError: Error = new Error("LLM request was not attempted");

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let retryAfter: string | null = null;
    try {
      const response = await fetchImpl(config.baseUrl + "/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + config.apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.ok) {
        const data = (await response.json()) as OpenAiChatResponse;
        const content = data.choices?.[0]?.message?.content;
        if (!content || content.trim().length === 0) {
          throw new NonRetryableLlmError("LLM API returned empty content");
        }
        return content;
      }

      const error = new Error("LLM API returned HTTP " + String(response.status));
      if (!RETRYABLE_STATUS.has(response.status)) {
        throw new NonRetryableLlmError(error.message);
      }
      lastError = error;
      retryAfter = response.headers.get("retry-after");
    } catch (err) {
      if (err instanceof NonRetryableLlmError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (attempt < maxRetries) {
      await sleep(retryDelayMs(attempt, retryAfter));
    }
  }

  throw new Error(lastError.message + " (after " + String(maxRetries + 1) + " attempts)");
}

class NonRetryableLlmError extends Error {}

function parseJsonContent(raw: string): Record<string, unknown> {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("LLM response was not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("LLM response was not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export interface GenerateRiskReportOptions {
  offline?: boolean;
  revisionNote?: string;
  /** Throw instead of using the offline analyzer when no LLM is configured (used by eval:live). */
  requireLlm?: boolean;
  llm?: LlmCallOptions;
}

/**
 * Generates a structured RiskReport using an OpenAI-compatible chat endpoint
 * when OPENAI_API_KEY or GROQ_API_KEY is configured, otherwise uses the
 * deterministic analyzer. Every report records its source, so a failed LLM
 * call shows up as "offline-fallback" instead of passing as an LLM result.
 */
export async function generateRiskReport(
  stats: DiffStats,
  signals: RiskSignal[],
  options: GenerateRiskReportOptions = {},
): Promise<RiskReport> {
  const llmConfig = options.offline ? null : (options.llm?.config ?? resolveLlmConfig());
  if (!llmConfig) {
    if (options.requireLlm && !options.offline) {
      throw new Error("LLM mode requires GROQ_API_KEY or OPENAI_API_KEY to be set.");
    }
    return buildDeterministicReport(stats, signals, options.revisionNote);
  }

  const validFiles = new Set(stats.files.map((f) => f.path));
  const systemPrompt = [
    "You are a senior software engineer reviewing a pull request diff for operational and security risk.",
    "Return ONLY valid JSON with keys: riskLevel ('low'|'medium'|'high'), summary (string), citedFiles (string[]), recommendedChecks (string[]).",
    "Rules:",
    "- Every file in citedFiles MUST appear verbatim in the provided diffStats.files list.",
    "- If any high-severity signal is present, riskLevel MUST be 'high'.",
    "- If no high-severity signal is present but a medium-severity signal is present, riskLevel MUST be 'medium'.",
    "- Keep summary plain, direct, and grounded in the tool output.",
  ].join("\n");

  const userPayload = JSON.stringify({
    diffStats: stats,
    detectedSignals: signals,
    reviewerRevisionNote: options.revisionNote ?? null,
  });

  const body: Record<string, unknown> = {
    model: llmConfig.model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPayload },
    ],
  };
  // gpt-oss models think before answering; low effort keeps token use inside free-tier limits.
  if (llmConfig.model.includes("gpt-oss")) {
    body.reasoning_effort = "low";
  }

  const offlineReport = buildDeterministicReport(stats, signals, options.revisionNote);

  try {
    const rawContent = await requestChatCompletion(llmConfig, body, options.llm);
    const parsed = parseJsonContent(rawContent);

    if (parsed.riskLevel !== "low" && parsed.riskLevel !== "medium" && parsed.riskLevel !== "high") {
      throw new Error("LLM response had no valid riskLevel");
    }
    if (typeof parsed.summary !== "string" || parsed.summary.trim().length === 0) {
      throw new Error("LLM response had no summary");
    }

    const citedRaw = Array.isArray(parsed.citedFiles)
      ? parsed.citedFiles.filter((f): f is string => typeof f === "string")
      : [];
    const cited = Array.from(new Set(citedRaw.filter((f) => validFiles.has(f))));
    const droppedCitedFiles = Array.from(new Set(citedRaw.filter((f) => !validFiles.has(f))));
    const checks = Array.isArray(parsed.recommendedChecks)
      ? parsed.recommendedChecks.filter(
          (c): c is string => typeof c === "string" && c.trim().length > 0,
        )
      : [];

    const filledFromOffline: Array<"citedFiles" | "recommendedChecks"> = [];
    if (cited.length === 0) filledFromOffline.push("citedFiles");
    if (checks.length === 0) filledFromOffline.push("recommendedChecks");

    return RiskReportSchema.parse({
      riskLevel: parsed.riskLevel,
      summary: parsed.summary.trim(),
      signals,
      citedFiles: cited.length > 0 ? cited : offlineReport.citedFiles,
      recommendedChecks: checks.length > 0 ? checks : offlineReport.recommendedChecks,
      ...(options.revisionNote ? { revisionNote: options.revisionNote.trim() } : {}),
      source: {
        mode: "llm",
        model: llmConfig.model,
        filledFromOffline,
        droppedCitedFiles,
      },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return RiskReportSchema.parse({
      ...offlineReport,
      source: { mode: "offline-fallback", model: llmConfig.model, reason: reason || "unknown error" },
    });
  }
}

/** One-line, human-readable description of where a report came from. */
export function describeReportSource(source: RiskReport["source"]): string {
  switch (source.mode) {
    case "llm": {
      const notes: string[] = [];
      if (source.filledFromOffline.length > 0) {
        notes.push("filled from offline: " + source.filledFromOffline.join(", "));
      }
      if (source.droppedCitedFiles.length > 0) {
        notes.push("dropped " + String(source.droppedCitedFiles.length) + " cited file(s) not in the diff");
      }
      return "LLM (" + source.model + ")" + (notes.length > 0 ? " [" + notes.join("; ") + "]" : "");
    }
    case "offline":
      return "offline analyzer";
    case "offline-fallback":
      return "offline fallback after LLM failure (" + source.model + "): " + source.reason;
  }
}
