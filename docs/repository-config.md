# Repository Configuration

Repository configuration lets each target repository choose how `6529bot`
behaves without moving provider keys, AWS credentials, or bot code into that
repository.

The file is optional. If no file is present, central App policy applies.

## File Locations

The App checks these paths, in order, on the target repository's base ref:

```text
.github/6529bot.yml
.github/6529bot.yaml
.github/6529bot.json
.6529reviewbot.yml
.6529reviewbot.yaml
.6529reviewbot.json
```

Use `.github/6529bot.yml` unless there is a repository-specific reason not to.
For first dogfood rollouts, start from
`templates/dogfood-command-only-config.yml` or
`templates/dogfood-repository-config.yml`.

Before opening the target repository PR, run
[Dogfood Target Packet](dogfood-target.md) to validate the selected config and
render a public-safe PR checklist:

```bash
npm run dogfood:target -- -- --repository-config <target-repo>/.github/6529bot.yml --mode auto --require-ready
```

For pull requests, config is read from the base ref, not the PR head. This
prevents a PR author from changing the bot policy inside the same PR that
triggers model spend.

Repository config belongs in the target repository and should not contain
secrets. If a config file is invalid or unavailable, the App returns only a
short, single-line, redacted reason in webhook and admin summaries. That keeps
operator feedback useful without treating repository-owned text as a private
diagnostic channel.

## What Repo Config Can Do

Repository config can:

- disable the bot for a repository;
- narrow review kinds on initial PRs and follow-up commits;
- disable comment commands;
- select provider/model lanes from the centrally allowed lane set;
- lower the max jobs per delivery;
- add stricter admission rules;
- add or lower budget caps;
- turn on the advisory `language` kind and set its 6529 Writer release and
  voices.

Repository config cannot:

- introduce a provider/model lane that central App policy did not allow;
- raise central budget caps;
- make central admission policy less restrictive;
- change provider keys, AWS access, GitHub App credentials, or worker runtime;
- execute repository code.

## Example

```yaml
version: 1
enabled: true

reviewKinds:
  allowed: [general, followup, wcag, i18n, security, deploy-actions, auth-api, db-lambda, media-external, stream-contracts, safe-write, release-deploy, privacy-evidence, signer-ux, glm-swarm, responsiveness]
  initial: [general, wcag, i18n, security]
  followup: [followup]

commands:
  enabled: true

lanes:
  - provider: anthropic
    model: claude-opus-4-8
  - provider: openai
    model: gpt-5.5

limits:
  maxJobsPerDelivery: 8

admission:
  publicRepoMode: trusted
  privateRepoMode: open
  draftPrMode: skip
  trustedUsers: []
  trustedTeams: []
  trustedOrganizations: []
  trustedPermission: write
  denyUsers: []

budget:
  mode: enforce
  defaultEstimatedCostUsd: 1
  caps:
    repo:
      dailyUsd: 25
      monthlyUsd: 500
    requestor:
      dailyUsd: 10
    pr:
      dailyUsd: 5
    provider:
      dailyUsd: 50
    model:
      dailyUsd: 25
    review_kind:
      dailyUsd: 15
```

## Schema Notes

`version` must be `1`.

`reviewKinds.allowed`, `reviewKinds.initial`, and `reviewKinds.followup` may
contain only:

```text
general
followup
wcag
i18n
security
deploy-actions
auth-api
db-lambda
media-external
stream-contracts
safe-write
release-deploy
privacy-evidence
signer-ux
glm-swarm
responsiveness
language
```

`reviewKinds.initial` may include any allowed kind except `followup`.
The backend specialist kinds are `deploy-actions`, `auth-api`, `db-lambda`,
and `media-external`. The Safe App specialist kinds are `safe-write`,
`release-deploy`, `privacy-evidence`, and `signer-ux`. Configure these per
repository when their domain matches the target app.
`glm-swarm` is advisory and uses a fixed OpenRouter GLM 5.2 lane; it is not
part of the default initial review set unless central or repository policy
explicitly opts it in.
`stream-contracts` is the 6529Stream smart-contract specialist. It should be
enabled only for `6529-Collections/6529Stream` or an intentionally equivalent
contract repo.
`responsiveness` runs the deterministic GitHub Actions viewport workflow, not
a model provider lane.
`language` grades changed text with 6529 Writer's language judge. It needs the
`language` key below, and `reviewKinds.followup` may list it to grade again
after each push.

`lanes` may be written as objects:

```yaml
lanes:
  - provider: anthropic
    model: claude-opus-4-8
```

or strings:

```yaml
lanes:
  - anthropic:claude-opus-4-8
```

The App keeps the lanes that central `REVIEWBOT_REVIEW_LANES` or
`REVIEWBOT_OPT_IN_REVIEW_LANES` allows and drops the rest. If none is allowed,
the review kinds run on the central `REVIEWBOT_REVIEW_LANES`.

An opt-in lane runs only for a repository that names it. To move a
repository's code review to Claude Opus 5.5, when the central policy allows it
as an opt-in lane:

```text
lanes:
  - provider: anthropic
    model: claude-opus-5-5
```

Name both lanes to get two reviews per kind, one from each model. The
`language` and `glm-swarm` kinds keep their fixed lanes whatever `lanes` says.

`limits.maxJobsPerDelivery` is merged by taking the lower value between central
policy and repo config.

Admission modes are merged restrictively:

```text
off > trusted > open
```

Draft PR modes merge by intersecting automatic and command permissions:

```text
skip_all   automatic: no,  commands: no
skip       automatic: no,  commands: yes
auto_only  automatic: yes, commands: no
allow      automatic: yes, commands: yes
```

Repository config can narrow either side of the matrix, but it cannot make
draft reviews more permissive than central App policy.

Budget modes are merged restrictively:

```text
enforce > warn > off
```

Budget caps are merged by taking the lower non-empty cap for each scope and
period. If only repo config defines a cap, that cap is added. If only central
policy defines a cap, central policy remains in force.

`language` sets the advisory language review:

```text
language:
  writer: v0.10.1               # approved 6529 Writer release tag, required
  voice: technical              # voice of a file no pattern matches, required
  voices:                       # path pattern to voice, first match wins
    "contracts/**": solidity
  include: ["**/*.md"]          # files to grade, this is the default
  exclude: [CHANGELOG.md]       # files never to grade
  uncalibrated: warn            # or skip
```

The voices are `developer`, `solidity`, `technical`, `interface`,
`editorial`, and `curatorial`. The key is required when `reviewKinds.initial`
or `reviewKinds.followup` lists `language`. The release must also be approved
in the bot's `config/language-judge.json`; the App accepts any well-formed tag
so that a config does not turn invalid when the approved list changes, and the
review job reports an unapproved tag in a PR notice. `uncalibrated: skip` can
only make the central `REVIEW_LANGUAGE_UNCALIBRATED` policy stricter. See
[language-review.md](language-review.md).

## Operational Guidance

For public open-source repositories, keep `publicRepoMode: trusted`. This
prevents untrusted contributors from burning model budget by opening or
updating PRs. Maintainers can still trigger targeted reviews with comment
commands when that behavior is centrally allowed.

For high-volume repositories, use `limits.maxJobsPerDelivery` and repo/requestor
budget caps. These are pre-provider controls and stop work before any model
request is queued.

When changing model defaults, update central `REVIEWBOT_REVIEW_LANES` first.
Then update repository config only where a repository should opt into a subset
of those centrally allowed lanes.
