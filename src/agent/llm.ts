import {
  type DiffStats,
  type RiskLevel,
  type RiskReport,
  RiskReportSchema,
  type RiskSignal,
} from "../types.js";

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
      baseUrl: (env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/$/, ""),
      model: env.LLM_MODEL?.trim() || "gpt-4o-mini",
    };
  }

  if (groqKey) {
    return {
      apiKey: groqKey,
      baseUrl: (env.LLM_BASE_URL?.trim() || "https://api.groq.com/openai/v1").replace(/\/$/, ""),
      model: env.LLM_MODEL?.trim() || "llama-3.3-70b-versatile",
    };
  }

  return null;
}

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
 * Generates a structured RiskReport using an OpenAI-compatible chat endpoint
 * when OPENAI_API_KEY or GROQ_API_KEY is configured, or falls back cleanly to
 * the deterministic analyzer in offline mode.
 */
export async function generateRiskReport(
  stats: DiffStats,
  signals: RiskSignal[],
  options?: { offline?: boolean; revisionNote?: string },
): Promise<RiskReport> {
  const llmConfig = options?.offline ? null : resolveLlmConfig();
  if (!llmConfig) {
    return buildDeterministicReport(stats, signals, options?.revisionNote);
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
    reviewerRevisionNote: options?.revisionNote ?? null,
  });

  try {
    const response = await fetch(llmConfig.baseUrl + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + llmConfig.apiKey,
      },
      body: JSON.stringify({
        model: llmConfig.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPayload },
        ],
      }),
    });

    if (!response.ok) {
      throw new Error("LLM API returned HTTP " + String(response.status));
    }

    const data = (await response.json()) as OpenAiChatResponse;
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error("LLM API returned empty content");
    }

    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    const rawCited = Array.isArray(parsed.citedFiles)
      ? parsed.citedFiles.filter((f): f is string => typeof f === "string" && validFiles.has(f))
      : [];

    const fallback = buildDeterministicReport(stats, signals, options?.revisionNote);

    return RiskReportSchema.parse({
      riskLevel:
        parsed.riskLevel === "low" || parsed.riskLevel === "medium" || parsed.riskLevel === "high"
          ? parsed.riskLevel
          : fallback.riskLevel,
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim().length > 0
          ? parsed.summary.trim()
          : fallback.summary,
      signals,
      citedFiles: rawCited.length > 0 ? Array.from(new Set(rawCited)) : fallback.citedFiles,
      recommendedChecks:
        Array.isArray(parsed.recommendedChecks) && parsed.recommendedChecks.length > 0
          ? parsed.recommendedChecks.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          : fallback.recommendedChecks,
      ...(options?.revisionNote ? { revisionNote: options.revisionNote.trim() } : {}),
    });
  } catch {
    return buildDeterministicReport(stats, signals, options?.revisionNote);
  }
}
