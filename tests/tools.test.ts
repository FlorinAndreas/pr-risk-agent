import { describe, expect, it } from "vitest";
import { checkRiskSignals } from "../src/tools/checkRiskSignals.js";
import { inspectDiffStats } from "../src/tools/inspectDiffStats.js";

describe("inspectDiffStats", () => {
  it("parses changed files, line counts, sensitive paths, and test presence", () => {
    const diff = [
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -1,3 +1,4 @@",
      " name: CI",
      "+permissions: read-all",
      "diff --git a/tests/example.test.ts b/tests/example.test.ts",
      "--- /dev/null",
      "+++ b/tests/example.test.ts",
      "@@ -0,0 +1,2 @@",
      "+import { it } from 'vitest';",
      "+it('passes', () => {});",
    ].join("\n");

    const stats = inspectDiffStats(diff);
    expect(stats.totalFiles).toBe(2);
    expect(stats.totalAdditions).toBe(3);
    expect(stats.totalDeletions).toBe(0);
    expect(stats.hasTestsChanged).toBe(true);
    expect(stats.sensitivePaths).toEqual([
      { path: ".github/workflows/ci.yml", categories: ["ci_workflow"] },
    ]);
  });

  it("handles empty diffs cleanly", () => {
    const stats = inspectDiffStats("");
    expect(stats.totalFiles).toBe(0);
    expect(stats.hasTestsChanged).toBe(false);
    expect(stats.sensitivePaths).toEqual([]);
  });
});

describe("checkRiskSignals", () => {
  it("flags pull_request_target and write-all permissions in workflows", () => {
    const diff = [
      "diff --git a/.github/workflows/pr.yml b/.github/workflows/pr.yml",
      "--- a/.github/workflows/pr.yml",
      "+++ b/.github/workflows/pr.yml",
      "@@ -1,2 +1,4 @@",
      "+on: pull_request_target",
      "+permissions: write-all",
    ].join("\n");

    const signals = checkRiskSignals(diff);
    const ids = signals.map((s) => s.id);
    expect(ids).toContain("pull_request_target_trigger");
    expect(ids).toContain("broad_workflow_permissions");
  });

  it("flags hardcoded secrets but ignores process.env placeholders", () => {
    const safeDiff = [
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,2 +1,3 @@",
      "+const apiKey = process.env.OPENAI_API_KEY ?? '';",
    ].join("\n");

    expect(checkRiskSignals(safeDiff)).toEqual([]);

    const unsafeDiff = [
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,2 +1,3 @@",
      "+const apiKey = 'sk-proj1234567890abcdef123456';",
    ].join("\n");

    const signals = checkRiskSignals(unsafeDiff);
    expect(signals.map((s) => s.id)).toContain("hardcoded_secret");
  });

  it("flags destructive SQL migrations and SQL injection", () => {
    const diff = [
      "diff --git a/db/migrations/001_cleanup.sql b/db/migrations/001_cleanup.sql",
      "--- /dev/null",
      "+++ b/db/migrations/001_cleanup.sql",
      "@@ -0,0 +1,1 @@",
      "+DROP TABLE sessions;",
      "diff --git a/src/repo/users.ts b/src/repo/users.ts",
      "--- a/src/repo/users.ts",
      "+++ b/src/repo/users.ts",
      "@@ -1,2 +1,3 @@",
      "+db.query(\x60DELETE FROM users WHERE id = '\${userId}'\x60);",
    ].join("\n");

    const ids = checkRiskSignals(diff).map((s) => s.id);
    expect(ids).toContain("destructive_sql_migration");
    expect(ids).toContain("sql_injection_risk");
  });

  it("returns no risk signals for docs-only updates", () => {
    const diff = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,4 @@",
      "+Updated install instructions.",
    ].join("\n");

    expect(checkRiskSignals(diff)).toEqual([]);
  });
});
