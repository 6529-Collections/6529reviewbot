# Contributing

Thanks for helping improve `6529reviewbot`.

This project is public and MIT licensed, but it is also security-sensitive
automation. Contributions should preserve the bot's trust boundaries and cost
controls.

## Contributing inference

Before you start, check the [help wanted
issues](https://github.com/6529-Collections/6529reviewbot/labels/help%20wanted). If you
contribute from outside the team, claim an available issue with that label before
preparing a pull request. Start with
[`scripts/review-lanes-test.cjs`](scripts/review-lanes-test.cjs).

### Check which reviews a change requests

Use a fictional list of changed paths. Predict which reviews each file needs alone, then
predict the result when both change. Compare those predictions with the existing local
fixtures. Try the same list in reverse order.

Document the selection rule behind each expectation. Reduce a disagreement to a test
with one positive case and a nearby control. Keep the exercise local, with no real
GitHub events, model calls or execution of contributor code.

You can give an AI agent this starting prompt.

> Check whether two related file changes request the expected reviews without
> duplicating work. Identify the relevant source and one counterexample to try. Give me
> a plan, the expected result and what remains unverified. Use only public material. Do
> not post, push or take any live action.

Check each suggestion yourself. Share one reproducible example with the revision you
checked and what you ruled out. Combine duplicate findings before submitting a report.
Use [SECURITY.md](SECURITY.md) for sensitive reports.

## Reporting a bug

Report bugs, ideas and documentation problems as
[issues](https://github.com/6529-Collections/6529reviewbot/issues/new/choose).

- Search the open and closed issues first. If the bug is already there,
  add a thumbs-up, or a comment with details the issue lacks.
- Report one bug per issue.
- Report only bugs you have seen happen yourself. A report written with
  an AI tool is welcome when you have reproduced the bug and checked
  every step and detail in it. Do not file unverified findings from an
  AI or automated audit of the code, alone or in bulk.
- Do not post keys, tokens, seed phrases, private messages or other
  people's personal data.
- Report security problems privately, as [SECURITY.md](SECURITY.md)
  describes, never in a public issue.
- Not on GitHub? Post in the
  [6529 Tech Feedback wave](https://6529.io/waves/e933d8d6-0c78-4e8f-aa12-f67d8c11b4dc)
  on 6529.io.

## Pull requests from outside the team

For now, maintainers accept pull requests from outside the team only for
issues labelled
[`help wanted`](https://github.com/6529-Collections/6529reviewbot/labels/help%20wanted).

1. Comment on the issue to claim it before you start, and check that
   nobody else has claimed it.
2. Sign off every commit with `git commit -s`, which adds the `Signed-off-by:` line of the
   [Developer Certificate of Origin](https://developercertificate.org/).
3. Add or update tests that cover the change, and run the commands
   in [Before Opening A PR](#before-opening-a-pr).

## Before Opening A PR

1. Fork or branch from `main`.
2. Keep changes focused.
3. Run:

   ```bash
   npm run check
   npm test
   ```

4. Run `npm run release:check` when changing release, config, API, security,
   provider, budget, runtime, worker, workflow, or docs gates.
5. Run `npm run check:external-evidence-boundaries` when public readiness
   language, release artifacts, or operator-evidence summaries change.
6. Run `npm run check:repository-rulesets` when branch protection, required
   checks, release tag guidance, or repository governance changes.
7. Update docs when changing public behavior or configuration.
8. Do not include secrets, raw provider responses, private PR data, or AWS
   credentials in commits, logs, screenshots, issues, or tests.

## Pull Request Expectations

PRs should explain:

- what changed;
- why it changed;
- security implications;
- cost implications;
- validation performed.
- whether the change distinguishes local validation from operator-owned
  evidence when it mentions production, dashboard, alert, dogfood,
  security-review, cutover, branch-protection, or release-tag readiness.

For provider or workflow changes, include a note about:

- token/input/output limits;
- whether untrusted PR content is read or executed;
- whether secrets can reach logs, comments, artifacts, or model prompts.

## Coding Style

- Use plain CommonJS for runtime scripts unless the project explicitly migrates.
- Keep dependencies minimal.
- Prefer explicit, testable helpers over clever shell pipelines.
- Keep GitHub Actions pinned by SHA.
- Do not add broad AWS or GitHub permissions.

## Security Reports

Do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).

## Release-Sensitive Changes

Use [External Evidence Boundaries](docs/external-evidence-boundaries.md) when
writing public release notes, PR descriptions, roadmap updates, or support
summaries that mention production or dogfood readiness. Local checks prove
repository contracts; live GitHub App settings, AWS state, provider account
settings, 6529.io production auth, alert channels, branch protection, release
tag rulesets, and dogfood traffic remain operator-owned evidence unless a
maintainer records a reviewed public-safe summary.
