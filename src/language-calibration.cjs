"use strict";

// Checks a model against the calibration set of an approved 6529 Writer release, one voice at a
// time, and records the result in config/language-judge.json.
//
// For each voice it builds `6529-writer judge calibration --voice V` from the pinned release,
// sends it to the model through the same provider call and system prompt the language review
// uses, keeps the `{"id": ..., "grade": N}` lines of the answer, and scores them with
// `6529-writer judge score`. Exit status 0 from `judge score` records the model as calibrated in
// that voice, 1 as not calibrated. A malformed grades file (status 2) records nothing.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { safeErrorLine } = require("./diagnostics.cjs");
const reviewBot = require("./review-bot.cjs");
const { PROVIDERS } = require("./model-catalog.cjs");
const { LANGUAGE_REVIEW_LANE } = require("./review-job.cjs");
const {
  DEFAULT_LANGUAGE_JUDGE_RECORD_PATH,
  LANGUAGE_VOICES,
  findWriterRelease,
  normalizeLanguageJudgeRecord,
} = require("./language-judge.cjs");
const languageReview = require("./language-review.cjs");

const MAX_NOTES_CHARS = 800;

const USAGE = `Usage: node bin/language-calibration.cjs --writer TAG --provider PROVIDER --model MODEL --voice VOICE[,VOICE...]

Checks a model against the calibration set of an approved 6529 Writer release and prints one
calibration entry per voice.

Options:
  --writer TAG          approved release in config/language-judge.json, such as v0.9.0
  --provider PROVIDER   ${PROVIDERS.join(", ")} (default: the language lane, ${LANGUAGE_REVIEW_LANE.provider})
  --model MODEL         model ID (default: the language lane, ${LANGUAGE_REVIEW_LANE.model})
  --voice VOICES        comma-separated voices, or "all": ${LANGUAGE_VOICES.join(", ")}
  --write               record the entries in config/language-judge.json
  --answers-dir DIR     also save each prompt, raw answer, grades file and score output in DIR
  --print-prompt        print the calibration prompts and call no model

The model call uses the same settings as the language review job: REVIEW_LANGUAGE_MAX_OUTPUT_TOKENS,
REVIEW_LANGUAGE_PROVIDER_TIMEOUT_MS, REVIEW_TEMPERATURE, REVIEW_REASONING_EFFORT, REVIEW_VERBOSITY,
REVIEW_OPENAI_REASONING and REVIEW_OPENAI_VERBOSITY. The provider key comes from ANTHROPIC_API_KEY,
OPENAI_API_KEY or OPENROUTER_API_KEY.`;

async function main() {
  try {
    const result = await runLanguageCalibration({ args: parseArgs(process.argv.slice(2)) });
    if (result.help) {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(safeErrorLine(error));
    process.exit(2);
  }
}

async function runLanguageCalibration(options = {}) {
  const args = options.args || {};
  if (args.help) {
    return { help: true };
  }
  const env = options.env || process.env;
  const recordPath = options.recordPath || DEFAULT_LANGUAGE_JUDGE_RECORD_PATH;
  const rawRecord = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  const record = normalizeLanguageJudgeRecord(rawRecord);
  const tag = requiredArg(args.writer, "--writer");
  const release = findWriterRelease(record, tag);
  if (!release) {
    throw new Error(
      `6529 Writer ${tag} is not an approved release in ${path.basename(recordPath)}. Approve it, pinned to its commit, first.`
    );
  }
  const settings = calibrationSettings(args, env);
  const voices = parseVoices(requiredArg(args.voice || args.voices, "--voice"));
  const deps = {
    prepareWriter: languageReview.prepareWriterCheckout,
    runWriter: languageReview.runWriter,
    callModel: reviewBot.callProvider,
    log: (message) => console.error(`[language-calibration] ${message}`),
    write: (text) => process.stdout.write(text),
    today: () => new Date().toISOString().slice(0, 10),
    ...options,
  };
  const answersDir = args.answersDir ? path.resolve(String(args.answersDir)) : "";
  if (answersDir) {
    fs.mkdirSync(answersDir, { recursive: true });
  }

  const writer = deps.prepareWriter(settings, record, release);
  const entries = [];
  const failures = [];
  for (const voice of voices) {
    const prompt = deps.runWriter(settings, writer, ["judge", "calibration", "--voice", voice], { cwd: writer.dir });
    if (args.printPrompt) {
      deps.write(`${languageReview.LANGUAGE_SYSTEM_PROMPT}\n\n${prompt}\n`);
      continue;
    }
    deps.log(`calibrating ${settings.provider}/${settings.model} in the ${voice} voice at ${release.tag}`);
    const result = reviewBot.requireProviderReviewText(
      await deps.callModel(settings, { system: languageReview.LANGUAGE_SYSTEM_PROMPT, user: prompt }),
      settings
    );
    const grades = extractCalibrationGrades(result.text);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "6529-language-calibration-"));
    try {
      const gradesPath = path.join(workDir, `grades-${voice}.jsonl`);
      fs.writeFileSync(gradesPath, grades.map((item) => JSON.stringify(item)).join("\n") + "\n", "utf8");
      // The evidence is saved before scoring, so a scorer failure does not cost another model call.
      const stem = `${release.tag}-${safeFileStem(settings.provider)}-${safeFileStem(settings.model)}-${voice}`;
      if (answersDir) {
        fs.writeFileSync(path.join(answersDir, `${stem}.prompt.md`), prompt, "utf8");
        fs.writeFileSync(path.join(answersDir, `${stem}.answer.txt`), result.text, "utf8");
        fs.copyFileSync(gradesPath, path.join(answersDir, `${stem}.grades.jsonl`));
      }
      if (!grades.length) {
        // An answer with no grade lines says nothing about calibration; record nothing.
        failures.push({ voice, error: "the answer has no {\"id\": ..., \"grade\": N} lines" });
        continue;
      }
      const scored = deps.runWriter(settings, writer, ["judge", "score", gradesPath, "--voice", voice], {
        cwd: writer.dir,
        withStatus: true,
        allowStatus: [1, 2],
      });
      if (answersDir) {
        fs.writeFileSync(path.join(answersDir, `${stem}.score.txt`), `${scored.stdout}${scored.stderr}`, "utf8");
      }
      const entry = calibrationEntryFromScore({
        settings,
        voice,
        status: scored.status,
        stdout: scored.stdout,
        stderr: scored.stderr,
        checkedOn: deps.today(),
      });
      if (entry.error) {
        failures.push({ voice, error: entry.error });
      } else {
        entries.push(entry);
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  if (args.write && entries.length) {
    writeCalibrationEntries(recordPath, rawRecord, release.tag, entries);
  }
  return {
    ok: failures.length === 0,
    entries,
    failures,
    summary: {
      writer: release.tag,
      writerCommit: release.commit,
      provider: settings.provider,
      model: settings.model,
      written: Boolean(args.write && entries.length),
      entries,
      failures,
    },
  };
}

function calibrationSettings(args, env) {
  // The default is the language lane, the model the review job grades with.
  const provider = String(args.provider || LANGUAGE_REVIEW_LANE.provider).toLowerCase();
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`--provider must be one of: ${PROVIDERS.join(", ")}.`);
  }
  const model = String(args.model || (args.provider ? "" : LANGUAGE_REVIEW_LANE.model)).trim();
  if (!model) {
    throw new Error("--model is required.");
  }
  // The same fields, defaults and limits as the language review job's provider call.
  const review = languageReview.DEFAULTS;
  const limits = languageReview.HARD_LIMITS;
  return {
    provider,
    model,
    maxOutputTokens: boundedPositiveInt(env.REVIEW_LANGUAGE_MAX_OUTPUT_TOKENS, review.maxOutputTokens, limits.maxOutputTokens, "REVIEW_LANGUAGE_MAX_OUTPUT_TOKENS"),
    providerTimeoutMs: boundedPositiveInt(env.REVIEW_LANGUAGE_PROVIDER_TIMEOUT_MS, review.providerTimeoutMs, limits.providerTimeoutMs, "REVIEW_LANGUAGE_PROVIDER_TIMEOUT_MS"),
    temperature: numberInRange(env.REVIEW_TEMPERATURE, 0, 0, 2, "REVIEW_TEMPERATURE"),
    reasoningEffort: env.REVIEW_REASONING_EFFORT || "low",
    verbosity: env.REVIEW_VERBOSITY || "low",
    openaiReasoningMode: env.REVIEW_OPENAI_REASONING || "auto",
    openaiVerbosityMode: env.REVIEW_OPENAI_VERBOSITY || "auto",
    openrouterSiteUrl: env.OPENROUTER_SITE_URL || "https://6529.io",
    openrouterAppName: env.OPENROUTER_APP_NAME || "6529bot review",
    pythonBin: env.REVIEW_LANGUAGE_PYTHON || "python3",
    writerCacheDir: path.resolve(env.REVIEW_LANGUAGE_WRITER_CACHE_DIR || path.join(os.tmpdir(), "6529reviewbot-writer")),
    writerTimeoutMs: review.writerTimeoutMs,
  };
}

// Keeps the answer's `{"id": ..., "grade": N}` lines. `judge score` rejects any other line, so
// fences, prose and extra fields are dropped here; a JSON array of such objects is accepted too.
function extractCalibrationGrades(text) {
  const grades = [];
  const seen = new Set();
  const add = (value) => {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.id === "string" &&
      Number.isInteger(value.grade) &&
      !seen.has(value.id)
    ) {
      seen.add(value.id);
      grades.push({ id: value.id, grade: value.grade });
    }
  };
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim().replace(/,$/, "");
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      continue;
    }
    let value;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (Array.isArray(value)) {
      value.forEach(add);
    } else {
      add(value);
    }
  }
  return grades;
}

function calibrationEntryFromScore({ settings, voice, status, stdout, stderr, checkedOn }) {
  if (status === 2) {
    return { error: `judge score could not read the grades: ${firstLine(stderr) || firstLine(stdout) || "status 2"}` };
  }
  if (status !== 0 && status !== 1) {
    return { error: `judge score exited with status ${status}` };
  }
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const scoreLine = lines.find((line) => line.startsWith(`${voice} `) && /\bpassages:/.test(line));
  if (!scoreLine) {
    return { error: `judge score printed no line for the ${voice} voice` };
  }
  const notes = lines
    .filter((line) => line !== scoreLine && !/^calibrated$/.test(line) && !/^not calibrated:/.test(line))
    .join(" | ")
    .slice(0, MAX_NOTES_CHARS);
  return {
    provider: settings.provider,
    model: settings.model,
    voice,
    result: status === 0 ? "calibrated" : "not-calibrated",
    checkedOn,
    score: scoreLine.replace(/\s+/g, " "),
    ...(notes ? { notes } : {}),
  };
}

function writeCalibrationEntries(recordPath, rawRecord, tag, entries) {
  const next = JSON.parse(JSON.stringify(rawRecord));
  const release = next.releases.find((item) => item.tag === tag);
  release.calibration = Array.isArray(release.calibration) ? release.calibration : [];
  for (const entry of entries) {
    const key = (item) => `${String(item.provider).toLowerCase()}\0${String(item.model).toLowerCase()}\0${item.voice}`;
    const index = release.calibration.findIndex((item) => key(item) === key(entry));
    if (index === -1) {
      release.calibration.push(entry);
    } else {
      release.calibration[index] = entry;
    }
  }
  normalizeLanguageJudgeRecord(next);
  fs.writeFileSync(recordPath, recordJson(next), "utf8");
}

// The record stays ASCII, as the repository's files do: a note quoted from `judge score` may hold
// a character such as an em dash, which is written as a JSON \u escape and reads back unchanged.
function recordJson(value) {
  return `${JSON.stringify(value, null, 2).replace(
    /[\u007f-￿]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  )}\n`;
}

function parseVoices(value) {
  const text = String(value || "").trim().toLowerCase();
  if (text === "all") {
    return [...LANGUAGE_VOICES];
  }
  const voices = [...new Set(text.split(",").map((item) => item.trim()).filter(Boolean))];
  const unknown = voices.filter((voice) => !LANGUAGE_VOICES.includes(voice));
  if (!voices.length || unknown.length) {
    throw new Error(`--voice must name voices from: ${LANGUAGE_VOICES.join(", ")}, or "all".`);
  }
  return voices;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      continue;
    }
    const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
    const key = rawKey.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (inlineValue !== undefined) {
      result[key] = inlineValue;
    } else if (argv[index + 1] && !argv[index + 1].startsWith("--")) {
      result[key] = argv[index + 1];
      index += 1;
    } else {
      result[key] = true;
    }
  }
  return result;
}

function requiredArg(value, name) {
  if (value === undefined || value === true || !String(value).trim()) {
    throw new Error(`${name} is required. Run with --help for usage.`);
  }
  return String(value).trim();
}

function boundedPositiveInt(value, fallback, max, name) {
  const raw = value === undefined || value === "" ? String(fallback) : String(value);
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > max) {
    throw new Error(`${name} must be a positive integer up to ${max}. Got '${raw}'.`);
  }
  return Number(raw);
}

function numberInRange(value, fallback, min, max, name) {
  const raw = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isFinite(raw) || raw < min || raw > max) {
    throw new Error(`${name} must be a number from ${min} to ${max}.`);
  }
  return raw;
}

function safeFileStem(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]+/g, "-");
}

function firstLine(value) {
  return String(value || "").trim().split(/\r?\n/)[0].slice(0, 300);
}

module.exports = {
  USAGE,
  calibrationEntryFromScore,
  extractCalibrationGrades,
  main,
  parseVoices,
  recordJson,
  runLanguageCalibration,
  writeCalibrationEntries,
};
