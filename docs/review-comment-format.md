# Review Comment Format

`6529bot` posts one pull request comment per admitted review job. The visible
comment is meant for maintainers and contributors. The hidden metadata marker
is meant only for bot history, dedupe, and follow-up review state.

## Visible Shape

Successful model-backed comments use this shape:

````md
## 6529bot <review label> - <short-sha>

**Verdict**: <allowed verdict>

<concise findings and supporting detail>
````

When the verdict is the review kind's clean verdict, the successful comment
ends after the visible review body. When the verdict is actionable, the comment
also includes a collapsible agent prompt section:

````md
## 6529bot <review label> - <short-sha>

**Verdict**: <allowed verdict>

<concise findings and supporting detail>

<details>
<summary>Prompt for all review comments with AI agents</summary>

```text
Verify each finding against current code. Fix only still-valid issues, skip the rest with a brief reason, keep changes minimal, and validate.

Review comments:
From 6529bot <review label> on <repo>#<pr> (<short-sha>):
<same visible review body>
```

</details>
````

The review label and allowed verdicts are tied to the review kind:

| Review kind | Review label | Allowed verdicts |
| --- | --- | --- |
| `general` | `general PR review` | `Good to merge`, `Needs changes`, `Blocking issues` |
| `followup` | `follow-up commit review` | `No new findings`, `Needs changes`, `Blocking issues` |
| `wcag` | `WCAG 2.2 AA analysis` | `No WCAG findings`, `Needs changes`, `Blocking issues` |
| `i18n` | `i18n analysis` | `No i18n findings`, `Needs changes`, `Blocking issues` |
| `security` | `crypto security analysis` | `No security findings`, `Needs changes`, `Blocking issues` |
| `deploy-actions` | `deploy/actions review` | `No deploy/action findings`, `Needs changes`, `Blocking issues` |
| `auth-api` | `auth/API contract review` | `No auth/API findings`, `Needs changes`, `Blocking issues` |
| `db-lambda` | `DB/Lambda dataflow review` | `No DB/Lambda findings`, `Needs changes`, `Blocking issues` |
| `media-external` | `media/external input review` | `No media/external input findings`, `Needs changes`, `Blocking issues` |
| `stream-contracts` | `6529Stream contract review` | `No 6529Stream contract findings`, `Needs changes`, `Blocking issues` |
| `safe-write` | `Safe write path review` | `No Safe write findings`, `Needs changes`, `Blocking issues` |
| `release-deploy` | `release and deployment review` | `No release/deployment findings`, `Needs changes`, `Blocking issues` |
| `privacy-evidence` | `privacy and evidence review` | `No privacy/evidence findings`, `Needs changes`, `Blocking issues` |
| `signer-ux` | `signer UX review` | `No signer UX findings`, `Needs changes`, `Blocking issues` |
| `responsiveness` | `responsiveness review` | `Responsive checks passed`, `Needs changes`, `Review did not run` |
| `language` | `language review` | `Passes`, `Below the pass mark`, `Partly graded` |

The first visible body line should be a verdict and should use one of the
allowed verdicts for the review kind.

Findings may be grouped when it improves scanning:

```md
### Critical
### Important
### Nice-to-have
### Resolved since last review
```

Empty sections should be omitted. Findings should cite concrete files, lines,
behaviors, or test gaps where possible, and should avoid copying private
diagnostics, raw prompts, provider payloads, secrets, tokens, or hidden
metadata.

Successful review comments with actionable verdicts include a collapsible
agent prompt section. The section is intended to make valid findings easy to
copy into an AI coding agent. It duplicates only the visible review body and
must not include hidden metadata, raw model prompts, provider payloads,
secrets, tokens, or private operator diagnostics.

Responsiveness comments use the same heading and hidden-marker contract. The
deterministic Playwright runner always produces the underlying evidence. When
the visual AI pass is enabled, the visible body starts with an Opus-written
summary based on the deterministic findings and screenshots, followed by a
collapsible deterministic details block. Full-resolution screenshot links stay
visible for humans and bots; Opus receives resized local JPEG copies so
many-image requests stay within provider image limits. When the visual pass is
disabled or unavailable, the deterministic summary is posted directly.

Responsiveness jobs record provider `github`, model `actions-ubuntu-latest`,
zero token usage, and an estimated GitHub Actions cost so budgets can account
for the compute lane. If the visual pass runs, the worker also records a
separate `responsiveness_visual` usage row for provider `anthropic` and the
configured Opus model. When the central workflow has a GitHub artifact URL, the
visible body includes a screenshot artifact link and turns slowest-check
screenshot paths into links. When private S3 artifact upload is configured,
those screenshot paths link to the App server viewer route for each individual
screenshot.

## Hidden Metadata

Every posted bot comment begins with an HTML comment:

```md
<!-- 6529-review-bot:{"version":1,"marker":"..."} -->
```

This marker records bounded operational metadata such as review kind, provider,
model, lane, head SHA, repository, PR number, changed-file count, changed-line
count, and creation time.

The `language` kind adds `advisory`, `writer`, `writerCommit`, `grade`,
`passes`, `voices`, and `texts` to its marker, and posts a
`language-notice` marker when a pass cannot grade anything. See
[language-review.md](language-review.md#the-comment).

Hidden metadata is not a user-facing API. Follow-up reviews trust metadata only
from configured bot authors, and hidden bot markers are stripped before prior
comments are added to model prompt context. Users and PR authors can write text
that looks like a marker, but it must not be trusted unless GitHub identifies
the comment author as a configured bot account.

## Budget-Skip Comments

If budget admission denies a review before any provider call, the bot posts a
bounded skip comment instead of a model-backed review:

```md
## 6529bot <review label> skipped - <short-sha>

**Verdict**: Review skipped due to configured budget.

<redacted budget reason>

No model provider was called. Adjust the review-bot budget variables or run a
narrower review if this PR still needs AI review.
```

Budget-skip comments also include hidden metadata, but `kind` is
`budget-skip` and the original review kind is recorded separately as
`reviewKind`.

## Operational-Failure Comments

If the worker cannot hydrate a PR diff before calling a provider, the bot posts
a bounded operational-failure comment instead of silently failing in Actions:

```md
## 6529bot <review label> could not run - <short-sha>

**Verdict**: Review did not run due to an operational failure.

Reason: <redacted failure reason>

No model provider was called before this failure. The bot will need the workflow
or operator to rerun this review after the diff can be hydrated.
```

Operational-failure comments also include hidden metadata, but `kind` is
`operational-failure` and the original review kind is recorded separately as
`reviewKind`.

## Compatibility

Pre-v1 releases may still adjust headings, hidden metadata fields, or budget
skip wording. Any change to hidden metadata, visible heading shape, verdict
contract, or budget-skip wording should be called out in release notes because
it can affect follow-up review behavior, dashboards, and operator support.

Related docs:

- [Comment Commands](comment-commands.md)
- [Review Workflows](review-workflows.md)
- [Security Model](security-model.md)
- [Architecture](architecture.md)
