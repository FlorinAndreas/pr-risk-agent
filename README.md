# pr-risk-agent

A TypeScript PR-risk analysis agent built with **LangGraph.js**, **human-in-the-loop approval**, and a **20-case Braintrust eval suite** wired into GitHub Actions and [`pr-proof`](https://github.com/FlorinAndreas/pr-proof).

It reads a unified git diff, runs deterministic analysis tools, drafts a structured risk summary (using Groq/OpenAI when configured, or an offline analyzer when no API key is set), and pauses at a LangGraph `interrupt()` checkpoint until a human approves, requests a revision, or rejects the report.

## Architecture

```mermaid
flowchart LR
  Start([START]) --> Analyze["analyze_diff\ninspectDiffStats + checkRiskSignals"]
  Analyze --> Draft["draft_summary\nLLM or deterministic offline analyzer"]
  Draft --> Human{"human_approval\nLangGraph interrupt()"}
  Human -- "revise + note" --> Draft
  Human -- "approve / reject" --> Finalize["finalize\nrecord approved or rejected status"]
  Finalize --> End([END])
```

- **Tools (`src/tools/`)**:
  - `inspectDiffStats`: parses changed files, line counts, sensitive paths (`.github/workflows`, auth/security, IaC/CDK, DB migrations, dependencies), and whether tests were updated.
  - `checkRiskSignals`: static scanner that flags concrete risks (`pull_request_target`, `permissions: write-all`, hardcoded secrets, auth changes without tests, destructive SQL, SQL injection, exposed admin routes, IAM policy edits, major dependency bumps, API contract changes, retry/timeout changes, cache key edits, untested prod code, large refactors).
- **Workflow (`src/agent/graph.ts`)**: LangGraph.js `StateGraph` with `MemorySaver` checkpointing per `thread_id`, streaming node updates (`streamAnalyzePr`), and interrupt/resume (`resumeApproval`).
- **Evals (`evals/`)**: 20 labeled PR diff cases scored on `riskLevelAccuracy`, `requiredSignalsCaught`, and `fileCitationAccuracy`. Fails CI if the overall score drops below `90%`.

## Quickstart

Requires Node.js 22+.

```bash
npm install
npm run typecheck
npm test
npm run eval
npm run build
```

Run the CLI against one of the sample diffs:

```bash
npm run analyze -- --diff examples/high-risk-workflow.diff
```

In an interactive terminal, the CLI streams each graph node, prints the drafted report, and pauses at `human_approval` to ask for `approve`, `revise`, or `reject`. For non-interactive runs:

```bash
npm run analyze -- --diff examples/high-risk-workflow.diff --auto-approve
```

## Offline mode vs Groq / OpenAI

By default, if neither `OPENAI_API_KEY` nor `GROQ_API_KEY` is set, `draft_summary` uses the deterministic offline analyzer (`buildDeterministicReport`). That keeps local demos, unit tests, and CI fast and free.

To use an LLM for the summary step, copy `.env.example` to `.env` and export either key:

```bash
# Groq (defaults to https://api.groq.com/openai/v1 and llama-3.3-70b-versatile)
export GROQ_API_KEY=gsk_...

# Or OpenAI (defaults to https://api.openai.com/v1 and gpt-4o-mini)
export OPENAI_API_KEY=sk-...
```

You can override the endpoint or model with `LLM_BASE_URL` and `LLM_MODEL`, or force offline mode with `--offline`.

## Running the 20 Braintrust evals

```bash
npm run eval
```

- Runs all 20 cases in `evals/dataset.ts` (7 high-risk, 6 medium-risk, 7 low-risk).
- Computes `riskLevelAccuracy`, `requiredSignalsCaught`, and `fileCitationAccuracy` (catches hallucinated file paths).
- Exits non-zero if the overall score falls below `0.90`.
- When `BRAINTRUST_API_KEY` is set, also logs the experiment to Braintrust via `Eval(...)` from the `braintrust` SDK.

## CI and pr-proof

- `.github/workflows/ci.yml`: runs on `push` to `main` and `pull_request` with `permissions: contents: read`. Executes `npm ci`, `npm run typecheck`, `npm test`, `npm run eval`, and `npm run build`.
- `.pr-proof.yml` + `.github/workflows/pr-proof.yml`: configured for `FlorinAndreas/pr-proof@v1` to run Typecheck, Tests, Evals, and Build on every PR and report the results back to the PR and dashboard.

## Deploying (optional)

The core graph in `src/index.ts` has no server lock-in:

- **Render**: wrap `streamAnalyzePr` and `resumeApproval` in a small Node HTTP handler (Express/Fastify/Hono) with a persistent checkpointer (SQLite or Postgres) and deploy on Render's free web service tier.
- **AWS Lambda with CDK**: package the compiled `dist/` handler as a Node.js 22 Lambda behind API Gateway HTTP API, store thread checkpoints in DynamoDB or RDS, and set a $20 AWS budget alert before deploying.
