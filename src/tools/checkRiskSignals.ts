import type { DiffStats, ParsedDiffFile, RiskSignal } from "../types.js";
import { inspectDiffStats, isTestFilePath, parseDiffFiles } from "./inspectDiffStats.js";

const DOCS_OR_STYLE_PATTERN =
  /\.(md|mdx|txt|css|scss|less|svg|png|jpg|jpeg|gif|ico|json)$/i;
const PROD_CODE_PATTERN = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs)$/i;

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9]{16,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /(?:api[_-]?key|secret[_-]?key|auth[_-]?token|access[_-]?token|db[_-]?password|jwt[_-]?secret)\s*[:=]\s*["'][A-Za-z0-9_\-./+]{12,}["']/i,
];

const PLACEHOLDER_SECRET_PATTERN =
  /(process\.env|YOUR_|REPLACE_ME|example|dummy|placeholder|changeme|xxxx|\*\*\*\*)/i;

const DESTRUCTIVE_SQL_PATTERN =
  /\b(DROP\s+(?:TABLE|COLUMN|DATABASE|INDEX)|TRUNCATE\s+TABLE|ALTER\s+TABLE\s+\S+\s+DROP\s+COLUMN)\b/i;

const SQL_INJECTION_PATTERNS: RegExp[] = [
  /\b(SELECT|INSERT|UPDATE|DELETE)\b[^\x60]*\$\{[^}]+\}/i,
  /["']\s*(SELECT|INSERT|UPDATE|DELETE)\b[^"']*["']\s*\+\s*[A-Za-z_]/i,
  /f["']\s*(SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{[^}]+\}/i,
];

function isFixtureOrExamplePath(filePath: string): boolean {
  return (
    /(^|\/)(fixtures?|mocks?|examples?|__mocks__)\//i.test(filePath) ||
    /\.env\.example$/i.test(filePath)
  );
}

function isTypesOnlyFile(file: ParsedDiffFile): boolean {
  if (/\.d\.ts$/i.test(file.path) || /(^|\/)types\.ts$/i.test(file.path)) {
    const runtimeLines = [...file.addedLines, ...file.removedLines].filter((line) => {
      const trimmed = line.trim();
      if (
        !trimmed ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("*") ||
        trimmed.startsWith("/*")
      ) {
        return false;
      }
      return (
        !/^(export\s+)?(type|interface|import\s+type)\b/.test(trimmed) &&
        !/^[{}[\],;]+$/.test(trimmed) &&
        !/^[a-zA-Z0-9_?]+:\s*[^=]+;?$/.test(trimmed)
      );
    });
    return runtimeLines.length === 0;
  }
  return false;
}

function isCommentOrFormattingOnly(file: ParsedDiffFile): boolean {
  const meaningful = [...file.addedLines, ...file.removedLines].filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("#")
    ) {
      return false;
    }
    return true;
  });
  return meaningful.length === 0;
}

function parseSemverMajor(rawVersion: string): number | null {
  const match = /(\d+)\.\d+\.\d+/.exec(rawVersion);
  return match && match[1] ? Number.parseInt(match[1], 10) : null;
}

function detectMajorDependencyBump(file: ParsedDiffFile): string | null {
  if (!/(^|\/)package\.json$/i.test(file.path)) return null;
  const removedDeps = new Map<string, number>();
  const depLine = /^\s*"([^"]+)"\s*:\s*"([^"]+)"/;

  for (const line of file.removedLines) {
    const match = depLine.exec(line);
    if (match && match[1] && match[2]) {
      const major = parseSemverMajor(match[2]);
      if (major !== null) {
        removedDeps.set(match[1], major);
      }
    }
  }

  for (const line of file.addedLines) {
    const match = depLine.exec(line);
    if (match && match[1] && match[2]) {
      const prevMajor = removedDeps.get(match[1]);
      const nextMajor = parseSemverMajor(match[2]);
      if (prevMajor !== undefined && nextMajor !== null && nextMajor > prevMajor) {
        return match[1] + " (" + String(prevMajor) + ".x -> " + String(nextMajor) + ".x)";
      }
    }
  }

  return null;
}

/**
 * Tool: checkRiskSignals
 * Deterministic static scanner over a unified diff that flags concrete PR risk signals.
 */
export function checkRiskSignals(diff: string, existingStats?: DiffStats): RiskSignal[] {
  const stats = existingStats ?? inspectDiffStats(diff);
  const parsedFiles = parseDiffFiles(diff);
  const signals: RiskSignal[] = [];

  const addSignal = (signal: RiskSignal): void => {
    const duplicate = signals.some(
      (existing) => existing.id === signal.id && existing.file === signal.file,
    );
    if (!duplicate) {
      signals.push(signal);
    }
  };

  for (const file of parsedFiles) {
    const fileStat = stats.files.find((f) => f.path === file.path);
    const categories = fileStat?.sensitiveCategories ?? [];
    const isTest = isTestFilePath(file.path);
    const isFixture = isFixtureOrExamplePath(file.path);

    // 1. GitHub Actions workflow checks
    if (categories.includes("ci_workflow")) {
      for (const line of file.addedLines) {
        if (/\bpull_request_target\b/.test(line)) {
          addSignal({
            id: "pull_request_target_trigger",
            severity: "high",
            file: file.path,
            message:
              "Workflow uses pull_request_target, which runs with base-repo secrets and write context on fork PRs.",
            evidence: line.trim(),
          });
        }
        if (/\bwrite-all\b/.test(line) || /permissions:\s*write-all/i.test(line)) {
          addSignal({
            id: "broad_workflow_permissions",
            severity: "high",
            file: file.path,
            message:
              "Workflow grants write-all permissions instead of least-privilege scopes.",
            evidence: line.trim(),
          });
        }
      }
    }

    // 2. Hardcoded secrets
    if (!isTest && !isFixture) {
      for (const line of file.addedLines) {
        if (PLACEHOLDER_SECRET_PATTERN.test(line)) continue;
        if (SECRET_PATTERNS.some((pattern) => pattern.test(line))) {
          addSignal({
            id: "hardcoded_secret",
            severity: "high",
            file: file.path,
            message: "Possible hardcoded credential, API key, or private key added to source.",
            evidence: line.trim().slice(0, 120),
          });
          break;
        }
      }
    }

    // 3. Auth / security changes without tests or auth bypass
    if (categories.includes("auth_security") && !isTest && !isFixture) {
      const removedAuthGuard = file.removedLines.some((line) =>
        /(verifyToken|requireAuth|isAuthorized|checkPermission|validateJwt|401|403)/i.test(line),
      );
      const addedBypass = file.addedLines.some((line) =>
        /(skipAuth|bypassAuth|allowAnonymous\s*[:=]\s*true|return\s+next\(\)\s*;?\s*\/\/.*temp|return\s+true\s*;?\s*\/\/.*bypass)/i.test(
          line,
        ),
      );

      if (!stats.hasTestsChanged || removedAuthGuard || addedBypass) {
        addSignal({
          id: "auth_change_without_tests",
          severity: "high",
          file: file.path,
          message:
            removedAuthGuard || addedBypass
              ? "Authentication or authorization guard modified or bypassed."
              : "Authentication or security code changed without accompanying test updates.",
          evidence: (file.addedLines[0] ?? file.removedLines[0] ?? file.path).trim(),
        });
      }
    }

    // 4. Destructive SQL / schema migration
    if (categories.includes("db_migration") && !isTest) {
      for (const line of file.addedLines) {
        if (DESTRUCTIVE_SQL_PATTERN.test(line)) {
          addSignal({
            id: "destructive_sql_migration",
            severity: "high",
            file: file.path,
            message:
              "Destructive SQL operation (DROP/TRUNCATE) can cause irreversible data loss in production.",
            evidence: line.trim(),
          });
          break;
        }
      }
    }

    // 5. SQL injection / unparameterized query
    if (PROD_CODE_PATTERN.test(file.path) && !isTest && !isFixture) {
      for (const line of file.addedLines) {
        if (SQL_INJECTION_PATTERNS.some((pattern) => pattern.test(line))) {
          addSignal({
            id: "sql_injection_risk",
            severity: "high",
            file: file.path,
            message:
              "Unparameterized SQL string interpolation or concatenation risks SQL injection.",
            evidence: line.trim().slice(0, 120),
          });
          break;
        }
      }
    }

    // 6. Exposed admin endpoint
    if (PROD_CODE_PATTERN.test(file.path) && !isTest && !isFixture) {
      const touchesAdminRoute = file.addedLines.some((line) =>
        /["'\x60]\/(?:api\/)?admin\b/i.test(line),
      );
      if (touchesAdminRoute) {
        const hasAuthMiddleware = file.addedLines.some((line) =>
          /(requireAdmin|requireAuth|authenticate|verifyAdmin|isAdmin)/i.test(line),
        );
        const explicitlyPublic = file.addedLines.some((line) =>
          /(requireAuth\s*:\s*false|public\s*:\s*true)/i.test(line),
        );
        if (!hasAuthMiddleware || explicitlyPublic) {
          const evidenceLine =
            file.addedLines.find((line) => /["'\x60]\/(?:api\/)?admin\b/i.test(line)) ?? file.path;
          addSignal({
            id: "exposed_admin_endpoint",
            severity: "high",
            file: file.path,
            message:
              "Admin endpoint registered without an explicit authentication/authorization middleware guard.",
            evidence: evidenceLine.trim(),
          });
        }
      }
    }

    // 7. Infra / IAM policy edits
    if (categories.includes("infra_iac") && !isTest) {
      const iamLine = file.addedLines.find((line) =>
        /(PolicyStatement|aws_iam_policy|actions\s*:\s*\[|resources\s*:\s*\[|Effect\.ALLOW|\biam:)/i.test(
          line,
        ),
      );
      if (iamLine) {
        addSignal({
          id: "infra_iam_policy_change",
          severity: "medium",
          file: file.path,
          message: "Infrastructure or IAM policy permissions were modified; verify least privilege.",
          evidence: iamLine.trim(),
        });
      }
    }

    // 8. Major dependency bump
    const majorBump = detectMajorDependencyBump(file);
    if (majorBump) {
      addSignal({
        id: "major_dependency_bump",
        severity: "medium",
        file: file.path,
        message: "Major version dependency upgrade detected: " + majorBump + ".",
        evidence: majorBump,
      });
    }

    // 9. Public API response / contract change
    if (
      /(^|\/)(api|routes|controllers|handlers|endpoints)\//i.test(file.path) &&
      !isTest &&
      !isFixture
    ) {
      const removedContractField = file.removedLines.find((line) =>
        /(res\.json|return\s+\{|status\(\d{3}\)|export\s+interface\s+\w*Response|[a-zA-Z0-9_]+:\s*[a-zA-Z0-9_.]+\s*,?)/i.test(
          line,
        ),
      );
      const addedContractField = file.addedLines.find((line) =>
        /(res\.json|return\s+\{|status\(\d{3}\)|export\s+interface\s+\w*Response|[a-zA-Z0-9_]+:\s*[a-zA-Z0-9_.]+\s*,?)/i.test(
          line,
        ),
      );
      if (
        removedContractField &&
        addedContractField &&
        removedContractField.trim() !== addedContractField.trim()
      ) {
        addSignal({
          id: "api_contract_change",
          severity: "medium",
          file: file.path,
          message:
            "API handler or response contract changed; verify backwards compatibility with consumers.",
          evidence: "- " + removedContractField.trim() + " / + " + addedContractField.trim(),
        });
      }
    }

    // 10. Retry loop or timeout change
    if (PROD_CODE_PATTERN.test(file.path) && !isTest && !isFixture) {
      const retryTimeoutLine = file.addedLines.find((line) =>
        /\b(maxRetries|retryCount|retries|retryDelay|timeoutMs|requestTimeout|backoffMs|timeout)\s*[:=]/i.test(
          line,
        ),
      );
      if (retryTimeoutLine) {
        addSignal({
          id: "retry_or_timeout_change",
          severity: "medium",
          file: file.path,
          message:
            "Retry or timeout configuration changed; check for cascading latency or retry storms.",
          evidence: retryTimeoutLine.trim(),
        });
      }
    }

    // 11. Cache key or TTL change
    if (PROD_CODE_PATTERN.test(file.path) && !isTest && !isFixture) {
      const cacheLine = file.addedLines.find((line) =>
        /\b(cacheKey|CACHE_KEY|cache\.set|cache\.get|redis\.set|redis\.get|ttlSeconds|cacheTtl)\b/i.test(
          line,
        ),
      );
      if (cacheLine) {
        addSignal({
          id: "cache_key_change",
          severity: "medium",
          file: file.path,
          message:
            "Cache key or caching behavior modified; check for stale reads or cold-cache spikes.",
          evidence: cacheLine.trim(),
        });
      }
    }
  }

  // 12. Production code changed without tests
  if (!stats.hasTestsChanged) {
    const untestedProdFiles = parsedFiles.filter((file) => {
      if (isTestFilePath(file.path) || isFixtureOrExamplePath(file.path)) return false;
      if (DOCS_OR_STYLE_PATTERN.test(file.path)) return false;
      if (!PROD_CODE_PATTERN.test(file.path)) return false;
      if (isTypesOnlyFile(file) || isCommentOrFormattingOnly(file)) return false;
      return file.addedLines.length >= 6;
    });

    const alreadyFlagged = signals.some(
      (s) =>
        s.id === "auth_change_without_tests" ||
        s.id === "infra_iam_policy_change" ||
        s.id === "api_contract_change" ||
        s.id === "retry_or_timeout_change" ||
        s.id === "cache_key_change" ||
        s.id === "sql_injection_risk" ||
        s.id === "exposed_admin_endpoint" ||
        s.id === "hardcoded_secret",
    );

    if (untestedProdFiles.length > 0 && !alreadyFlagged) {
      const firstFile = untestedProdFiles[0];
      if (firstFile) {
        addSignal({
          id: "prod_code_without_tests",
          severity: "medium",
          file: firstFile.path,
          message:
            "Production code modified across " +
            String(untestedProdFiles.length) +
            " file(s) with no test additions or updates.",
          evidence:
            firstFile.path +
            " (+" +
            String(firstFile.addedLines.length) +
            "/-" +
            String(firstFile.removedLines.length) +
            ")",
        });
      }
    }
  }

  // 13. Large refactor across many files / lines
  const totalChangedLines = stats.totalAdditions + stats.totalDeletions;
  if (totalChangedLines >= 300 || (stats.totalFiles >= 6 && totalChangedLines >= 150)) {
    const anchorFile = stats.files[0]?.path ?? "unknown";
    addSignal({
      id: "large_unreviewed_refactor",
      severity: "medium",
      file: anchorFile,
      message:
        "Large diff (" +
        String(stats.totalFiles) +
        " files, +" +
        String(stats.totalAdditions) +
        "/-" +
        String(stats.totalDeletions) +
        " lines) increases review blind spots.",
      evidence: String(stats.totalFiles) + " files, " + String(totalChangedLines) + " changed lines",
    });
  }

  return signals;
}
