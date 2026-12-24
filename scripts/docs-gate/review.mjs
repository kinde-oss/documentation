// The Claude reviewer's trusted side (planning/docs-pr-automation/specs/06-reviewer.md,
// contract "Checks and outputs"). No model runs here and nothing here holds a
// model key. docs-review.yml calls it in its jobs without a model:
//
//   prepare  Reads the PR through the API (never a checkout of PR code), checks
//            it is open, ready and still on the requested head, and writes the
//            review input: the trusted record, the diff, the changed pages'
//            text at the head, STYLE.md and the review scope.
//   build    Turns the model jobs' files into one `Evidence` for docs-review.
//            Output counts only from an attempt the guard settled as succeeded
//            with every call on claude-opus-5-5. Anything else is discarded.
//   publish  Posts the findings as suggestions, records the thread IDs, edits
//            the one summary comment and writes the Evidence to send to the
//            ledger. Posts nothing for a stale head.
//
// Pure helpers for later rows: reconcileThreads (G02: thread resolution and
// reopening change the result without a model run), reviewHold (the `review`
// hold for C6), verifySettlements (the ledger-side check that a docs-review
// result is backed by settled Opus attempts, for B4 and C7's publisher).
//
// Only Claude produces docs-review evidence. A CodeRabbit, Copilot or any
// other result is rejected, as is an Opus result the ledger cannot verify.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { PINNED_MODEL } from "../docs-ai-gate/policy.mjs";

export const CHECK = "docs-review";
export const MARKER = "<!-- docs-review -->";
export const PASSES = Object.freeze(["language", "logic", "challenge"]);
// Proposed bounds: findings and text go into PR comments.
export const MAX_FINDINGS = 50;
const MAX_TEXT = 1000;
const MAX_RULE = 200;
const MAX_SUGGESTION = 2000;
const MAX_SUMMARY = 2000;

export const VERSION = 1;
export const SHA = /^[0-9a-f]{40}$/;
export const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const REQUEST = /^(auto|comment:[1-9]\d*|label:[1-9]\d*)$/;
export const RUN_ID = /^[1-9]\d*$/;
const PROMPT_REVISION = /^sha256:[0-9a-f]{64}$/;
export const FINDING_ID = /^[A-Za-z0-9_-]{1,20}$/;
export const PAGE = /^src\/content\/docs\/.+\.(md|mdx|mdoc)$/;
const STATE = /<!-- docs-review-state (\{[^\n]*?\}) -->/;
// Other reports in the one summary comment, such as the consistency report.
// Each round's review summary keeps them.
const SECTION = /<!-- docs-review-section ([a-z-]+) -->[\s\S]*?<!-- \/docs-review-section \1 -->/g;
export const STATUSES = ["pending", "pass", "fail", "missing", "unsupported"];
const TRUSTED_FIELDS = ["v", "repo", "pr", "sha", "request", "round", "run_id", "level", "pages"];
const REVIEW_FIELDS = ["v", "passes", "summary", "findings"];
const FINDING_FIELDS = ["id", "pass", "path", "line", "problem", "rule", "suggestion"];
const CHALLENGE_FIELDS = ["v", "verdicts"];
const VERDICT_FIELDS = ["id", "verdict", "reason"];
const EVIDENCE_FIELDS = ["v", "repo", "pr", "sha", "check", "request", "unit", "run_id", "reservation_ids", "status", "reason", "completed_at", "review"];
const RECORD_FIELDS = ["provider", "round", "coverage", "thread_ids"];
// Which ledger run kind supplies which pass.
const RUN_PASSES = { review: ["language", "logic"], challenge: ["challenge"] };

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isText = (s, max = Infinity) => typeof s === "string" && s.trim() !== "" && s.length <= max;
export const isPositive = (n) => Number.isSafeInteger(n) && n > 0;
export const show = (v) => (v === undefined ? "missing" : JSON.stringify(v));
export const unknownFields = (obj, fields, prefix = "") =>
  Object.keys(obj).filter((k) => !fields.includes(k)).map((k) => `${prefix}unknown field ${k}`);
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// --- Coverage and inputs

/**
 * The passes a review must cover at a level: language always, logic from lv2,
 * the independent challenge from lv3. Null for no level, site or anything else.
 * @param {unknown} level
 * @returns {("language" | "logic" | "challenge")[] | null}
 */
export function requiredCoverage(level) {
  if (!Number.isInteger(level) || level < 1 || level > 6) return null;
  if (level === 1) return ["language"];
  if (level === 2) return ["language", "logic"];
  return ["language", "logic", "challenge"];
}

/**
 * Changed docs pages that still exist, with the head-side line numbers GitHub
 * accepts review comments on (added and context lines in the PR diff).
 * @param {{ filename: string, status: string, patch?: string }[]} files
 * @returns {Record<string, number[]>}
 */
export function commentableLines(files) {
  const out = {};
  for (const f of files ?? []) {
    if (!PAGE.test(f?.filename ?? "") || f.status === "removed") continue;
    out[f.filename] = rightLines(f.patch);
  }
  return out;
}

function rightLines(patch) {
  const lines = [];
  if (typeof patch !== "string") return lines;
  let n = null;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) n = Number(hunk[1]);
    else if (n !== null && (line.startsWith("+") || line.startsWith(" "))) lines.push(n++);
  }
  return lines;
}

/**
 * The record docs-review.yml builds from its dispatch inputs and the API.
 * `level` is the effective level, null with no current grade, or "site".
 * @returns {string[]} problems, empty when valid
 */
export function validateTrusted(t) {
  if (!isObject(t)) return ["the trusted input is not an object"];
  const errors = unknownFields(t, TRUSTED_FIELDS);
  if (t.v !== VERSION) errors.push(`unrecognised version ${show(t.v)}`);
  if (!REPO.test(t.repo ?? "")) errors.push(`repo is malformed: ${show(t.repo)}`);
  if (!isPositive(t.pr)) errors.push(`pr must be a PR number, got ${show(t.pr)}`);
  if (!SHA.test(t.sha ?? "")) errors.push(`sha must be a full commit SHA, got ${show(t.sha)}`);
  if (!REQUEST.test(t.request ?? "")) errors.push(`request must be auto, comment:<id> or label:<id>, got ${show(t.request)}`);
  if (!isPositive(t.round)) errors.push(`round must be a positive integer, got ${show(t.round)}`);
  if (!RUN_ID.test(t.run_id ?? "")) errors.push(`run_id must be an Actions run ID, got ${show(t.run_id)}`);
  if (!(t.level === null || t.level === "site" || requiredCoverage(t.level))) errors.push(`level must be 1 to 6, "site" or null, got ${show(t.level)}`);
  const pagesOk =
    isObject(t.pages) &&
    Object.entries(t.pages).every(([path, lines]) => PAGE.test(path) && Array.isArray(lines) && lines.every(isPositive));
  if (!pagesOk) errors.push("pages must map changed docs pages to their diff lines");
  return errors;
}

// --- Model output

/**
 * Validate the primary review job's JSON. Missing, malformed or out-of-scope
 * output rejects the whole review: it is never read as "no findings".
 * @param {unknown} raw parsed JSON or the file's text
 * @param {object} trusted
 * @returns {{ review: object | null, errors: string[] }}
 */
export function normaliseReview(raw, trusted) {
  const coverage = requiredCoverage(trusted?.level);
  if (!coverage) return { review: null, errors: ["no review level"] };
  const passes = coverage.filter((p) => p !== "challenge");
  raw = parsed(raw);
  if (!isObject(raw)) return { review: null, errors: ["the review output is not one JSON object"] };

  const errors = unknownFields(raw, REVIEW_FIELDS);
  if (raw.v !== VERSION) errors.push(`unrecognised version ${show(raw.v)}`);
  if (!Array.isArray(raw.passes) || raw.passes.join() !== passes.join()) {
    errors.push(`passes must be exactly ${passes.join(", ")} at this level, got ${show(raw.passes)}`);
  }
  if (!isText(raw.summary, MAX_SUMMARY)) errors.push(`summary must be text of at most ${MAX_SUMMARY} characters`);
  if (!Array.isArray(raw.findings)) errors.push("findings must be a list");
  else {
    if (raw.findings.length > MAX_FINDINGS) errors.push(`findings has more than ${MAX_FINDINGS} entries`);
    const seen = new Set();
    for (const f of raw.findings) errors.push(...findingProblems(f, passes, trusted.pages ?? {}, seen));
  }
  if (errors.length) return { review: null, errors: [...new Set(errors)] };
  return {
    review: {
      v: VERSION,
      passes,
      summary: raw.summary.trim(),
      findings: raw.findings.map((f) => ({ ...f, problem: f.problem.trim() }))
    },
    errors: []
  };
}

function findingProblems(f, passes, pages, seen) {
  if (!isObject(f)) return ["a finding is not an object"];
  const id = FINDING_ID.test(f.id ?? "") ? f.id : null;
  const at = `${id ?? "a finding"}: `;
  const errors = unknownFields(f, FINDING_FIELDS, at);
  if (!id) errors.push(`finding id must be 1 to 20 letters, digits, - or _, got ${show(f.id)}`);
  else if (seen.has(id)) errors.push(`${id} appears more than once`);
  else seen.add(id);
  if (!passes.includes(f.pass)) errors.push(`${at}pass must be one of ${passes.join(", ")}, got ${show(f.pass)}`);
  if (!Object.hasOwn(pages, f.path ?? "")) errors.push(`${at}${show(f.path)} is not a changed docs page`);
  else if (!pages[f.path].includes(f.line)) errors.push(`${at}line ${show(f.line)} is not in the PR diff for ${f.path}`);
  if (!isText(f.problem, MAX_TEXT)) errors.push(`${at}problem must be text of at most ${MAX_TEXT} characters`);
  if (f.pass === "language") {
    // lv1 findings cite the style guide (spec acceptance criteria).
    if (!isText(f.rule, MAX_RULE) || !/^STYLE\.md\b/.test(f.rule)) errors.push(`${at}a language finding must cite STYLE.md in rule`);
  } else if (!(f.rule === null || isText(f.rule, MAX_RULE))) {
    errors.push(`${at}rule must be null or text of at most ${MAX_RULE} characters`);
  }
  if (!(f.suggestion === null || (typeof f.suggestion === "string" && f.suggestion.length <= MAX_SUGGESTION))) {
    errors.push(`${at}suggestion must be null or text of at most ${MAX_SUGGESTION} characters`);
  } else if (typeof f.suggestion === "string" && /```|~~~/.test(f.suggestion)) {
    errors.push(`${at}suggestion must not contain a code fence`);
  }
  return errors;
}

/**
 * Validate the challenge job's JSON: exactly one keep or drop verdict, with a
 * reason, for every primary finding.
 * @param {unknown} raw parsed JSON or the file's text
 * @param {{ findings: { id: string }[] }} primary the normalised primary review
 * @returns {{ challenge: object | null, errors: string[] }}
 */
export function normaliseChallenge(raw, primary) {
  raw = parsed(raw);
  if (!isObject(raw)) return { challenge: null, errors: ["the challenge output is not one JSON object"] };
  const errors = unknownFields(raw, CHALLENGE_FIELDS);
  if (raw.v !== VERSION) errors.push(`unrecognised version ${show(raw.v)}`);
  if (!Array.isArray(raw.verdicts)) {
    errors.push("verdicts must be a list");
    return { challenge: null, errors };
  }
  const ids = new Set(primary.findings.map((f) => f.id));
  const seen = new Set();
  for (const v of raw.verdicts) {
    if (!isObject(v)) {
      errors.push("a verdict is not an object");
      continue;
    }
    errors.push(...unknownFields(v, VERDICT_FIELDS, `verdict ${show(v.id)}: `));
    if (!ids.has(v.id)) errors.push(`${typeof v.id === "string" ? v.id : show(v.id)} is not a primary finding`);
    else if (seen.has(v.id)) errors.push(`${v.id} has more than one verdict`);
    else seen.add(v.id);
    if (!["keep", "drop"].includes(v.verdict)) errors.push(`the verdict for ${v.id} must be keep or drop`);
    if (!isText(v.reason, MAX_TEXT)) errors.push(`the reason for ${v.id} must be text of at most ${MAX_TEXT} characters`);
  }
  for (const id of ids) if (!seen.has(id)) errors.push(`no verdict for ${id}`);
  return errors.length
    ? { challenge: null, errors: [...new Set(errors)] }
    : { challenge: { v: VERSION, verdicts: raw.verdicts }, errors: [] };
}

function parsed(raw) {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

// --- Opus evidence only

/**
 * Check the gate's attempt file for one model job: the reservation this job
 * made, settled as succeeded, with known usage and every call on the pinned
 * model. Output from any other attempt is discarded, never posted.
 * @param {unknown} attempt {reservation_id, prompt_revision, settlement}
 * @param {string} reservationId the reservation the job's reserve step returned
 * @returns {string[]} problems, empty when verified
 */
export function verifyAttempt(attempt, reservationId) {
  if (!isObject(attempt)) return ["no attempt record"];
  if (attempt.reservation_id !== reservationId) {
    return [`the attempt record is for ${show(attempt.reservation_id)}, not the reservation this job made`];
  }
  const errors = [];
  if (!PROMPT_REVISION.test(attempt.prompt_revision ?? "")) errors.push("the attempt has no prompt revision");
  errors.push(...settlementProblems(attempt.settlement, reservationId));
  return errors;
}

function settlementProblems(s, reservationId) {
  if (!isObject(s)) return ["the attempt is not settled"];
  const errors = [];
  if (s.reservation_id !== reservationId) errors.push("the settlement is for another reservation");
  if (s.outcome !== "succeeded") errors.push(`the attempt was settled as ${show(s.outcome)}`);
  if (!Number.isSafeInteger(s.used_usd_micros)) errors.push("the attempt's charge is unknown");
  errors.push(...callProblems(s.calls));
  return errors;
}

function callProblems(calls) {
  if (calls === null || !Array.isArray(calls)) return ["the attempt's usage is unknown"];
  if (calls.length === 0) return ["the attempt made no calls"];
  return calls
    .filter((c) => c?.model_id !== PINNED_MODEL)
    .map((c) => (c?.model_id ? `a call came from ${c.model_id}, not ${PINNED_MODEL}` : "a call reported no model"));
}

// --- Building the result

/**
 * One model job as docs-review.yml hands it over.
 * @typedef {{ state: string, reason?: string, reservation_id?: string,
 *   output?: string, attempt?: object | null }} Job
 */

/**
 * Build the docs-review Evidence, the findings to post and the summary text.
 * @param {{ trusted: object, review: Job | null, challenge?: Job | null, now?: () => string }} input
 * @returns {{ evidence: object, findings: object[], summary: string, review_summary: string | null }}
 */
export function buildResult({ trusted, review = null, challenge = null, now = () => new Date().toISOString() }) {
  const problems = validateTrusted(trusted);
  if (problems.length) throw new Error(`invalid trusted input: ${problems.join("; ")}`);
  const required = requiredCoverage(trusted.level);
  const reservations = [];
  const coverage = [];
  let reviewSummary = null;

  const finish = (status, reason, findings = []) => {
    const evidence = {
      v: VERSION,
      repo: trusted.repo,
      pr: trusted.pr,
      sha: trusted.sha,
      check: CHECK,
      request: trusted.request,
      unit: "pr",
      run_id: trusted.run_id,
      reservation_ids: [...reservations],
      status,
      reason,
      completed_at: status === "pass" || status === "fail" ? now() : null,
      review: { provider: "claude", round: trusted.round, coverage: [...coverage], thread_ids: [] }
    };
    const summary = renderSummary(evidence, { summary: reviewSummary, findings: findings.length });
    return { evidence, findings, summary, review_summary: reviewSummary };
  };

  if (!required) return finish("missing", trusted.level === null ? "no current grade" : "no review level for a site-only change");

  const primary = runJob(review, "review", (output) => {
    const { review: value, errors } = normaliseReview(output, trusted);
    return { value, errors };
  });
  if (primary.reservation) reservations.push(primary.reservation);
  if (primary.status) return finish(primary.status, primary.reason);
  coverage.push(...primary.value.passes);
  reviewSummary = primary.value.summary;
  let findings = primary.value.findings;

  if (required.includes("challenge")) {
    const second = runJob(challenge, "challenge", (output) => {
      const { challenge: value, errors } = normaliseChallenge(output, primary.value);
      return { value, errors };
    });
    if (second.reservation) reservations.push(second.reservation);
    if (second.status) return finish(second.status, second.reason);
    coverage.push("challenge");
    const kept = new Set(second.value.verdicts.filter((v) => v.verdict === "keep").map((v) => v.id));
    findings = findings.filter((f) => kept.has(f.id));
  }

  if (findings.length === 0) return finish("pass", "no findings");
  return finish("fail", plural(findings.length, "open finding"), findings);
}

// Returns {value} for a verified, valid output, or {status, reason} otherwise,
// plus the reservation any allowed attempt made.
function runJob(job, name, normalise) {
  if (!isObject(job)) return { status: "missing", reason: `the ${name} did not run` };
  const why = job.reason ? `: ${job.reason}` : "";
  if (job.state === "queued") return { status: "pending", reason: `the ${name} is queued` };
  if (job.state !== "allowed") return { status: "missing", reason: `the ${name} did not run${why}` };
  const reservation = job.reservation_id || null;
  const unverified = verifyAttempt(job.attempt ?? null, reservation);
  if (unverified.length) {
    return { reservation, status: "missing", reason: `${name} result discarded: ${unverified.join("; ")}` };
  }
  const out = normalise(job.output);
  if (out.errors.length || !out.value) {
    return { reservation, status: "missing", reason: `${name} output rejected: ${out.errors.join("; ")}` };
  }
  return { reservation, value: out.value };
}

// --- Checking evidence

/**
 * Check a docs-review Evidence record. Only Claude can supply it.
 * @returns {string[]} problems, empty when valid
 */
export function validateEvidence(e) {
  if (!isObject(e)) return ["the evidence is not an object"];
  const errors = unknownFields(e, EVIDENCE_FIELDS);
  if (e.v !== VERSION) errors.push(`unrecognised version ${show(e.v)}`);
  if (!REPO.test(e.repo ?? "") || !isPositive(e.pr) || !SHA.test(e.sha ?? "")) errors.push("repo, pr or sha is malformed");
  if (e.check !== CHECK) errors.push(`check must be ${CHECK}, got ${show(e.check)}`);
  if (!REQUEST.test(e.request ?? "")) errors.push(`request is malformed: ${show(e.request)}`);
  if (e.unit !== "pr") errors.push("unit must be pr");
  if (!RUN_ID.test(e.run_id ?? "")) errors.push("run_id must be an Actions run ID");
  const rids = Array.isArray(e.reservation_ids) && e.reservation_ids.every((r) => isText(r));
  if (!rids) errors.push("reservation_ids must be a list of reservation IDs");
  if (!STATUSES.includes(e.status)) errors.push(`status is not a known status: ${show(e.status)}`);
  if (typeof e.reason !== "string") errors.push("reason must be text");
  if (!(e.completed_at === null || (typeof e.completed_at === "string" && !Number.isNaN(Date.parse(e.completed_at))))) {
    errors.push("completed_at must be null or a UTC time");
  }
  if (!isObject(e.review)) {
    errors.push("review is required for docs-review evidence");
    return errors;
  }
  const r = e.review;
  errors.push(...unknownFields(r, RECORD_FIELDS, "review."));
  if (r.provider !== "claude") errors.push("review.provider must be claude: only claude can supply docs-review evidence");
  if (!isPositive(r.round)) errors.push("review.round must be a positive integer");
  const coverageOk = Array.isArray(r.coverage) && r.coverage.join() === PASSES.filter((p) => r.coverage.includes(p)).join();
  if (!coverageOk) errors.push("review.coverage must list known passes once, in order");
  if (!Array.isArray(r.thread_ids) || !r.thread_ids.every((t) => isText(t))) errors.push("review.thread_ids must be a list of thread IDs");
  if (e.status === "pass" || e.status === "fail") {
    if (rids && e.reservation_ids.length === 0) errors.push(`a ${e.status} needs at least one paid attempt`);
    if (e.completed_at === null) errors.push(`a ${e.status} needs completed_at`);
    if (coverageOk && !r.coverage.includes("language")) errors.push(`a ${e.status} needs the language pass`);
  }
  return errors;
}

/**
 * The ledger-side check: every reservation behind the evidence is a settled,
 * successful Opus attempt for this head and round, and the passes the
 * evidence claims are covered by runs of the right kind. For the publisher in
 * front of POST /v1/results (B4, C7); `runs` come from the ledger, never from
 * the caller.
 * @param {object} evidence
 * @param {object[]} runs contract `Run` records
 * @param {{ prompt_revisions?: string[] }} [options] reviewed prompt revisions, when known
 * @returns {string[]} problems, empty when verified
 */
export function verifySettlements(evidence, runs, { prompt_revisions = null } = {}) {
  const errors = validateEvidence(evidence);
  if (errors.length) return errors;
  const covered = new Set();
  for (const rid of evidence.reservation_ids) {
    const run = (runs ?? []).find((r) => r?.reservation_id === rid);
    if (!run) {
      errors.push(`${rid} has no ledger run`);
      continue;
    }
    if (run.repo !== evidence.repo || run.pr !== evidence.pr || run.sha !== evidence.sha) errors.push(`${rid} ran on another head`);
    if (!Object.hasOwn(RUN_PASSES, run.kind)) {
      errors.push(`${rid}: a ${run.kind} run cannot supply docs-review evidence`);
      continue;
    }
    if (run.round !== evidence.review.round) errors.push(`${rid} ran in round ${run.round}, not round ${evidence.review.round}`);
    if (run.requested_model !== PINNED_MODEL) errors.push(`${rid} requested ${run.requested_model}`);
    if (prompt_revisions && !prompt_revisions.includes(run.prompt_revision)) errors.push(`${rid} used an unreviewed prompt revision`);
    if (run.settlement?.outcome !== "succeeded") {
      errors.push(`${rid} is not settled as succeeded`);
      continue;
    }
    const calls = callProblems(run.settlement.calls);
    if (calls.length) {
      errors.push(...calls.map((p) => `${rid}: ${p}`));
      continue;
    }
    for (const pass of RUN_PASSES[run.kind]) covered.add(pass);
  }
  const claimed = evidence.review.coverage;
  const fromReview = claimed.filter((p) => RUN_PASSES.review.includes(p));
  if (fromReview.some((p) => !covered.has(p))) errors.push(`no review run covers ${fromReview.join(", ")}`);
  if (claimed.includes("challenge") && !covered.has("challenge")) errors.push("no challenge run covers the challenge");
  return [...new Set(errors)];
}

/**
 * G02: thread resolution and reopening, read from GitHub, change a completed
 * review's result with no model run, no new round and no charge. Only a
 * completed review (pass or fail) changes. A thread GitHub no longer reports
 * counts as open.
 * @param {object} evidence
 * @param {Record<string, "open" | "resolved">} states thread ID to state
 */
export function reconcileThreads(evidence, states) {
  if (!["pass", "fail"].includes(evidence?.status)) return evidence;
  const ids = evidence.review.thread_ids;
  if (ids.length === 0) return evidence;
  const open = ids.filter((id) => states?.[id] !== "resolved").length;
  return {
    ...evidence,
    status: open ? "fail" : "pass",
    reason: open ? `${open} of ${plural(ids.length, "finding")} open` : `all ${plural(ids.length, "finding")} resolved`
  };
}

/**
 * Why the `review` hold applies for a head and effective level, or null when
 * the evidence satisfies it. The seam for C6's evaluator.
 * @param {object | null} evidence the current docs-review Evidence
 * @param {{ sha: string, level: number }} at
 * @returns {string | null}
 */
export function reviewHold(evidence, { sha, level }) {
  if (!evidence) return "no docs-review evidence";
  const problems = validateEvidence(evidence);
  if (problems.length) return `invalid docs-review evidence: ${problems.join("; ")}`;
  if (evidence.sha !== sha) return "the review is for another head";
  const required = requiredCoverage(level);
  if (!required) return "no review level";
  if (evidence.status === "pending") return `the review is pending: ${evidence.reason}`;
  if (evidence.status !== "pass" && evidence.status !== "fail") return `the review is ${evidence.status}: ${evidence.reason}`;
  const lacking = required.filter((p) => !evidence.review.coverage.includes(p));
  if (lacking.length) return `the review lacks the ${lacking.join(" and ")} pass`;
  if (evidence.status === "fail") return `the review has open findings: ${evidence.reason}`;
  return null;
}

// --- Rounds and scope

/**
 * The last completed review recorded in a summary comment, or null.
 * @param {string} body
 * @returns {{ round: number, sha: string, coverage: string[] } | null}
 */
export function previousReview(body) {
  const match = STATE.exec(typeof body === "string" ? body : "");
  if (!match) return null;
  let state;
  try {
    state = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const ok =
    isObject(state) &&
    isPositive(state.round) &&
    SHA.test(state.sha ?? "") &&
    Array.isArray(state.coverage) &&
    state.coverage.every((p) => PASSES.includes(p));
  return ok ? { round: state.round, sha: state.sha, coverage: state.coverage } : null;
}

/**
 * What a round reads. After a completed round: only the commits since it when
 * the head simply moved ahead, or the outstanding findings against the
 * current text when there are no new commits. The full diff on the first
 * round, after a force push, when the prior base is unavailable, or when the
 * required coverage has expanded.
 * @param {{ previous: object | null, sha: string, compare?: object | null, coverage?: string[] }} input
 */
export function reviewScope({ previous, sha, compare = null, coverage = [] }) {
  const full = { mode: "full", since: null };
  if (!previous) return full;
  if (coverage.some((p) => !previous.coverage?.includes(p))) return full;
  if (previous.sha === sha) return { mode: "revisit", since: sha };
  if (compare?.status === "ahead" && compare.merge_base_commit?.sha === previous.sha) {
    return { mode: "delta", since: previous.sha };
  }
  return full;
}

/**
 * For a challenge redeemed from the queue in a later run: the run that holds
 * the primary output, from the artifacts API. Only an unexpired artifact from
 * a run of main in this repository, and only when exactly one qualifies.
 * @param {{ artifacts: object[] } | null} list
 * @param {number} repositoryId
 * @returns {number | null}
 */
export function primaryRunFrom(list, repositoryId) {
  const runs = (list?.artifacts ?? []).filter(
    (a) =>
      a?.expired === false &&
      a.workflow_run?.repository_id === repositoryId &&
      a.workflow_run.head_repository_id === repositoryId &&
      a.workflow_run.head_branch === "main"
  );
  return runs.length === 1 ? runs[0].workflow_run.id : null;
}

// --- Rendering

const HINTS = [
  ["awaiting-approval", "A maintainer's `/docs-ai approve` comment releases the review for this head."],
  ["counter-limit", "Approved writers get three rounds per PR. A giant's `review-again` label grants one more round."],
  ["pr-limit", "This PR has reached its $20 Claude limit."],
  ["day-limit", "Today's Claude limit is reached."],
  ["month-limit", "This month's Claude limit is reached."],
  ["paused", "Claude jobs are paused."],
  ["not-trusted", "Only the Kinde team and approved writers can request review rounds."],
  ["stale-commit", "The PR head moved. A new head needs a new request."],
  ["STYLE.md is missing", "The review needs STYLE.md at the repository root."]
];

/**
 * The one summary comment, edited in place each round. The state marker
 * records the last completed review so the next round can read only the delta.
 * @param {object} evidence
 * @param {{ summary: string | null, findings: number, previous?: object | null }} info
 */
export function renderSummary(evidence, { summary, findings, previous = null }) {
  const { status, reason, review } = evidence;
  const done = status === "pass" || status === "fail";
  const word = done ? status : status === "pending" ? "pending" : "did not run";
  const lines = [MARKER, `### Claude review, round ${review.round}: ${word}`, ""];
  lines.push(`Head \`${evidence.sha.slice(0, 12)}\`. Coverage: ${review.coverage.length ? review.coverage.join(", ") : "none"}.`);
  if (done) {
    lines.push(`Result: ${reason}. ${findings ? "Each finding is a review thread. Resolve it to clear it." : ""}`.trim());
    if (summary) lines.push("", sanitise(summary));
  } else {
    lines.push(`The review did not complete: ${sanitise(reason)}.`);
    for (const [code, hint] of HINTS) if (reason.includes(code)) lines.push(hint);
    lines.push("", "This is not a pass.");
  }
  const state = done ? { round: review.round, sha: evidence.sha, coverage: review.coverage } : previous;
  if (state) lines.push("", `<!-- docs-review-state ${JSON.stringify(state)} -->`);
  return lines.join("\n");
}

function findingBody(f) {
  const head = `**${f.pass === "language" ? "Language" : "Logic"}**${f.rule ? ` (${sanitise(f.rule)})` : ""}`;
  const parts = [head, "", sanitise(f.problem)];
  if (typeof f.suggestion === "string") parts.push("", "```suggestion", f.suggestion, "```");
  return parts.join("\n");
}

/**
 * The summary comment body with one named section added or replaced. A
 * section is `<!-- docs-review-section NAME -->` ... `<!-- /docs-review-section NAME -->`.
 * @param {string} body
 * @param {string} section
 */
export function withSection(body, section) {
  const name = /^<!-- docs-review-section ([a-z-]+) -->/.exec(section)?.[1];
  if (!name) throw new Error("not a docs-review section");
  const existing = [...body.matchAll(SECTION)].find((m) => m[1] === name);
  return existing ? body.replace(existing[0], () => section) : `${body}\n\n${section}`;
}

// A new summary keeps the sections the old one carried.
function keepSections(body, old) {
  return [...(old ?? "").matchAll(SECTION)].reduce((out, m) => withSection(out, m[0]), body);
}

// Model text in comments: no HTML, and no mention that notifies anyone.
export function sanitise(text) {
  return String(text)
    .replace(/<[^>]*>/g, "")
    .replace(/[<>]/g, "")
    .replace(/@(?=[A-Za-z0-9])/g, "@\u200b");
}

// --- GitHub

export async function listAll(gh, path, limit = 10) {
  const out = [];
  for (let page = 1; page <= limit; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const batch = await gh.rest("GET", `${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`GitHub returned no list for ${path}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
  throw new Error(`more than ${limit * 100} entries at ${path}`);
}

/** The bot's one comment on the PR that starts with the marker, or null. */
export async function summaryComment(gh, repo, pr, botLogin, marker = MARKER) {
  const comments = await listAll(gh, `/repos/${repo}/issues/${pr}/comments`);
  return comments.find((c) => c?.user?.login === botLogin && typeof c.body === "string" && c.body.startsWith(marker)) ?? null;
}

async function threadIndex(gh, repo, pr) {
  const [owner, name] = repo.split("/");
  const query = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
      } } } }`;
  const index = new Map();
  let after = null;
  for (let page = 0; page < 20; page++) {
    const data = await gh.graphql(query, { owner, name, pr, after });
    const threads = data?.repository?.pullRequest?.reviewThreads;
    for (const t of threads?.nodes ?? []) {
      const first = t?.comments?.nodes?.[0]?.databaseId;
      if (first) index.set(first, t);
    }
    if (!threads?.pageInfo?.hasNextPage) return index;
    after = threads.pageInfo.endCursor;
  }
  throw new Error("too many review threads");
}

async function postFindings(gh, evidence, findings) {
  const { repo, pr, sha } = evidence;
  const review = await gh.rest("POST", `/repos/${repo}/pulls/${pr}/reviews`, {
    commit_id: sha,
    event: "COMMENT",
    body: `Claude review, round ${evidence.review.round}. See the summary comment.`,
    comments: findings.map((f) => ({ path: f.path, line: f.line, side: "RIGHT", body: findingBody(f) }))
  });
  if (!isPositive(review?.id)) throw new Error("GitHub did not return the review");
  const posted = await gh.rest("GET", `/repos/${repo}/pulls/${pr}/reviews/${review.id}/comments?per_page=100`);
  if (!Array.isArray(posted) || posted.length !== findings.length) {
    throw new Error(`GitHub reports ${Array.isArray(posted) ? posted.length : "no"} comments for ${findings.length} findings`);
  }
  const index = await threadIndex(gh, repo, pr);
  const ids = posted.map((c) => index.get(c.id)?.id);
  if (ids.some((id) => !id)) throw new Error("a posted comment has no review thread");
  return ids;
}

/**
 * Post a built result on the PR: findings as one review of suggestion
 * comments, the thread IDs into the Evidence, and the one summary comment,
 * edited in place. Nothing is posted for a closed PR or a moved head.
 * @param {{ evidence: object, findings: object[], review_summary?: string | null }} result
 * @param {{ rest: Function, graphql: Function }} gh
 * @param {{ botLogin: string }} options the login the publisher posts as
 */
export async function publish(result, gh, { botLogin }) {
  let evidence = result.evidence;
  const { repo, pr, sha } = evidence;
  const pull = await gh.rest("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull?.state !== "open") return { action: "skip", reason: "the PR is not open" };
  if (pull.head?.sha !== sha) return { action: "skip", reason: "the PR head moved: the result is stale" };

  const findings = evidence.status === "fail" ? result.findings : [];
  if (findings.length) {
    try {
      const thread_ids = await postFindings(gh, evidence, findings);
      evidence = { ...evidence, review: { ...evidence.review, thread_ids } };
    } catch (err) {
      evidence = {
        ...evidence,
        status: "missing",
        reason: `the findings could not all be posted as review threads: ${err.message}`,
        completed_at: null
      };
    }
  }

  const existing = await summaryComment(gh, repo, pr, botLogin);
  const body = keepSections(
    renderSummary(evidence, {
      summary: result.review_summary ?? null,
      findings: findings.length,
      previous: existing ? previousReview(existing.body) : null
    }),
    existing?.body
  );
  const comment = existing
    ? await gh.rest("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body })
    : await gh.rest("POST", `/repos/${repo}/issues/${pr}/comments`, { body });
  return { action: "published", evidence, comment_id: comment?.id ?? null };
}

/**
 * Read the PR for a review round. Returns `run: false` with a reason when no
 * model job should start, and `publish: false` when nothing should be posted
 * either (closed, draft or a moved head).
 * @param {{ rest: Function }} gh
 * @param {{ repo: string, pr: number, sha: string, request: string, round: number,
 *   run_id: string, level: string, styleGuide: string | null, botLogin: string }} input
 */
export async function prepare(gh, { repo, pr, sha, request, round, run_id, level, styleGuide, botLogin }) {
  const pull = await gh.rest("GET", `/repos/${repo}/pulls/${pr}`);
  const stop = (reason) => ({ run: false, publish: false, reason });
  if (pull?.state !== "open") return stop("the PR is not open");
  if (pull.draft !== false) return stop("the PR is a draft");
  if (pull.head?.sha !== sha) return stop("the PR head moved");

  const files = await listAll(gh, `/repos/${repo}/pulls/${pr}/files`, 30);
  if (Number.isSafeInteger(pull.changed_files) && files.length !== pull.changed_files) {
    throw new Error(`GitHub listed ${files.length} of ${pull.changed_files} changed files`);
  }
  const trusted = {
    v: VERSION,
    repo,
    pr,
    sha,
    request,
    round,
    run_id,
    level: levelOf(level, pull.labels),
    pages: commentableLines(files)
  };
  const problems = validateTrusted(trusted);
  if (problems.length) throw new Error(`invalid review input: ${problems.join("; ")}`);
  const skip = (reason) => ({ run: false, publish: true, reason, trusted });
  if (trusted.level === null) return skip("no current grade");
  if (!styleGuide) return skip("STYLE.md is missing");
  if (Object.keys(trusted.pages).length === 0) return skip("no changed docs pages to review");

  const [texts, existing] = await Promise.all([
    Promise.all(Object.keys(trusted.pages).map((path) => pageText(gh, repo, sha, path))),
    summaryComment(gh, repo, pr, botLogin)
  ]);
  const pages = Object.fromEntries(Object.keys(trusted.pages).map((path, i) => [path, texts[i]]));
  const previous = existing ? previousReview(existing.body) : null;
  let compare = null;
  if (previous && previous.sha !== sha) {
    compare = await gh.rest("GET", `/repos/${repo}/compare/${previous.sha}...${sha}`).catch(() => null);
  }
  const scope = reviewScope({ previous, sha, compare, coverage: requiredCoverage(trusted.level) });
  const delta =
    scope.mode === "delta"
      ? (compare.files ?? []).filter((f) => Object.hasOwn(pages, f.filename)).map(({ filename, status, patch }) => ({ filename, status, patch }))
      : null;
  return {
    run: true,
    publish: true,
    reason: "",
    trusted,
    files: files.map(({ filename, status, previous_filename, patch }) => ({ filename, status, previous_filename, patch })),
    pages,
    scope: { ...scope, delta },
    previous_summary: scope.mode === "full" ? null : existing.body
  };
}

export async function pageText(gh, repo, sha, path) {
  const file = await gh.rest("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`);
  if (file?.encoding !== "base64" || typeof file.content !== "string") throw new Error(`could not read ${path} at the head`);
  return Buffer.from(file.content, "base64").toString("utf8");
}

// The effective level from the dispatch, or until the orchestrator passes one
// (B4, C6), the PR's single lvN label. Coverage is rechecked against the
// gate's own level, so a wrong level here can only hold, never pass.
function levelOf(input, labels) {
  if (/^[1-6]$/.test(input ?? "")) return Number(input);
  const levels = (labels ?? []).map((l) => /^lv([1-6])$/.exec(l?.name ?? "")).filter(Boolean);
  return levels.length === 1 ? Number(levels[0][1]) : null;
}

// --- CLI, for docs-review.yml

export function githubClient(env) {
  const base = env.GITHUB_API_URL || "https://api.github.com";
  const headers = {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28"
  };
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path.split("?")[0]}: ${res.status}`);
    return res.status === 204 ? null : res.json();
  };
  return {
    rest: call,
    graphql: async (query, variables) => {
      const out = await call("POST", "/graphql", { query, variables });
      if (out?.errors?.length) throw new Error(`GraphQL: ${out.errors[0].message}`);
      return out.data;
    }
  };
}

const FLAGS = [
  "repo", "pr", "sha", "request", "round", "run-id", "level", "style", "bot-login", "out", "trusted",
  "prepare-run", "prepare-reason", "result", "name",
  ...["review", "challenge"].flatMap((job) => ["dir", "state", "reason", "reservation"].map((f) => `${job}-${f}`))
];

function args(argv) {
  const options = Object.fromEntries(FLAGS.map((f) => [f, { type: "string" }]));
  return parseArgs({ args: argv, options, strict: true }).values;
}

export const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
export const readText = (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

// One model job from its directory (the artifact it uploaded) and the reserve
// step's outputs. With no state given, a downloaded attempt file means the
// job was allowed (a primary review from an earlier run); no files, no job.
function jobFrom(dir, output, state, reason, reservation) {
  const attempt = dir ? readJson(join(dir, "attempt.json")) : null;
  const job = { reason: reason ?? "", output: dir ? readText(join(dir, output)) : undefined, attempt };
  if (state) return { ...job, state, reservation_id: reservation ?? "" };
  // Here verifyAttempt can only check the file against itself: the ledger's
  // runs (verifySettlements) are what prove this attempt before it counts.
  return attempt ? { ...job, state: "allowed", reservation_id: attempt.reservation_id } : null;
}

export function setOutput(env, values) {
  if (!env.GITHUB_OUTPUT) return;
  for (const [k, v] of Object.entries(values)) appendFileSync(env.GITHUB_OUTPUT, `${k}=${String(v).replace(/\n/g, " ")}\n`);
}

export function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  const a = args(rest);
  if (command === "prepare") {
    const out = await prepare(githubClient(env), {
      repo: a.repo,
      pr: Number(a.pr),
      sha: a.sha,
      request: a.request,
      round: Number(a.round),
      run_id: a["run-id"],
      level: a.level,
      styleGuide: readText(a.style) ?? null,
      botLogin: a["bot-login"]
    });
    if (out.trusted) write(join(a.out, "trusted.json"), JSON.stringify(out.trusted, null, 2));
    if (out.run) {
      write(join(a.out, "diff.json"), JSON.stringify(out.files, null, 2));
      write(join(a.out, "scope.json"), JSON.stringify(out.scope, null, 2));
      write(join(a.out, "STYLE.md"), readText(a.style));
      if (out.previous_summary) write(join(a.out, "previous-summary.md"), out.previous_summary);
      for (const [path, text] of Object.entries(out.pages)) write(join(a.out, "pages", path), text);
    }
    setOutput(env, {
      run: out.run,
      publish: out.publish,
      reason: out.reason,
      challenge: out.run && out.trusted.level >= 3
    });
    process.stdout.write(`docs-review prepare: ${out.run ? "run" : `no run (${out.reason})`}\n`);
    return 0;
  }
  if (command === "build") {
    const trusted = readJson(a.trusted);
    // When prepare started no model job, its reason is the review's.
    const skipped = a["prepare-run"] === "false" ? { state: "skipped", reason: a["prepare-reason"] } : null;
    const result = buildResult({
      trusted,
      review: skipped ?? jobFrom(a["review-dir"], "review-output.json", a["review-state"], a["review-reason"], a["review-reservation"]),
      challenge: jobFrom(a["challenge-dir"], "challenge-output.json", a["challenge-state"], a["challenge-reason"], a["challenge-reservation"])
    });
    write(a.out, JSON.stringify(result, null, 2));
    process.stdout.write(`docs-review round ${trusted.round}: ${result.evidence.status} (${result.evidence.reason})\n`);
    return 0;
  }
  if (command === "publish") {
    const out = await publish(readJson(a.result), githubClient(env), { botLogin: a["bot-login"] });
    if (out.action !== "published") {
      process.stdout.write(`docs-review: nothing posted, ${out.reason}\n`);
      setOutput(env, { published: false });
      return 0;
    }
    write(a.out, JSON.stringify(out.evidence, null, 2));
    setOutput(env, { published: true });
    process.stdout.write(`docs-review: posted, ${out.evidence.status} (${out.evidence.reason})\n`);
    return 0;
  }
  if (command === "primary-run") {
    const list = await githubClient(env).rest("GET", `/repos/${env.GITHUB_REPOSITORY}/actions/artifacts?name=${encodeURIComponent(a.name)}`);
    const run = primaryRunFrom(list, Number(env.GITHUB_REPOSITORY_ID));
    setOutput(env, { "run-id": run ?? "" });
    process.stdout.write(`docs-review: primary run ${run ?? "not found"}\n`);
    return 0;
  }
  process.stderr.write("usage: review.mjs prepare|build|publish|primary-run --option value ...\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => (process.exitCode = code),
    (err) => {
      process.stderr.write(`docs-review: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
