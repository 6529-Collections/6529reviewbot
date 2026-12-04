"use strict";

// Shared pieces of the `language` review kind: the voices 6529 Writer defines, its path-pattern
// rules, the repository's `language` config, and the bot's record of approved 6529 Writer
// releases and model calibration results. This module reads no network and runs no process, so
// repository-config.cjs can use it inside the central App.

const fs = require("fs");
const path = require("path");

const LANGUAGE_REVIEW_KIND = "language";
const LANGUAGE_VOICES = Object.freeze([
  "developer",
  "solidity",
  "technical",
  "interface",
  "editorial",
  "curatorial",
]);
const LANGUAGE_UNCALIBRATED_MODES = Object.freeze(["warn", "skip"]);
const LANGUAGE_DEFAULT_INCLUDE = Object.freeze(["**/*.md"]);
const LANGUAGE_PASS_MARK = 8;
const LANGUAGE_CONFIG_KEYS = new Set(["writer", "voice", "voices", "include", "exclude", "uncalibrated"]);
const MAX_LANGUAGE_PATTERNS = 100;
const MAX_LANGUAGE_PATTERN_CHARS = 200;
const WRITER_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const CALIBRATION_RESULTS = Object.freeze(["calibrated", "not-calibrated"]);
const DEFAULT_LANGUAGE_JUDGE_RECORD_PATH = path.resolve(__dirname, "..", "config", "language-judge.json");
const LANGUAGE_JUDGE_RECORD_VERSION = 1;

function normalizeLanguageConfig(raw, name = "language") {
  if (raw === undefined || raw === null) {
    return null;
  }
  assertPlainObject(raw, name);
  for (const key of Object.keys(raw)) {
    if (!LANGUAGE_CONFIG_KEYS.has(key)) {
      throw new Error(`${name} has unsupported key '${key}'.`);
    }
  }
  const writer = writerTag(raw.writer, `${name}.writer`);
  const voice = voiceValue(raw.voice, `${name}.voice`);
  return {
    writer,
    voice,
    voices: voiceMap(raw.voices, `${name}.voices`),
    include:
      raw.include === undefined
        ? [...LANGUAGE_DEFAULT_INCLUDE]
        : patternList(raw.include, `${name}.include`, { allowEmpty: false }),
    exclude: raw.exclude === undefined ? [] : patternList(raw.exclude, `${name}.exclude`, { allowEmpty: true }),
    uncalibrated:
      raw.uncalibrated === undefined
        ? "warn"
        : enumValue(raw.uncalibrated, LANGUAGE_UNCALIBRATED_MODES, `${name}.uncalibrated`),
  };
}

function writerTag(value, name) {
  if (typeof value !== "string" || !WRITER_TAG_PATTERN.test(value)) {
    throw new Error(`${name} must be a 6529 Writer release tag such as 'v0.9.0'.`);
  }
  return value;
}

function voiceValue(value, name) {
  return enumValue(value, LANGUAGE_VOICES, name);
}

function voiceMap(raw, name) {
  if (raw === undefined || raw === null) {
    return [];
  }
  assertPlainObject(raw, name);
  const entries = Object.entries(raw);
  if (entries.length > MAX_LANGUAGE_PATTERNS) {
    throw new Error(`${name} may map at most ${MAX_LANGUAGE_PATTERNS} path patterns.`);
  }
  return entries.map(([pattern, voice]) => ({
    pattern: pathPattern(pattern, `${name} pattern`),
    voice: voiceValue(voice, `${name}['${pattern}']`),
  }));
}

function patternList(raw, name, options = {}) {
  if (!Array.isArray(raw)) {
    throw new Error(`${name} must be an array of path patterns.`);
  }
  if (!raw.length && !options.allowEmpty) {
    throw new Error(`${name} must list at least one path pattern.`);
  }
  if (raw.length > MAX_LANGUAGE_PATTERNS) {
    throw new Error(`${name} may list at most ${MAX_LANGUAGE_PATTERNS} path patterns.`);
  }
  return [...new Set(raw.map((item) => pathPattern(item, name)))];
}

function pathPattern(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  const pattern = value.trim();
  if (pattern.length > MAX_LANGUAGE_PATTERN_CHARS) {
    throw new Error(`${name} '${pattern.slice(0, 40)}...' is longer than ${MAX_LANGUAGE_PATTERN_CHARS} characters.`);
  }
  if (
    pattern.startsWith("/") ||
    pattern.includes("\\") ||
    /[\u0000-\u001f]/.test(pattern) ||
    pattern.split("/").some((part) => part === "..")
  ) {
    throw new Error(`${name} '${pattern}' must be a repository-relative path pattern using '/'.`);
  }
  return pattern;
}

// The path-pattern rules of 6529 Writer's config (src/writer6529/config.py `match`): `**` crosses
// folders, `*` and `?` do not, and a pattern that ends in `/` names a folder at any depth.
function matchPathPattern(file, pattern) {
  const rel = String(file || "");
  if (pattern.endsWith("/")) {
    return `/${rel}`.includes(`/${pattern}`) || rel.startsWith(pattern);
  }
  return globMatch(globTokens(pattern), rel);
}

const globCache = new Map();

// 6529 Writer compiles a pattern to a regular expression: `**/` to `(?:.*/)?`, `**` to `.*`,
// `*` to `[^/]*` and `?` to `[^/]`, matched against the whole path. A backtracking regexp with
// several wildcards can take exponential time on a long path, so this matcher walks the same
// tokens with a table instead: work grows with pattern length times path length.
function globTokens(pattern) {
  if (globCache.has(pattern)) {
    return globCache.get(pattern);
  }
  const tokens = [];
  let index = 0;
  while (index < pattern.length) {
    if (pattern.startsWith("**/", index)) {
      tokens.push({ type: "dirs" });
      index += 3;
    } else if (pattern.startsWith("**", index)) {
      tokens.push({ type: "any" });
      index += 2;
    } else if (pattern[index] === "*") {
      tokens.push({ type: "star" });
      index += 1;
    } else if (pattern[index] === "?") {
      tokens.push({ type: "one" });
      index += 1;
    } else {
      tokens.push({ type: "literal", char: pattern[index] });
      index += 1;
    }
  }
  if (globCache.size > 512) {
    globCache.clear();
  }
  globCache.set(pattern, tokens);
  return tokens;
}

// reached[j] is 1 when the tokens so far match text[0..j). Python's `.` does not match a newline
// and `[^/]` does, and this matcher keeps both rules.
function globMatch(tokens, text) {
  const length = text.length;
  let reached = new Uint8Array(length + 1);
  reached[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(length + 1);
    if (token.type === "literal" || token.type === "one") {
      for (let j = 0; j < length; j += 1) {
        if (reached[j] && (token.type === "one" ? text[j] !== "/" : text[j] === token.char)) {
          next[j + 1] = 1;
        }
      }
    } else if (token.type === "star" || token.type === "any") {
      const stop = token.type === "star" ? "/" : "\n";
      next[0] = reached[0];
      for (let j = 1; j <= length; j += 1) {
        next[j] = reached[j] || (next[j - 1] && text[j - 1] !== stop) ? 1 : 0;
      }
    } else {
      // `(?:.*/)?`: nothing, or any run without a newline that ends in `/`.
      let open = 0;
      next[0] = reached[0];
      for (let j = 1; j <= length; j += 1) {
        open = reached[j - 1] || (open && text[j - 2] !== "\n") ? 1 : 0;
        next[j] = reached[j] || (open && text[j - 1] === "/") ? 1 : 0;
      }
    }
    reached = next;
  }
  return reached[length] === 1;
}

function languageVoiceFor(file, config) {
  for (const entry of config.voices || []) {
    if (matchPathPattern(file, entry.pattern)) {
      return entry.voice;
    }
  }
  return config.voice;
}

function languageSelection(file, config) {
  if (!(config.include || LANGUAGE_DEFAULT_INCLUDE).some((pattern) => matchPathPattern(file, pattern))) {
    return { selected: false, reason: "no language.include pattern matches" };
  }
  const excludedBy = (config.exclude || []).find((pattern) => matchPathPattern(file, pattern));
  if (excludedBy) {
    return { selected: false, reason: `excluded by '${excludedBy}'` };
  }
  return { selected: true, voice: languageVoiceFor(file, config) };
}

function loadLanguageJudgeRecord(filePath = DEFAULT_LANGUAGE_JUDGE_RECORD_PATH) {
  return normalizeLanguageJudgeRecord(JSON.parse(fs.readFileSync(filePath, "utf8")));
}

function normalizeLanguageJudgeRecord(raw) {
  assertPlainObject(raw, "language judge record");
  assertKnownKeys(raw, ["version", "comment", "writerRepository", "releases"], "language judge record");
  if (raw.version !== LANGUAGE_JUDGE_RECORD_VERSION) {
    throw new Error(`language judge record version must be ${LANGUAGE_JUDGE_RECORD_VERSION}.`);
  }
  const writerRepository = stringField(raw.writerRepository, "writerRepository");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(writerRepository)) {
    throw new Error("writerRepository must be in owner/name form.");
  }
  if (!Array.isArray(raw.releases)) {
    throw new Error("releases must be an array.");
  }
  const seenTags = new Set();
  const releases = raw.releases.map((release, index) => {
    const name = `releases[${index}]`;
    assertPlainObject(release, name);
    assertKnownKeys(release, ["tag", "commit", "approvedOn", "notes", "calibration"], name);
    const tag = writerTag(release.tag, `${name}.tag`);
    if (seenTags.has(tag)) {
      throw new Error(`${name}.tag '${tag}' is listed twice.`);
    }
    seenTags.add(tag);
    const commit = stringField(release.commit, `${name}.commit`);
    if (!COMMIT_SHA_PATTERN.test(commit)) {
      throw new Error(`${name}.commit must be a 40-character lowercase commit SHA.`);
    }
    return {
      tag,
      commit,
      approvedOn: dateField(release.approvedOn, `${name}.approvedOn`),
      notes: optionalString(release.notes, `${name}.notes`),
      calibration: calibrationEntries(release.calibration, `${name}.calibration`),
    };
  });
  return {
    version: raw.version,
    writerRepository,
    releases,
  };
}

function calibrationEntries(raw, name) {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error(`${name} must be an array.`);
  }
  const seen = new Set();
  return raw.map((entry, index) => {
    const entryName = `${name}[${index}]`;
    assertPlainObject(entry, entryName);
    assertKnownKeys(entry, ["provider", "model", "voice", "result", "checkedOn", "score", "notes"], entryName);
    const provider = stringField(entry.provider, `${entryName}.provider`);
    const model = stringField(entry.model, `${entryName}.model`);
    const voice = voiceValue(entry.voice, `${entryName}.voice`);
    const key = calibrationKey(provider, model, voice);
    if (seen.has(key)) {
      throw new Error(`${entryName} repeats ${provider}/${model} in the ${voice} voice; keep one result per model and voice.`);
    }
    seen.add(key);
    return {
      provider,
      model,
      voice,
      result: enumValue(entry.result, CALIBRATION_RESULTS, `${entryName}.result`),
      checkedOn: dateField(entry.checkedOn, `${entryName}.checkedOn`),
      score: stringField(entry.score, `${entryName}.score`),
      notes: optionalString(entry.notes, `${entryName}.notes`),
    };
  });
}

function findWriterRelease(record, tag) {
  return (record?.releases || []).find((release) => release.tag === tag) || null;
}

// The calibration result the bot holds for one model in one voice at one release:
// `calibrated`, `not-calibrated` (scored, missed the bar) or `unchecked` (no result recorded).
function calibrationFor(release, provider, model, voice) {
  const key = calibrationKey(provider, model, voice);
  const entry = (release?.calibration || []).find(
    (item) => calibrationKey(item.provider, item.model, item.voice) === key
  );
  if (!entry) {
    return { status: "unchecked", voice, provider, model };
  }
  return { status: entry.result, voice, provider, model, checkedOn: entry.checkedOn, score: entry.score, notes: entry.notes };
}

function calibrationKey(provider, model, voice) {
  return `${String(provider).toLowerCase()}\0${String(model).toLowerCase()}\0${voice}`;
}

function assertPlainObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object.`);
  }
}

function assertKnownKeys(value, allowed, name) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${name} has unsupported key '${key}'.`);
    }
  }
}

function enumValue(value, allowed, name) {
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
  }
  return value;
}

function stringField(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value, name) {
  return value === undefined ? "" : stringField(value, name);
}

function dateField(value, name) {
  const text = stringField(value, name);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw new Error(`${name} must be a date in YYYY-MM-DD form.`);
  }
  return text;
}

module.exports = {
  DEFAULT_LANGUAGE_JUDGE_RECORD_PATH,
  LANGUAGE_DEFAULT_INCLUDE,
  LANGUAGE_PASS_MARK,
  LANGUAGE_REVIEW_KIND,
  LANGUAGE_UNCALIBRATED_MODES,
  LANGUAGE_VOICES,
  calibrationFor,
  findWriterRelease,
  languageSelection,
  languageVoiceFor,
  loadLanguageJudgeRecord,
  matchPathPattern,
  normalizeLanguageConfig,
  normalizeLanguageJudgeRecord,
};
