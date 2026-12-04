# Language Review

The `language` review kind grades the public text a pull request changes with the
language judge of [6529 Writer](https://github.com/6529-Collections/6529-writer).
Each repository pins a 6529 Writer release and maps its paths to voices in
`.github/6529bot.yml`. 6529 Writer builds the grading prompt; the bot sends it to
the model of the review lane and posts the answer as one PR comment.

The review is advisory. It sets no commit status, creates no check run and
needs no GitHub App permission beyond the ones every kind uses, so it never
blocks a merge. A repository that wants a language gate can run the 6529 Writer
checker in its own CI; this kind does not gate anything.

## What A Pass Does

1. Reads the repository config at the PR's base commit and takes its `language`
   key. A pull request cannot change the release or the voices it is graded
   with.
2. Looks up the pinned release in this repository's
   [`config/language-judge.json`](../config/language-judge.json). The bot runs
   only a release listed there, at the commit recorded for it, and refuses a tag
   that now points at another commit.
3. Selects the changed files that `language.include` matches and
   `language.exclude` does not. Each file takes the voice of the first
   `language.voices` pattern that matches its path, or `language.voice`.
4. Reads each selected file from the PR head checkout as UTF-8 text. It skips a
   deleted file, an empty file, a symbolic link, a path that resolves outside
   the checkout, a binary or non-UTF-8 file, and a file over the size limit.
   The comment lists every skipped file except deleted and empty ones.
5. Fetches 6529 Writer at the approved commit and runs
   `6529-writer judge prompt --voice VOICE FILES...` once for each voice.
6. Sends each prompt to the language lane's model, `claude-opus-5-5`: one
   call per voice, or more when a voice's prompt is over the input limit and
   the bot splits its files.
7. Posts one comment with the verdict, the grade, a table of voices, a warning
   for each voice the model is not calibrated in, and the judge's answer for
   each voice.
8. Records the provider usage in the usage ledger, as every kind does. It
   records every completed call, also when the comment could not be posted.

The diff comes from the live pull request and the files from a checkout of
the job's head commit, so the pass reads the PR head before and after it loads
the diff. When the PR moved, it posts a notice and grades nothing.

Each text is graded whole, unchanged lines included, because the judge grades a
text as a whole. A pull request that changes no selected file gets no comment
and no model call.

## Turn It On In A Repository

The App must already run a build with this kind before any repository adds the
`language` key or kind; see [Rollout Order](#rollout-order).

Add the `language` key to `.github/6529bot.yml`, and add `language` to the
review kinds that run it. This example is for a repository with Solidity
contracts, a technical README and agent instructions:

```yaml
version: 1
enabled: true

reviewKinds:
  allowed: [general, followup, security, language]
  initial: [general, security, language]
  followup: [followup, language]

language:
  writer: v0.10.1
  voice: technical
  voices:
    "AGENTS.md": developer
    "CONTRIBUTING.md": developer
    "contracts/**": solidity
    "src/**": developer
  exclude:
    - CHANGELOG.md
```

What a repository needs:

- the `language` key, with `writer` and `voice` at least;
- `language` in `reviewKinds.initial` to grade each opened, reopened or
  ready-for-review pull request;
- `language` in `reviewKinds.followup` as well, to grade the PR again after
  each push;
- `language` in `reviewKinds.allowed` when the file sets `allowed`. A file
  without `allowed` allows every kind.

A file that lists `language` in `initial` or `followup` without the `language`
key is invalid, and the App then blocks every review in that repository until
it is fixed. Check a file before merging it:

```bash
npm run validate:repo-config -- <target-repo>/.github/6529bot.yml
```

Without `language` in `initial` or `followup`, a trusted maintainer can still
run the kind on demand with `/6529bot review language` or `/6529bot language`.
On a repository with no `language` key, that command posts a short notice and
calls no model.

[`templates/language-repository-config.yml`](../templates/language-repository-config.yml)
holds the same example.

With the default `include`, the bot grades Markdown only, so the
`contracts/**` pattern above gives Markdown under `contracts/` the solidity
voice. To grade other files, such as Solidity sources for their NatSpec, add
their patterns to `include`. The judge then reads each of those files whole,
code included.

## Keys

| Key | Value | Default |
| --- | --- | --- |
| `writer` | A 6529 Writer release tag, such as `v0.10.1`. It must be approved in `config/language-judge.json` for a pass to run. | required |
| `voice` | The voice of a selected file that no `voices` pattern matches. | required |
| `voices` | Path pattern to voice. The first pattern that matches, in file order, wins. | none |
| `include` | Path patterns of the files to grade. | `["**/*.md"]` |
| `exclude` | Path patterns of files never to grade, such as a changelog. | none |
| `uncalibrated` | `warn` grades a voice the model is not calibrated in and warns in the comment. `skip` leaves that voice ungraded. | `warn` |

The voices are the six that 6529 Writer defines:

| Voice | Text it covers |
| --- | --- |
| `developer` | code comments, error and log messages, commit messages, PR descriptions, READMEs in code folders, agent hand-over reports |
| `solidity` | NatSpec, custom errors, specifications and other contract texts |
| `technical` | documentation for integrators, publishers and operators |
| `interface` | strings in an app: buttons, headings, statuses, errors, alt text |
| `editorial` | Wave posts, announcements, governance proposals, release notes for collectors |
| `curatorial` | labels, object entries, essays and captions of the 6529 Network Museum |

The voice pages of the pinned release set the rules for each voice:
[the voice pages at v0.10.1](https://github.com/6529-Collections/6529-writer/tree/v0.10.1/guide/voices).

Path patterns follow 6529 Writer's config rules: `*` matches within one
folder, `**` across folders, `?` one character, and a pattern that ends in `/`
names a folder at any depth. Patterns are relative to the repository root and
use `/`. In YAML, quote a pattern that starts with `*`, because a bare `*`
starts an alias: write `include: ["**/*.md"]`.

## Language Lane

The kind runs on one fixed lane, `anthropic:claude-opus-5-5`
(`LANGUAGE_REVIEW_LANE` in `src/review-job.cjs`), the way the GLM swarm review
runs on its own. Central `REVIEWBOT_REVIEW_LANES` and a repository's `lanes`
key do not change it, and the worker ignores a provider or model that a
dispatch names for this kind. Every grade therefore comes from the model the
calibration record covers.

The lane exists because the central lane's model, Claude Opus 4.8, was not
calibrated in any voice at 6529 Writer v0.10.0. In the technical and curatorial
voices it graded a passage with an untrue statement 8, where the rubric caps it
at 1.

Claude Opus 5.5 always thinks, and its thinking counts against `max_tokens`,
so `REVIEW_LANGUAGE_MAX_OUTPUT_TOKENS` defaults to 16000. It rejects
`temperature`, so the bot leaves it out, as it does for Claude Opus 4.7 and 4.8.
It runs at medium effort, which `REVIEW_THINKING_EFFORT` sets explicitly and which
is also the API's default for Opus 5.5, the setting its calibration ran at.

To move the kind to another model, change `LANGUAGE_REVIEW_LANE`, add the model
to `config/model-catalog.json` and its price to the usage ledger, deploy the App
image, and calibrate the new model before relying on its grades.

## Calibration Record

A model must be checked in a voice before its grades in that voice can be
trusted. 6529 Writer's `judge score` compares a model's grades with the agreed
grades of the release's calibration set and exits 0 when the model is
calibrated.

The bot keeps each result in
[`config/language-judge.json`](../config/language-judge.json), per release,
model and voice:

```json
{
  "tag": "v0.9.0",
  "commit": "82dc76965018ea294a1caf9aa33a601f05e46299",
  "approvedOn": "2026-12-04",
  "calibration": [
    {
      "provider": "anthropic",
      "model": "claude-opus-5-5",
      "voice": "technical",
      "result": "not-calibrated",
      "checkedOn": "2026-12-04",
      "score": "technical 17 passages: mean distance ..., same side of 8 ..."
    }
  ]
}
```

The `score` field is the voice's line from `judge score`, and `notes` keeps the
other lines it printed. A pass reads the record for the release, the lane's
provider and model, and each voice. A voice with no entry is unchecked.

The record lives in this repository, and not in the usage ledger, the target
repository or 6529 Writer, for these reasons:

- The review job reads it from the bot's own checkout. A target repository
  cannot add a result or change one.
- A result changes through a reviewed pull request, with the `judge score`
  line in the diff, and git history keeps every earlier result.
- The same file pins each approved release to its commit, so the release the
  bot runs and the results it trusts change together.
- A result depends on how the bot calls the model: its system prompt, output
  limit and temperature. 6529 Writer calls no model, so its repository cannot
  hold a result for the bot's calls.
- Merging to `main` puts a new result in use. The review job checks out the
  bot's `main` branch.

### Add A Calibration Result

Run the calibration helper with the provider key in the environment:

```bash
npm run language:calibration -- --writer v0.10.1 --voice all --write --answers-dir tmp/language-calibration
```

The helper calibrates the language lane's model unless `--provider` and
`--model` name another one. For each voice it builds
`6529-writer judge calibration --voice VOICE` from the approved commit. It
sends that prompt to the model with the review
job's system prompt and its `REVIEW_LANGUAGE_*`, `REVIEW_TEMPERATURE` and
`REVIEW_REASONING_EFFORT` settings. It keeps the `{"id": ..., "grade": N}`
lines of the answer and runs `6529-writer judge score` on them. Status 0
records `calibrated` and status 1 `not-calibrated`. An answer with no grade
lines, or a grades file that `judge score` cannot read, records nothing.
`--write` updates `config/language-judge.json`; without it the helper only
prints the entries. `--answers-dir` keeps each prompt, answer, grades file and
score output as evidence; `tmp/` is ignored by git. Open a pull request with
the record change.

Run the helper again when the lane's model or the pinned release changes. A
result belongs to one release: a new release starts with no results, even when
its calibration set is unchanged.

One exception keeps a voice from being re-run only to try for a different
result: when a new release's `judge calibration --voice VOICE` prompt is
identical to the previous release's, apart from the release's version number,
the previous result may be copied to the new release. The copy keeps its
`checkedOn` date and its `score` line, and says in `notes` which release it
came from and that the prompt was compared. A voice whose prompt changed is
calibrated again.

### Uncalibrated Voices

A voice the model is not calibrated in is graded, with a warning in the
comment, unless the repository or the operator asks to skip it. The warning
says whether the model missed the bar or was never checked, and quotes the
`judge score` line when there is one.

The kind grades by default because:

- the review is advisory, so a reader can discount a draft grade, while a
  skipped voice gives the author nothing;
- when the kind was added, the record held no calibration result for any model
  at v0.9.0, so skipping would have graded nothing.

`uncalibrated: skip` in a repository's `language` key, or
`REVIEW_LANGUAGE_UNCALIBRATED=skip` in the job's environment, grades only the
voices the model is calibrated in. The stricter of the two wins. When no voice
of a pull request is calibrated, the pass posts a notice and calls no model.

## The Comment

```text
<!-- 6529-review-bot:{"version":1,"marker":"6529-review-bot:language:<lane>:<sha>","kind":"language",...,"advisory":true,"writer":"v0.9.0","writerCommit":"<sha>","grade":6,"passes":false,"voices":{...},"texts":{...}} -->
## 6529bot language review - <short-sha>

**Verdict**: Below the pass mark

**Grade:** 6/10, below the pass mark of 8.
...
| Voice | Texts | Grade | Calibration |
...
### Technical voice

#### Language review: 6/10, fails (pass mark 8)
...
```

- The grade of a call is the lowest grade in its `texts`, and the pass's grade
  is the lowest of those. The answer's own `grade` field only checks the
  answer: when it disagrees with the text grades, the comment says so and the
  call counts as partly read.
- The verdict is `Passes` when every selected text was graded and every grade
  is 8 or more. It is `Below the pass mark` when a grade is under 8. Otherwise
  it is `Partly graded`: a call failed, an answer had no readable grades, a
  voice was skipped or a file was not graded.
- The judge's answer follows its own form. Its "Merge status" line reads the
  rubric; it does not gate the merge. The bot moves the answer's headings two
  levels down and removes the JSON grades object from the visible text.
- The marker adds `advisory`, `writer`, `writerCommit`, `grade`, `passes`,
  `voices` and `texts` (up to 100 files) to the fields every marker carries.
- When a grade is under 8, the comment ends with the collapsed prompt for AI
  agents that other kinds use, so an agent can apply the replacements.
- A comment over 65,000 characters is trimmed: first the agent prompt, then
  each answer, with a note where an answer was cut.

When a pass cannot grade anything, it posts a notice headed
`6529bot language review did not run`, with the marker kind `language-notice`,
once per head commit. A notice that follows a model call means the call failed
for every voice. Every other notice calls no model, and has one of these
reasons:

- the config has no `language` key, is invalid, or GitHub did not return it;
- the pinned release is not approved;
- no changed file is gradable, or no grading prompt fits the input limit;
- no voice is calibrated and uncalibrated voices are skipped;
- the diff did not load, or the 6529 Writer checkout or run failed;
- the PR head moved while the pass ran.

## Operator Settings

The review job reads these variables. Each has a default and a hard limit.

| Variable | Default | Limit | Effect |
| --- | --- | --- | --- |
| `REVIEW_LANGUAGE_MAX_FILES` | `40` | `200` | Files graded in one pass; the rest are listed as not graded. |
| `REVIEW_LANGUAGE_MAX_FILE_CHARS` | `60000` | `200000` | Characters in one graded file. |
| `REVIEW_LANGUAGE_MAX_CALLS` | `4` | `12` | Model calls in one pass. |
| `REVIEW_LANGUAGE_MAX_OUTPUT_TOKENS` | `16000` | `32000` | Output tokens of one call, thinking included. |
| `REVIEW_LANGUAGE_PROVIDER_TIMEOUT_MS` | `240000` | `600000` | Timeout of one call. |
| `REVIEW_LANGUAGE_UNCALIBRATED` | `warn` | `warn` or `skip` | Skip uncalibrated voices for every repository. |
| `REVIEW_LANGUAGE_PYTHON` | `python3` | | Python 3.10 or later that runs 6529 Writer. |
| `REVIEW_LANGUAGE_WRITER_CACHE_DIR` | `<os temp>/6529reviewbot-writer` | | Where 6529 Writer checkouts are cached, one folder per commit. |

`REVIEW_MAX_INPUT_CHARS` bounds each prompt: the bot splits a voice's files
until each prompt fits, and never truncates a text. A 6529 Writer v0.9.0
prompt is about 37,000 to 46,000 characters before the texts, by voice. The changed-file
and changed-line budget of every kind (`REVIEW_MAX_CHANGED_FILES`,
`REVIEW_MAX_CHANGED_LINES`) applies too, and budget admission and run control
treat a language job like any other job.

The `review-job.yml` worker runs on `ubuntu-latest`, whose Python 3 runs
6529 Writer, which needs only the standard library.

## Security

- The release and the voices come from the base commit's config, and the
  calibration record from the bot's own checkout.
- 6529 Writer is fetched from `6529-Collections/6529-writer` at the commit
  approved in the record. The bot checks with `git ls-remote` that the tag
  still points at that commit and refuses it otherwise.
- Python runs in isolated mode (`-I`), so the target checkout, the user site
  and `PYTHON*` variables stay off the import path, and with `-B`, so it writes
  no bytecode into the cached checkout. Its environment holds no provider key,
  GitHub token or AWS credential.
- The bot never runs target repository code. 6529 Writer reads the selected
  files as text, and the bot checks first that the review workspace is at the
  PR head commit.
- The grading prompt tells the model that the texts are data. Marker values are
  escaped so a file name cannot close the marker's HTML comment.
- The only write is the PR comment.

## Approve A 6529 Writer Release

1. Read the release notes, and confirm the tag's commit on GitHub:
   `git ls-remote https://github.com/6529-Collections/6529-writer.git refs/tags/<tag>^{}`.
2. Add an entry to `releases` in `config/language-judge.json` with `tag`,
   `commit` and `approvedOn`.
3. Run the calibration helper for the language lane's model in every voice,
   or copy a voice's result when its calibration prompt is unchanged (see
   [Add A Calibration Result](#add-a-calibration-result)).
4. Open a pull request. After it merges, repositories can pin the new tag.

## Rollout Order

Merging a change to `main` updates the review job, which checks out the bot's
`main`. The App server validates `.github/6529bot.yml` and parses comment
commands with its own copy of the review kinds, and it changes only when its
image is rebuilt and deployed. An App that predates this kind rejects a config
that names `language`, and then blocks every review in that repository.

1. Merge the change that adds the kind.
2. Rebuild and deploy the App server image.
3. Add the `language` key and kind to each repository's `.github/6529bot.yml`.

## What This Kind Does Not Do

- It grades files only. It does not grade the PR title, the PR description or
  commit messages.
- It sends no sources or media with a text, so the judge cannot check a claim
  against a record the prompt does not hold.
- It grades each text once: one call per voice, or more when it splits a
  voice's files. 6529 Writer's own release checks take the median of three
  runs, because one model can grade an unchanged text differently on each run.
- It leaves an earlier language comment in place after a push, and posts a new
  one for the new head commit when `followup` lists the kind.
