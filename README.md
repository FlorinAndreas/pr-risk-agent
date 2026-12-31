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
# Groq (defaults to https://api.groq.com/openai/v1 and openai/gpt-oss-120b)
export GROQ_API_KEY=gsk_...

# Or OpenAI (defaults to https://api.openai.com/v1 and gpt-4o-mini)
export OPENAI_API_KEY=sk-...
```

You can override the endpoint or model with `LLM_BASE_URL` and `LLM_MODEL`, or force offline mode with `--offline`.

Every report records where it came from in `report.source`, and the CLI prints it:

- `llm`: the model wrote it (with the model name, any cited files that were not in the diff and got dropped, and any empty fields that were filled from the offline analyzer).
- `offline`: the deterministic analyzer, because no key is set or `--offline` was passed.
- `offline-fallback`: a key is set but the LLM call failed (with the error), so the offline analyzer was used. Rate limits (HTTP 429) and 5xx errors are retried with backoff before this happens.

## Running the 20 Braintrust evals

```bash
npm run eval
```

- Runs all 20 cases in `evals/dataset.ts` (7 high-risk, 6 medium-risk, 7 low-risk) with the offline analyzer. It never calls an LLM, even if a key is set, so it is deterministic and needs no secrets. This is what CI runs.
- Computes `riskLevelAccuracy`, `requiredSignalsCaught`, and `fileCitationAccuracy` (catches hallucinated file paths).
- Exits non-zero if the overall score falls below `0.90`.
- When `BRAINTRUST_API_KEY` is set, also logs the experiment to Braintrust via `Eval(...)` from the `braintrust` SDK.

## Offline vs live evals

The offline score shows the rules work. It says nothing about how a real model does on the same cases, so there is a second command for that:

```bash
GROQ_API_KEY=gsk_... npm run eval:live
```

| Metric | Offline (`npm run eval`) | Live (`npm run eval:live`) |
| --- | --- | --- |
| Model | deterministic analyzer | `openai/gpt-oss-120b` via Groq, 31 Dec 2026 |
| riskLevelAccuracy | 100.0% | 100.0% |
| requiredSignalsCaught | 100.0% | 100.0% |
| fileCitationAccuracy | 100.0% | 100.0% |
| Overall (20 cases) | 100.0% | 100.0% |
| Cases that fell back to offline | n/a | 0 of 20 |
| Cited files outside the diff (dropped) | n/a | 0 |
| Fields filled from offline | n/a | `recommendedChecks` on 4 low-risk cases (not scored) |

The live run was on 31 Dec 2026 with `openai/gpt-oss-120b` on the Groq free tier, one case at a time. All 20 reports came from the model. On 4 low-risk cases the model returned no recommended checks, so that field was filled from the offline analyzer. Per-case results are in [docs/live-eval-2026-12-31.md](docs/live-eval-2026-12-31.md).

What this does and doesn't show:

- The graph always runs the two static tools first, and the model writes the report from their output. So `requiredSignalsCaught` mostly measures the static rules. What the live run adds is that the model set the right risk level on all 20 cases and cited no files outside the diff.
- The 20 cases were written by me for this project. They are small and not adversarial.
- This is one run with one model.

What `eval:live` does:

- Requires `GROQ_API_KEY` or `OPENAI_API_KEY` and exits with an error if neither is set.
- Forces LLM mode and runs all 20 cases, printing the same table plus a source column.
- Fails if any case fell back to the offline analyzer, and lists those cases with the error. A fallback report would otherwise score like the offline rules and hide a broken model call.
- Keeps the 90% gate. Change it with `EVAL_THRESHOLD` (0 to 1, for example `EVAL_THRESHOLD=0.8`).
- Runs one case at a time by default and retries rate limits with backoff, which suits the Groq free tier. Set `EVAL_CONCURRENCY` (1 to 8) on a paid plan.
- Writes the full results to `evals/results/live-<timestamp>.json` (gitignored).
- Logs to Braintrust when `BRAINTRUST_API_KEY` is set, with `mode: live` and the model name in the experiment metadata.

Notes on reading the numbers:

- `requiredSignalsCaught` comes from the static checks, which run before the model, so it is the same in both modes.
- Cited files that are not in the diff are dropped before scoring, so `fileCitationAccuracy` measures the guarded output. The live run prints how many were dropped, and the JSON file lists them per case.

Getting a free Groq key:

1. Sign up at [console.groq.com](https://console.groq.com).
2. Create a key under [API Keys](https://console.groq.com/keys).
3. Run `GROQ_API_KEY=gsk_... npm run eval:live` from the repo root.

The default Groq model is `openai/gpt-oss-120b`, a production model on Groq. Try another with `LLM_MODEL`, for example `LLM_MODEL=openai/gpt-oss-20b`. A run makes about 20 requests, well inside the free tier's daily limit.

The `Live evals` workflow in `.github/workflows/live-evals.yml` runs the same command by hand from the Actions tab. It only runs when started manually and reads the key from a `GROQ_API_KEY` repository secret.

## CI and pr-proof

- `.github/workflows/ci.yml`: runs on `push` to `main` and `pull_request` with `permissions: contents: read`. Executes `npm ci`, `npm run typecheck`, `npm test`, `npm run eval`, and `npm run build`.
- `.pr-proof.yml` + `.github/workflows/pr-proof.yml`: configured for `FlorinAndreas/pr-proof@v1` to run Typecheck, Tests, Evals, and Build on every PR and report the results back to the PR and dashboard.

## Deploying (optional)

The core graph in `src/index.ts` has no server lock-in:

- **Render**: wrap `streamAnalyzePr` and `resumeApproval` in a small Node HTTP handler (Express/Fastify/Hono) with a persistent checkpointer (SQLite or Postgres) and deploy on Render's free web service tier.
- **AWS Lambda with CDK**: package the compiled `dist/` handler as a Node.js 22 Lambda behind API Gateway HTTP API, store thread checkpoints in DynamoDB or RDS, and set a $20 AWS budget alert before deploying.
