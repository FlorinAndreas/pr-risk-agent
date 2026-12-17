import type {
  DiffFileStat,
  DiffStats,
  ParsedDiffFile,
  SensitivePathCategory,
} from "../types.js";

const TEST_PATH_PATTERNS: RegExp[] = [
  /(^|\/)(__tests__|tests|test)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.go$/i,
];

const SENSITIVE_PATH_RULES: Array<{
  category: SensitivePathCategory;
  patterns: RegExp[];
}> = [
  {
    category: "ci_workflow",
    patterns: [/^\.github\/workflows\//i, /^\.gitlab-ci\.ya?ml$/i],
  },
  {
    category: "auth_security",
    patterns: [
      /(^|\/)(auth|security|rbac|oauth|jwt|session|permissions|crypto|admin)(\/|\.|$)/i,
      /authMiddleware/i,
    ],
  },
  {
    category: "infra_iac",
    patterns: [
      /(^|\/)(infra|cdk|terraform|iac)\//i,
      /\.tf$/i,
      /(^|\/)Dockerfile(\.|$)/i,
      /(^|\/)serverless\.ya?ml$/i,
      /iam/i,
      /stack\.ts$/i,
    ],
  },
  {
    category: "db_migration",
    patterns: [/(^|\/)migrations?\//i, /\.sql$/i, /schema\.prisma$/i],
  },
  {
    category: "dependencies",
    patterns: [
      /(^|\/)package\.json$/i,
      /(^|\/)package-lock\.json$/i,
      /(^|\/)pnpm-lock\.yaml$/i,
      /(^|\/)yarn\.lock$/i,
      /(^|\/)requirements\.txt$/i,
    ],
  },
];

function stripGitPrefix(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^"(.*)"$/, "$1");
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

export function isTestFilePath(filePath: string): boolean {
  return TEST_PATH_PATTERNS.some((pattern) => pattern.test(filePath));
}

export function classifySensitivePath(filePath: string): SensitivePathCategory[] {
  const categories: SensitivePathCategory[] = [];
  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(filePath))) {
      categories.push(rule.category);
    }
  }
  return categories;
}

/**
 * Parses a unified git diff into per-file added, removed, and hunk lines.
 */
export function parseDiffFiles(diff: string): ParsedDiffFile[] {
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let pendingOldPath: string | null = null;

  const getOrCreateFile = (filePath: string): ParsedDiffFile => {
    const clean = stripGitPrefix(filePath);
    const existing = files.find((f) => f.path === clean);
    if (existing) {
      return existing;
    }
    const next: ParsedDiffFile = {
      path: clean,
      addedLines: [],
      removedLines: [],
      hunkLines: [],
    };
    files.push(next);
    return next;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git\s+(\S+)\s+(\S+)/.exec(line);
      if (match && match[2]) {
        pendingOldPath = match[1] ? stripGitPrefix(match[1]) : null;
        current = getOrCreateFile(match[2]);
      } else {
        current = null;
      }
      continue;
    }

    if (line.startsWith("--- ")) {
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        pendingOldPath = stripGitPrefix(raw);
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        current = getOrCreateFile(raw);
      } else if (pendingOldPath) {
        current = getOrCreateFile(pendingOldPath);
      }
      continue;
    }

    if (current === null) {
      continue;
    }

    if (line.startsWith("@@")) {
      current.hunkLines.push(line);
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.addedLines.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.removedLines.push(line.slice(1));
    }
  }

  return files;
}

/**
 * Tool: inspectDiffStats
 * Summarizes changed files, line counts, sensitive paths, and test coverage in a diff.
 */
export function inspectDiffStats(diff: string): DiffStats {
  const parsedFiles = parseDiffFiles(diff);
  const files: DiffFileStat[] = parsedFiles.map((file) => ({
    path: file.path,
    additions: file.addedLines.length,
    deletions: file.removedLines.length,
    isTest: isTestFilePath(file.path),
    sensitiveCategories: classifySensitivePath(file.path),
  }));

  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
  const hasTestsChanged = files.some((f) => f.isTest);
  const sensitivePaths = files
    .filter((f) => f.sensitiveCategories.length > 0)
    .map((f) => ({ path: f.path, categories: f.sensitiveCategories }));

  return {
    files,
    totalFiles: files.length,
    totalAdditions,
    totalDeletions,
    hasTestsChanged,
    sensitivePaths,
  };
}
