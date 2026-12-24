// Loads and validates .github/docs-ai-policy.yml, the docs-ai-gate spending policy.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#policy-file
// Contract: planning/docs-pr-automation/contract.md#model-and-billing
//
// The validated policy is deeply frozen and uses integer microdollars, like the
// ledger. Unknown fields anywhere are rejected, so a model override or fallback
// cannot hide in the file.

import {createHash} from "node:crypto";
import yaml from "js-yaml";

export const PINNED_MODEL = "claude-opus-5-5";

// Active job kinds. `shepherd` and the drift kinds stay rejected until an owner
// revives the parked LLM agents.
export const JOB_KINDS = Object.freeze([
  "grade",
  "review",
  "challenge",
  "consistency",
  "sdk-method-check",
  "walkthrough",
  "product-check"
]);

const LIMITS = {
  pr_usd: ["pr_usd_micros", "usd"],
  day_usd: ["day_usd_micros", "usd"],
  month_usd: ["month_usd_micros", "usd"],
  outside_contributor_before_approval_usd: ["outside_before_approval_usd_micros", "zero"],
  concurrent_jobs: ["concurrent_jobs", "positive"],
  automatic_retries: ["automatic_retries", "retries"],
  quiet_period_minutes: ["quiet_period_minutes", "non-negative"],
  automatic_grades_per_pr: ["automatic_grades_per_pr", "positive"],
  approved_writer_review_rounds: ["approved_writer_review_rounds", "positive"],
  walkthroughs_per_request: ["walkthroughs_per_request", "positive"]
};
const JOB_TOKENS = ["input_tokens", "cache_read_tokens", "output_tokens", "turns", "minutes"];
const RESERVE_PRICES = ["input", "cache_read", "output"];
const METER_PRICES = ["input", "cache_write_5m", "cache_read", "output"];

export class PolicyError extends Error {
  constructor(problems) {
    super(`docs-ai-policy is invalid:\n- ${problems.join("\n- ")}`);
    this.name = "PolicyError";
    this.problems = problems;
  }
}

// Parse policy text (YAML core schema, no custom tags, no duplicate keys) and validate it.
export function loadPolicy(text) {
  if (typeof text !== "string") throw new PolicyError(["policy text must be a string"]);
  let obj;
  try {
    obj = yaml.load(text, {schema: yaml.CORE_SCHEMA});
  } catch (err) {
    throw new PolicyError([`not valid YAML: ${err.reason ?? err.message}`]);
  }
  return validatePolicy(obj);
}

// Validate a parsed policy. Returns a deeply frozen, normalised policy or throws
// a PolicyError listing every problem.
export function validatePolicy(obj) {
  if (!isMapping(obj)) throw new PolicyError(["policy must be a mapping"]);
  const problems = [];
  const v = new Validator(problems);

  v.unknown(obj, ["version", "model", "pricing", "limits", "jobs", "gate"], "");
  if (v.required(obj, "version", "version") && obj.version !== 1)
    problems.push("version: must be 1");
  if (v.required(obj, "model", "model") && obj.model !== PINNED_MODEL) {
    problems.push(`model: must be exactly ${PINNED_MODEL}, with no alias, list or fallback`);
  }

  const pricing = validatePricing(obj.pricing, v);
  const limits = validateLimits(obj.limits, v);
  const jobs = validateJobs(obj.jobs, v, pricing, limits);
  const gate = validateGate(obj.gate, v);

  if (problems.length) throw new PolicyError(problems);
  const policy = {version: 1, model: PINNED_MODEL, pricing, limits, jobs, gate};
  policy.revision = `sha256:${createHash("sha256").update(canonicalJson(policy)).digest("hex")}`;
  return deepFreeze(policy);
}

// Check a requested or returned model ID against the policy. Anything other than
// the exact pinned ID, including a missing one, means no call.
export function checkModel(policy, modelId) {
  if (policy?.model !== PINNED_MODEL) {
    return refuse(`policy does not pin ${PINNED_MODEL}`);
  }
  if (modelId !== PINNED_MODEL) {
    const got = typeof modelId === "string" && modelId ? JSON.stringify(modelId) : "no model";
    return refuse(`expected ${PINNED_MODEL}, got ${got}`);
  }
  return {ok: true};
}

// Check the Claude Code CLI arguments for a job: exactly one `--model` with the
// pinned ID and no `--fallback-model`. Accepts an array or a space-separated string.
export function checkClaudeArgs(policy, args) {
  const tokens = typeof args === "string" ? args.split(/\s+/).filter(Boolean) : args;
  if (!Array.isArray(tokens) || !tokens.every((t) => typeof t === "string")) {
    return refuse("claude_args must be a string or a list of strings");
  }
  const models = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--fallback-model" || t.startsWith("--fallback-model=")) {
      return refuse("claude_args must not configure a fallback model");
    }
    if (t === "--model") {
      if (i + 1 >= tokens.length) return refuse("claude_args --model needs a value");
      models.push(tokens[++i]);
    } else if (t.startsWith("--model=")) {
      models.push(t.slice("--model=".length));
    }
  }
  if (models.length !== 1)
    return refuse(`claude_args must pass --model ${PINNED_MODEL} exactly once`);
  return checkModel(policy, models[0]);
}

// Worst-case cost of a job's token caps at reserve prices, in microdollars, rounded up.
export function worstCaseMicros(pricing, job) {
  const p = pricing.reserve_micros_per_mtok;
  const total =
    BigInt(job.input_tokens) * BigInt(p.input) +
    BigInt(job.cache_read_tokens) * BigInt(p.cache_read) +
    BigInt(job.output_tokens) * BigInt(p.output);
  return Number((total + 999_999n) / 1_000_000n);
}

function validatePricing(raw, v) {
  if (!v.mapping(raw, "pricing")) return null;
  v.unknown(
    raw,
    ["mode", "cache_writes", "reserve_usd_per_million", "meter_usd_per_million"],
    "pricing"
  );
  if (v.required(raw, "mode", "pricing.mode") && raw.mode !== "standard") {
    v.problems.push("pricing.mode: must be standard; other modes are unpriced");
  }
  if (v.required(raw, "cache_writes", "pricing.cache_writes") && raw.cache_writes !== "5m") {
    v.problems.push("pricing.cache_writes: must be 5m; other cache writes are unpriced");
  }
  const reserve = v.prices(
    raw.reserve_usd_per_million,
    RESERVE_PRICES,
    "pricing.reserve_usd_per_million"
  );
  const meter = v.prices(raw.meter_usd_per_million, METER_PRICES, "pricing.meter_usd_per_million");
  if (!reserve || !meter) return null;

  const covers = (field, ...metered) => {
    if (reserve[field] < Math.max(...metered)) {
      v.problems.push(
        `pricing.reserve_usd_per_million.${field}: must be at least the metered price`
      );
    }
  };
  covers("input", meter.input, meter.cache_write_5m);
  covers("cache_read", meter.cache_read);
  covers("output", meter.output);

  return {
    mode: raw.mode,
    cache_writes: raw.cache_writes,
    reserve_micros_per_mtok: reserve,
    meter_micros_per_mtok: meter
  };
}

function validateLimits(raw, v) {
  if (!v.mapping(raw, "limits")) return null;
  v.unknown(raw, Object.keys(LIMITS), "limits");
  const out = {};
  for (const [key, [name, rule]] of Object.entries(LIMITS)) {
    out[name] = v.value(raw, key, `limits.${key}`, rule);
  }
  if (!allDefined(out)) return null;
  if (out.pr_usd_micros > out.day_usd_micros)
    v.problems.push("limits.pr_usd: must not exceed limits.day_usd");
  if (out.day_usd_micros > out.month_usd_micros)
    v.problems.push("limits.day_usd: must not exceed limits.month_usd");
  return out;
}

function validateJobs(raw, v, pricing, limits) {
  if (!v.mapping(raw, "jobs")) return null;
  for (const kind of Object.keys(raw)) {
    if (!JOB_KINDS.includes(kind)) v.problems.push(`jobs.${kind}: unknown job`);
  }
  const jobs = {};
  for (const kind of JOB_KINDS) {
    const path = `jobs.${kind}`;
    const job = raw[kind];
    if (!v.mapping(job, path)) continue;
    v.unknown(job, ["usd", ...JOB_TOKENS], path);
    const out = {max_usd_micros: v.value(job, "usd", `${path}.usd`, "usd")};
    for (const key of JOB_TOKENS) out[key] = v.value(job, key, `${path}.${key}`, "positive");
    if (!allDefined(out)) continue;

    if (pricing) {
      const worst = worstCaseMicros(pricing, out);
      if (out.max_usd_micros !== worst) {
        v.problems.push(
          `${path}.usd: must equal the token worst case $${(worst / 1e6).toFixed(6)}`
        );
      }
    }
    if (limits && out.max_usd_micros > limits.pr_usd_micros) {
      v.problems.push(`${path}.usd: must not exceed limits.pr_usd`);
    }
    jobs[kind] = out;
  }
  return jobs;
}

// The docs-gate rollout (spec 11, row C7): `report` keeps the gate's check
// neutral, `enforce` maps a hold to failure. `qualified` lists the levels that
// may pass with no person. Both are part of the revision, so a decision made
// under an older mode or flag is never published. Optional: the default is
// report mode with no level qualified.
export const GATE_MODES = Object.freeze(["report", "enforce"]);
const DEFAULT_GATE = {mode: "report", qualified: {lv1: false, lv2: false}};

function validateGate(raw, v) {
  if (raw === undefined) return structuredClone(DEFAULT_GATE);
  if (!v.mapping(raw, "gate")) return null;
  v.unknown(raw, ["mode", "qualified"], "gate");
  if (v.required(raw, "mode", "gate.mode") && !GATE_MODES.includes(raw.mode)) {
    v.problems.push("gate.mode: must be report or enforce");
  }
  if (!v.mapping(raw.qualified, "gate.qualified")) return null;
  v.unknown(raw.qualified, ["lv1", "lv2"], "gate.qualified");
  for (const level of ["lv1", "lv2"]) {
    if (v.required(raw.qualified, level, `gate.qualified.${level}`) && typeof raw.qualified[level] !== "boolean") {
      v.problems.push(`gate.qualified.${level}: must be true or false`);
    }
  }
  return {mode: raw.mode, qualified: {lv1: raw.qualified.lv1, lv2: raw.qualified.lv2}};
}

class Validator {
  constructor(problems) {
    this.problems = problems;
  }

  mapping(value, path) {
    if (value === undefined) {
      this.problems.push(`${path}: required`);
      return false;
    }
    if (!isMapping(value)) {
      this.problems.push(`${path}: must be a mapping`);
      return false;
    }
    return true;
  }

  required(obj, key, path) {
    if (Object.hasOwn(obj, key)) return true;
    this.problems.push(`${path}: required`);
    return false;
  }

  unknown(obj, allowed, path) {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key))
        this.problems.push(`${path ? `${path}.` : ""}${key}: unknown field`);
    }
  }

  // Returns the normalised value, or undefined after recording a problem.
  value(obj, key, path, rule) {
    if (!this.required(obj, key, path)) return undefined;
    const x = obj[key];
    const fail = (msg) => {
      this.problems.push(`${path}: ${msg}`);
      return undefined;
    };
    switch (rule) {
      case "usd":
      case "zero": {
        if (!Number.isFinite(x) || x < 0) {
          return fail(rule === "zero" ? "must be 0" : "must be a positive dollar amount");
        }
        const micros = Math.round(x * 1e6);
        if (Math.abs(x * 1e6 - micros) > 1e-3) return fail("at most 6 decimal places");
        if (rule === "zero" && micros !== 0) return fail("must be 0");
        if (rule === "usd" && micros <= 0) return fail("must be a positive dollar amount");
        return micros;
      }
      case "positive":
        return Number.isInteger(x) && x > 0 ? x : fail("must be a positive integer");
      case "non-negative":
        return Number.isInteger(x) && x >= 0 ? x : fail("must be a non-negative integer");
      case "retries":
        return x === 0 || x === 1 ? x : fail("must be 0 or 1");
      default:
        throw new Error(`unknown rule ${rule}`);
    }
  }

  prices(raw, fields, path) {
    if (!this.mapping(raw, path)) return null;
    this.unknown(raw, fields, path);
    const out = {};
    for (const f of fields) out[f] = this.value(raw, f, `${path}.${f}`, "usd");
    return allDefined(out) ? out : null;
  }
}

function allDefined(obj) {
  return Object.values(obj).every((x) => x !== undefined);
}

function refuse(message) {
  return {ok: false, reason: "model", message};
}

function isMapping(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isMapping(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze(value) {
  if (isMapping(value) || Array.isArray(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
