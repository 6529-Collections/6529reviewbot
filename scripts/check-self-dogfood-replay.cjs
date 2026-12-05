#!/usr/bin/env node

"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const replayWebhook = require("../bin/replay-webhook.cjs");
const { parseRepositoryConfigText } = require("../src/repository-config.cjs");

const repoRoot = path.resolve(__dirname, "..");
const repositoryConfigPath = "templates/self-dogfood-repository-config.yml";
// The fixture is the one place that lists the initial kinds; checkFixtureMatchesLiveConfig keeps it
// equal to .github/6529bot.yml, and the replay must carry the same kinds through the App pipeline.
const expectedInitialReviewKinds = parseRepositoryConfigText(
  fs.readFileSync(path.join(repoRoot, repositoryConfigPath), "utf8"),
  repositoryConfigPath
).reviewKinds.initial;
assert(expectedInitialReviewKinds.length > 0, `${repositoryConfigPath} must list initial review kinds`);
const commandMatrix = [
  { body: "/6529bot", reviewKinds: ["general"] },
  { body: "/6529bot review", reviewKinds: ["general"] },
  { body: "/6529bot general", reviewKinds: ["general"] },
  { body: "/6529bot followup", reviewKinds: ["followup"] },
  { body: "/6529bot wcag", reviewKinds: ["wcag"] },
  { body: "/6529bot i18n", reviewKinds: ["i18n"] },
  { body: "/6529bot security", reviewKinds: ["security"] },
  { body: "/6529bot deploy-actions", reviewKinds: ["deploy-actions"] },
  { body: "/6529bot auth-api", reviewKinds: ["auth-api"] },
  { body: "/6529bot db-lambda", reviewKinds: ["db-lambda"] },
  { body: "/6529bot media-external", reviewKinds: ["media-external"] },
  { body: "/6529bot stream-contracts", reviewKinds: ["stream-contracts"] },
  { body: "@6529bot review wcag i18n", reviewKinds: ["wcag", "i18n"] },
];

async function main() {
  const pullRequestReplay = await replay("templates/self-dogfood-pr-opened.payload.json", {
    eventName: "pull_request",
    deliveryId: "self-dogfood-pr-opened",
  });
  assert.equal(pullRequestReplay.statusCode, 200);
  assert.equal(pullRequestReplay.body.enqueued, false);
  assert.equal(pullRequestReplay.body.configuration.status, "loaded");
  assert.equal(pullRequestReplay.body.event.trigger, "pull_request");
  assert.deepEqual(pullRequestReplay.body.event.reviewKinds, expectedInitialReviewKinds);
  assert.equal(pullRequestReplay.body.admission.allowed, true);
  assert.equal(pullRequestReplay.body.budget.allowed, true);
  assert.equal(pullRequestReplay.body.queue.adapter, "dry_run");
  assert.equal(pullRequestReplay.body.queue.jobCount, expectedInitialReviewKinds.length);
  assert.deepEqual(
    pullRequestReplay.body.jobs.map((job) => job.reviewKind),
    expectedInitialReviewKinds
  );

  checkFixtureMatchesLiveConfig();
  const checkedCommands = await checkCommandMatrix();
  const multiLaneJobs = await checkMultiLaneCommandFanout();
  await checkMaxFanoutGuard();
  await checkUntrustedCommandDenied();

  console.log(
    `self dogfood replay ok (${checkedCommands} trusted command cases checked; ${multiLaneJobs} multi-lane jobs checked; max-fanout guard checked; untrusted command denied; live config disables the App and matches the fixture)`
  );
}

async function checkCommandMatrix() {
  const tempRoot = path.join(repoRoot, "tmp");
  fs.mkdirSync(tempRoot, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(tempRoot, "self-dogfood-command-"));
  try {
    for (let index = 0; index < commandMatrix.length; index += 1) {
      const commandCase = commandMatrix[index];
      const payloadPath = writeCommandPayload(tempDir, commandCase, index);
      const commentReplay = await replay(payloadPath, {
        eventName: "issue_comment",
        deliveryId: `self-dogfood-command-${slug(commandCase.body)}`,
      });
      assertCommentReplay(commentReplay, commandCase);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return commandMatrix.length;
}

// This repository's own config must keep the App off, since self-review.yml reviews its pull
// requests; with both on, each review kind runs twice. The fixture the replays use must stay the
// same config with the App on, so the replays still test what this repository would run.
function checkFixtureMatchesLiveConfig() {
  const load = (file) =>
    parseRepositoryConfigText(fs.readFileSync(path.join(repoRoot, file), "utf8"), file);
  const live = load(".github/6529bot.yml");
  const fixture = load(repositoryConfigPath);
  assert.equal(live.enabled, false, ".github/6529bot.yml must keep enabled: false; self-review.yml reviews this repository");
  assert.equal(fixture.enabled, true, `${repositoryConfigPath} must enable the App for the replays`);
  assert.deepEqual(
    { ...fixture, enabled: false },
    live,
    `${repositoryConfigPath} must match .github/6529bot.yml apart from enabled`
  );
}

async function checkMultiLaneCommandFanout() {
  const tempDir = createTempDir("self-dogfood-lanes-");
  try {
    const configPath = writeMultiLaneRepositoryConfig(tempDir, {
      maxJobsPerDelivery: 4,
    });
    const replayResult = await replay("templates/self-dogfood-comment-command.payload.json", {
      eventName: "issue_comment",
      deliveryId: "self-dogfood-multi-lane-command",
      repositoryConfigPath: configPath,
      env: {
        REVIEWBOT_REVIEW_LANES: "anthropic:claude-opus-5-5,openai:gpt-5.5",
        REVIEWBOT_MAX_JOBS_PER_DELIVERY: "4",
      },
    });
    assert.equal(replayResult.statusCode, 200);
    assert.equal(replayResult.body.enqueued, false);
    assert.equal(replayResult.body.event.trigger, "comment");
    assert.deepEqual(replayResult.body.event.reviewKinds, ["security"]);
    assert.equal(replayResult.body.queue.adapter, "dry_run");
    assert.equal(replayResult.body.queue.jobCount, 2);
    assert.deepEqual(
      replayResult.body.jobs.map((job) => `${job.provider}:${job.model}`),
      ["anthropic:claude-opus-5-5", "openai:gpt-5.5"]
    );
    assert.equal(new Set(replayResult.body.jobs.map((job) => job.id)).size, 2);
    assert.equal(new Set(replayResult.body.jobs.map((job) => job.runKey)).size, 2);
    assert.equal(
      replayResult.body.jobs.every((job) => job.reviewKind === "security"),
      true
    );
    return replayResult.body.jobs.length;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function checkMaxFanoutGuard() {
  const tempDir = createTempDir("self-dogfood-fanout-");
  try {
    const configPath = writeMultiLaneRepositoryConfig(tempDir, {
      maxJobsPerDelivery: 4,
    });
    const replayResult = await replay("templates/self-dogfood-comment-command.payload.json", {
      eventName: "issue_comment",
      deliveryId: "self-dogfood-max-fanout",
      repositoryConfigPath: configPath,
      env: {
        REVIEWBOT_REVIEW_LANES: "anthropic:claude-opus-5-5,openai:gpt-5.5",
        REVIEWBOT_MAX_JOBS_PER_DELIVERY: "1",
      },
    });
    assert.equal(replayResult.statusCode, 200);
    assert.equal(replayResult.body.enqueued, false);
    assert.match(replayResult.body.event.reason, /above REVIEWBOT_MAX_JOBS_PER_DELIVERY=1/);
    assert.equal(replayResult.body.commandFailure.code, "max_jobs_per_delivery_exceeded");
    assert.equal(replayResult.body.commandFailure.jobCount, 2);
    assert.equal(replayResult.body.commandFailure.maxJobsPerDelivery, 1);
    assert.equal(replayResult.body.commandFailure.commentPosted, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function assertCommentReplay(commentReplay, commandCase) {
  assert.equal(commentReplay.statusCode, 200);
  assert.equal(commentReplay.body.enqueued, false);
  assert.equal(commentReplay.body.configuration.status, "loaded");
  assert.equal(commentReplay.body.event.trigger, "comment");
  assert.deepEqual(commentReplay.body.event.reviewKinds, commandCase.reviewKinds);
  assert.equal(commentReplay.body.admission.allowed, true);
  assert.equal(commentReplay.body.budget.allowed, true);
  assert.equal(commentReplay.body.queue.adapter, "dry_run");
  assert.equal(commentReplay.body.queue.jobCount, commandCase.reviewKinds.length);
  assert.equal(commentReplay.body.jobs.length, commandCase.reviewKinds.length);
  assert.deepEqual(
    commentReplay.body.jobs.map((job) => job.reviewKind),
    commandCase.reviewKinds
  );
  for (const job of commentReplay.body.jobs) {
    assert.equal(job.provider, "anthropic");
    assert.equal(job.model, "claude-opus-5-5");
  }
}

async function checkUntrustedCommandDenied() {
  const replayResult = await replay("templates/self-dogfood-comment-command.payload.json", {
    eventName: "issue_comment",
    deliveryId: "self-dogfood-untrusted-command",
    actorPermission: "read",
  });
  assert.equal(replayResult.statusCode, 200);
  assert.equal(replayResult.body.enqueued, false);
  assert.equal(replayResult.body.configuration.status, "loaded");
  assert.equal(replayResult.body.event.trigger, "comment");
  assert.deepEqual(replayResult.body.event.reviewKinds, ["security"]);
  assert.equal(replayResult.body.admission.allowed, false);
  assert.equal(replayResult.body.admission.code, "untrusted_actor");
  assert.equal(hasOwn(replayResult.body, "budget"), false);
  assert.equal(hasOwn(replayResult.body, "queue"), false);
  assert.equal(hasOwn(replayResult.body, "jobs"), false);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function writeCommandPayload(tempDir, commandCase, index) {
  const payload = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "templates/self-dogfood-comment-command.payload.json"),
      "utf8"
    )
  );
  payload.comment.id = 6529100 + index;
  payload.comment.body = commandCase.body;
  const payloadPath = path.join(
    tempDir,
    `${String(index + 1).padStart(2, "0")}.json`
  );
  fs.writeFileSync(payloadPath, `${JSON.stringify(payload, null, 2)}\n`);
  return payloadPath;
}

function writeMultiLaneRepositoryConfig(tempDir, options = {}) {
  const maxJobsPerDelivery = options.maxJobsPerDelivery || 4;
  const filePath = path.join(tempDir, "6529bot.yml");
  fs.writeFileSync(
    filePath,
    `version: 1
enabled: true

reviewKinds:
  allowed: [general, followup, wcag, i18n, security]
  initial: []
  followup: []

commands:
  enabled: true

lanes:
  - provider: anthropic
    model: claude-opus-5-5
  - provider: openai
    model: gpt-5.5

limits:
  maxJobsPerDelivery: ${maxJobsPerDelivery}

admission:
  publicRepoMode: trusted
  privateRepoMode: open
  draftPrMode: skip
  trustedPermission: write
  trustedUsers: []
  trustedTeams: []
  trustedOrganizations: []
  denyUsers: []

budget:
  mode: enforce
  defaultEstimatedCostUsd: 0.25
  caps:
    repo:
      dailyUsd: 50
    requestor:
      dailyUsd: 25
    pr:
      dailyUsd: 25
    review_kind:
      dailyUsd: 25
`,
    "utf8"
  );
  return path.relative(repoRoot, filePath);
}

function createTempDir(prefix) {
  const tempRoot = path.join(repoRoot, "tmp");
  fs.mkdirSync(tempRoot, { recursive: true });
  return fs.mkdtempSync(path.join(tempRoot, prefix));
}

function slug(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function replay(payloadPath, options = {}) {
  return await withEnv(options.env || {}, async () =>
    replayWebhook.replayWebhook({
      payloadPath: path.relative(repoRoot, path.resolve(repoRoot, payloadPath)),
      eventName: options.eventName,
      deliveryId: options.deliveryId,
      webhookSecret: "self-dogfood-replay-secret",
      actorPermission: options.actorPermission || "write",
      repositoryConfigPath: options.repositoryConfigPath || repositoryConfigPath,
      assumeEmptyBudget: true,
      estimatedCostUsd: 0.25,
    })
  );
}

async function withEnv(patch, callback) {
  const previous = new Map();
  for (const [key, value] of Object.entries(patch)) {
    previous.set(
      key,
      Object.prototype.hasOwnProperty.call(process.env, key)
        ? process.env[key]
        : undefined
    );
    process.env[key] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
};
