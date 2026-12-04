#!/usr/bin/env node

"use strict";

// Tests for opt-in review lanes and the output budget of models that think by default. They call
// no model and no network.

const assert = require("assert");
const repositoryConfig = require("../src/repository-config.cjs");
const reviewJob = require("../src/review-job.cjs");
const reviewBot = require("../src/review-bot.cjs");

const tests = [];
const HEAD = "abcdef1234567890abcdef1234567890abcdef12";

function test(name, fn) {
  tests.push({ name, fn });
}

const CENTRAL = {
  REVIEWBOT_REVIEW_LANES: "anthropic:claude-opus-4-8",
  REVIEWBOT_OPT_IN_REVIEW_LANES: "anthropic:claude-opus-5-5",
};

function lanesOf(jobs) {
  return jobs.map((job) => `${job.reviewKind} ${job.lane}`);
}

function jobsFor(configText, reviewKinds, env = CENTRAL) {
  return withEnv(env, () => {
    const base = reviewJob.reviewJobPolicyFromEnv(process.env);
    const config = repositoryConfig.parseRepositoryConfigText(configText, ".github/6529bot.yml");
    const policy = repositoryConfig.mergeRepositoryJobPolicy(base, config);
    return reviewJob.createReviewJobs(
      {
        shouldEnqueue: true,
        reviewKinds,
        repository: { fullName: "6529-Collections/example" },
        prNumber: 4,
        headSha: HEAD,
      },
      {},
      policy
    );
  });
}

test("opt-in lanes parse separately and default to none", () => {
  assert.deepEqual(reviewJob.parseOptInReviewLanes(""), []);
  assert.deepEqual(reviewJob.parseOptInReviewLanes(" anthropic:claude-opus-5-5 , anthropic:claude-opus-5-5 "), [
    { provider: "anthropic", model: "claude-opus-5-5", lane: "anthropic:claude-opus-5-5" },
  ]);
  assert.throws(() => reviewJob.parseOptInReviewLanes("not-a-lane"), /Invalid REVIEWBOT_REVIEW_LANES entry/);
  const policy = reviewJob.reviewJobPolicyFromEnv(CENTRAL);
  assert.deepEqual(policy.lanes.map((lane) => lane.lane), ["anthropic:claude-opus-4-8"]);
  assert.deepEqual(policy.optInLanes.map((lane) => lane.lane), ["anthropic:claude-opus-5-5"]);
  assert.deepEqual(reviewJob.reviewJobPolicyFromEnv({ REVIEWBOT_REVIEW_LANES: "anthropic:claude-opus-4-8" }).optInLanes, []);
});

test("a repository without lanes keeps the central default lane alone", () => {
  // The shape of every installed repository on 2026-12-04: no config file, or one with no `lanes`.
  assert.deepEqual(lanesOf(jobsFor("version: 1\n", ["general", "security"])), [
    "general anthropic:claude-opus-4-8",
    "security anthropic:claude-opus-4-8",
  ]);
});

test("a repository that pins the default lane is unchanged", () => {
  // 6529seize-frontend, 6529seize-backend, 6529-core, 6529networkmuseum and this repository.
  const config = "version: 1\nlanes:\n  - provider: anthropic\n    model: claude-opus-4-8\n";
  assert.deepEqual(lanesOf(jobsFor(config, ["general", "followup"])), [
    "general anthropic:claude-opus-4-8",
    "followup anthropic:claude-opus-4-8",
  ]);
});

test("a repository opts in by naming the opt-in lane", () => {
  const only = "version: 1\nlanes:\n  - provider: anthropic\n    model: claude-opus-5-5\n";
  assert.deepEqual(lanesOf(jobsFor(only, ["general", "security", "followup"])), [
    "general anthropic:claude-opus-5-5",
    "security anthropic:claude-opus-5-5",
    "followup anthropic:claude-opus-5-5",
  ]);
  const both = "version: 1\nlanes:\n  - anthropic:claude-opus-4-8\n  - anthropic:claude-opus-5-5\n";
  assert.deepEqual(lanesOf(jobsFor(both, ["general"])), [
    "general anthropic:claude-opus-4-8",
    "general anthropic:claude-opus-5-5",
  ]);
  // Fixed-lane kinds keep their lanes.
  assert.deepEqual(lanesOf(jobsFor(only, ["glm-swarm", "language"])), [
    "glm-swarm openrouter:z-ai-glm-5.2",
    "language anthropic:claude-opus-5-5",
  ]);
});

test("a lane central policy does not allow is dropped, and the default lane runs instead", () => {
  const unknown = "version: 1\nlanes:\n  - provider: anthropic\n    model: claude-opus-5-5\n";
  const withoutOptIn = { REVIEWBOT_REVIEW_LANES: "anthropic:claude-opus-4-8", REVIEWBOT_OPT_IN_REVIEW_LANES: "" };
  assert.deepEqual(lanesOf(jobsFor(unknown, ["general"], withoutOptIn)), ["general anthropic:claude-opus-4-8"]);
  const foreign = "version: 1\nlanes:\n  - openai:gpt-9\n";
  assert.deepEqual(lanesOf(jobsFor(foreign, ["general"])), ["general anthropic:claude-opus-4-8"]);
});

test("models that think by default get a larger output budget and more time", () => {
  for (const model of ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]) {
    assert.equal(reviewBot.modelThinksByDefault("anthropic", model), true, model);
  }
  for (const model of ["claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-4-6"]) {
    assert.equal(reviewBot.modelThinksByDefault("anthropic", model), false, model);
  }
  assert.equal(reviewBot.modelThinksByDefault("openrouter", "claude-opus-5-5"), false);

  const settings = (env) =>
    withEnv({ GH_REPO: "6529-Collections/example", PR_NUMBER: "4", REVIEW_MAX_OUTPUT_TOKENS: "4000", ...env }, () =>
      reviewBot.readSettings({}, "general")
    );
  const opus48 = settings({ REVIEW_PROVIDER: "anthropic", REVIEW_MODEL: "claude-opus-4-8" });
  assert.equal(opus48.maxOutputTokens, 4000);
  assert.equal(opus48.providerTimeoutMs, 120000);
  const opus55 = settings({ REVIEW_PROVIDER: "anthropic", REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(opus55.maxOutputTokens, 16000);
  assert.equal(opus55.providerTimeoutMs, 360000);
  const larger = settings({ REVIEW_PROVIDER: "anthropic", REVIEW_MODEL: "claude-opus-5-5", REVIEW_MAX_OUTPUT_TOKENS: "20000" });
  assert.equal(larger.maxOutputTokens, 20000, "the larger budget wins");
  assert.throws(
    () => settings({ REVIEW_PROVIDER: "anthropic", REVIEW_MODEL: "claude-opus-5-5", REVIEW_THINKING_MAX_OUTPUT_TOKENS: "40000" }),
    /REVIEW_THINKING_MAX_OUTPUT_TOKENS must be <= 32000/
  );
});

test("the central move from 4.8 to 5.5 never doubles a review", () => {
  const after = { REVIEWBOT_REVIEW_LANES: "anthropic:claude-opus-5-5", REVIEWBOT_OPT_IN_REVIEW_LANES: "" };
  // A repository with no lanes key follows the default.
  assert.deepEqual(lanesOf(jobsFor("version: 1\n", ["general", "followup"], after)), [
    "general anthropic:claude-opus-5-5",
    "followup anthropic:claude-opus-5-5",
  ]);
  // A repository that still pins 4.8 falls back to the one default lane until its pin is removed.
  const pinned = "version: 1\nlanes:\n  - provider: anthropic\n    model: claude-opus-4-8\n";
  assert.deepEqual(lanesOf(jobsFor(pinned, ["general", "security"], after)), [
    "general anthropic:claude-opus-5-5",
    "security anthropic:claude-opus-5-5",
  ]);
  // A 4.8 pin beside the fixed GLM lane: the pin falls back, and GLM keeps its own lane.
  const withGlm = "version: 1\nlanes:\n  - anthropic:claude-opus-4-8\n";
  assert.deepEqual(lanesOf(jobsFor(withGlm, ["general", "glm-swarm"], after)), [
    "general anthropic:claude-opus-5-5",
    "glm-swarm openrouter:z-ai-glm-5.2",
  ]);
});

test("Opus 5.5 runs at an explicit medium effort; Opus 4.8 requests are unchanged", () => {
  const body = (model, thinkingEffort) =>
    reviewBot.anthropicRequestBody(
      { model, maxOutputTokens: 16000, temperature: 0, thinkingEffort },
      { system: "s", user: "u" }
    );
  assert.deepEqual(body("claude-opus-5-5").output_config, { effort: "medium" });
  assert.equal(body("claude-opus-5-5").temperature, undefined);
  assert.deepEqual(body("claude-opus-5-5", "high").output_config, { effort: "high" });
  assert.equal(body("claude-opus-4-8").output_config, undefined);
  assert.throws(() => body("claude-opus-5-5", "extreme"), /REVIEW_THINKING_EFFORT must be one of/);
  const settings = withEnv(
    { GH_REPO: "6529-Collections/example", PR_NUMBER: "4", REVIEW_PROVIDER: "anthropic", REVIEW_MODEL: "claude-opus-5-5" },
    () => reviewBot.readSettings({}, "general")
  );
  assert.equal(settings.thinkingEffort, "medium");
  // Only a lane whose model thinks validates the effort, so a bad value cannot stop other lanes.
  const withEffort = (model, provider = "anthropic") =>
    withEnv(
      { GH_REPO: "6529-Collections/example", PR_NUMBER: "4", REVIEW_PROVIDER: provider, REVIEW_MODEL: model, REVIEW_THINKING_EFFORT: "extreme" },
      () => reviewBot.readSettings({}, "general")
    );
  assert.throws(() => withEffort("claude-opus-5-5"), /REVIEW_THINKING_EFFORT must be one of/);
  assert.equal(withEffort("claude-opus-4-8").thinkingEffort, null);
  assert.equal(withEffort("gpt-5.5", "openai").thinkingEffort, null);
});

test("the defaults outside the App move with the catalog", () => {
  const { defaultModelForProvider } = require("../src/model-catalog.cjs");
  assert.equal(defaultModelForProvider("anthropic", {}), "claude-opus-5-5");
  const responsiveness = require("../src/responsiveness-review.cjs");
  const visual = responsiveness.visualReviewSettingsFromEnv({}, {});
  assert.equal(visual.model, "claude-opus-5-5");
  assert.equal(visual.maxOutputTokens, 16000, "visual review gets room for thinking");
  assert.equal(
    responsiveness.visualReviewSettingsFromEnv({}, { REVIEWBOT_RESPONSIVENESS_AI_MODEL: "claude-opus-4-8" }).maxOutputTokens,
    1800
  );
  assert.equal(
    responsiveness.visualReviewSettingsFromEnv({}, { REVIEW_PROVIDER_TIMEOUT_MS: "120000" }).providerTimeoutMs,
    360000,
    "visual review gets the thinking timeout floor"
  );
  assert.equal(
    responsiveness.visualReviewSettingsFromEnv({}, { REVIEWBOT_RESPONSIVENESS_AI_MODEL: "claude-opus-4-8", REVIEW_PROVIDER_TIMEOUT_MS: "120000" }).providerTimeoutMs,
    120000
  );
  const { planSelfReview } = require("../bin/self-review-plan.cjs");
  const selfReviewEnv = {
    EVENT_NAME: "pull_request",
    EVENT_ACTION: "opened",
    PR_NUMBER: "4",
    INITIAL_KINDS_JSON: '["general"]',
    GITHUB_REPOSITORY: "6529-Collections/6529reviewbot",
    SELF_INSTALLATION_ID: "1",
    PR_HEAD_SHA: HEAD,
    PR_BASE_SHA: HEAD,
    PR_HEAD_REF: "feature",
    PR_HEAD_REPO: "6529-Collections/6529reviewbot",
  };
  assert.deepEqual(lanesOf(planSelfReview(selfReviewEnv).jobs), ["general anthropic:claude-opus-5-5"], "self review uses the catalog default");
  assert.deepEqual(
    lanesOf(planSelfReview({ ...selfReviewEnv, REVIEW_DEFAULT_ANTHROPIC_MODEL: "claude-opus-4-8" }).jobs),
    ["general anthropic:claude-opus-4-8"],
    "self review resolves its lane from the env it is given"
  );
  for (const file of [".github/6529bot.yml", "templates/repository-config.yml", "templates/dogfood-repository-config.yml", "templates/dogfood-command-only-config.yml"]) {
    const config = repositoryConfig.parseRepositoryConfigText(
      require("fs").readFileSync(require("path").join(__dirname, "..", file), "utf8"),
      file
    );
    assert.deepEqual(config.lanes, [], `${file} follows the central default`);
  }
});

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
  if (failed) {
    console.error(`${failed} of ${tests.length} review lane tests failed`);
    process.exit(1);
  }
  console.log(`review lane tests ok (${tests.length} tests)`);
}

main();
