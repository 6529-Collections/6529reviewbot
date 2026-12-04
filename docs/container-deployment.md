# Container Deployment

This guide covers the repository-owned container image for the central
`6529bot` App server.

The image is for the bot-owned backend process: webhook verification,
admission, budget checks, usage/admin APIs, run-control wiring, job ledger
events, and worker dispatch. Target repositories still receive no provider
keys, AWS credentials, GitHub App private keys, or bot implementation code.

## Image Contents

The checked-in `Dockerfile` builds a production runtime image that includes:

- Node.js 22;
- production npm dependencies from `package-lock.json`;
- `bin/`, `src/`, `config/`, and `templates/`;
- CA certificates for outbound HTTPS;
- a non-root `node` runtime user;
- a `/healthz` Docker health check.

It intentionally does not copy docs, manager memory, local checkouts, local
`node_modules`, `.env` files, private evidence, git metadata, or GitHub CLI
state into the runtime image.

`npm run check:container-image` statically enforces that contract for the
checked-in `Dockerfile` and `.dockerignore`. It verifies the runtime-only copy
set, non-root startup, `/healthz` health check, production dependency install,
CA certificate setup, and public/private artifact exclusions without needing a
local Docker daemon.

## Build

Build locally or in a trusted builder:

```bash
docker build -t 6529reviewbot:local .
```

The base image is configurable for operators who pin images by digest:

```bash
docker build \
  --build-arg NODE_IMAGE=node:22-bookworm-slim \
  -t 6529reviewbot:local .
```

For production, publish the reviewed image to an operator-owned registry such
as ECR. Keep the image digest, builder identity, source commit, and
vulnerability scan result in the private operator evidence record.
Use [Container Publish Plan](container-publish-plan.md) to produce the dry-run
build, push, digest capture, vulnerability scan, and evidence commands before
running live registry operations:

```bash
npm run container:publish-plan -- -- --image <operator-registry>/6529reviewbot --release v0.1.0 --require-ready
```

## Runtime Configuration

Run the image with secrets injected by the hosting platform, not baked into the
image:

```bash
docker run --rm \
  --env-file .env.production \
  -p 8080:8080 \
  6529reviewbot:local
```

The server listens on `PORT` or `REVIEWBOT_PORT`, defaulting to `8080`.

Minimum local smoke settings:

```text
REVIEWBOT_GITHUB_WEBHOOK_SECRET=<secret-store-value>
REVIEWBOT_WORKER_ADAPTER=noop
REVIEWBOT_WORKER_GITHUB_DISPATCH_MODE=api
REVIEWBOT_REPOSITORY_CONFIG_SOURCE=none
REVIEW_USAGE_ENABLED=false
REVIEWBOT_JOB_LEDGER_ENABLED=false
REVIEWBOT_RUN_CONTROL_LEDGER_ENABLED=false
```

Production should start from `templates/dogfood-central-env.example`, then
move real values into the platform secret store. Do not commit, copy into the
image, or log:

- GitHub App private keys;
- GitHub webhook secrets;
- provider API keys;
- AWS role, Data API, database, or secret values;
- alert webhooks, SNS destination details, or SES sender/recipient details;
- admin-auth shared or HMAC secrets.

Use `REVIEWBOT_GITHUB_APP_PRIVATE_KEY_BASE64` rather than a raw multiline key
when the hosting platform handles single-line secrets more reliably.

## Worker Dispatch

The image wires `bin/server.cjs` to the worker adapter selected by
`REVIEWBOT_WORKER_ADAPTER`.

Recommended startup sequence:

1. Deploy with `REVIEWBOT_WORKER_ADAPTER=noop`.
2. Verify `/healthz`, preflight, GitHub App ping, repository config loading,
   admission, budget decisions, and job fanout.
3. Enable `REVIEWBOT_WORKER_ADAPTER=github_actions` only after the central
   review-job workflow has its provider, GitHub App, AWS, and dispatch
   secrets.

For container deployments, set `REVIEWBOT_WORKER_GITHUB_DISPATCH_MODE=api`.
Configure `REVIEWBOT_WORKER_GITHUB_REPO`,
`REVIEWBOT_WORKER_GITHUB_WORKFLOW`, `REVIEWBOT_WORKER_GITHUB_REF`, and
`REVIEWBOT_WORKER_GITHUB_INSTALLATION_ID` for the GitHub App installation on
the central bot repository. Prefer a separate dispatch-only GitHub App through
`REVIEWBOT_WORKER_GITHUB_APP_ID` and
`REVIEWBOT_WORKER_GITHUB_APP_PRIVATE_KEY_BASE64`, installed only on the bot
repository with `Actions: write` permission. If those worker-specific
credentials are blank, the server reuses the main App credentials, which means
operators must explicitly accept `Actions: write` on every repository where
that App is installed. `REVIEWBOT_WORKER_GITHUB_TOKEN` remains available as an
explicit bot-owned fallback when operators cannot use an App installation id.
Keep any dispatch credential separate from the GitHub App installation tokens
used for target repository checkout and comments.

Preflight fails partial `REVIEWBOT_WORKER_GITHUB_APP_*` credential overrides
and warns when dispatch reuses the main App credentials. Keep
`npm run preflight -- -- --strict` in the deployment gate, then either configure
the dispatch-only App or record the accepted main-App permission boundary in
private operator evidence.

The `gh` dispatch mode remains available for compatibility outside this image,
but the runtime image does not include GitHub CLI state. Use the API path for
production.

The `local` adapter can run inside the container for tightly controlled worker
deployments, but it still needs an operator-provided target checkout, `gh`
authentication, provider keys, AWS settings, and usually a custom image with
the required local worker toolchain. Do not use `local` mode for untrusted
target repository code execution.

## Hosting Notes

Use a hosting platform that can provide:

- HTTPS termination for the GitHub webhook URL;
- secret injection from a managed store;
- outbound HTTPS to GitHub, model providers, and AWS Data API;
- private operator logs with retention controls;
- health checks on `/healthz`;
- restart and rollback controls;
- IAM roles or OIDC for AWS access.

For AWS, use ECS Fargate behind an Application Load Balancer. AWS App Runner
no longer accepts new customers, so a new AWS account cannot create App
Runner services. Keep Aurora, Secrets Manager, SNS, SES, and registry
identifiers in private operator runbooks rather than public release notes.

### 6529 Production

Since 2026-12-01 the 6529 production central server runs in a dedicated AWS
account that holds only this bot. The infrastructure is defined as code in
the private 6529 infrastructure repository (`Reviewbot` stack). The stack holds:

- a single ECS Fargate task (0.5 vCPU, 1 GB) behind an internet-facing ALB
  that terminates HTTPS for the webhook hostname;
- the usage ledger (Aurora PostgreSQL Serverless v2, reached only through the
  RDS Data API);
- the screenshot bucket, the image registry, and the runtime secrets in
  Secrets Manager;
- the GitHub Actions OIDC role the review jobs use.

Non-secret settings live in that repository, not in this one. Account IDs,
ARNs, and resource names stay in the private repository and operator runbook.

Size the task for bursts, not idle load. At 0.25 vCPU the server reached
100% CPU whenever several webhooks arrived together, because each Data API
call starts a short-lived Node child process. Health checks then timed out and
the task was replaced. The ALB health check allows a 10-second timeout and
5 failed checks before a task counts as unhealthy.

### Updating the 6529 Production Image

Ship a new central server image through the infrastructure repository, never
by editing the ECS task definition or service by hand. Hand edits drift from
the stack and are overwritten by the next deploy.

1. Build the image from a reviewed commit on `main` for `linux/amd64`. Tag it
   `<short commit sha>-<UTC yyyymmddHHMM>`.
2. Push it to the production account's ECR repository. Record the pushed
   digest in the private operator evidence record.
3. In the infrastructure repository, open a PR that changes only the
   `Reviewbot` image tag. Add any new non-secret settings to its settings file
   in the same PR. Add new secrets to Secrets Manager first, then to the
   stack's runtime secret list.
4. Run `cdk diff` for the `Reviewbot` stack. For an image-only change, the diff
   should show only the task definition image and the service's task
   definition reference.
5. Run `cdk deploy` for the `Reviewbot` stack and merge the PR. ECS starts the
   new task before it stops the old one, and the deployment circuit breaker
   rolls back if the new task fails its health checks.
6. Verify:
   - `GET /healthz` on the webhook hostname returns `{"ok":true}`;
   - the server log shows `listening on port 8080`, with webhook inbox passes
     and no failures;
   - the running task's image digest matches the pushed digest;
   - one real review completes end to end.

Roll back by restoring the previous image tag in the infrastructure
repository and deploying again.

## Verification

Before allowing GitHub webhook traffic:

```bash
npm run check:container-image
npm run check:container-publish-plan
npm run preflight -- -- --strict
```

From outside the container:

```text
GET /healthz
```

Then verify:

- invalid webhook signatures fail;
- GitHub App `ping` deliveries are acknowledged;
- `noop` mode returns explicit queue results without dispatching workers;
- job ledger and run-control settings match the intended release mode;
- admin routes require the 6529.io auth bridge when enabled;
- scheduled alerts run from the same production environment or a separately
  reviewed central job environment.

Use [deployment.md](deployment.md), [install.md](install.md), and
[operator-evidence-template.md](operator-evidence-template.md) for the full
production rollout and evidence flow.

## Rollback

Fast container rollback options:

```text
REVIEWBOT_WORKER_ADAPTER=noop
REVIEWBOT_ENABLED=false
REVIEWBOT_PUBLIC_REPO_MODE=off
```

If image rollback is needed, redeploy the prior reviewed image digest and keep
provider keys disabled until webhook replay and budget checks are understood.
For 6529 production, roll back through the infrastructure repository as
described in [Updating the 6529 Production Image](#updating-the-6529-production-image).
