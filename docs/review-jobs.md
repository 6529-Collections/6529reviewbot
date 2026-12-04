# Review Jobs

Review jobs are the boundary between GitHub App events and model execution.
They make fanout explicit before any provider call happens.

## Why Jobs Exist

A single GitHub event can request more than one unit of work:

- an opened PR can request general, WCAG, i18n, security, configured
  backend-, contract-, or Safe App-specialized reviews, and configured
  responsiveness reviews;
- a synchronize event can request a follow-up review;
- a maintainer comment can request one kind, multiple kinds, or all default
  kinds;
- the same model-backed review kind can run through more than one
  provider/model lane.
- the advisory `glm-swarm` kind always runs through its fixed
  `openrouter:z-ai/glm-5.2` lane and then fans out internally into bounded
  GLM reviewer threads before posting one synthesized comment.
- the advisory `language` kind always runs through its fixed
  `anthropic:claude-opus-5-5` lane, the model its calibration record covers.

`src/review-job.cjs` expands that event into concrete jobs. Each job has one
review kind and one lane. Model-backed review kinds use provider/model lanes.
`responsiveness` uses the deterministic `github:actions-ubuntu-latest` lane so
GitHub Actions compute is visible to budget and run-control dimensions.
`stream-contracts` is an ordinary provider-backed lane fanout with a
6529Stream-specific contract prompt.
`glm-swarm` uses a fixed `openrouter:z-ai/glm-5.2` lane so it can be enabled
without changing existing Opus-backed lanes.
`language` uses a fixed `anthropic:claude-opus-5-5` lane, so its grades come
from the model `config/language-judge.json` holds calibration results for.

## Job Shape

Each job contains only routing and audit data:

```json
{
  "id": "rj_...",
  "version": 1,
  "status": "pending",
  "repository": { "fullName": "6529-Collections/example" },
  "deliveryId": "github-delivery-id",
  "trigger": "pull_request",
  "prNumber": 12,
  "headSha": "abc123...",
  "baseSha": "def456...",
  "headRefName": "feature/review-target",
  "requestor": "maintainer",
  "reviewKind": "security",
  "provider": "anthropic",
  "model": "claude-opus-5-5",
  "lane": "anthropic:claude-opus-5-5"
}
```

The job ID is deterministic for the delivery, PR, head SHA, review kind, and
lane. Replays can therefore detect duplicated work without trusting prompt
text or visible comments.

Jobs also carry a `runKey`. Unlike `id`, the run key intentionally excludes
the GitHub delivery id, so duplicate webhook deliveries for the same PR head,
comment command, review kind, provider, and model can be deduped. Provider and
model are included in the run key so the same review kind can still run through
multiple lanes.

## Lanes

Lanes are configured centrally. Production runs one lane; each added lane, such
as `openai:gpt-5.5`, runs every review kind again:

```text
REVIEWBOT_REVIEW_LANES=anthropic:claude-opus-5-5
```

If `REVIEWBOT_REVIEW_LANES` is empty, the app creates one lane from:

```text
REVIEWBOT_DEFAULT_PROVIDER
REVIEWBOT_DEFAULT_MODEL
REVIEW_PROVIDER
REVIEW_MODEL
REVIEW_DEFAULT_<PROVIDER>_MODEL
```

The built-in Anthropic default is `claude-opus-5-5`, run at medium effort
(`REVIEW_THINKING_EFFORT`), but the default is still configuration-driven through [Model Catalog](model-catalog.md) so the model can
be updated in one place.

OpenRouter lanes should name an explicit model:

```text
REVIEWBOT_REVIEW_LANES=openrouter:anthropic/claude-sonnet-4
```

The `glm-swarm` review kind is the exception to ordinary lane fanout: it is
always pinned to `openrouter:z-ai/glm-5.2`. Repository lane config cannot turn
that review kind into an Anthropic or OpenAI job, and central Opus lanes remain
unchanged.

The `language` review kind is pinned the same way, to
`anthropic:claude-opus-5-5` (`LANGUAGE_REVIEW_LANE` in `src/review-job.cjs`).
Central `REVIEWBOT_REVIEW_LANES` and repository `lanes` do not change it, and
the worker ignores a dispatched provider or model for it. Changing that model
is a code change, an App image deploy and a new calibration run.

Repository config may specify `lanes`, but only lanes that central
`REVIEWBOT_REVIEW_LANES` or `REVIEWBOT_OPT_IN_REVIEW_LANES` allows are kept. A
target repo can choose among allowed lanes, including opt-in lanes that no repo
gets by default; it cannot introduce a new provider or model by editing repo
config. A repo whose named lanes are all disallowed falls back to the central
default lanes.

## Fanout Limit

Use this variable to cap accidental or malicious fanout:

```text
REVIEWBOT_MAX_JOBS_PER_DELIVERY=12
```

The app denies a delivery that would create more jobs than this limit. This is
a pre-provider guardrail. The default is `12`, enough for the standard initial
set across two provider/model lanes, or for a one-lane specialist profile such
as `6529-safe-app` with GLM swarm and responsiveness. Raise it only for
trusted high-volume deployments with reviewed budgets and worker capacity.

`npm run check:self-dogfood-replay` exercises this guard through the webhook
replay path: a deliberate two-lane command creates distinct jobs and run keys,
while the same command with a lower central max-jobs cap fails before budget
admission or queue dispatch.

## Budget Admission

Budget admission runs per job, not once per webhook delivery. This matters
because provider, model, and review-kind budgets can differ.

Flow:

1. Normalize the GitHub webhook.
2. Evaluate trusted-actor admission.
3. Expand the event into review jobs.
4. Evaluate budget admission for each job's provider, model, and review kind.
5. Claim run-control slots for dedupe and concurrency.
6. Queue only budget-admitted and run-control-admitted jobs.

The webhook response includes admitted `jobs` and budget-denied `deniedJobs`
summaries so operators can see exactly what happened.

Run-control-denied jobs also appear in `deniedJobs`, and the response includes
a `runControl` summary once jobs reach the claim stage. See
[run-control.md](run-control.md).

## Worker Contract

The current default queue does not execute jobs. Production workers should
consume admitted jobs and invoke the existing review engine with equivalent
environment:

```text
GH_REPO=<job.repository.fullName>
PR_NUMBER=<job.prNumber>
PR_HEAD_SHA=<job.headSha>
PR_BASE_SHA=<job.baseSha>
PR_HEAD_REF=<job.headRefName>
PR_HEAD_REPO=<job.headRepoFullName>
REVIEW_KIND=<job.reviewKind>
REVIEW_PROVIDER=<job.provider>
REVIEW_MODEL=<job.model>
REVIEWBOT_RUN_KEY=<job.runKey>
```

Workers must still enforce engine-level context, token, timeout, and source
path limits. Job admission is not a substitute for provider-call guardrails.
The GLM swarm runner adds its own internal thread, per-thread output token,
synthesis output token, total output token, prompt input, and actual-cost caps
before and during the internal OpenRouter calls. A single empty internal
reviewer output is marked as unavailable and the runner posts a partial
advisory review only when at least one other reviewer returned usable output.
Empty synthesis output, all-empty GLM reviewer output, and empty output from
ordinary model-backed review jobs still fail the job instead of posting a
generic no-finding comment. Those failures should be investigated as provider,
prompt, or adapter failures.

Workers can also pass the full job JSON to:

```bash
node bin/run-review-job.cjs --job-file job.json
```

`bin/run-review-job.cjs` is preferred for central workers because it updates
the durable run-control claim from `running` to `completed` or `failed` when
`REVIEWBOT_RUN_CONTROL_LEDGER_ENABLED=true`.

See [worker-adapters.md](worker-adapters.md).
