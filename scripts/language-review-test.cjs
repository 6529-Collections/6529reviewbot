#!/usr/bin/env node

"use strict";

// Tests for the `language` review kind. They call no model and no network: 6529 Writer is a
// small fake package where Python is available, and every GitHub and provider call is a stub.

const assert = require("assert");
const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const githubWebhook = require("../src/github-webhook.cjs");
const repositoryConfig = require("../src/repository-config.cjs");
const reviewBot = require("../src/review-bot.cjs");
const languageJudge = require("../src/language-judge.cjs");
const languageReview = require("../src/language-review.cjs");
const languageCalibration = require("../src/language-calibration.cjs");

const root = path.resolve(__dirname, "..");
const HEAD = "abcdef1234567890abcdef1234567890abcdef12";
const WRITER_COMMIT = "82dc76965018ea294a1caf9aa33a601f05e46299";
const tests = [];
const cleanupDirs = [];

function test(name, fn) {
  tests.push({ name, fn });
}

test("path patterns follow 6529 Writer's rules", () => {
  const { matchPathPattern } = languageJudge;
  const cases = [
    ["README.md", "**/*.md", true],
    ["docs/a.md", "**/*.md", true],
    ["docs/x/a.md", "docs/*.md", false],
    ["docs/a.md", "docs/*.md", true],
    ["a/node_modules/x.md", "node_modules/", true],
    ["xnode_modules/a.md", "node_modules/", false],
    ["docs", "docs/**", false],
    ["contracts/x/y/a.sol", "contracts/**/*.sol", true],
    ["contracts/a.sol", "contracts/**/*.sol", true],
    ["a.md", "?.md", true],
    ["ab.md", "?.md", false],
    ["a/b.md", "*.md", false],
    ["docs/CHANGELOG.md", "CHANGELOG.md", false],
    ["a+b(c).md", "a+b(c).md", true],
    ["records/public/y.json", "records/**/public/**", true],
    ["docs/a.mdx", "**/*.md", false],
    ["x/z.md", "x/**/z.md", true],
  ];
  for (const [file, pattern, expected] of cases) {
    assert.equal(matchPathPattern(file, pattern), expected, `${pattern} on ${file}`);
  }
  const started = Date.now();
  assert.equal(matchPathPattern("a".repeat(4000), "**a**a**a**a**a**a**a**a**a**a**b"), false);
  assert(Date.now() - started < 1000, "a many-wildcard pattern stays fast on a long path");
});

test("the language config is validated and defaulted", () => {
  const config = languageJudge.normalizeLanguageConfig({
    writer: "v0.9.0",
    voice: "technical",
    voices: { "contracts/**": "solidity", "src/**": "developer" },
  });
  assert.deepEqual(config.include, ["**/*.md"]);
  assert.deepEqual(config.exclude, []);
  assert.equal(config.uncalibrated, "warn");
  assert.deepEqual(config.voices, [
    { pattern: "contracts/**", voice: "solidity" },
    { pattern: "src/**", voice: "developer" },
  ]);
  assert.equal(languageJudge.languageVoiceFor("contracts/README.md", config), "solidity");
  assert.equal(languageJudge.languageVoiceFor("docs/a.md", config), "technical");
  assert.deepEqual(languageJudge.languageSelection("src/a.ts", config), {
    selected: false,
    reason: "no language.include pattern matches",
  });
  assert.equal(languageJudge.normalizeLanguageConfig(undefined), null);

  const bad = [
    [{ writer: "v0.9.0", voice: "technical", extra: 1 }, /unsupported key 'extra'/],
    [{ writer: "0.9.0", voice: "technical" }, /release tag/],
    [{ writer: "v0.9.0" }, /language.voice must be one of/],
    [{ writer: "v0.9.0", voice: "poetic" }, /language.voice must be one of/],
    [{ writer: "v0.9.0", voice: "technical", voices: { "docs/**": "loud" } }, /voices\['docs\/\*\*'\]/],
    [{ writer: "v0.9.0", voice: "technical", voices: ["docs/**"] }, /language.voices must be an object/],
    [{ writer: "v0.9.0", voice: "technical", include: [] }, /at least one path pattern/],
    [{ writer: "v0.9.0", voice: "technical", include: ["../x.md"] }, /repository-relative/],
    [{ writer: "v0.9.0", voice: "technical", exclude: ["/etc/x"] }, /repository-relative/],
    [{ writer: "v0.9.0", voice: "technical", exclude: "CHANGELOG.md" }, /must be an array/],
    [{ writer: "v0.9.0", voice: "technical", uncalibrated: "ignore" }, /uncalibrated must be one of/],
  ];
  for (const [raw, pattern] of bad) {
    assert.throws(() => languageJudge.normalizeLanguageConfig(raw), pattern);
  }
});

test("the repository config accepts the language key and kind", () => {
  const config = repositoryConfig.parseRepositoryConfigText(
    [
      "version: 1",
      "reviewKinds:",
      "  initial: [general, language]",
      "  followup: [followup, language]",
      "language:",
      "  writer: v0.9.0",
      "  voice: technical",
      "  voices:",
      "    \"contracts/**\": solidity",
      "  exclude: [CHANGELOG.md]",
    ].join("\n"),
    ".github/6529bot.yml"
  );
  assert(config.reviewKinds.allowed.includes("language"));
  assert.deepEqual(config.reviewKinds.initial, ["general", "language"]);
  assert.deepEqual(config.reviewKinds.followup, ["followup", "language"]);
  assert.equal(config.language.writer, "v0.9.0");
  assert.equal(repositoryConfig.defaultRepositoryConfig().language, null);

  assert.throws(
    () =>
      repositoryConfig.parseRepositoryConfigText(
        "version: 1\nreviewKinds:\n  initial: [language]\n",
        ".github/6529bot.yml"
      ),
    /language key is required/
  );
  assert.throws(
    () =>
      repositoryConfig.parseRepositoryConfigText(
        "version: 1\nlanguage:\n  writer: v0.9.0\n  voice: technical\n  voicez: {}\n",
        ".github/6529bot.yml"
      ),
    /language has unsupported key 'voicez'/
  );
  // A file without reviewKinds.initial falls back to every kind but followup; language stays out.
  const noInitial = repositoryConfig.parseRepositoryConfigText("version: 1\nenabled: true\n", ".github/6529bot.yml");
  assert(!noInitial.reviewKinds.initial.includes("language"));
  assert(noInitial.reviewKinds.initial.includes("general"));
  assert(noInitial.reviewKinds.allowed.includes("language"));
  // A config that only allows the kind runs it on command; the job then reports the missing key.
  const commandOnly = repositoryConfig.parseRepositoryConfigText(
    "version: 1\nreviewKinds:\n  allowed: [general, language]\n  initial: [general]\n",
    ".github/6529bot.yml"
  );
  assert.equal(commandOnly.language, null);

  const event = { trigger: "pull_request", action: "synchronize", shouldEnqueue: true, reviewKinds: ["followup"] };
  assert.deepEqual(repositoryConfig.applyRepositoryConfigToEvent(event, config).reviewKinds, ["followup", "language"]);
});

test("the example config in the docs parses", () => {
  const doc = fs.readFileSync(path.join(root, "docs/language-review.md"), "utf8");
  const blocks = [...doc.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1]);
  assert(blocks.length >= 1, "docs/language-review.md must hold a yaml example");
  for (const block of blocks) {
    const config = repositoryConfig.parseRepositoryConfigText(block, ".github/6529bot.yml");
    assert(config.language, "each yaml example must set the language key");
    assert(config.reviewKinds.initial.includes("language"));
  }
  const template = repositoryConfig.parseRepositoryConfigText(
    fs.readFileSync(path.join(root, "templates/language-repository-config.yml"), "utf8"),
    "templates/language-repository-config.yml"
  );
  assert.equal(template.language.writer, "v0.10.2");
});

test("comment commands can request the language kind", () => {
  assert.deepEqual(githubWebhook.parseReviewCommand("/6529bot review language").reviewKinds, ["language"]);
  assert.deepEqual(githubWebhook.parseReviewCommand("@6529bot language").reviewKinds, ["language"]);
  assert(!githubWebhook.INITIAL_REVIEW_KINDS.includes("language"));
});

test("the config loader fails closed without a base commit and on network errors", async () => {
  const settings = { repo: "6529-Collections/example", baseSha: "", githubToken: "" };
  const noBase = await languageReview.loadLanguageConfigFromGitHub(settings, { baseRefName: "main" }, { env: {} });
  assert.equal(noBase.status, "unavailable");
  assert.match(noBase.reason, /no base commit SHA/);

  const timedOut = await languageReview.loadLanguageConfigFromGitHub(
    { ...settings, baseSha: "1".repeat(40) },
    {},
    { env: {}, fetchImpl: async () => { throw new Error("The operation was aborted due to timeout"); } }
  );
  assert.equal(timedOut.status, "unavailable");
  assert.match(timedOut.reason, /timeout/);

  let requestedRef = "";
  const loaded = await languageReview.loadLanguageConfigFromGitHub(
    { ...settings, baseSha: "2".repeat(40) },
    {},
    {
      env: {},
      fetchImpl: async (url) => {
        requestedRef = new URL(url).searchParams.get("ref");
        const text = "version: 1\nlanguage:\n  writer: v0.9.0\n  voice: technical\n";
        return {
          status: 200,
          ok: true,
          json: async () => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") }),
        };
      },
    }
  );
  assert.equal(requestedRef, "2".repeat(40), "the config is read at the base commit");
  assert.equal(loaded.language.voice, "technical");
});

test("the bot's release record loads and answers calibration lookups", () => {
  const record = languageJudge.loadLanguageJudgeRecord();
  const release = languageJudge.findWriterRelease(record, "v0.9.0");
  assert(release, "v0.9.0 must be approved");
  assert.equal(release.commit, WRITER_COMMIT);
  assert.equal(
    languageJudge.findWriterRelease(record, "v0.9.1").commit,
    "002b388da5fdedd456a8c7e5cfcfc19305e1e752",
    "v0.9.1 is approved at its tagged commit"
  );
  assert.equal(
    languageJudge.findWriterRelease(record, "v0.10.0").commit,
    "cdf144d43dd35fa4be8c430338a9e923dc855efb",
    "v0.10.0 is approved at its tagged commit"
  );
  const v0101 = languageJudge.findWriterRelease(record, "v0.10.1");
  assert.equal(v0101.commit, "e31763d8643fd59eba32a4148096dd7ca75bcaf7", "v0.10.1 is approved at its tagged commit");
  for (const entry of v0101.calibration.filter((item) => item.voice !== "curatorial")) {
    assert.match(entry.notes, /^Copied from v0\.10\.0 /, "an unchanged voice's result is marked as a copy");
  }
  const v0102 = languageJudge.findWriterRelease(record, "v0.10.2");
  assert.equal(v0102.commit, "c4367d585cea663be630b97356a8654455a3b3ab", "v0.10.2 is approved at its tagged commit");
  for (const entry of v0102.calibration.filter((item) => item.voice !== "curatorial")) {
    assert.match(entry.notes, /^Copied from v0[.]10[.]1 [(]checked /, "an unchanged voice's result is marked as a copy");
  }
  assert.deepEqual(
    v0102.calibration.map((item) => item.voice).sort(),
    [...languageJudge.LANGUAGE_VOICES].sort(),
    "v0.10.2 has a claude-opus-5-5 result in every voice"
  );
  const curatorial = v0102.calibration.find((item) => item.voice === "curatorial");
  assert.equal(curatorial.checkedOn, "2026-12-05", "curatorial was calibrated again");
  assert.doesNotMatch(curatorial.notes, /^Copied from /, "the fresh curatorial result is not marked as a copy");
  assert.equal(languageJudge.findWriterRelease(record, "v9.9.9"), null);

  const withResults = languageJudge.normalizeLanguageJudgeRecord(
    recordWith([
      calibration("anthropic", "claude-opus-5-5", "developer", "calibrated"),
      calibration("anthropic", "claude-opus-5-5", "technical", "not-calibrated"),
    ])
  );
  const tagged = withResults.releases[0];
  assert.equal(languageJudge.calibrationFor(tagged, "anthropic", "claude-opus-5-5", "developer").status, "calibrated");
  assert.equal(languageJudge.calibrationFor(tagged, "Anthropic", "CLAUDE-OPUS-5-5", "technical").status, "not-calibrated");
  assert.equal(languageJudge.calibrationFor(tagged, "anthropic", "claude-opus-5-5", "solidity").status, "unchecked");
  assert.equal(languageJudge.calibrationFor(tagged, "openai", "claude-opus-5-5", "developer").status, "unchecked");

  assert.throws(
    () =>
      languageJudge.normalizeLanguageJudgeRecord(
        recordWith([
          calibration("anthropic", "m", "developer", "calibrated"),
          calibration("anthropic", "m", "developer", "not-calibrated"),
        ])
      ),
    /keep one result per model and voice/
  );
  assert.throws(
    () => languageJudge.normalizeLanguageJudgeRecord({ ...recordWith([]), releases: [{ tag: "v0.9.0", commit: "abc", approvedOn: "2026-12-04" }] }),
    /40-character/
  );
  assert.throws(
    () => languageJudge.normalizeLanguageJudgeRecord(recordWith([{ ...calibration("a", "m", "developer", "calibrated"), result: "maybe" }])),
    /result must be one of/
  );
});

test("the judge's answer is read tolerantly", () => {
  const plain = languageReview.parseJudgeAnswer(
    [
      "## Language review: 6/10, fails (pass mark 8)",
      "",
      "Graded against 6529 Writer 0.9.0, rubric 1.0, voice technical.",
      "",
      "### Grades by text",
      "",
      "| Text | Grade |",
      "| --- | --- |",
      "| `docs/a.md` | 6 |",
      "",
      '{"grade": 6, "before_cap": 6, "passes": false, "texts": {"docs/a.md": 6, "README.md": 9}, "untrue": []}',
    ].join("\n"),
    ["docs/a.md", "README.md"]
  );
  assert.equal(plain.grade, 6);
  assert.equal(plain.passes, false);
  assert.deepEqual(plain.texts, { "docs/a.md": 6, "README.md": 9 });
  assert.deepEqual(plain.problems, []);
  assert(!plain.visible.includes("before_cap"));
  assert(plain.visible.startsWith("## Language review: 6/10"));

  const fenced = languageReview.parseJudgeAnswer(
    "## Language review: 9/10, passes (pass mark 8)\n\nBody.\n\n```json\n{\"grade\": 9, \"before_cap\": 9, \"passes\": true, \"texts\": {\"`./docs/a.md`\": 9}, \"untrue\": []}\n```\n",
    ["docs/a.md"]
  );
  assert.equal(fenced.grade, 9);
  assert.deepEqual(fenced.texts, { "docs/a.md": 9 });
  assert(!fenced.visible.includes("```"), "an emptied fence is removed");

  const pretty = languageReview.parseJudgeAnswer(
    "Note {not json}.\n\n## Language review: 1/10, fails (pass mark 8)\n\n{\n  \"grade\": 1,\n  \"before_cap\": 7,\n  \"passes\": false,\n  \"texts\": {\"docs/a.md\": 1},\n  \"untrue\": [\"docs/a.md:3\"]\n}\n",
    ["docs/a.md"]
  );
  assert.equal(pretty.grade, 1);
  assert.deepEqual(pretty.untrue, ["docs/a.md:3"]);

  const wrapped = languageReview.parseJudgeAnswer(
    "```text\n## Language review: 8/10, passes (pass mark 8)\n\nFine.\n```\n\n{\"grade\": 8, \"texts\": {\"a.md\": 8}}",
    ["a.md"]
  );
  assert(wrapped.visible.startsWith("## Language review: 8/10"), "a copied outer text fence is removed");

  const missing = languageReview.parseJudgeAnswer('{"grade": 7, "texts": {"a.md": 7}}', ["a.md", "b.md"]);
  assert.equal(missing.grade, 7);
  assert(missing.problems.some((item) => item.includes("does not grade `b.md`")));

  const mismatch = languageReview.parseJudgeAnswer('{"grade": 9, "texts": {"a.md": 6}}', ["a.md"]);
  assert(mismatch.problems.some((item) => item.includes("is not the lowest text grade")));

  const none = languageReview.parseJudgeAnswer("## Language review: 7/10\n\nNo grades line.", ["a.md"]);
  assert.equal(none.grade, null);
  assert.deepEqual(none.problems, ["the answer has no JSON grades object"]);

  const badGrade = languageReview.parseJudgeAnswer('{"grade": 7.5, "texts": {"a.md": 11}}', ["a.md"]);
  assert.equal(badGrade.grade, null);
  assert.equal(badGrade.problems.length, 2);
});

test("judge headings move under the bot's heading, outside code fences only", () => {
  const text = "## Language review\n### Grades\n```md\n## kept\n```\n###### deep";
  assert.equal(
    languageReview.demoteHeadings(text, 2),
    "#### Language review\n##### Grades\n```md\n## kept\n```\n###### deep"
  );
  assert.equal(languageReview.inlineCode("a`b"), "``a`b``");
  assert.equal(languageReview.inlineCode("`a"), "`` `a ``");
});

test("changed text files are selected safely from the head checkout", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-select-"));
  try {
    writeFile(workspace, "README.md", "# Title\n\nText.\n");
    writeFile(workspace, "docs/guide.md", "Guide.\n");
    writeFile(workspace, "contracts/README.md", "Contracts.\n");
    writeFile(workspace, "CHANGELOG.md", "Changes.\n");
    writeFile(workspace, "src/app.ts", "export {};\n");
    writeFile(workspace, "docs/big.md", "x".repeat(200));
    writeFile(workspace, "docs/empty.md", "  \n");
    fs.writeFileSync(path.join(workspace, "docs/binary.md"), Buffer.from([0x23, 0x00, 0x41]));
    fs.writeFileSync(path.join(workspace, "docs/latin1.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-outside-"));
    writeFile(outside, "secret.md", "secret\n");
    let linked = false;
    try {
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(workspace, "docs/link.md"));
      linked = true;
    } catch {
      // Creating symbolic links needs a privilege on some Windows hosts; the check runs elsewhere.
    }
    const language = languageJudge.normalizeLanguageConfig({
      writer: "v0.9.0",
      voice: "technical",
      voices: { "contracts/**": "solidity", "README.md": "editorial" },
      exclude: ["CHANGELOG.md"],
    });
    const result = languageReview.selectLanguageTexts({
      changedFiles: [
        "README.md",
        "docs/guide.md",
        "contracts/README.md",
        "CHANGELOG.md",
        "src/app.ts",
        "docs/big.md",
        "docs/empty.md",
        "docs/binary.md",
        "docs/latin1.md",
        "docs/deleted.md",
        "../escape.md",
        ...(linked ? ["docs/link.md"] : []),
      ],
      language,
      workspace,
      maxFiles: 3,
      maxFileChars: 100,
    });
    assert.deepEqual(
      result.texts.map((item) => [item.file, item.voice]),
      [
        ["README.md", "editorial"],
        ["docs/guide.md", "technical"],
        ["contracts/README.md", "solidity"],
      ]
    );
    const reasons = Object.fromEntries(result.skipped.map((item) => [item.file, item.reason]));
    assert.match(reasons["docs/big.md"], /over the 100-character limit/);
    assert.equal(reasons["docs/binary.md"], "it is not text");
    assert.equal(reasons["docs/latin1.md"], "it is not UTF-8 text");
    assert.equal(reasons["../escape.md"], "its path is not a plain repository path");
    if (linked) {
      assert.equal(reasons["docs/link.md"], "it is a symbolic link");
    }
    assert(!("docs/deleted.md" in reasons), "a deleted file is not reported");
    assert(!("docs/empty.md" in reasons), "an empty file is not reported");

    const limited = languageReview.selectLanguageTexts({
      changedFiles: ["README.md", "docs/guide.md", "contracts/README.md"],
      language,
      workspace,
      maxFiles: 2,
      maxFileChars: 100,
    });
    assert.equal(limited.texts.length, 2);
    assert.match(limited.skipped[0].reason, /at most 2 files/);

    const skippedVoiceFirst = languageReview.selectLanguageTexts({
      changedFiles: ["README.md", "docs/guide.md"],
      language,
      workspace,
      maxFiles: 1,
      maxFileChars: 100,
      isVoiceGraded: (voice) => voice !== "editorial",
    });
    assert.deepEqual(
      skippedVoiceFirst.texts.map((item) => item.file),
      ["README.md", "docs/guide.md"],
      "a file in a skipped voice does not take a graded file's place"
    );
    assert.deepEqual(skippedVoiceFirst.skipped, []);
    fs.rmSync(outside, { recursive: true, force: true });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("prompts are split to fit the input limit and stop at the call limit", () => {
  const settings = { maxInputChars: 1000 + languageReview.LANGUAGE_SYSTEM_PROMPT.length, languageMaxCalls: 4 };
  const sizes = { "a.md": 300, "b.md": 300, "c.md": 300, "d.md": 300, "huge.md": 5000, "e.md": 10, "f.md": 10 };
  const deps = {
    buildJudgePrompt: (_settings, _writer, _voice, files) =>
      "p".repeat(200 + files.reduce((sum, file) => sum + sizes[file], 0)),
  };
  const plans = [
    { voice: "technical", files: ["a.md", "b.md", "c.md", "d.md", "huge.md"].map((file) => ({ file })) },
    { voice: "editorial", files: [{ file: "e.md" }] },
    { voice: "curatorial", files: [{ file: "f.md" }] },
  ];
  const skipped = [];
  const batches = languageReview.buildBatches(plans, { settings, writer: {}, deps, skipped });
  assert.deepEqual(
    batches.map((batch) => [batch.voice, batch.files.map((item) => item.file).join(",")]),
    [
      ["technical", "a.md,b.md"],
      ["technical", "c.md"],
      ["technical", "d.md"],
      ["editorial", "e.md"],
    ]
  );
  assert.deepEqual(
    skipped.map((item) => item.file),
    ["huge.md", "f.md"],
    "the oversize file and the voice past the call limit are not graded"
  );
  assert.match(skipped[0].reason, /over the 1000-character input limit/);
  assert.match(skipped[1].reason, /at most 4 model calls/);
  assert.equal(plans[0].batches.length, 3);
  assert.equal(plans[2].batches.length, 0);
});

test("a full pass posts one advisory comment and sets no status", async () => {
  const harness = languageHarness({
    answers: {
      developer: answer(9, { "AGENTS.md": 9 }),
      technical: answer(6, { "docs/guide.md": 6, "README.md": 8 }),
    },
  });
  const result = await languageReview.runLanguageReview(harness.options);
  assert.equal(harness.state.posted.length, 1, "exactly one comment");
  const comment = harness.state.posted[0];
  assert.match(comment, /^<!-- 6529-review-bot:/);
  assert(comment.includes("## 6529bot language review - abcdef123456"));
  assert(comment.includes("**Verdict**: Below the pass mark"));
  assert(comment.includes("never blocks a merge"));
  assert(comment.includes("[6529 Writer v0.9.0](https://github.com/6529-Collections/6529-writer/tree/v0.9.0)"));
  assert(comment.includes("| developer | 1 | 9/10, passes | calibrated on 2026-12-04 |"));
  assert(comment.includes("| technical | 2 | 6/10, fails | not calibrated (checked on 2026-12-04) |"));
  assert(comment.includes("> [!WARNING]"));
  assert(comment.includes("mean distance 1.20"), "the warning quotes the judge score line");
  assert(comment.includes("#### Language review: 6/10"), "the judge's headings are demoted");
  assert(!comment.includes("\"before_cap\""), "the grades object stays out of the visible text");
  assert(comment.includes("Prompt for all review comments with AI agents"), "a failing grade carries the agent prompt");
  assert.equal(result.outcome.grade, 6);

  const history = reviewBot.extractReviewHistory([{ author: "github-actions[bot]", body: comment, createdAt: "" }], {
    trustedMarkerAuthors: ["github-actions[bot]"],
  });
  assert.equal(history.length, 1);
  assert.equal(history[0].kind, "language");
  assert.equal(history[0].writer, "v0.9.0");
  assert.equal(history[0].writerCommit, WRITER_COMMIT);
  assert.equal(history[0].grade, 6);
  assert.equal(history[0].advisory, true);
  assert.deepEqual(history[0].texts, { "AGENTS.md": 9, "docs/guide.md": 6, "README.md": 8 });
  assert.equal(history[0].voices.technical.calibration, "not-calibrated");

  assert.equal(harness.state.calls.length, 2, "one model call per voice");
  for (const call of harness.state.calls) {
    assert.equal(call.prompt.system, languageReview.LANGUAGE_SYSTEM_PROMPT);
  }
  assert.equal(harness.state.usage.kind, "language");
  assert.equal(harness.state.usage.usage.inputTokens, 200);
  assert.equal(harness.state.usage.usage.outputTokens, 20);
  assert.equal(harness.state.usage.metadata.advisory, true);
  assert.equal(harness.state.usage.metadata.calls, 2);
});

test("the kind stays advisory: no commit status, no check run, no new App permission", () => {
  const source = ["src/language-review.cjs", "src/language-judge.cjs", "src/language-calibration.cjs"]
    .map((file) => fs.readFileSync(path.join(root, file), "utf8"))
    .join("\n");
  assert(!/\/statuses|check-runs|check_runs|createCommitStatus/i.test(source));
  const { REQUIRED_DEFAULT_PERMISSIONS } = require("../src/github-app-manifest.cjs");
  assert(!("statuses" in REQUIRED_DEFAULT_PERMISSIONS));
  assert(!("checks" in REQUIRED_DEFAULT_PERMISSIONS));
});

test("a passing pass with every voice calibrated has no warning and no agent prompt", async () => {
  const harness = languageHarness({
    calibrationResult: "calibrated",
    changedFiles: ["AGENTS.md"],
    answers: { developer: answer(9, { "AGENTS.md": 9 }) },
  });
  await languageReview.runLanguageReview(harness.options);
  const comment = harness.state.posted[0];
  assert(comment.includes("**Verdict**: Passes"));
  assert(!comment.includes("[!WARNING]"));
  assert(!comment.includes("Prompt for all review comments with AI agents"));
});

test("an unreadable answer or a failed call leaves the pass partly graded", async () => {
  const harness = languageHarness({
    answers: {
      developer: "## Language review: 9/10, passes (pass mark 8)\n\nNo grades line.",
      technical: new Error("provider timed out"),
    },
  });
  const result = await languageReview.runLanguageReview(harness.options);
  const comment = harness.state.posted[0];
  assert.equal(result.outcome.verdict, "Partly graded");
  assert(comment.includes("**Verdict**: Partly graded"));
  assert(comment.includes("> [!NOTE]"));
  assert(comment.includes("The model call failed, so these texts were not graded: provider timed out"));
  assert.equal(harness.state.usage.metadata.failedCalls, 1);

  const allFail = languageHarness({ answers: { developer: new Error("down"), technical: new Error("down") } });
  await assert.rejects(() => languageReview.runLanguageReview(allFail.options), /Every language judge call failed/);
  assert.equal(allFail.state.posted.length, 1);
  assert(allFail.state.posted[0].includes("Every model call failed, so nothing was graded. The first error: down."));
  assert(allFail.state.posted[0].includes("\"kind\":\"language-notice\""));
});

test("uncalibrated voices are skipped when the repository or the operator asks", async () => {
  assert.equal(languageReview.strictestUncalibratedMode("warn", "warn"), "warn");
  assert.equal(languageReview.strictestUncalibratedMode("skip", "warn"), "skip");
  assert.equal(languageReview.strictestUncalibratedMode("warn", "skip"), "skip");

  const partial = languageHarness({
    language: { uncalibrated: "skip" },
    calibrationResult: { developer: "calibrated" },
    answers: { developer: answer(9, { "AGENTS.md": 9 }) },
  });
  await languageReview.runLanguageReview(partial.options);
  assert.equal(partial.state.calls.length, 1);
  const comment = partial.state.posted[0];
  assert(comment.includes("**Verdict**: Partly graded"));
  assert(comment.includes("| technical | 2 | not graded |"));
  assert(comment.includes("The technical voice was not graded"));

  const none = languageHarness({ settings: { languageUncalibrated: "skip" }, calibrationResult: {} });
  const result = await languageReview.runLanguageReview(none.options);
  assert.equal(result.reason, "no_calibrated_voice");
  assert.equal(none.state.calls.length, 0);
  assert.match(none.state.notices[0], /language review did not run/);
  assert(none.state.posted[0].includes("is not calibrated at 6529 Writer `v0.9.0` in any voice"));
});

test("missing config, unapproved releases and empty passes call no model", async () => {
  const missing = languageHarness({ configResult: { status: "missing" } });
  assert.equal((await languageReview.runLanguageReview(missing.options)).reason, "not_configured");
  assert(missing.state.posted[0].includes("has no `language` key in a repository config"));
  assert(missing.state.posted[0].includes("\"kind\":\"language-notice\""));

  const invalid = languageHarness({
    configResult: { status: "invalid", path: ".github/6529bot.yml", reason: "language.voice must be one of" },
  });
  assert.equal((await languageReview.runLanguageReview(invalid.options)).reason, "config_invalid");
  assert(invalid.state.posted[0].includes("`.github/6529bot.yml` is invalid at the base commit: language.voice must be one of."));

  const unavailable = languageHarness({ configResult: { status: "unavailable", reason: "GitHub contents API returned HTTP 502." } });
  assert.equal((await languageReview.runLanguageReview(unavailable.options)).reason, "config_unavailable");

  const unapproved = languageHarness({ language: { writer: "v0.9.9" } });
  assert.equal((await languageReview.runLanguageReview(unapproved.options)).reason, "writer_not_approved");
  assert(unapproved.state.posted[0].includes("`v0.9.9` is not an approved release"));

  const repeat = languageHarness({ configResult: { status: "missing" } });
  repeat.state.existingComments.push({ author: "github-actions[bot]", body: missing.state.posted[0] });
  await languageReview.runLanguageReview(repeat.options);
  assert.equal(repeat.state.posted.length, 0, "a notice is posted once per head commit");

  const noTexts = languageHarness({ changedFiles: ["src/app.ts"] });
  assert.equal((await languageReview.runLanguageReview(noTexts.options)).reason, "no_texts");
  assert.equal(noTexts.state.posted.length, 0, "a PR without text changes gets no comment");

  for (const harness of [missing, invalid, unavailable, unapproved, noTexts]) {
    assert.equal(harness.state.calls.length, 0);
  }

  const writerDown = languageHarness({ prepareWriterError: new Error("tag v0.9.0 points at 0123456789ab") });
  await assert.rejects(() => languageReview.runLanguageReview(writerDown.options), /points at/);
  assert(writerDown.state.posted[0].includes("could not build the grading prompt"));
  assert.equal(writerDown.state.calls.length, 0);
});

test("an oversized comment is trimmed under GitHub's limit", async () => {
  const long = `## Language review: 5/10, fails (pass mark 8)\n\n${"Replace this line. ".repeat(6000)}`;
  const harness = languageHarness({
    answers: {
      developer: `${long}\n{"grade": 5, "texts": {"AGENTS.md": 5}}`,
      technical: `${long}\n{"grade": 5, "texts": {"docs/guide.md": 5, "README.md": 5}}`,
    },
  });
  await languageReview.runLanguageReview(harness.options);
  const comment = harness.state.posted[0];
  assert(comment.length <= languageReview.MAX_COMMENT_CHARS, `comment is ${comment.length} characters`);
  assert(comment.includes("was cut to"));
  assert(!comment.includes("Prompt for all review comments with AI agents"));
  const history = reviewBot.extractReviewHistory([{ author: "github-actions[bot]", body: comment }], {
    trustedMarkerAuthors: ["github-actions[bot]"],
  });
  assert.equal(history.length, 1, "the marker survives trimming");
  assert.equal(history[0].grade, 5);
});

test("a PR that moved during the pass is not graded against a stale diff", async () => {
  const moved = languageHarness({ headAfterDiff: "f".repeat(40) });
  const result = await languageReview.runLanguageReview(moved.options);
  assert.equal(result.reason, "head_moved");
  assert.equal(moved.state.calls.length, 0);
  assert(moved.state.posted[0].includes("moved to `ffffffffffff` while this pass graded `abcdef123456`"));
});

test("usage is recorded when the comment cannot be posted or every call fails", async () => {
  const postFails = languageHarness({
    postError: new Error("GitHub returned HTTP 502"),
    answers: { developer: answer(9, { "AGENTS.md": 9 }), technical: answer(8, { "docs/guide.md": 8, "README.md": 8 }) },
  });
  await assert.rejects(() => languageReview.runLanguageReview(postFails.options), /HTTP 502/);
  assert(postFails.state.usage, "usage is recorded although posting failed");
  assert.equal(postFails.state.usage.usage.inputTokens, 200);

  const allFail = languageHarness({ answers: { developer: new Error("down"), technical: new Error("down") } });
  await assert.rejects(() => languageReview.runLanguageReview(allFail.options), /Every language judge call failed/);
  assert.equal(allFail.state.usage.metadata.everyCallFailed, true);

  const empty = languageHarness({ answers: { developer: "", technical: answer(8, { "docs/guide.md": 8, "README.md": 8 }) } });
  await languageReview.runLanguageReview(empty.options);
  assert.equal(empty.state.usage.usage.inputTokens, 200, "an empty answer's usage still counts");
  assert(empty.state.posted[0].includes("The model call failed"));
});

test("a grades object that disagrees with its texts does not set the verdict", async () => {
  const harness = languageHarness({
    changedFiles: ["AGENTS.md"],
    calibrationResult: "calibrated",
    answers: { developer: '## Language review: 2/10, fails (pass mark 8)\n\n{"grade": 2, "texts": {"AGENTS.md": 9}}' },
  });
  const result = await languageReview.runLanguageReview(harness.options);
  assert.equal(result.outcome.grade, 9);
  assert.equal(result.outcome.verdict, "Partly graded");
  assert(harness.state.posted[0].includes("its grade, 2, is not the lowest text grade, 9"));

  const exactFirst = languageReview.parseJudgeAnswer('{"grade": 6, "texts": {"`odd.md": 6, "odd.md": 9}}', ["`odd.md"]);
  assert.deepEqual(exactFirst.texts, { "`odd.md": 6 }, "an exact key wins over a cleaned one");
  assert.deepEqual(exactFirst.problems, []);
});

test("dry run and prompt preview call no model and post nothing", async () => {
  const dry = languageHarness({ settings: { dryRun: true } });
  const result = await languageReview.runLanguageReview(dry.options);
  assert.equal(dry.state.calls.length, 0);
  assert.equal(dry.state.posted.length, 0);
  assert(dry.state.writes.join("").includes("Dry run only"));
  assert.equal(result.outcome.verdict, "Passes");

  const preview = languageHarness({ settings: { printPrompt: true } });
  await languageReview.runLanguageReview(preview.options);
  assert.equal(preview.state.calls.length, 0);
  assert(preview.state.writes.join("").includes(languageReview.LANGUAGE_SYSTEM_PROMPT));
});

test("marker fields a kind adds cannot replace the common ones", () => {
  const comment = reviewBot.buildComment({
    kind: "language",
    config: reviewBot.REVIEW_KIND_CONFIGS.language,
    settings: { provider: "anthropic", model: "m", repo: "o/r" },
    pr: { number: 3 },
    headSha: HEAD,
    shortSha: HEAD.slice(0, 12),
    changedFiles: [],
    changedLineCount: 0,
    modelBody: "**Verdict**: Passes",
    extraMetadata: { kind: "general", marker: "forged", writer: "v0.9.0", texts: { "docs/a-->b.md": 6 } },
  });
  const markerLine = comment.split("\n")[0];
  assert(!markerLine.slice(4, -3).includes("-->"), "a value cannot close the marker comment");
  const history = reviewBot.extractReviewHistory([{ author: "bot", body: comment }], { trustedMarkerAuthors: ["bot"] });
  assert.equal(history[0].kind, "language");
  assert.equal(history[0].marker, "6529-review-bot:language:anthropic:m:abcdef123456");
  assert.equal(history[0].writer, "v0.9.0");
  assert.deepEqual(history[0].texts, { "docs/a-->b.md": 6 });
});

test("the language kind runs on its fixed lane, whatever the central and repository lanes say", () => {
  const reviewJob = require("../src/review-job.cjs");
  assert.deepEqual({ ...reviewJob.LANGUAGE_REVIEW_LANE }, {
    provider: "anthropic",
    model: "claude-opus-5-5",
    lane: "anthropic:claude-opus-5-5",
  });
  const event = {
    shouldEnqueue: true,
    reviewKinds: ["general", "language"],
    repository: { fullName: "6529-Collections/example" },
    prNumber: 9,
    headSha: HEAD,
  };
  const jobs = reviewJob.createReviewJobs(event, {}, {
    lanes: reviewJob.parseReviewLanes("anthropic:claude-opus-4-8,openai:gpt-5.5"),
    maxJobsPerDelivery: 12,
  });
  assert.deepEqual(
    jobs.map((job) => `${job.reviewKind} ${job.provider}/${job.model} ${job.lane}`),
    [
      "general anthropic/claude-opus-4-8 anthropic:claude-opus-4-8",
      "general openai/gpt-5.5 openai:gpt-5.5",
      "language anthropic/claude-opus-5-5 anthropic:claude-opus-5-5",
    ]
  );
  const repoNarrowed = repositoryConfig.mergeRepositoryJobPolicy(
    { maxJobsPerDelivery: 12, lanes: reviewJob.parseReviewLanes("anthropic:claude-opus-4-8") },
    repositoryConfig.parseRepositoryConfigText(
      "version: 1\nlanes:\n  - provider: anthropic\n    model: claude-opus-4-8\n",
      ".github/6529bot.yml"
    )
  );
  const narrowed = reviewJob.createReviewJobs({ ...event, reviewKinds: ["language"] }, {}, repoNarrowed);
  assert.equal(narrowed[0].model, "claude-opus-5-5", "repository lanes do not move the language kind");

  // The worker grades with the lane's model even when a dispatch names another one.
  const settings = withEnv(
    {
      GH_REPO: "6529-Collections/example",
      PR_NUMBER: "9",
      REVIEW_PROVIDER: "openai",
      REVIEW_MODEL: "gpt-5.5",
      REVIEW_LANGUAGE_MAX_OUTPUT_TOKENS: "",
    },
    () => languageReview.readSettings({}, process.env)
  );
  assert.equal(settings.provider, "anthropic");
  assert.equal(settings.model, "claude-opus-5-5");
  assert.equal(settings.maxOutputTokens, 16000, "room for the lane model's thinking");
  assert.equal(reviewBot.reviewLane(settings), "anthropic:claude-opus-5-5");

  // Claude Opus 5.5 rejects temperature; older models that accept it keep it.
  for (const model of ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-mythos-5-2", "claude-opus-4-8", "claude-opus-4-7"]) {
    assert.equal(reviewBot.shouldSendAnthropicTemperature(model), false, model);
  }
  for (const model of ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-50"]) {
    assert.equal(reviewBot.shouldSendAnthropicTemperature(model), true, model);
  }
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "config/model-catalog.json"), "utf8"));
  assert(catalog.providers.anthropic.models["claude-opus-5-5"], "the lane's model is in the model catalog");
});

test("the generic review runner refuses the language kind", async () => {
  await assert.rejects(() => reviewBot.main("language"), /language-review\.cjs/);
});

test("the pinned 6529 Writer tag must still point at the approved commit", () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-writer-cache-"));
  const record = languageJudge.normalizeLanguageJudgeRecord(recordWith([]));
  const release = record.releases[0];
  const settings = { writerCacheDir: cacheDir, writerTimeoutMs: 1000 };
  try {
    assert.equal(languageReview.peeledTagCommit(`aaa\trefs/tags/v0.9.0\n${WRITER_COMMIT}\trefs/tags/v0.9.0^{}\n`, "v0.9.0"), WRITER_COMMIT);
    assert.equal(languageReview.peeledTagCommit(`${WRITER_COMMIT}\trefs/tags/v0.9.0\n`, "v0.9.0"), WRITER_COMMIT);
    const moved = (command, args) => {
      assert.equal(command, "git");
      assert.equal(args[0], "ls-remote");
      return `${"1".repeat(40)}\trefs/tags/v0.9.0^{}\n`;
    };
    assert.throws(
      () => languageReview.prepareWriterCheckout(settings, record, release, { run: moved }),
      /points at 111111111111, not the approved commit 82dc76965018; refusing to run it/
    );
    assert.throws(
      () => languageReview.prepareWriterCheckout(settings, record, release, { run: () => "" }),
      /was not found/
    );
    const seen = [];
    const fetched = (command, args, options) => {
      seen.push(args.join(" "));
      if (args[0] === "ls-remote") {
        return `${WRITER_COMMIT}\trefs/tags/v0.9.0^{}\n`;
      }
      if (args[0] === "checkout" || args[2] === "checkout") {
        writeFile(options.cwd, "src/writer6529/cli.py", "");
        fs.mkdirSync(path.join(options.cwd, "guide", "patterns"), { recursive: true });
        fs.mkdirSync(path.join(options.cwd, ".git"), { recursive: true });
      }
      if (args[0] === "rev-parse") {
        return `${WRITER_COMMIT}\n`;
      }
      return "";
    };
    const writer = languageReview.prepareWriterCheckout(settings, record, release, { run: fetched });
    assert.equal(writer.dir, path.join(cacheDir, WRITER_COMMIT));
    assert(seen.some((line) => line.startsWith(`fetch --quiet --depth=1 --no-tags https://github.com/6529-Collections/6529-writer.git ${WRITER_COMMIT}`)));
    const fetchCount = seen.filter((line) => line.startsWith("fetch")).length;
    languageReview.prepareWriterCheckout(settings, record, release, { run: fetched });
    assert.equal(seen.filter((line) => line.startsWith("fetch")).length, fetchCount, "a clean cached checkout is reused");

    // Another run publishes the same commit while this one fetches: its checkout must survive.
    const raceCache = path.join(cacheDir, "race");
    const published = path.join(raceCache, WRITER_COMMIT);
    const racing = (command, args, options) => {
      if (args[0] === "fetch") {
        writeFile(published, "src/writer6529/cli.py", "");
        writeFile(published, "winner.txt", "first run\n");
        fs.mkdirSync(path.join(published, "guide", "patterns"), { recursive: true });
        fs.mkdirSync(path.join(published, ".git"), { recursive: true });
      }
      return fetched(command, args, options);
    };
    const raced = languageReview.prepareWriterCheckout({ ...settings, writerCacheDir: raceCache }, record, release, { run: racing });
    assert.equal(raced.dir, published);
    assert(fs.existsSync(path.join(published, "winner.txt")), "the published checkout is kept, not replaced");
    assert.deepEqual(
      fs.readdirSync(raceCache).filter((name) => name.includes(".tmp-")),
      [],
      "the losing staging folder is removed"
    );
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("6529 Writer runs isolated from the target checkout and from secrets", () => {
  const python = findPython();
  if (!python) {
    console.log("  (skipped: no Python 3.10 or later on PATH)");
    return;
  }
  const writerDir = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-fake-writer-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-target-"));
  try {
    writeFile(writerDir, "src/writer6529/__init__.py", "");
    writeFile(
      writerDir,
      "src/writer6529/cli.py",
      [
        "import json, os, sys",
        "def main():",
        "    args = sys.argv[1:]",
        "    texts = [open(p, encoding='utf-8').read() for p in args if p.startswith('./')]",
        "    print(json.dumps({'args': args, 'cwd_on_path': os.getcwd() in sys.path or '' in sys.path,",
        "                      'secret': 'ANTHROPIC_API_KEY' in os.environ, 'texts': texts}))",
        "    return 0",
        "",
      ].join("\n")
    );
    writeFile(workspace, "json.py", "raise SystemExit('the target checkout shadowed a module')\n");
    writeFile(workspace, "docs/a.md", "Hello.\n");
    const settings = { pythonBin: python, writerTimeoutMs: 30000, workspace };
    const writer = { dir: writerDir, srcDir: path.join(writerDir, "src") };
    const output = withEnv({ ANTHROPIC_API_KEY: "test-not-a-key" }, () =>
      languageReview.runWriterJudgePrompt(settings, writer, "technical", ["docs/a.md"])
    );
    const parsed = JSON.parse(output);
    assert.deepEqual(parsed.args, ["judge", "prompt", "--voice", "technical", "./docs/a.md"]);
    assert.equal(parsed.cwd_on_path, false);
    assert.equal(parsed.secret, false);
    assert.deepEqual(parsed.texts, ["Hello.\n"]);
    assert(!fs.existsSync(path.join(writerDir, "src", "writer6529", "__pycache__")), "no bytecode is written");

    writeFile(writerDir, "src/writer6529/cli.py", "import sys\ndef main():\n    sys.stderr.write('bad voice\\n')\n    return 2\n");
    assert.throws(
      () => languageReview.runWriterJudgePrompt(settings, writer, "technical", ["docs/a.md"]),
      /exited with status 2: bad voice/
    );
  } finally {
    fs.rmSync(writerDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("calibration answers are scored and recorded", async () => {
  assert.deepEqual(
    languageCalibration.extractCalibrationGrades(
      'Here:\n```text\n{"id": "c1", "grade": 6}\n{"id": "c2", "grade": 9, "why": "x"},\n{"id": "c1", "grade": 2}\nnot json\n[{"id": "c3", "grade": 1}]\n```'
    ),
    [
      { id: "c1", grade: 6 },
      { id: "c2", grade: 9 },
      { id: "c3", grade: 1 },
    ]
  );
  assert.deepEqual(languageCalibration.parseVoices("all").length, 6);
  assert.throws(() => languageCalibration.parseVoices("technical,loud"), /--voice must name voices/);

  const stdout = [
    "17 of 17 passages graded",
    "  technical    17 passages: mean distance 0.59, same side of 8 88%, passing kept 71% of 7, failing kept 100% of 10  NOT CALIBRATED",
    "  c0123: agreed 8, given 6, other side of 8: why",
    "not calibrated: do not use this model as the judge until it is",
  ].join("\n");
  const settings = { provider: "anthropic", model: "claude-opus-5-5" };
  const entry = languageCalibration.calibrationEntryFromScore({ settings, voice: "technical", status: 1, stdout, stderr: "", checkedOn: "2026-12-04" });
  assert.equal(entry.result, "not-calibrated");
  assert.equal(
    entry.score,
    "technical 17 passages: mean distance 0.59, same side of 8 88%, passing kept 71% of 7, failing kept 100% of 10 NOT CALIBRATED"
  );
  assert.equal(entry.notes, "17 of 17 passages graded | c0123: agreed 8, given 6, other side of 8: why");
  // 6529 Writer v0.10.0 prints a line under a voice with no truth control; it is a note, not the score.
  const noControl = languageCalibration.calibrationEntryFromScore({
    settings,
    voice: "developer",
    status: 0,
    stdout: [
      "18 of 18 passages graded",
      "  developer    18 passages: mean distance 0.00, same side of 8 100%, passing kept 100% of 6, failing kept 100% of 12",
      "              no truth control in this voice: the score does not show that the model grades an untrue statement 1",
      "calibrated",
    ].join("\n"),
    stderr: "",
    checkedOn: "2026-12-04",
  });
  assert.equal(noControl.result, "calibrated");
  const asciiRecord = languageCalibration.recordJson({ notes: "grade 3 — hash" });
  assert(/^[\x00-\x7f]*$/.test(asciiRecord), "the record file stays ASCII");
  assert.equal(JSON.parse(asciiRecord).notes, "grade 3 — hash", "and reads back unchanged");
  assert(
    /^[\x00-\x7f]*$/.test(fs.readFileSync(path.join(root, "config/language-judge.json"), "utf8")),
    "config/language-judge.json is ASCII"
  );
  assert.match(noControl.score, /^developer 18 passages: mean distance 0\.00/);
  assert.match(noControl.notes, /no truth control in this voice/);
  assert.match(
    languageCalibration.calibrationEntryFromScore({ settings, voice: "technical", status: 2, stdout: "", stderr: "judge score: line 3: not JSON", checkedOn: "x" }).error,
    /could not read the grades: judge score: line 3/
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-calibration-test-"));
  try {
    const recordPath = path.join(dir, "language-judge.json");
    fs.copyFileSync(path.join(root, "config/language-judge.json"), recordPath);
    const calls = [];
    const result = await languageCalibration.runLanguageCalibration({
      args: { writer: "v0.9.0", provider: "anthropic", model: "claude-opus-5-5", voice: "technical,developer", write: true },
      env: {},
      recordPath,
      prepareWriter: () => ({ dir, srcDir: path.join(dir, "src") }),
      runWriter: (_settings, _writer, args, options) => {
        if (args[1] === "calibration") {
          return `calibration prompt for ${args[3]}`;
        }
        const voice = args[4];
        const grades = fs.readFileSync(args[2], "utf8").trim().split("\n").map((line) => JSON.parse(line));
        assert.deepEqual(grades, [{ id: "c1", grade: 7 }]);
        assert(options.withStatus);
        return voice === "developer"
          ? { status: 0, stdout: `1 of 1 passages graded\n  developer    1 passages: mean distance 0.00\ncalibrated\n`, stderr: "" }
          : { status: 1, stdout: `  technical    1 passages: mean distance 2.00  NOT CALIBRATED\nnot calibrated: do not use\n`, stderr: "" };
      },
      callModel: async (callSettings, prompt) => {
        calls.push(prompt);
        assert.equal(callSettings.maxOutputTokens, languageReview.DEFAULTS.maxOutputTokens);
        return { text: '{"id": "c1", "grade": 7}', usage: reviewBot.emptyUsage() };
      },
      today: () => "2026-12-04",
      log: () => {},
    });
    assert(result.ok);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].system, languageReview.LANGUAGE_SYSTEM_PROMPT, "calibration uses the review's system prompt");
    const record = languageJudge.loadLanguageJudgeRecord(recordPath);
    const release = languageJudge.findWriterRelease(record, "v0.9.0");
    assert.equal(languageJudge.calibrationFor(release, "anthropic", "claude-opus-5-5", "developer").status, "calibrated");
    assert.equal(languageJudge.calibrationFor(release, "anthropic", "claude-opus-5-5", "technical").status, "not-calibrated");
    const raw = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert(raw.comment, "the record keeps its comment");

    await assert.rejects(
      () => languageCalibration.runLanguageCalibration({ args: { writer: "v1.0.0", provider: "anthropic", model: "m", voice: "technical" }, env: {}, recordPath }),
      /not an approved release/
    );

    // An answer with no grade lines records nothing, and its evidence is kept without scoring.
    const answersDir = path.join(dir, "answers");
    const before = fs.readFileSync(recordPath, "utf8");
    let scored = false;
    const empty = await languageCalibration.runLanguageCalibration({
      args: { writer: "v0.9.0", provider: "anthropic", model: "m2", voice: "editorial", write: true, answersDir },
      env: {},
      recordPath,
      prepareWriter: () => ({ dir, srcDir: path.join(dir, "src") }),
      runWriter: (_settings, _writer, args) => {
        if (args[1] === "score") {
          scored = true;
        }
        return "calibration prompt";
      },
      callModel: async () => ({ text: "I cannot grade these.", usage: reviewBot.emptyUsage() }),
      today: () => "2026-12-04",
      log: () => {},
    });
    assert.equal(empty.ok, false);
    assert.match(empty.failures[0].error, /no \{"id": \.\.\., "grade": N\} lines/);
    assert.equal(scored, false);
    assert.equal(fs.readFileSync(recordPath, "utf8"), before, "nothing is written");
    assert(fs.existsSync(path.join(answersDir, "v0.9.0-anthropic-m2-editorial.answer.txt")));

    // Without --provider and --model the helper calibrates the language lane's model.
    let calledWith = null;
    const lane = await languageCalibration.runLanguageCalibration({
      args: { writer: "v0.9.0", voice: "developer" },
      env: { REVIEW_PROVIDER: "openai", REVIEW_MODEL: "gpt-5.5" },
      recordPath,
      prepareWriter: () => ({ dir, srcDir: path.join(dir, "src") }),
      runWriter: (_settings, _writer, args) =>
        args[1] === "score"
          ? { status: 0, stdout: "  developer    1 passages: mean distance 0.00\ncalibrated\n", stderr: "" }
          : "calibration prompt",
      callModel: async (callSettings) => {
        calledWith = callSettings;
        return { text: '{"id": "c1", "grade": 7}', usage: reviewBot.emptyUsage() };
      },
      today: () => "2026-12-04",
      log: () => {},
    });
    assert.equal(calledWith.provider, "anthropic");
    assert.equal(calledWith.model, "claude-opus-5-5");
    assert.equal(lane.summary.model, "claude-opus-5-5");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function languageHarness(overrides = {}) {
  const state = {
    posted: [],
    calls: [],
    prompts: [],
    usage: null,
    writes: [],
    notices: [],
  };
  const existingComments = [];
  const language = languageJudge.normalizeLanguageConfig({
    writer: "v0.9.0",
    voice: "technical",
    voices: { "AGENTS.md": "developer" },
    exclude: ["CHANGELOG.md"],
    ...(overrides.language || {}),
  });
  const calibrationResult = overrides.calibrationResult || { developer: "calibrated", technical: "not-calibrated" };
  const resultFor = (voice) =>
    typeof calibrationResult === "string" ? calibrationResult : calibrationResult[voice];
  const entries = languageJudge.LANGUAGE_VOICES.filter((voice) => resultFor(voice)).map((voice) => ({
    ...calibration("anthropic", "claude-opus-5-5", voice, resultFor(voice)),
    score: `${voice} 17 passages: mean distance 1.20, same side of 8 82%, passing kept 71% of 7, failing kept 100% of 10`,
  }));
  const record = languageJudge.normalizeLanguageJudgeRecord(recordWith(entries));
  const changedFiles = overrides.changedFiles || ["AGENTS.md", "docs/guide.md", "README.md", "CHANGELOG.md", "src/app.ts"];
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-harness-"));
  for (const file of changedFiles) {
    writeFile(workspace, file, `Text of ${file}.\n`);
  }
  const options = {
    settings: {
      kind: "language",
      provider: "anthropic",
      model: "claude-opus-5-5",
      repo: "6529-Collections/example",
      prNumber: "7",
      headSha: HEAD,
      workspace,
      dryRun: false,
      printPrompt: false,
      printComment: false,
      postSkipComment: true,
      maxChangedFiles: 300,
      maxChangedLines: 30000,
      oversizeBehavior: "skip",
      maxInputChars: 350000,
      maxOutputTokens: 8000,
      languageMaxFiles: 40,
      languageMaxFileChars: 60000,
      languageMaxCalls: 4,
      languageUncalibrated: "warn",
      trustedMarkerAuthors: ["github-actions[bot]"],
      ...(overrides.settings || {}),
    },
    getPrInfo: () => ({
      number: 7,
      title: "Language smoke",
      isDraft: false,
      author: { login: "maintainer" },
      headRefOid: HEAD,
      baseRefOid: "1".repeat(40),
      headRepository: { nameWithOwner: "6529-Collections/example" },
    }),
    getPrDiffBundle: () => ({ diff: "+a\n+b\n", changedFiles }),
    getPrComments: () => [...existingComments, ...state.posted.map((body) => ({ author: "github-actions[bot]", body }))],
    getPrHeadSha: () => overrides.headAfterDiff || HEAD,
    postComment: (_settings, body) => {
      if (overrides.postError) {
        throw overrides.postError;
      }
      state.posted.push(body);
    },
    countMarker: (comments, marker) => comments.filter((comment) => comment.body.includes(`"marker":"${marker}"`)).length,
    recordUsage: (_settings, payload) => {
      state.usage = payload;
    },
    loadLanguageConfig: async () =>
      overrides.configResult
        ? { language: null, ...overrides.configResult }
        : { status: "loaded", path: ".github/6529bot.yml", language },
    loadRecord: () => record,
    assertWorkspaceAtHead: () => {},
    prepareWriter: () => {
      if (overrides.prepareWriterError) {
        throw overrides.prepareWriterError;
      }
      return { dir: workspace, srcDir: path.join(workspace, "src"), tag: "v0.9.0", commit: WRITER_COMMIT };
    },
    buildJudgePrompt: (_settings, _writer, voice, files) => {
      const prompt = `judge prompt for the ${voice} voice: ${files.join(", ")}`;
      state.prompts.push(prompt);
      return prompt;
    },
    callModel: async (_settings, prompt) => {
      state.calls.push({ prompt });
      const voice = /for the (\w+) voice/.exec(prompt.user)[1];
      const reply = (overrides.answers || {})[voice];
      if (reply instanceof Error) {
        throw reply;
      }
      return {
        text: reply === undefined ? answer(8, {}) : reply,
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, reasoningTokens: 0, totalTokens: 110 },
        providerResponseId: `resp-${voice}`,
      };
    },
    write: (text) => state.writes.push(text),
    log: (message) => {
      if (/did not run/.test(message)) {
        state.notices.push(message);
      }
    },
    warn: () => {},
  };
  cleanupDirs.push(workspace);
  return { options, state: Object.defineProperty(state, "existingComments", { value: existingComments, enumerable: false }) };
}

function answer(grade, texts) {
  return [
    `## Language review: ${grade}/10, ${grade >= 8 ? "passes" : "fails"} (pass mark 8)`,
    "",
    "Graded against 6529 Writer 0.9.0, rubric 1.0.",
    "",
    "**Merge status:** May merge.",
    "",
    "### Grades by text",
    "",
    "| Text | Grade |",
    "| --- | --- |",
    ...Object.entries(texts).map(([file, value]) => `| \`${file}\` | ${value} |`),
    "",
    JSON.stringify({ grade, before_cap: grade, passes: grade >= 8, texts, untrue: [] }),
  ].join("\n");
}

function recordWith(entries) {
  return {
    version: 1,
    writerRepository: "6529-Collections/6529-writer",
    releases: [{ tag: "v0.9.0", commit: WRITER_COMMIT, approvedOn: "2026-12-04", calibration: entries }],
  };
}

function calibration(provider, model, voice, result) {
  return { provider, model, voice, result, checkedOn: "2026-12-04", score: `${voice} 17 passages: mean distance 0.50` };
}

function writeFile(dir, file, content) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function findPython() {
  for (const candidate of ["python3", "python"]) {
    const result = childProcess.spawnSync(candidate, ["-I", "-c", "import sys; print(sys.version_info >= (3, 10))"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status === 0 && result.stdout.trim() === "True") {
      return candidate;
    }
  }
  return "";
}

function withEnv(nextEnv, fn) {
  const oldEnv = process.env;
  process.env = { ...oldEnv, ...nextEnv };
  try {
    return fn();
  } finally {
    process.env = oldEnv;
  }
}

async function main() {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}`);
      console.error(error && error.stack ? error.stack : error);
    }
  }
  for (const dir of cleanupDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`${failed} of ${tests.length} language review tests failed`);
    process.exit(1);
  }
  console.log(`language review tests ok (${tests.length} tests)`);
}

main();
