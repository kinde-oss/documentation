// Validates and normalises the grader's raw JSON into the contract's `Grade`
// (planning/docs-pr-automation/contract.md, "Checks and outputs";
// specs/01-grader.md). Pure: no GitHub calls, no model, no clock.
//
// The docs-pr-label skill, run by the grade job in CI mode, writes one JSON
// object. The trusted wrapper supplies what the model must not decide:
//   { repo, pr, sha, base_sha, reservation_id,
//     approvals: [{ review_id, sha, delta: "known" | "unknown" }],
//     sdk_code?: boolean }
// `approvals` lists every active approval on an earlier head. `delta` is
// "unknown" when the cumulative diff since that SHA was missing or too large
// to grade, so the approval cannot survive. `sdk_code`, when given, is what a
// trusted extraction found in the diff (true means SDK code is known to be
// there; false or absent proves nothing).
//
// Anything missing, unknown or inconsistent rejects the whole record: it never
// becomes a default, and never a pass. The only fill-ins are the trusted
// identity fields and `related_prs: null` (the contract: a missing related-PR
// list means unknown). Normalising sorts and deduplicates `risks` and
// `related_prs`, trims reasons and forces an unknown delta to null.
//
// CLI: node scripts/docs-gate/grade.mjs <raw.json> <trusted.json>
// Prints the Grade on stdout and exits 0, prints why the grade was rejected on
// stderr and exits 1, or exits 2 when its own inputs can't be read.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const VERSION = 1;
export const RISKS = Object.freeze(["lockout", "data-exposure", "money", "manual-only", "plan-or-visibility"]);
export const RISK_FLOORS = Object.freeze({ lockout: 5, "data-exposure": 5, money: 5, "manual-only": 6, "plan-or-visibility": 3 });
// Proposed bounds: reasons go into a PR note and a check run summary.
export const MAX_REASONS = 20;
export const MAX_REASON_LENGTH = 500;

const IDENTITY = ["repo", "pr", "sha", "base_sha", "reservation_id"];
const MODEL = ["raw_level", "non_sdk_level", "sdk_code", "risks", "product_claim", "related_prs", "reasons", "approvals"];
const FIELDS = new Set(["v", ...IDENTITY, ...MODEL]);
const APPROVAL_FIELDS = ["review_id", "sha", "since_approval_level"];
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const isLevel = (n) => Number.isInteger(n) && n >= 1 && n <= 6;
const isPr = (n) => Number.isSafeInteger(n) && n > 0;
const isText = (s) => typeof s === "string" && s.trim() !== "";
const show = (value) => (value === undefined ? "missing" : JSON.stringify(value));

/**
 * Parse the grader's output file, then normalise it.
 * @param {string} text
 * @param {object} trusted
 * @returns {{ grade: object | null, errors: string[] }}
 */
export function parseGrade(text, trusted) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { grade: null, errors: ["the grader output is not JSON"] };
  }
  return normaliseGrade(raw, trusted);
}

/**
 * @param {unknown} raw the model's JSON object
 * @param {object} trusted identities and approval bases from the trusted wrapper
 * @returns {{ grade: object | null, errors: string[] }}
 */
export function normaliseGrade(raw, trusted) {
  const trustErrors = trustedProblems(trusted);
  if (trustErrors.length) return { grade: null, errors: trustErrors };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { grade: null, errors: ["the grader output is not one JSON object"] };
  }

  const errors = envelopeProblems(raw);
  for (const key of IDENTITY) {
    if (key in raw && raw[key] !== trusted[key]) errors.push(`${key} ${show(raw[key])} does not match the trusted ${key}`);
  }

  const grade = {
    v: VERSION,
    repo: trusted.repo,
    pr: trusted.pr,
    sha: trusted.sha,
    base_sha: trusted.base_sha,
    reservation_id: trusted.reservation_id,
    raw_level: raw.raw_level,
    non_sdk_level: raw.non_sdk_level,
    sdk_code: raw.sdk_code,
    risks: Array.isArray(raw.risks) ? RISKS.filter((r) => raw.risks.includes(r)) : raw.risks,
    product_claim: raw.product_claim,
    related_prs: !("related_prs" in raw) ? null : Array.isArray(raw.related_prs) ? [...new Set(raw.related_prs)].sort((a, b) => a - b) : raw.related_prs,
    reasons: Array.isArray(raw.reasons) ? raw.reasons.map((r) => (typeof r === "string" ? r.trim() : r)) : raw.reasons,
    approvals: raw.approvals
  };
  // Check the model's own lists before normalising drops anything from them.
  if (Array.isArray(raw.risks) && !raw.risks.every((r) => RISKS.includes(r))) errors.push(`risks has an unknown risk: ${show(raw.risks)}`);
  if (Array.isArray(raw.approvals)) {
    for (const a of raw.approvals) errors.push(...approvalShapeProblems(a));
    errors.push(...duplicateProblems(raw.approvals, "review_id"));
    const { approvals, problems } = matchApprovals(raw.approvals, trusted.approvals);
    errors.push(...problems);
    grade.approvals = approvals;
  }
  errors.push(...gradeProblems(grade));

  if (raw.sdk_code === false && trusted.sdk_code === true) {
    errors.push("sdk_code is false but the trusted extraction found SDK code in the diff");
  }

  return errors.length ? { grade: null, errors: [...new Set(errors)] } : { grade, errors: [] };
}

/**
 * Checks a complete Grade record, for example one read back from storage.
 * @param {unknown} grade
 * @returns {string[]} problems, empty when valid
 */
export function validateGrade(grade) {
  if (!grade || typeof grade !== "object" || Array.isArray(grade)) return ["the grade is not an object"];
  const errors = [...envelopeProblems(grade), ...headProblems(grade, "grade"), ...gradeProblems(grade)];
  for (const a of Array.isArray(grade.approvals) ? grade.approvals : []) errors.push(...approvalShapeProblems(a));
  return [...errors, ...duplicateProblems(grade.approvals ?? [], "review_id")];
}

function envelopeProblems(obj) {
  const errors = Object.keys(obj).filter((key) => !FIELDS.has(key)).map((key) => `unknown field ${key}`);
  if (obj.v !== VERSION) errors.push(`unrecognised version ${show(obj.v)}`);
  return errors;
}

function gradeProblems(g) {
  const errors = [];
  if (!isLevel(g.raw_level)) errors.push(`raw_level must be a level from 1 to 6, got ${show(g.raw_level)}`);
  if (!isLevel(g.non_sdk_level)) errors.push(`non_sdk_level must be a level from 1 to 6, got ${show(g.non_sdk_level)}`);
  else if (isLevel(g.raw_level) && g.non_sdk_level > g.raw_level) errors.push("non_sdk_level is above raw_level");
  if (typeof g.sdk_code !== "boolean") errors.push(`sdk_code must be true or false, got ${show(g.sdk_code)}`);
  if (typeof g.product_claim !== "boolean") errors.push(`product_claim must be true or false, got ${show(g.product_claim)}`);

  if (!Array.isArray(g.risks)) errors.push(`risks must be a list, empty for none, got ${show(g.risks)}`);
  else if (!g.risks.every((r) => RISKS.includes(r))) errors.push(`risks has an unknown risk: ${show(g.risks)}`);
  else if (isLevel(g.raw_level)) {
    for (const risk of g.risks) {
      const floor = RISK_FLOORS[risk];
      if (g.raw_level < floor) errors.push(`raw_level ${g.raw_level} is below lv${floor}, the floor for the ${risk} risk`);
    }
  }

  const prs = g.related_prs;
  if (prs === undefined) errors.push("related_prs is missing");
  else if (prs !== null && !(Array.isArray(prs) && prs.every(isPr))) errors.push(`related_prs must be PR numbers or null, got ${show(prs)}`);

  const reasons = g.reasons;
  if (!Array.isArray(reasons) || reasons.length === 0 || reasons.length > MAX_REASONS) {
    errors.push(`reasons must list 1 to ${MAX_REASONS} reasons`);
  } else if (!reasons.every((r) => isText(r) && r.length <= MAX_REASON_LENGTH)) {
    errors.push(`reasons must be non-empty text of at most ${MAX_REASON_LENGTH} characters`);
  }

  if (!Array.isArray(g.approvals)) errors.push(`approvals must be a list, got ${show(g.approvals)}`);
  else errors.push(...duplicateProblems(g.approvals, "sha"));
  return errors;
}

function approvalShapeProblems(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return ["an approval entry is not an object"];
  const errors = [];
  const id = isText(a.review_id) ? a.review_id : show(a.review_id);
  for (const key of Object.keys(a)) if (!APPROVAL_FIELDS.includes(key)) errors.push(`approval ${id}: unknown field ${key}`);
  if (!isText(a.review_id)) errors.push(`approval review_id must be text, got ${show(a.review_id)}`);
  if (typeof a.sha !== "string" || !SHA.test(a.sha)) errors.push(`approval ${id}: sha must be a full commit SHA`);
  if (!(a.since_approval_level === null || isLevel(a.since_approval_level))) {
    errors.push(`approval ${id}: since_approval_level must be a level from 1 to 6 or null, got ${show(a.since_approval_level)}`);
  }
  return errors;
}

// "review_id": each review appears once. "sha": approvals on one base agree.
function duplicateProblems(approvals, key) {
  const errors = [];
  const seen = new Map();
  for (const a of approvals) {
    if (!a || typeof a !== "object") continue;
    if (key === "review_id" && seen.has(a.review_id)) errors.push(`approval ${a.review_id} appears more than once`);
    if (key === "sha" && seen.has(a.sha) && seen.get(a.sha) !== a.since_approval_level) {
      errors.push(`approvals on the same base ${a.sha} give different levels`);
    }
    seen.set(a[key], a.since_approval_level);
  }
  return errors;
}

// Every trusted base needs exactly one entry with the same SHA, and nothing
// else may appear. Output follows the trusted order.
function matchApprovals(entries, bases) {
  const problems = [];
  const byId = new Map(entries.filter((a) => a && typeof a === "object").map((a) => [a.review_id, a]));
  const expected = new Set(bases.map((b) => b.review_id));
  for (const id of byId.keys()) if (!expected.has(id)) problems.push(`approval ${show(id)} is not an active approval on an earlier head`);
  const approvals = [];
  for (const base of bases) {
    const entry = byId.get(base.review_id);
    if (!entry) {
      problems.push(`approval ${base.review_id} is missing: record its delta, or null when unknown`);
      continue;
    }
    if (entry.sha !== base.sha) problems.push(`approval ${base.review_id} names ${show(entry.sha)}, not its approved SHA ${base.sha}`);
    const level = base.delta === "known" ? entry.since_approval_level : null;
    approvals.push({ review_id: base.review_id, sha: base.sha, since_approval_level: level });
  }
  return { approvals, problems };
}

function headProblems(h, label) {
  const errors = [];
  if (typeof h.repo !== "string" || !REPO.test(h.repo)) errors.push(`${label} repo must be owner/name`);
  if (!isPr(h.pr)) errors.push(`${label} pr must be a PR number`);
  if (typeof h.sha !== "string" || !SHA.test(h.sha)) errors.push(`${label} sha must be a full commit SHA`);
  if (typeof h.base_sha !== "string" || !SHA.test(h.base_sha)) errors.push(`${label} base_sha must be a full commit SHA`);
  if (!isText(h.reservation_id)) errors.push(`${label} reservation_id is missing`);
  return errors;
}

function trustedProblems(t) {
  if (!t || typeof t !== "object") return ["the trusted input is missing"];
  const errors = headProblems(t, "trusted");
  if (!(t.sdk_code === undefined || typeof t.sdk_code === "boolean")) errors.push("trusted sdk_code must be true, false or absent");
  if (!Array.isArray(t.approvals)) return [...errors, "trusted approvals must be a list"];
  const ids = new Set();
  for (const b of t.approvals) {
    if (!b || !isText(b.review_id) || typeof b.sha !== "string" || !SHA.test(b.sha) || !["known", "unknown"].includes(b.delta)) {
      errors.push(`trusted approval ${show(b)} needs review_id, a full sha and delta "known" or "unknown"`);
    } else if (ids.has(b.review_id)) {
      errors.push(`trusted approval ${b.review_id} appears more than once`);
    } else ids.add(b.review_id);
  }
  return errors;
}

function main([rawPath, trustedPath]) {
  if (!rawPath || !trustedPath) throw new Error("usage: grade.mjs <raw.json> <trusted.json>");
  const trusted = JSON.parse(readFileSync(trustedPath, "utf8"));
  const { grade, errors } = parseGrade(readFileSync(rawPath, "utf8"), trusted);
  if (!grade) {
    console.error(errors.map((e) => `grade rejected: ${e}`).join("\n"));
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(grade)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`grade: ${err.message}`);
    process.exit(2);
  }
}
