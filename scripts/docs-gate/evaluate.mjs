// The shared evaluator: planning/docs-pr-automation/decision-matrix.md, used
// by the grader's display label, the gate and the trial, in report and enforce
// modes. Pure: no GitHub calls, no model, no clock.
//
//   effectiveLevel  "Recompute on every label change" steps 1 to 3 on top of
//                   "Classify before spending" step 4 (row B2).
//   evaluate        The gate (spec 11, row C6): plain input snapshots to a
//                   contract `Decision`, with approvals, checklists, evidence
//                   and hold reasons.
//   parseChecklist  The lv6 checklist and manual classification in an
//                   approving review body.
//   conclusion      The check conclusion for a Decision.
//
// The reconciler (row C7) collects the inputs, stores the approval snapshots
// and manual classification, and publishes the result. Do not recompute
// levels anywhere else.

import { classify } from "./classify.mjs";
import { RISK_FLOORS, validateGrade } from "./grade.mjs";
import { isObject, isPositive, reconcileThreads, REPO, reviewHold, RUN_ID, SHA, STATUSES, validateEvidence } from "./review.mjs";
import { validateConsistencyEvidence } from "./consistency.mjs";

const LEVELS = [1, 2, 3, 4, 5, 6];
const ESCALATION = 6;

/**
 * @param {{
 *   grade: { raw_level: number, non_sdk_level: number, sdk_code: boolean,
 *     risks: string[], related_prs: number[] | null },
 *   floor?: 4 | null,
 *   labels?: Record<string, { counted: boolean }>,
 *   related?: Record<number, boolean>,
 *   human_floor?: number | null,
 *   escalation?: string | null
 * }} input
 * @returns {{ level: number | null, base: number | null, reduced: number | null,
 *   applied: ("sdk" | "product")[], floors: { risk: number | null, human: number | null,
 *   escalation: number | null } | null, problem: string | null }}
 */
export function effectiveLevel({ grade, floor = null, labels = {}, related = {}, human_floor = null, escalation = null } = {}) {
  const problem = inputProblem({ grade, floor, human_floor, escalation });
  if (problem) return { level: null, base: null, reduced: null, applied: [], floors: null, problem };

  const counts = (name) => labels?.[name]?.counted === true;
  // Classify step 4: the greater of the raw grade and the SDK path floor.
  const base = Math.max(grade.raw_level, floor ?? 1);
  let level = base;
  const applied = [];

  // Step 1: replace lv4 with the non-SDK level, only when the SDK change made it lv4.
  if (counts("sdk-code-checked") && level === 4 && grade.non_sdk_level < 4) {
    level = grade.non_sdk_level;
    applied.push("sdk");
  }
  // Step 2: lv2 to lv1, or lv3 to lv2 when every related PR is known and freshly checked. Once.
  if (counts("product-code-checked")) {
    const relatedFresh = Array.isArray(grade.related_prs) && grade.related_prs.every((n) => related?.[n] === true);
    if (level === 2 || (level === 3 && relatedFresh)) {
      level -= 1;
      applied.push("product");
    }
  }
  const reduced = level;

  // Step 3: the maximum with the risk floor, human raise and walkthrough escalation.
  const floors = {
    risk: grade.risks.length ? Math.max(...grade.risks.map((r) => RISK_FLOORS[r])) : null,
    human: human_floor,
    escalation: escalation === null ? null : ESCALATION
  };
  level = Math.max(level, ...Object.values(floors).filter((f) => f !== null));
  return { level, base, reduced, applied, floors, problem: null };
}

function inputProblem({ grade, floor, human_floor, escalation }) {
  if (!grade || typeof grade !== "object") return "no grade";
  if (!LEVELS.includes(grade.raw_level) || !LEVELS.includes(grade.non_sdk_level)) return "grade levels are invalid";
  if (grade.non_sdk_level > grade.raw_level) return "the non-SDK level is above the raw level";
  if (typeof grade.sdk_code !== "boolean") return "grade sdk_code is invalid";
  if (!Array.isArray(grade.risks) || !grade.risks.every((r) => Object.hasOwn(RISK_FLOORS, r))) return "grade risks are invalid";
  const prs = grade.related_prs;
  if (prs !== null && !(Array.isArray(prs) && prs.every((n) => Number.isSafeInteger(n) && n > 0))) {
    return "grade related_prs is invalid";
  }
  if (floor !== null && floor !== 4) return "the path floor is invalid";
  if (human_floor !== null && !LEVELS.includes(human_floor)) return "the human raise is invalid";
  if (escalation !== null && (typeof escalation !== "string" || escalation === "")) return "the escalation is invalid";
  return null;
}

// --- The gate (spec 11, row C6)

// Hold codes in the matrix's order. Decisions list reasons in this order.
export const HOLDS = Object.freeze([
  "inputs", "draft", "ci", "grade", "regrade", "product", "giant", "legal", "sdk", "sdk-manual",
  "review", "rendered", "walkthrough", "walkthrough-approval", "checklist", "changes", "mismatch"
]);
const GRADE_STATES = ["not-required", "pending", "current", "unavailable", "exhausted"];
const CI = ["validate-links", "check-duplicates"];
const CHECKS = ["docs-review", "docs-rendered", "docs-consistency", "docs-sdk-snippets", "docs-walkthrough"];
const DECISIVE = ["APPROVED", "CHANGES_REQUESTED"];
export const isTime = (t) => typeof t === "string" && !Number.isNaN(Date.parse(t));

/**
 * The gate decision for one PR head. Pure: every input is a plain snapshot the
 * reconciler read beforehand. Anything unreadable holds `inputs`; nothing
 * missing becomes a pass.
 *
 * @param {{
 *   head: { v: 1, repo: string, pr: number, sha: string },
 *   evaluation_id: string, evaluated_at: string, policy_revision: string,
 *   mode: "report" | "enforce", trial_level?: 1 | 2 | null,
 *   pr: { draft: boolean, fork: boolean, author: { id: number, login: string }, author_write: boolean },
 *   files: { files: object[], complete: boolean },       classify() input
 *   ci: Record<"validate-links" | "check-duplicates", string>,  conclusions on the current merge commit
 *   snapshot: object | null,                             GET /v1/snapshot; null when the ledger is unavailable
 *   labels: { labels: object, problem: string | null },  checkLabels() for this head
 *   related: Record<number, boolean>,                    related PR -> fresh product sign-off
 *   reviews: object[],                                   GitHub's pulls/{n}/reviews, with bodies
 *   threads: Record<string, "open" | "resolved">,        review thread states
 *   teams: { giants: number[], sdk_engineers: number[], legal?: number[] } | null,  live membership
 *   flags: { lv1: boolean, lv2: boolean }                levels qualified for person-free passes
 * }} input
 * @returns {{ decision: object, manual: { review_id: string, product_claim: boolean, sdk_code: boolean } | null,
 *   advisory: string[], notes: string[] }}
 *   `manual` is the validated manual classification for PUT /v1/reviews and the
 *   claims feed. `advisory` lists missing or failed evidence shown to the
 *   human at lv3 and above. `notes` explain the reasons.
 */
export function evaluate(input) {
  const meta = metadata(input);
  const { head } = meta;
  const reasons = new Set();
  const used = new Set();
  const notes = [];
  const advisory = [];
  let evidence_ids = [];
  const result = ({ verdict = null, level = null, route = "normal", manual = null } = {}) => {
    const sorted = HOLDS.filter((h) => reasons.has(h));
    const v = verdict ?? (sorted.length ? "hold" : "pass");
    return {
      decision: {
        ...head,
        evaluation_id: meta.evaluation_id,
        evaluated_at: meta.evaluated_at,
        policy_revision: meta.policy_revision,
        mode: meta.mode,
        level,
        trial_level: meta.trial_level,
        verdict: v,
        reasons: v === "skip" ? ["dependency"] : sorted,
        route,
        review_ids: [...used].sort(),
        evidence_ids: [...evidence_ids].sort()
      },
      manual,
      advisory,
      notes
    };
  };
  const held = (problems) => {
    notes.push(...problems);
    reasons.add("inputs");
    return result();
  };

  // Inputs every PR needs, then the dependency skip.
  const { pr, ci } = input;
  const prProblem = prStateProblem(pr);
  if (!prProblem && pr.draft) reasons.add("draft");
  if (isObject(ci) && !CI.every((name) => ci[name] === "success")) reasons.add("ci");
  const cls = classify(isObject(input.files) ? input.files : {});
  const early = [prProblem, isObject(ci) ? null : "the CI results are unreadable", cls.outcome === "hold" ? cls.detail : null].filter(Boolean);
  if (early.length) return held(early);
  if (cls.outcome === "skip") return reasons.size ? result() : result({ verdict: "skip" });

  const problems = ledgerProblems(input, head);
  if (problems.length) return held(problems);

  // Who counts. Unknown membership already held above.
  const { snapshot, teams } = input;
  const member = (team) => (user) =>
    user.id !== pr.author.id && user.type !== "Bot" && !user.login.endsWith("[bot]") && (teams[team] ?? []).includes(user.id);
  const isGiant = member("giants");
  const isSdk = member("sdk_engineers");
  const isLegal = member("legal");
  const authorised = (r) => isGiant(r.user) || isSdk(r.user) || isLegal(r.user);
  const latest = latestDecisive(input.reviews);
  if (latest.some((r) => r.state === "CHANGES_REQUESTED" && authorised(r))) reasons.add("changes");
  const approvals = latest.filter((r) => r.state === "APPROVED" && authorised(r));
  const current = approvals.filter((r) => r.commit_id === head.sha);
  const need = (code, list, ok) => {
    const found = list.filter(ok);
    for (const r of found) used.add(String(r.id));
    if (!found.length) reasons.add(code);
  };

  const ev = currentEvidence(snapshot.evidence, head, input.threads);
  evidence_ids = Object.values(ev).filter(Boolean).map((e) => `${e.check}:${e.run_id}`);
  if (ev["docs-walkthrough"]?.status === "fail" || ev["docs-sdk-snippets"]?.status === "fail") reasons.add("mismatch");

  // Path rules hold at every level. Site and legal approvals must be on this head.
  if (cls.giant) need("giant", current, (r) => isGiant(r.user));
  if (cls.legal) need("legal", current, (r) => isLegal(r.user));
  if (cls.level === "site") return result({ level: "site" });

  const productSigned = input.labels.labels["product-code-checked"]?.counted === true;
  switch (snapshot.grade_state) {
    case "pending":
      reasons.add("grade");
      return result();
    case "exhausted":
      reasons.add("regrade");
      return result();
    case "not-required":
      return held(["the ledger says no grade is required for a content change"]);
    case "unavailable":
      return manualGrade();
  }

  const grade = snapshot.grade;
  const gradeErrors = validateGrade(grade);
  if (gradeErrors.length) return held(gradeErrors.map((e) => `grade: ${e}`));
  if (grade.repo !== head.repo || grade.pr !== head.pr || grade.sha !== head.sha) return held(["the grade is for another head"]);

  // The SDK reduction stands only on current snippet results or an SDK
  // engineer's hand verification on this head, never on a failed check.
  const snippets = ev["docs-sdk-snippets"];
  const snippetsPass = snippets?.status === "pass";
  const handChecks = current.filter((r) => isSdk(r.user) && parseChecklist(r.body).hand_verified);
  const reducible = snippetsPass || (handChecks.length > 0 && snippets?.status !== "fail");
  const levelInput = {
    grade,
    floor: cls.floor,
    labels: input.labels.labels,
    related: input.related,
    human_floor: snapshot.human_floor,
    escalation: snapshot.escalation_request
  };
  const useHandChecks = () => {
    if (!snippetsPass) for (const r of handChecks) used.add(String(r.id));
  };
  let lv = effectiveLevel(levelInput);
  if (lv.applied.includes("sdk")) {
    if (reducible) useHandChecks();
    else lv = effectiveLevel({ ...levelInput, labels: { ...levelInput.labels, "sdk-code-checked": { counted: false } } });
  }
  if (lv.problem) return held([lv.problem]);
  const level = lv.level;
  if (grade.product_claim && !productSigned) reasons.add("product");

  // An approval on an earlier head survives with its stored snapshot, its
  // grader delta of lv1 and a level at approval at least today's. Never at
  // lv5 or on a manual route, which use only approvals on this head.
  const survives = (r) => {
    const snap = snapshot.approvals.find((a) => isObject(a) && a.review_id === String(r.id));
    const base = grade.approvals.find((a) => a.review_id === String(r.id));
    return (
      snap?.active === true && snap.sha === r.commit_id && snap.reviewer_id === String(r.user.id) &&
      Number.isInteger(snap.level) && snap.level >= level && base?.sha === r.commit_id && base.since_approval_level === 1
    );
  };
  const counted = approvals.filter((r) => r.commit_id === head.sha || survives(r));
  const checklist = (list, sdk) => {
    const eligible = list.filter((r) => (sdk ? isSdk(r.user) : isGiant(r.user) || isSdk(r.user)));
    need(sdk && !eligible.length ? "sdk" : "checklist", eligible, (r) => parseChecklist(r.body).complete);
  };
  const trusted = !pr.fork && pr.author_write;
  let route = "normal";

  const reviewWhy = reviewHold(ev["docs-review"], { sha: head.sha, level });
  if (level <= 2) {
    if (reviewWhy) {
      reasons.add("review");
      notes.push(reviewWhy);
    }
    if (ev["docs-rendered"]?.status !== "pass") reasons.add("rendered");
    const qualified = input.flags[`lv${level}`] === true || meta.trial_level === level;
    if (!trusted || !qualified) need("giant", counted, (r) => isGiant(r.user));
  } else if (level === 3) {
    need("giant", counted, (r) => isGiant(r.user));
  } else if (level === 4) {
    need("sdk", counted, (r) => isSdk(r.user));
    if (!snippetsPass && !handChecks.length) reasons.add("sdk-manual");
    useHandChecks();
  } else if (level === 5 && (!trusted || snapshot.walkthrough_pr_limit)) {
    route = "manual-walkthrough";
    checklist(current, grade.sdk_code);
  } else if (level === 5) {
    const walk = ev["docs-walkthrough"];
    const recorded = walk?.status === "pass" ? Date.parse(walk.completed_at) : null;
    if (recorded === null) reasons.add("walkthrough");
    need("walkthrough-approval", current, (r) => isGiant(r.user) && recorded !== null && Date.parse(r.submitted_at) > recorded);
  } else {
    checklist(counted, grade.sdk_code);
  }

  if (level >= 3) {
    if (reviewWhy) advisory.push(`docs-review: ${reviewWhy}`);
    if (ev["docs-consistency"]?.status !== "pass") advisory.push(`docs-consistency: ${ev["docs-consistency"]?.status ?? "missing"}`);
  }
  if (level === 4 && !snippetsPass) advisory.push(`docs-sdk-snippets: ${snippets?.status ?? "missing"}`);
  return result({ level, route });

  // A terminally unavailable grade: lv6 from one current checklist review
  // that also classifies the PR. No label lowers it.
  function manualGrade() {
    const level = 6;
    const route = "manual-grade";
    const declared = current
      .filter((r) => isGiant(r.user) || isSdk(r.user))
      .map((r) => ({ r, parsed: parseChecklist(r.body) }))
      .filter(({ parsed }) => parsed.manual);
    const kinds = new Set(declared.map(({ parsed }) => JSON.stringify(parsed.manual)));
    if (kinds.size !== 1) {
      if (kinds.size > 1) notes.push("the manual classifications conflict");
      reasons.add("grade");
      return result({ level, route });
    }
    const { product_claim, sdk_code } = declared[0].parsed.manual;
    if (!sdk_code && cls.floor === 4) {
      notes.push("SDK code: no contradicts SDK code in the diff");
      reasons.add("grade");
      return result({ level, route });
    }
    const inRole = declared.filter(({ r }) => (sdk_code ? isSdk(r.user) : isGiant(r.user)));
    const qualifying = inRole.filter(({ parsed }) => parsed.complete);
    if (!qualifying.length) {
      reasons.add(inRole.length ? "checklist" : sdk_code ? "sdk" : "giant");
      return result({ level, route });
    }
    for (const { r } of qualifying) used.add(String(r.id));
    if (product_claim && !productSigned) reasons.add("product");
    const manual = { review_id: String(qualifying[0].r.id), product_claim, sdk_code };
    return result({ level, route, manual });
  }
}

/**
 * The check conclusion: report mode is always neutral. In enforce mode a hold
 * is a failure, never neutral.
 */
export function conclusion(decision) {
  if (decision.mode === "report") return "neutral";
  return { pass: "success", hold: "failure", skip: "skipped" }[decision.verdict];
}

const FIELD = /^(Plan|Environment|Accounts|Product claim|SDK code|SDK snippets):(.*)$/;
const TASK = /^[-*+]\s+\[([ xX])\](.*)$/;
const FENCE = /^(`{3,}|~{3,})/;

/**
 * The checklist in an approving review body (spec 11, "lv6 checklist"), the
 * manual classification lines and the SDK hand check line. Quoted lines and
 * fenced blocks are ignored. Checks completion, not truth.
 * @param {unknown} body
 * @returns {{ complete: boolean, manual: { product_claim: boolean, sdk_code: boolean } | null, hand_verified: boolean }}
 */
export function parseChecklist(body) {
  const counts = {};
  const values = {};
  let done = 0;
  let open = 0;
  let fence = null;
  for (const raw of typeof body === "string" ? body.split(/\r?\n/) : []) {
    const line = raw.trim();
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (line.startsWith(">")) continue;
    const field = FIELD.exec(line);
    if (field) {
      counts[field[1]] = (counts[field[1]] ?? 0) + 1;
      values[field[1]] = field[2].trim();
      continue;
    }
    const task = TASK.exec(line);
    if (task?.[1] === " ") open++;
    else if (task?.[2].trim()) done++;
  }
  const once = (name) => (counts[name] === 1 && values[name] !== "" ? values[name] : null);
  const yesNo = (name) => ({ yes: true, no: false })[once(name)] ?? null;
  const product_claim = yesNo("Product claim");
  const sdk_code = yesNo("SDK code");
  return {
    complete: ["Plan", "Environment", "Accounts"].every(once) && done > 0 && open === 0,
    manual: product_claim === null || sdk_code === null ? null : { product_claim, sdk_code },
    hand_verified: once("SDK snippets") === "checked by hand"
  };
}

function metadata(input) {
  if (!isObject(input)) throw new TypeError("evaluate needs an input object");
  const { head, evaluation_id, evaluated_at, policy_revision, mode, trial_level = null } = input;
  if (!isObject(head) || head.v !== 1 || !REPO.test(head.repo ?? "") || !isPositive(head.pr) || !SHA.test(head.sha ?? "")) {
    throw new TypeError("head must be a contract Head");
  }
  if (typeof evaluation_id !== "string" || evaluation_id === "") throw new TypeError("evaluation_id is required");
  if (!isTime(evaluated_at)) throw new TypeError("evaluated_at must be a UTC time");
  if (typeof policy_revision !== "string" || policy_revision === "") throw new TypeError("policy_revision is required");
  if (mode !== "report" && mode !== "enforce") throw new TypeError("mode must be report or enforce");
  if (![null, 1, 2].includes(trial_level)) throw new TypeError("trial_level must be 1, 2 or null");
  if (trial_level !== null && mode !== "report") throw new TypeError("a trial comparison runs in report mode only");
  return { head: { v: 1, repo: head.repo, pr: head.pr, sha: head.sha }, evaluation_id, evaluated_at, policy_revision, mode, trial_level };
}

function prStateProblem(pr) {
  const ok =
    isObject(pr) && typeof pr.draft === "boolean" && typeof pr.fork === "boolean" && typeof pr.author_write === "boolean" &&
    isPositive(pr.author?.id);
  return ok ? null : "the PR state or author role is unreadable";
}

function ledgerProblems(input, head) {
  const { snapshot: s, teams, labels, reviews, threads, related, flags } = input;
  const problems = [];
  if (!isObject(s)) problems.push("the ledger snapshot is unavailable");
  else {
    if (s.repo !== head.repo || s.pr !== head.pr || s.sha !== head.sha) problems.push("the snapshot is for another head");
    if (!GRADE_STATES.includes(s.grade_state)) problems.push("the grade state is unknown");
    if (!Array.isArray(s.evidence) || !Array.isArray(s.approvals)) problems.push("the snapshot's evidence or approvals are unreadable");
    if (typeof s.walkthrough_pr_limit !== "boolean" || !("human_floor" in s) || !("escalation_request" in s)) {
      problems.push("the snapshot's raises and walkthrough budget are unreadable");
    }
  }
  const ids = (list) => Array.isArray(list) && list.every(isPositive);
  if (!isObject(teams) || !ids(teams.giants) || !ids(teams.sdk_engineers) || !(teams.legal === undefined || ids(teams.legal))) {
    problems.push("team membership is unavailable");
  }
  if (!isObject(labels) || !isObject(labels.labels) || labels.problem) problems.push(`labels: ${labels?.problem ?? "unreadable"}`);
  if (!Array.isArray(reviews) || !reviews.every(validReview)) problems.push("the review list is unreadable");
  if (!isObject(threads)) problems.push("the review thread states are unreadable");
  if (!isObject(related)) problems.push("the related PR sign-offs are unreadable");
  if (!isObject(flags) || typeof flags.lv1 !== "boolean" || typeof flags.lv2 !== "boolean") problems.push("the rollout flags are unreadable");
  return problems;
}

function validReview(r) {
  if (!isObject(r) || !(isPositive(r.id) || (typeof r.id === "string" && r.id !== "")) || typeof r.state !== "string") return false;
  if (!isPositive(r.user?.id) || typeof r.user.login !== "string") return false;
  if (!(r.body === null || r.body === undefined || typeof r.body === "string")) return false;
  return !DECISIVE.includes(r.state) || (SHA.test(r.commit_id ?? "") && isTime(r.submitted_at));
}

/**
 * True when the review is an approval and its reviewer's latest
 * non-dismissed decisive review: an active approval. Shared by the reconciler
 * and the ledger's review snapshots (row C7), which must agree.
 */
export function activeApproval(review, reviews) {
  if (review.state !== "APPROVED") return false;
  const mine = reviews.filter((r) => r.user.id === review.user.id && DECISIVE.includes(r.state));
  const latest = mine.reduce((a, b) => (Date.parse(b.submitted_at) >= Date.parse(a.submitted_at) ? b : a));
  return latest.id === review.id;
}

// Each reviewer's latest non-dismissed decisive review. A later comment does not replace it.
function latestDecisive(reviews) {
  const latest = new Map();
  for (const r of reviews) {
    if (!DECISIVE.includes(r.state)) continue;
    const before = latest.get(r.user.id);
    if (!before || Date.parse(r.submitted_at) >= Date.parse(before.submitted_at)) latest.set(r.user.id, r);
  }
  return [...latest.values()];
}

// The one current aggregate per verifier on this head, or null. Anything
// malformed, duplicated or for another head is missing, never a pass.
function currentEvidence(list, head, threads) {
  const out = {};
  for (const check of CHECKS) {
    const found = list.filter((e) => isObject(e) && e.check === check && e.repo === head.repo && e.pr === head.pr && e.sha === head.sha);
    const e = found.length === 1 && evidenceOk(found[0]) ? found[0] : null;
    out[check] = e && check === "docs-review" ? reconcileThreads(e, threads) : e;
  }
  return out;
}

function evidenceOk(e) {
  if (e.check === "docs-review") return validateEvidence(e).length === 0;
  if (e.check === "docs-consistency") return validateConsistencyEvidence(e).length === 0;
  const finished = e.status === "pass" || e.status === "fail";
  return (
    e.v === 1 && e.unit === "pr" && STATUSES.includes(e.status) && RUN_ID.test(e.run_id ?? "") &&
    Array.isArray(e.reservation_ids) && (!finished || isTime(e.completed_at))
  );
}
