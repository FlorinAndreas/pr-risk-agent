import { z } from "zod";

export const RiskLevelSchema = z.enum(["low", "medium", "high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const SensitivePathCategorySchema = z.enum([
  "ci_workflow",
  "auth_security",
  "infra_iac",
  "db_migration",
  "dependencies",
]);
export type SensitivePathCategory = z.infer<typeof SensitivePathCategorySchema>;

export const DiffFileStatSchema = z.object({
  path: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  isTest: z.boolean(),
  sensitiveCategories: z.array(SensitivePathCategorySchema),
});
export type DiffFileStat = z.infer<typeof DiffFileStatSchema>;

export const DiffStatsSchema = z.object({
  files: z.array(DiffFileStatSchema),
  totalFiles: z.number().int().nonnegative(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  hasTestsChanged: z.boolean(),
  sensitivePaths: z.array(
    z.object({
      path: z.string(),
      categories: z.array(SensitivePathCategorySchema),
    }),
  ),
});
export type DiffStats = z.infer<typeof DiffStatsSchema>;

export const RiskSignalIdSchema = z.enum([
  "pull_request_target_trigger",
  "broad_workflow_permissions",
  "hardcoded_secret",
  "auth_change_without_tests",
  "destructive_sql_migration",
  "sql_injection_risk",
  "exposed_admin_endpoint",
  "prod_code_without_tests",
  "major_dependency_bump",
  "api_contract_change",
  "infra_iam_policy_change",
  "retry_or_timeout_change",
  "cache_key_change",
  "large_unreviewed_refactor",
]);
export type RiskSignalId = z.infer<typeof RiskSignalIdSchema>;

export const RiskSignalSchema = z.object({
  id: RiskSignalIdSchema,
  severity: RiskLevelSchema,
  file: z.string(),
  message: z.string(),
  evidence: z.string(),
});
export type RiskSignal = z.infer<typeof RiskSignalSchema>;

export const RiskReportSchema = z.object({
  riskLevel: RiskLevelSchema,
  summary: z.string().min(1),
  signals: z.array(RiskSignalSchema),
  citedFiles: z.array(z.string()),
  recommendedChecks: z.array(z.string()),
  revisionNote: z.string().optional(),
});
export type RiskReport = z.infer<typeof RiskReportSchema>;

export const ApprovalActionSchema = z.enum(["approve", "revise", "reject"]);
export type ApprovalAction = z.infer<typeof ApprovalActionSchema>;

export const ApprovalDecisionSchema = z.object({
  action: ApprovalActionSchema,
  note: z.string().optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const FinalStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type FinalStatus = z.infer<typeof FinalStatusSchema>;

export interface ParsedDiffFile {
  path: string;
  addedLines: string[];
  removedLines: string[];
  hunkLines: string[];
}
