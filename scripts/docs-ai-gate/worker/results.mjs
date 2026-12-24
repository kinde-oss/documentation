// Grades in the docs-ai-gate ledger (row B4): grade intents, the trusted grade
// publisher, and the snapshot and claims reads.
// Spec: planning/docs-pr-automation/specs/01-grader.md
// Contract: planning/docs-pr-automation/contract.md#ledger-service, #checks-and-outputs, #event-flow
//
// - recordIntent stores a head's classification and its automatic grade
//   intent, ready after the quiet period. drainGrades plans every open grade
//   intent (scripts/docs-gate/intents.mjs) and dispatches docs-grade.yml on
//   main. A giant's /docs-ai regrade, recorded by commands.mjs, is copied in
//   as its own intent. Reserve rechecks every spending rule when the job runs.
// - publishGrade accepts a Grade only from docs-grade.yml, for the PR's
//   current head, from a settled successful grade run of that head whose every
//   call reported the pinned model. It stores the grade once per reservation
//   and publishes the `docs-grade` check through the App, advisory (neutral)
//   in this phase. A newer request's grade is never replaced by a late one.
// - readSnapshot and readClaims read for the gate and the local product check.
//   A store or GitHub failure throws: never an empty answer.
//
// Row C7 adds evidence publication, review snapshots, gate decisions, label
// heads and the related-PR reverse index (the section before the reads).

import {validateConsistencyEvidence, verifyConsistencySettlements} from "../../docs-gate/consistency.mjs";
import {activeApproval, conclusion, HOLDS, parseChecklist} from "../../docs-gate/evaluate.mjs";
import {validateGrade} from "../../docs-gate/grade.mjs";
import {gradeState, planGrade} from "../../docs-gate/intents.mjs";
import {confirmRecording} from "../../docs-gate/recordings.mjs";
import {
  REPO as REPO_NAME,
  REQUEST,
  SHA as FULL_SHA,
  STATUSES,
  isObject,
  isPositive,
  isText,
  unknownFields,
  validateEvidence,
  verifyAttempt,
  verifySettlements
} from "../../docs-gate/review.mjs";
import {
  CHECK as WALKTHROUGH_CHECK,
  aggregate,
  pageState,
  planWalkthrough,
  validatePageEvidence,
  walkthroughPages
} from "../../docs-gate/walkthrough.mjs";
import {GATE_MODES, PINNED_MODEL} from "../policy.mjs";
import {prBudget, statement} from "./reserve.mjs";

export const GRADE_CHECK = "docs-grade";
export const GRADE_WORKFLOW = "docs-grade.yml";
// Field order of a stored Grade, so a repeat compares as text.
const GRADE_FIELDS = [
  "v",
  "repo",
  "pr",
  "sha",
  "base_sha",
  "reservation_id",
  "raw_level",
  "non_sdk_level",
  "sdk_code",
  "risks",
  "product_claim",
  "related_prs",
  "reasons",
  "approvals"
];
const MINUTE_MS = 60 * 1000;
const HEAD = "repo = :repo AND pr = :pr AND sha = :sha";
// A giant's accepted /docs-ai regrade becomes a grade intent once.
const IMPORT_REGRADES = `
  INSERT INTO grade_intents (repo, pr, sha, request, actor, attempt, state, ready_at, created_at, updated_at)
  SELECT repo, pr, sha, request, actor, 1, 'waiting', created_at, created_at, :now
  FROM command_intents WHERE repo = :repo AND kind = 'grade' AND outcome = 'intent'
  ON CONFLICT DO NOTHING`;

// --- Intents

// head: {repo, pr, sha}; facts: {grade_required, sdk_floor}. Returns
// {state: "recorded" | "not-required", ready_at?}. Repeating it for the same
// head changes nothing: a repeated ready event is not a new request. An intent
// dropped because the PR closed or moved on waits again when that head returns
// (row X1), and reserve still refuses a grade that already ran.
export async function recordIntent(db, policy, head, facts, {now = Date.now} = {}) {
  const at = now();
  const params = {
    ...head,
    grade_required: facts.grade_required ? 1 : 0,
    sdk_floor: facts.sdk_floor ? 1 : 0,
    now: iso(at),
    ready_at: iso(at + policy.limits.quiet_period_minutes * MINUTE_MS)
  };
  const [, , read] = await db.batch([
    statement(
      db,
      `INSERT INTO head_facts (repo, pr, sha, grade_required, sdk_floor, recorded_at)
       VALUES (:repo, :pr, :sha, :grade_required, :sdk_floor, :now) ON CONFLICT DO NOTHING`,
      params
    ),
    statement(
      db,
      `INSERT INTO grade_intents (repo, pr, sha, request, actor, attempt, state, ready_at, created_at, updated_at)
       SELECT :repo, :pr, :sha, 'auto', NULL, 1, 'waiting', :ready_at, :now, :now
       WHERE (SELECT grade_required FROM head_facts WHERE ${HEAD}) = 1
       ON CONFLICT (repo, pr, sha, request) DO UPDATE SET attempt = 1, state = 'waiting', reason = NULL,
         ready_at = excluded.ready_at, dispatched_at = NULL, dispatches = 0, updated_at = excluded.updated_at
       WHERE grade_intents.state = 'dropped' AND grade_intents.reason IN ('closed', 'stale')`,
      params
    ),
    statement(db, `SELECT ready_at FROM grade_intents WHERE ${HEAD} AND request = 'auto'`, params)
  ]);
  const row = read.results[0];
  return row ? {state: "recorded", ready_at: row.ready_at} : {state: "not-required"};
}

// Plan every open grade intent and act on it. deps: {db, app, repository}.
// A PR whose GitHub facts cannot be read is left for the next tick.
export async function drainGrades({db, app, repository}, policy, {now = Date.now} = {}) {
  const at = now();
  const nowIso = iso(at);
  await statement(db, IMPORT_REGRADES, {repo: repository, now: nowIso}).run();
  const {results: rows} = await db
    .prepare(
      `SELECT * FROM grade_intents WHERE repo = ?1 AND state IN ('waiting', 'dispatched')
       ORDER BY created_at, pr, sha, request`
    )
    .bind(repository)
    .all();
  if (!rows.length) return [];
  let paused;
  try {
    paused = await app.paused();
  } catch {
    return [];
  }
  const prs = new Map();
  const steps = [];
  for (const row of rows) {
    if (!prs.has(row.pr))
      prs.set(
        row.pr,
        prFacts(app, row.pr).catch(() => null)
      );
    const pr = await prs.get(row.pr);
    if (!pr) continue;
    const plan = planGrade(toIntent(row), await intentFacts(db, policy, row, pr, paused, at));
    steps.push({pr: row.pr, sha: row.sha, request: row.request, ...plan});
    await act(db, app, row, plan, nowIso);
  }
  return steps;
}

export async function prFacts(app, number) {
  const pr = await app.pullRequest(number);
  const roles = await app.roles(pr.author.login);
  return {open: pr.open, draft: pr.draft, head_sha: pr.head_sha, outside: !roles.staff && !roles.write};
}

async function intentFacts(db, policy, row, pr, paused, at) {
  const params = pick(row, ["repo", "pr", "sha", "request", "attempt", "dispatched_at"]);
  const f = await statement(
    db,
    `SELECT
       EXISTS (SELECT 1 FROM grades WHERE ${HEAD}) AS graded,
       (SELECT grade_required FROM head_facts WHERE ${HEAD}) AS grade_required,
       (SELECT COUNT(*) FROM runs WHERE scope = 'live' AND repo = :repo AND pr = :pr
          AND kind = 'grade' AND request = 'auto' AND attempt = 1) AS auto_grades,
       EXISTS (SELECT 1 FROM approvals WHERE ${HEAD}) AS approved`,
    params
  ).first();
  return {
    now: at,
    paused,
    pr: {...pr, approved: f.approved === 1},
    head: f.grade_required === null ? null : {grade_required: f.grade_required === 1},
    graded: f.graded === 1,
    auto_grades: f.auto_grades,
    grade_limit: policy.limits.automatic_grades_per_pr,
    retries: policy.limits.automatic_retries,
    // Only a dispatched intent has a job in the ledger to watch.
    job: row.state === "dispatched" ? await jobFacts(db, params, at) : NO_JOB
  };
}

const NO_JOB = Object.freeze({run: null, queued: false, refused: null});

// The dispatched attempt in the ledger: its run, its queue entry, or the
// latest reserve decision since the dispatch.
async function jobFacts(db, params, at) {
  const key = `${HEAD} AND kind = 'grade' AND request = :request AND unit = 'pr' AND attempt = :attempt`;
  const [job, runs] = await db.batch([
    statement(
      db,
      `SELECT
         EXISTS (SELECT 1 FROM queue WHERE scope = 'live' AND ${key}) AS queued,
         (SELECT outcome FROM reserve_decisions WHERE scope = 'live' AND decided_at >= :dispatched_at
            AND json_extract(request_key, '$.repo') = :repo AND json_extract(request_key, '$.pr') = :pr
            AND json_extract(request_key, '$.sha') = :sha AND json_extract(request_key, '$.kind') = 'grade'
            AND json_extract(request_key, '$.request') = :request
            AND json_extract(request_key, '$.attempt') = :attempt
          ORDER BY decided_at DESC, decision_id DESC LIMIT 1) AS decision`,
      params
    ),
    statement(
      db,
      `SELECT ended_at, expires_at, outcome, calls FROM runs WHERE scope = 'live' AND ${key}`,
      params
    )
  ]);
  const {queued, decision} = job.results[0];
  const run = runs.results[0];
  return {
    run: run && {
      ended: run.ended_at !== null,
      expired: run.expires_at <= iso(at),
      outcome: run.outcome,
      mismatch: otherModel(parseCalls(run.calls))
    },
    queued: queued === 1,
    refused: decision && !["allowed", "queued"].includes(decision) ? decision : null
  };
}

// Whether this exact grade attempt is one the ledger dispatched and is waiting
// for, or gave up on because Actions was slow to start it.
export async function gradeSent(db, request) {
  const row = await statement(
    db,
    `SELECT 1 AS sent FROM grade_intents WHERE ${HEAD} AND request = :request
       AND actor IS :actor AND attempt = :attempt
       AND (state = 'dispatched' OR (state = 'done' AND reason = 'not-started'))`,
    request
  ).first();
  return row !== null;
}

// Write the plan, guarded by the row's last update, so two drains never
// dispatch the same intent twice.
async function act(db, app, row, plan, nowIso) {
  const guard = {
    ...pick(row, ["repo", "pr", "sha", "request", "state", "updated_at"]),
    now: nowIso
  };
  const where = `${HEAD} AND request = :request AND state = :state AND updated_at = :updated_at`;
  if (plan.action === "dispatch") {
    const {meta} = await statement(
      db,
      `UPDATE grade_intents SET state = 'dispatched', attempt = :attempt, reason = :reason,
         dispatched_at = :now, updated_at = :now,
         dispatches = CASE WHEN attempt = :attempt THEN dispatches + 1 ELSE 1 END
       WHERE ${where}`,
      {...guard, attempt: plan.attempt, reason: plan.reason}
    ).run();
    if (meta.changes !== 1) return;
    const inputs = {
      pr: String(row.pr),
      sha: row.sha,
      request: row.request,
      attempt: String(plan.attempt)
    };
    if (row.actor !== null) inputs.actor = row.actor;
    try {
      await app.dispatchWorkflow(GRADE_WORKFLOW, inputs);
    } catch {
      // Not dispatched: sent again once the dispatch lease lapses.
    }
    return;
  }
  if (plan.action === "wait" && !plan.requeue) {
    await statement(
      db,
      `UPDATE grade_intents SET reason = :reason WHERE ${where} AND reason IS NOT :reason`,
      {...guard, reason: plan.reason}
    ).run();
    return;
  }
  if (plan.action === "wait") {
    await statement(
      db,
      `UPDATE grade_intents SET state = 'waiting', reason = :reason, ready_at = :ready_at,
         dispatches = 0, updated_at = :now
       WHERE ${where}`,
      {...guard, reason: plan.reason, ready_at: iso(plan.ready_at)}
    ).run();
    return;
  }
  await statement(
    db,
    `UPDATE grade_intents SET state = :next, reason = :reason, updated_at = :now WHERE ${where}`,
    {...guard, next: plan.action === "drop" ? "dropped" : "done", reason: plan.reason}
  ).run();
}

function toIntent(row) {
  return {
    request: row.request,
    sha: row.sha,
    state: row.state,
    ready_at: Date.parse(row.ready_at),
    dispatched_at: row.dispatched_at === null ? null : Date.parse(row.dispatched_at),
    dispatches: row.dispatches,
    attempt: row.attempt
  };
}

// --- The grade publisher

// POST /v1/results with a Grade. Returns {status, body}. GitHub failures throw.
export async function publishGrade({db, app, repository}, grade, {now = Date.now} = {}) {
  const errors = validateGrade(grade);
  if (errors.length || grade.repo !== repository) {
    return {status: 400, body: {state: "refused", reason: "invalid-request", errors}};
  }
  const run = await db
    .prepare("SELECT * FROM runs WHERE reservation_id = ?1")
    .bind(grade.reservation_id)
    .first();
  const why = provenance(run, grade);
  if (why) return {status: 409, body: {state: "refused", reason: why.reason, message: why.message}};

  const live = await app.pullRequest(grade.pr);
  const params = {...pick(grade, ["repo", "pr", "sha"]), started_at: run.started_at};
  const newer = await statement(
    db,
    `SELECT 1 AS newer FROM grades WHERE ${HEAD} AND started_at > :started_at`,
    params
  ).first();
  if (!live.open || live.head_sha !== grade.sha || newer) {
    const message = newer ? "a newer request's grade is published" : "the head moved on";
    return {status: 409, body: {state: "refused", reason: "stale-commit", message}};
  }

  const text = JSON.stringify(Object.fromEntries(GRADE_FIELDS.map((k) => [k, grade[k]])));
  const nowIso = iso(now());
  const store = {
    ...params,
    reservation_id: grade.reservation_id,
    grade: text,
    product_claim: grade.product_claim ? 1 : 0,
    now: nowIso
  };
  const [, read, claim] = await db.batch([
    statement(
      db,
      `INSERT INTO grades (reservation_id, repo, pr, sha, grade, product_claim, started_at, stored_at)
       VALUES (:reservation_id, :repo, :pr, :sha, :grade, :product_claim, :started_at, :now)
       ON CONFLICT DO NOTHING`,
      store
    ),
    statement(db, "SELECT * FROM grades WHERE reservation_id = :reservation_id", store),
    // Claim the publication, so concurrent repeats publish one check run.
    statement(
      db,
      `UPDATE grades SET published_at = :now
       WHERE reservation_id = :reservation_id AND published_at IS NULL AND grade = :grade`,
      store
    )
  ]);
  const stored = read.results[0];
  if (stored.grade !== text) {
    return {
      status: 409,
      body: {
        error: "conflict",
        message: `${grade.reservation_id} is already stored with another grade`
      }
    };
  }
  const answer = (checkRunId, repeated) => ({
    status: 200,
    body: {
      state: "published",
      reservation_id: grade.reservation_id,
      check_run_id: checkRunId,
      repeated
    }
  });
  if (claim.meta.changes !== 1) return answer(stored.check_run_id, true);

  let check;
  try {
    check = await app.createCheckRun(checkRun(grade, run, nowIso));
  } catch (err) {
    await statement(
      db,
      "UPDATE grades SET published_at = NULL WHERE reservation_id = :reservation_id AND check_run_id IS NULL",
      store
    ).run();
    throw err;
  }
  await db
    .prepare("UPDATE grades SET check_run_id = ?2 WHERE reservation_id = ?1")
    .bind(grade.reservation_id, check.id)
    .run();
  return answer(check.id, false);
}

// Why this run cannot vouch for the grade, or null. Only a settled, successful
// grade run of the same head, with known usage and the pinned model on every
// call, recorded with its prompt revision.
function provenance(run, grade) {
  const no = (reason, message) => ({reason, message});
  if (!run || run.scope !== "live" || run.kind !== "grade") {
    return no("invalid-request", "the reservation is not a grade run");
  }
  if (run.repo !== grade.repo || run.pr !== grade.pr || run.sha !== grade.sha) {
    return no("invalid-request", "the reservation is for another head");
  }
  if (run.ended_at === null) return no("invalid-request", "the grade run has not settled");
  const calls = parseCalls(run.calls);
  if (otherModel(calls)) return no("model", `a call did not report ${PINNED_MODEL}`);
  if (run.outcome !== "succeeded" || !calls?.length) {
    return no("invalid-request", `the grade run ended ${run.outcome}`);
  }
  if (run.requested_model !== PINNED_MODEL || !run.prompt_revision) {
    return no("invalid-request", "the grade run has no recorded model or prompt revision");
  }
  return null;
}

function checkRun(grade, run, nowIso) {
  const yes = (b) => (b ? "yes" : "no");
  const calls = parseCalls(run.calls).length;
  const summary = [
    `Raw level lv${grade.raw_level}, lv${grade.non_sdk_level} without the SDK change. Advisory: it does not control merging.`,
    "",
    `- SDK code: ${yes(grade.sdk_code)}`,
    `- Risks: ${grade.risks.length ? grade.risks.join(", ") : "none"}`,
    `- Product claim: ${yes(grade.product_claim)}`,
    `- Related PRs: ${grade.related_prs === null ? "unknown" : grade.related_prs.map((n) => `#${n}`).join(", ") || "none"}`,
    `- Model: ${PINNED_MODEL} on all ${calls} call${calls === 1 ? "" : "s"}`,
    `- Prompt revision: ${run.prompt_revision}`,
    `- Policy revision: ${run.policy_revision}`,
    `- Reservation: ${grade.reservation_id}`,
    "",
    "The Grade JSON is in this check's details."
  ].join("\n");
  return {
    name: GRADE_CHECK,
    head_sha: grade.sha,
    external_id: grade.reservation_id,
    status: "completed",
    conclusion: "neutral",
    completed_at: nowIso,
    output: {title: `Raw grade lv${grade.raw_level}`, summary, text: JSON.stringify(grade)}
  };
}

// --- Evidence, review snapshots and gate decisions (row C7)
//
// - publishEvidence accepts a verifier's Evidence only from its producer
//   workflow on main, for the PR's current head and the caller's own run. A
//   pass or fail from a paid check must be backed by settled, successful runs
//   on the pinned model (review.mjs verifySettlements, consistency.mjs
//   verifyConsistencySettlements). The newest run of a check on a head wins:
//   a late completion of an older run is ignored. Publishes the named check.
// - storeReview (PUT /v1/reviews) upserts one ApprovalSnapshot by review ID
//   after rereading the review on GitHub. The level and approved SHA recorded
//   first are kept on edits; active state and manual classification follow
//   GitHub. A manual classification needs a complete checklist from an
//   eligible non-author on the current head.
// - publishDecision (POST /v1/decisions) appends each distinct evaluation and
//   publishes the docs-gate check for the active one only: no trial, the
//   current policy revision and the current gate mode. A decision evaluated
//   before the one shown, or before the head was marked pending, is not shown.
// - gateInputs fills the snapshot's evidence, human raises and automatic
//   escalation. readLabelHeads, linkRelated and dependents keep the label
//   head records and the related-PR reverse index.

export const GATE_CHECK = "docs-gate";
export const GATE_WORKFLOW = "docs-gate.yml";
// The workflow on main that publishes each verifier, its trigger, and how a
// pass or fail is checked against the ledger. docs-walkthrough is not here: its
// pages arrive one by one and the ledger builds the aggregate (row D3, below).
export const EVIDENCE_PRODUCERS = Object.freeze({
  "docs-review": {
    workflow: "docs-review.yml",
    event: "workflow_dispatch",
    validate: validateEvidence,
    verify: verifySettlements
  },
  "docs-consistency": {
    workflow: "docs-review.yml",
    event: "workflow_dispatch",
    validate: validateConsistencyEvidence,
    verify: verifyConsistencySettlements
  },
  // Model-free: no reservation. The run ID is the docs-rendered run the
  // trusted post workflow validated.
  "docs-rendered": {
    workflow: "docs-rendered-post.yml",
    event: "workflow_run",
    validate: (e) => plainEvidenceErrors(e, {paid: false}),
    verify: () => []
  },
  "docs-sdk-snippets": {
    workflow: "docs-sdk-snippets.yml",
    event: "workflow_dispatch",
    validate: (e) => plainEvidenceErrors(e, {paid: true}),
    verify: (e, runs) => kindSettlements(e, runs, "sdk-method-check")
  }
});
const EVIDENCE_FIELDS = [
  "v", "repo", "pr", "sha", "check", "request", "unit", "run_id",
  "reservation_ids", "status", "reason", "completed_at"
];
const RUN = /^[1-9]\d{0,15}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LEVELS = [1, 2, 3, 4, 5, 6];
const LEVEL_LABEL = /^lv([1-6])$/;

// POST /v1/results with an Evidence. caller: the verified Actions caller.
// Returns {status, body}. GitHub failures throw.
export async function publishEvidence({db, app, repository}, evidence, caller, {now = Date.now} = {}) {
  const check = evidence?.check;
  const producer = Object.hasOwn(EVIDENCE_PRODUCERS, check) ? EVIDENCE_PRODUCERS[check] : null;
  if (!producer) return refusal(400, "invalid-request", `unknown check ${JSON.stringify(check)}`);
  if (caller.type !== "actions" || caller.workflow !== producer.workflow || caller.event_name !== producer.event) {
    return refusal(403, "not-trusted", `${check} is published only by ${producer.workflow}`);
  }
  const errors = producer.validate(evidence);
  if (errors.length || evidence.repo !== repository) {
    return {status: 400, body: {state: "refused", reason: "invalid-request", errors}};
  }
  // A dispatched producer publishes its own run's result, never another's.
  if (producer.event === "workflow_dispatch" && evidence.run_id !== caller.run_id) {
    return refusal(400, "invalid-request", "the evidence is for another run");
  }
  const live = await app.pullRequest(evidence.pr);
  if (!live.open || live.head_sha !== evidence.sha) return refusal(409, "stale-commit", "the head moved on");

  if (evidence.status === "pass" || evidence.status === "fail") {
    const runs = await runsFor(db, evidence.reservation_ids);
    const problems = producer.verify(evidence, runs);
    if (problems.length) {
      return {status: 409, body: {state: "refused", reason: "unverified", errors: problems}};
    }
  }

  const params = evidenceRow(evidence, caller.run_attempt ?? 1, now());
  const text = params.evidence;
  const where = `${HEAD} AND check_name = :check_name`;
  const newest = await statement(db, `SELECT MAX(run_id) AS run_id FROM evidence WHERE ${where}`, params).first("run_id");
  if (newest !== null && newest > params.run_id) {
    return refusal(409, "superseded", "a newer request's result is stored");
  }
  const stored = await statement(db, `SELECT * FROM evidence WHERE ${where} AND run_id = :run_id`, params).first();
  let repeated = false;
  if (stored && stored.evidence === text) {
    repeated = true;
  } else if (stored) {
    const replaces =
      params.run_attempt > stored.run_attempt ||
      (params.run_attempt === stored.run_attempt && stored.status === "pending");
    if (!replaces) return refusal(409, "conflict", "this run already published another result");
    await statement(
      db,
      `UPDATE evidence SET run_attempt = :run_attempt, request = :request, status = :status,
         evidence = :evidence, stored_at = :now, check_run_id = NULL
       WHERE ${where} AND run_id = :run_id`,
      params
    ).run();
  } else {
    await statement(db, INSERT_EVIDENCE, params).run();
  }
  const done = (checkRunId) => ({
    status: 200,
    body: {state: "published", check, run_id: evidence.run_id, check_run_id: checkRunId, repeated}
  });
  if (repeated && stored.check_run_id !== null) return done(stored.check_run_id);
  return done(await showEvidence({db, app}, evidence, params));
}

const INSERT_EVIDENCE = `
  INSERT INTO evidence (repo, pr, sha, check_name, run_id, run_attempt, request, status, evidence, stored_at)
  VALUES (:repo, :pr, :sha, :check_name, :run_id, :run_attempt, :request, :status, :evidence, :now)`;

// One `evidence` row. Keys are sorted, so a repeat compares as text.
function evidenceRow(evidence, runAttempt, at) {
  return {
    ...pick(evidence, ["repo", "pr", "sha", "request", "status"]),
    check_name: evidence.check,
    run_id: Number(evidence.run_id),
    run_attempt: runAttempt,
    evidence: JSON.stringify(Object.fromEntries(Object.keys(evidence).sort().map((k) => [k, evidence[k]]))),
    now: iso(at)
  };
}

// Publish stored evidence as its named check. Returns the check run ID.
async function showEvidence({db, app}, evidence, row) {
  const run = await app.createCheckRun(evidenceCheckRun(evidence, row.now));
  await statement(
    db,
    `UPDATE evidence SET check_run_id = :check_run_id
     WHERE ${HEAD} AND check_name = :check_name AND run_id = :run_id AND evidence = :evidence`,
    {...row, check_run_id: run.id}
  ).run();
  return run.id;
}

// Docs-rendered and docs-sdk-snippets Evidence: the contract shape without
// the review record. Model-free checks carry no reservation.
function plainEvidenceErrors(e, {paid}) {
  if (!isObject(e)) return ["the evidence is not an object"];
  const errors = unknownFields(e, EVIDENCE_FIELDS);
  for (const k of EVIDENCE_FIELDS) if (!Object.hasOwn(e, k)) errors.push(`${k} is required`);
  if (e.v !== 1) errors.push("unrecognised version");
  if (!REPO_NAME.test(e.repo ?? "") || !isPositive(e.pr) || !FULL_SHA.test(e.sha ?? "")) {
    errors.push("repo, pr or sha is malformed");
  }
  if (!REQUEST.test(e.request ?? "")) errors.push("request is malformed");
  if (e.unit !== "pr") errors.push("unit must be pr");
  if (!RUN.test(e.run_id ?? "")) errors.push("run_id must be an Actions run ID");
  const rids = Array.isArray(e.reservation_ids) && e.reservation_ids.every((r) => isText(r));
  if (!rids) errors.push("reservation_ids must be a list of reservation IDs");
  else if (!paid && e.reservation_ids.length) errors.push("a model-free check has no reservations");
  if (!STATUSES.includes(e.status)) errors.push("status is not a known status");
  if (typeof e.reason !== "string") errors.push("reason must be text");
  if (!(e.completed_at === null || UTC.test(e.completed_at ?? ""))) errors.push("completed_at must be null or a UTC time");
  if ((e.status === "pass" || e.status === "fail") && e.completed_at === null) errors.push(`a ${e.status} needs completed_at`);
  return errors;
}

// Every reservation is a settled, successful run of `kind` on this head with
// every call on the pinned model. A paid pass needs at least one.
function kindSettlements(e, runs, kind) {
  if (e.status === "pass" && !e.reservation_ids.length) return [`a pass needs its ${kind} attempt`];
  const errors = [];
  for (const rid of e.reservation_ids) {
    const run = runs.find((r) => r.reservation_id === rid);
    if (!run) {
      errors.push(`${rid} has no ledger run`);
      continue;
    }
    if (run.repo !== e.repo || run.pr !== e.pr || run.sha !== e.sha) errors.push(`${rid} ran on another head`);
    if (run.kind !== kind) errors.push(`${rid}: a ${run.kind} run cannot supply ${e.check}`);
    if (run.requested_model !== PINNED_MODEL) errors.push(`${rid} requested ${run.requested_model}`);
    const attempt = {reservation_id: rid, prompt_revision: run.prompt_revision, settlement: run.settlement};
    errors.push(...verifyAttempt(attempt, rid).map((p) => `${rid}: ${p}`));
  }
  return errors;
}

// Contract Run records for the reservations, from the ledger, never the caller.
async function runsFor(db, ids) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const reads = await db.batch(unique.map((id) => db.prepare("SELECT * FROM runs WHERE reservation_id = ?1").bind(id)));
  const rows = reads.map((r) => r.results[0]).filter((row) => row?.scope === "live");
  return rows.map((row) => ({
      reservation_id: row.reservation_id,
      repo: row.repo,
      pr: row.pr,
      sha: row.sha,
      kind: row.kind,
      round: row.round,
      requested_model: row.requested_model,
      prompt_revision: row.prompt_revision,
      settlement:
        row.ended_at === null
          ? null
          : {
              reservation_id: row.reservation_id,
              used_usd_micros: row.used_usd_micros,
              calls: parseCalls(row.calls),
              outcome: row.outcome
            }
  }));
}

const CONCLUSIONS = {pass: "success", fail: "failure", missing: "neutral", unsupported: "neutral"};

function evidenceCheckRun(e, nowIso) {
  const base = {name: e.check, head_sha: e.sha, external_id: `${e.check}:${e.run_id}`};
  const output = {
    title: `${e.check}: ${e.status}`,
    summary: [
      `Status: ${e.status}${e.reason ? `. ${e.reason}` : ""}`,
      `Request: ${e.request}, run ${e.run_id}`,
      `Paid attempts: ${e.reservation_ids.length ? e.reservation_ids.join(", ") : "none"}`,
      "",
      "The Evidence JSON is in this check's details."
    ].join("\n"),
    text: JSON.stringify(e)
  };
  if (e.status === "pending") return {...base, status: "in_progress", output};
  return {...base, status: "completed", conclusion: CONCLUSIONS[e.status], completed_at: nowIso, output};
}

// The PR's newest accepted walkthrough request, read where A6 records it, so a
// newer request supersedes older evidence at once. Comment IDs increase.
const NEWEST_WALKTHROUGH = `(SELECT request FROM command_intents WHERE repo = :repo AND pr = :pr
  AND kind = 'walkthrough' AND outcome = 'intent' ORDER BY CAST(substr(request, 9) AS INTEGER) DESC LIMIT 1)`;

// The current result of each check on a head: its newest run.
async function currentEvidence(db, head) {
  const {results} = await statement(
    db,
    `SELECT e.evidence FROM evidence AS e WHERE e.repo = :repo AND e.pr = :pr AND e.sha = :sha
       AND e.check_name <> 'docs-walkthrough'
       AND e.run_id = (SELECT MAX(run_id) FROM evidence AS n WHERE n.repo = e.repo AND n.pr = e.pr
         AND n.sha = e.sha AND n.check_name = e.check_name)
     ORDER BY e.check_name`,
    head
  ).all();
  const walkthrough = await currentWalkthrough(db, head);
  return [...results, ...(walkthrough ? [walkthrough] : [])].map((r) => JSON.parse(r.evidence));
}

// A walkthrough result counts only from the newest request, so a new request
// ends an older pass at once, before any of its pages report. A known mismatch
// on this head still blocks until a newer request passes in full (decision
// matrix, "Decide what is required"): asking again, or running out of PR
// budget, never hides it.
async function currentWalkthrough(db, head) {
  const {results: rows} = await statement(
    db,
    `SELECT evidence, status, request = ${NEWEST_WALKTHROUGH} AS newest FROM evidence
     WHERE ${HEAD} AND check_name = 'docs-walkthrough' ORDER BY run_id DESC`,
    head
  ).all();
  const decided = rows.find((r) => r.status === "pass" || r.status === "fail");
  if (decided?.status === "fail") return decided;
  return rows[0]?.newest === 1 ? rows[0] : null;
}

// --- Review snapshots

const SNAPSHOT_FIELDS = [
  "v", "repo", "pr", "sha", "review_id", "reviewer_id", "approved_at", "level", "active", "manual"
];

// PUT /v1/reviews. Returns {status, body}. GitHub failures throw.
export async function storeReview({db, app, repository}, s, {now = Date.now} = {}) {
  const errors = snapshotErrors(s);
  if (errors.length || s.repo !== repository) {
    return {status: 400, body: {state: "refused", reason: "invalid-request", errors}};
  }
  const reviews = await app.reviews(s.pr);
  const review = reviews.find((r) => String(r.id) === s.review_id);
  const mismatch = (message) => refusal(409, "mismatch", message);
  if (!review) return mismatch("GitHub has no such review on this PR");
  if (review.state !== "APPROVED" && review.state !== "DISMISSED") return mismatch("the review is not an approval");
  if (String(review.user.id) !== s.reviewer_id || review.commit_id !== s.sha) {
    return mismatch("the reviewer or approved commit differs from GitHub");
  }
  if (Date.parse(review.submitted_at) !== Date.parse(s.approved_at)) return mismatch("the approval time differs from GitHub");
  if (s.active !== activeApproval(review, reviews)) return mismatch("the active state differs from GitHub");
  if (s.manual) {
    const live = await app.pullRequest(s.pr);
    const parsed = parseChecklist(review.body);
    const ok =
      s.active &&
      live.open &&
      live.head_sha === s.sha &&
      String(live.author.id) !== s.reviewer_id &&
      parsed.complete &&
      parsed.manual?.product_claim === s.manual.product_claim &&
      parsed.manual?.sdk_code === s.manual.sdk_code &&
      (await app.isTeamMember(s.manual.sdk_code ? "sdk_engineers" : "giants", review.user.login));
    if (!ok) return mismatch("the review does not carry this manual classification");
  }
  const params = {
    ...pick(s, ["repo", "pr", "sha", "review_id", "reviewer_id", "approved_at"]),
    level: s.level === null ? null : String(s.level),
    active: s.active ? 1 : 0,
    product: s.manual ? (s.manual.product_claim ? 1 : 0) : null,
    sdk: s.manual ? (s.manual.sdk_code ? 1 : 0) : null,
    now: iso(now())
  };
  const [, read] = await db.batch([
    statement(
      db,
      `INSERT INTO approval_snapshots (repo, pr, review_id, sha, reviewer_id, approved_at, level, active,
         manual_product_claim, manual_sdk_code, updated_at)
       VALUES (:repo, :pr, :review_id, :sha, :reviewer_id, :approved_at, :level, :active, :product, :sdk, :now)
       ON CONFLICT (repo, pr, review_id) DO UPDATE SET
         level = COALESCE(approval_snapshots.level, excluded.level),
         active = excluded.active,
         manual_product_claim = excluded.manual_product_claim,
         manual_sdk_code = excluded.manual_sdk_code,
         updated_at = excluded.updated_at`,
      params
    ),
    statement(db, "SELECT * FROM approval_snapshots WHERE repo = :repo AND pr = :pr AND review_id = :review_id", params)
  ]);
  return {status: 200, body: toApproval(read.results[0])};
}

function snapshotErrors(s) {
  if (!isObject(s)) return ["the snapshot is not an object"];
  const errors = unknownFields(s, SNAPSHOT_FIELDS);
  for (const k of SNAPSHOT_FIELDS) if (!Object.hasOwn(s, k)) errors.push(`${k} is required`);
  if (s.v !== 1 || !isPositive(s.pr) || !FULL_SHA.test(s.sha ?? "")) errors.push("v, pr or sha is malformed");
  if (!RUN.test(s.review_id ?? "") || !RUN.test(s.reviewer_id ?? "")) errors.push("review_id and reviewer_id must be GitHub IDs");
  if (!UTC.test(s.approved_at ?? "")) errors.push("approved_at must be a UTC time");
  if (!(s.level === null || s.level === "site" || LEVELS.includes(s.level))) errors.push("level must be 1 to 6, site or null");
  if (typeof s.active !== "boolean") errors.push("active must be true or false");
  const m = s.manual;
  const manualOk =
    m === null ||
    (isObject(m) && Object.keys(m).sort().join() === "product_claim,sdk_code" &&
      typeof m.product_claim === "boolean" && typeof m.sdk_code === "boolean");
  if (!manualOk) errors.push("manual must be null or {product_claim, sdk_code}");
  return errors;
}

// --- Gate decisions

export const DECISION_FIELDS = [
  "v", "repo", "pr", "sha", "evaluation_id", "evaluated_at", "policy_revision", "mode", "level",
  "trial_level", "verdict", "reasons", "route", "review_ids", "evidence_ids"
];
const ROUTES = ["normal", "manual-grade", "manual-walkthrough"];

// POST /v1/decisions. policy: main's policy as the ledger loaded it. Returns
// {status, body}. GitHub failures throw.
export async function publishDecision({db, app, repository}, d, policy, {now = Date.now} = {}) {
  const errors = decisionErrors(d);
  if (errors.length || d.repo !== repository) {
    return {status: 400, body: {state: "refused", reason: "invalid-request", errors}};
  }
  const live = await app.pullRequest(d.pr);
  if (!live.open || live.head_sha !== d.sha) return refusal(409, "stale-commit", "the head moved on");

  const text = JSON.stringify(Object.fromEntries(DECISION_FIELDS.map((k) => [k, d[k]])));
  const nowIso = iso(now());
  const why =
    d.trial_level !== null ? "trial"
    : d.policy_revision !== policy.revision ? "stale-policy"
    : d.mode !== policy.gate.mode ? "stale-mode"
    : null;
  const params = {
    ...pick(d, ["repo", "pr", "sha", "evaluation_id", "evaluated_at", "policy_revision", "mode", "verdict"]),
    trial_level: d.trial_level,
    decision: text,
    active: why ? 0 : 1,
    now: nowIso
  };
  const existing = await statement(db, "SELECT decision FROM decisions WHERE evaluation_id = :evaluation_id", params).first("decision");
  if (existing != null && existing !== text) return refusal(409, "conflict", "this evaluation is stored with another decision");
  const latest = await statement(
    db,
    `SELECT decision FROM decisions WHERE ${HEAD} AND mode = :mode AND trial_level IS :trial_level
     ORDER BY evaluated_at DESC, stored_at DESC LIMIT 1`,
    params
  ).first("decision");
  const unchanged = latest != null && sameOutcome(JSON.parse(latest), d);

  // Publish over what the check shows only when this evaluation is newer and
  // the outcome changed, or the head was marked pending before it began.
  let skip = why;
  const shown = why ? null : await statement(db, `SELECT * FROM gate_checks WHERE ${HEAD}`, params).first();
  if (!skip && shown?.state === "pending" && d.evaluated_at < shown.updated_at) skip = "began-before-invalidation";
  if (!skip && shown?.state === "published") {
    // The same evaluation may retry a publication that did not reach GitHub.
    const retry = shown.evaluation_id === d.evaluation_id && shown.check_run_id === null;
    if (d.evaluated_at < shown.evaluated_at || (d.evaluated_at === shown.evaluated_at && !retry)) skip = "late";
    else if (shown.check_run_id !== null && shown.mode === d.mode) {
      const showing = await statement(db, "SELECT decision FROM decisions WHERE evaluation_id = :id", {id: shown.evaluation_id}).first("decision");
      if (showing != null && sameOutcome(JSON.parse(showing), d)) skip = "unchanged";
    }
  }
  // Append each distinct evaluation, and any evaluation the check will show.
  const stored = existing == null && (!unchanged || !skip);
  if (stored) {
    await statement(
      db,
      `INSERT INTO decisions (evaluation_id, repo, pr, sha, mode, trial_level, policy_revision, verdict,
         evaluated_at, decision, active, stored_at)
       VALUES (:evaluation_id, :repo, :pr, :sha, :mode, :trial_level, :policy_revision, :verdict,
         :evaluated_at, :decision, :active, :now)`,
      params
    ).run();
  }
  const answer = (published, reason, checkRunId = null) => ({
    status: 200,
    body: {state: published ? "published" : "stored", evaluation_id: d.evaluation_id, stored, active: !why, reason, check_run_id: checkRunId}
  });
  if (skip) return answer(false, skip, skip === "unchanged" ? shown.check_run_id : null);

  const {meta} = await statement(
    db,
    `INSERT INTO gate_checks (repo, pr, sha, state, evaluation_id, evaluated_at, mode, updated_at)
     VALUES (:repo, :pr, :sha, 'published', :evaluation_id, :evaluated_at, :mode, :now)
     ON CONFLICT (repo, pr, sha) DO UPDATE SET state = 'published', evaluation_id = excluded.evaluation_id,
       evaluated_at = excluded.evaluated_at, mode = excluded.mode, check_run_id = NULL, updated_at = excluded.updated_at
     WHERE (gate_checks.state = 'pending' AND excluded.evaluated_at >= gate_checks.updated_at)
        OR (gate_checks.state = 'published' AND (excluded.evaluated_at > gate_checks.evaluated_at
          OR (excluded.evaluation_id = gate_checks.evaluation_id AND gate_checks.check_run_id IS NULL)))`,
    params
  ).run();
  if (meta.changes !== 1) return answer(false, "late");
  const run = await app.createCheckRun(gateCheckRun(d, nowIso));
  await statement(
    db,
    `UPDATE gate_checks SET check_run_id = :check_run_id WHERE ${HEAD} AND evaluation_id = :evaluation_id`,
    {...params, check_run_id: run.id}
  ).run();
  return answer(true, null, run.id);
}

// Mark the docs-gate check of an open PR's head pending before it is
// evaluated again (enforce mode only), so a green check never outlives the
// inputs it was given. Returns the head marked, or null.
export async function markPending({db, app, repository}, pr, policy, {now = Date.now} = {}) {
  if (policy.gate.mode !== "enforce") return null;
  const live = await app.pullRequest(pr);
  if (!live.open) return null;
  const params = {repo: repository, pr, sha: live.head_sha, now: iso(now())};
  await statement(
    db,
    `INSERT INTO gate_checks (repo, pr, sha, state, updated_at) VALUES (:repo, :pr, :sha, 'pending', :now)
     ON CONFLICT (repo, pr, sha) DO UPDATE SET state = 'pending', updated_at = excluded.updated_at`,
    params
  ).run();
  const run = await app.createCheckRun({
    name: GATE_CHECK,
    head_sha: live.head_sha,
    status: "in_progress",
    output: {title: "Re-evaluating", summary: "The PR's inputs changed. docs-gate is evaluating this head again."}
  });
  await statement(db, `UPDATE gate_checks SET check_run_id = :id WHERE ${HEAD} AND state = 'pending'`, {...params, id: run.id}).run();
  return params.sha;
}

// Two decisions with the same outcome, whatever their evaluation ID and time.
function sameOutcome(a, b) {
  const keys = DECISION_FIELDS.filter((k) => k !== "evaluation_id" && k !== "evaluated_at");
  return keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

export function decisionErrors(d) {
  if (!isObject(d)) return ["the decision is not an object"];
  const errors = unknownFields(d, DECISION_FIELDS);
  for (const k of DECISION_FIELDS) if (!Object.hasOwn(d, k)) errors.push(`${k} is required`);
  if (errors.length) return errors;
  if (d.v !== 1 || !isPositive(d.pr) || !FULL_SHA.test(d.sha ?? "")) errors.push("v, pr or sha is malformed");
  if (typeof d.evaluation_id !== "string" || !/^[\w:.-]{1,100}$/.test(d.evaluation_id)) errors.push("evaluation_id is malformed");
  if (!UTC_MS.test(d.evaluated_at ?? "")) errors.push("evaluated_at must be a UTC time with milliseconds");
  if (typeof d.policy_revision !== "string" || d.policy_revision === "") errors.push("policy_revision is required");
  if (!GATE_MODES.includes(d.mode)) errors.push("mode must be report or enforce");
  if (!(d.level === null || d.level === "site" || LEVELS.includes(d.level))) errors.push("level must be 1 to 6, site or null");
  if (![null, 1, 2].includes(d.trial_level)) errors.push("trial_level must be 1, 2 or null");
  if (d.trial_level !== null && d.mode !== "report") errors.push("a trial comparison is report mode only");
  if (!ROUTES.includes(d.route)) errors.push("route is unknown");
  const reasons = Array.isArray(d.reasons) ? d.reasons : null;
  if (!reasons) errors.push("reasons must be a list");
  else if (d.verdict === "pass" && reasons.length) errors.push("a pass has no reasons");
  else if (d.verdict === "skip" && reasons.join() !== "dependency") errors.push("a skip has only the dependency reason");
  else if (d.verdict === "hold") {
    const sorted = HOLDS.filter((h) => reasons.includes(h));
    if (!reasons.length || sorted.join() !== reasons.join()) errors.push("a hold lists defined reasons once, in order");
  } else if (!["pass", "skip"].includes(d.verdict)) errors.push("verdict must be pass, hold or skip");
  for (const k of ["review_ids", "evidence_ids"]) {
    if (!Array.isArray(d[k]) || !d[k].every((x) => typeof x === "string" && x !== "")) errors.push(`${k} must be a list of IDs`);
  }
  return errors;
}

const HOLD_TEXT = {
  inputs: "required inputs are unreadable or contradictory",
  draft: "the PR is a draft",
  ci: "validate-links or check-duplicates is not green",
  grade: "the grade is pending, or the manual classification is missing",
  regrade: "the automatic grade limit is used up: a giant can comment /docs-ai regrade",
  product: "needs a current product-code-checked from a non-author giant",
  giant: "needs an approval from a non-author giant",
  legal: "needs an approval from the legal owner",
  sdk: "needs an approval from a non-author SDK engineer",
  "sdk-manual": "needs an SDK engineer to confirm the uncovered snippets were checked by hand",
  review: "the Claude review is missing, incomplete or has open findings",
  rendered: "the rendered page check is missing or failed",
  walkthrough: "the walkthrough recordings are not complete on this head",
  "walkthrough-approval": "needs a giant's approval after the recordings",
  checklist: "needs a completed checklist in an approving review",
  changes: "a request for changes is still active",
  mismatch: "a verifier reported a confirmed mismatch"
};

function gateCheckRun(d, nowIso) {
  const level = d.level === null ? "unknown" : d.level === "site" ? "site" : `lv${d.level}`;
  const word = d.verdict === "hold" ? `hold (${d.reasons.join(", ")})` : d.verdict;
  const lines = [
    d.mode === "report"
      ? `Report only: this PR would ${d.verdict === "hold" ? "be held" : d.verdict}. It does not control merging.`
      : `Verdict: ${word}.`,
    "",
    `- Level: ${level}`,
    `- Route: ${d.route}`,
    `- Mode: ${d.mode}`,
    ...(d.verdict === "hold" ? d.reasons.map((r) => `- \`${r}\`: ${HOLD_TEXT[r]}`) : []),
    `- Verifiers: ${d.evidence_ids.length ? d.evidence_ids.join(", ") : "none"}`,
    `- Reviews counted: ${d.review_ids.length ? d.review_ids.join(", ") : "none"}`,
    `- Policy revision: ${d.policy_revision}`,
    "",
    "The Decision JSON is in this check's details."
  ];
  return {
    name: GATE_CHECK,
    head_sha: d.sha,
    external_id: d.evaluation_id,
    status: "completed",
    conclusion: conclusion(d),
    completed_at: nowIso,
    output: {title: `${d.mode === "report" ? "Report only: " : ""}${level} ${word}`, summary: lines.join("\n"), text: JSON.stringify(d)}
  };
}

// --- Snapshot inputs, label heads and related PRs

// The snapshot fields the gate fills: the current evidence, the highest human
// raise, any active automatic escalation and the walkthrough's PR-budget
// exception (row D3), which only the newest request on this head can hold.
// The exception is not an escalation: it keeps the level and changes the
// route, so it stays out of `escalations`. Reads the label history live;
// a failure throws, so the snapshot is an error, never a lower level.
export async function gateInputs({db, app}, head) {
  const [evidence, human_floor, escalation, limited] = await Promise.all([
    currentEvidence(db, head),
    humanFloor(app, head.pr),
    statement(
      db,
      `SELECT request FROM escalations WHERE repo = :repo AND pr = :pr AND cleared_at IS NULL
       ORDER BY recorded_at DESC, request LIMIT 1`,
      head
    ).first("request"),
    statement(
      db,
      `SELECT 1 AS limited FROM walkthrough_requests
       WHERE ${HEAD} AND state = 'pr-limit' AND request = ${NEWEST_WALKTHROUGH}`,
      head
    ).first("limited")
  ]);
  return {evidence, human_floor, escalation_request: escalation ?? null, walkthrough_pr_limit: limited === 1};
}

// The highest level label a person added and no giant has removed since.
// Labels from bots (the grader, labeler and walkthrough projections) are not
// raises. A person who is not a giant cannot remove a raise.
export async function humanFloor(app, pr) {
  const raised = new Map();
  const giant = new Map();
  for (const e of await app.issueEvents(pr)) {
    const m = LEVEL_LABEL.exec(e.label);
    if (!m || e.actor.bot) continue;
    const level = Number(m[1]);
    if (e.event === "labeled") {
      raised.set(level, true);
    } else if (raised.get(level)) {
      if (!giant.has(e.actor.login)) giant.set(e.actor.login, await app.isTeamMember("giants", e.actor.login));
      if (giant.get(e.actor.login)) raised.set(level, false);
    }
  }
  const levels = [...raised].filter(([, on]) => on).map(([l]) => l);
  return levels.length ? Math.max(...levels) : null;
}

// An automatic escalation (the walkthrough's lv6, spec 14), recorded once per
// request. The snapshot shows the latest uncleared one.
export async function recordEscalation(db, {repo, pr, request, cause}, {now = Date.now} = {}) {
  await statement(
    db,
    `INSERT INTO escalations (repo, pr, request, cause, recorded_at) VALUES (:repo, :pr, :request, :cause, :now)
     ON CONFLICT DO NOTHING`,
    {repo, pr, request, cause, now: iso(now())}
  ).run();
}

// Clear the escalations of requests older than `before`, whose pages all matched.
export async function clearEscalations(db, {repo, pr, before}, {now = Date.now} = {}) {
  await statement(
    db,
    `UPDATE escalations SET cleared_at = :now WHERE repo = :repo AND pr = :pr AND cleared_at IS NULL
       AND CAST(substr(request, 9) AS INTEGER) < CAST(substr(:before, 9) AS INTEGER)`,
    {repo, pr, before, now: iso(now())}
  ).run();
}

// Record the head a label was added on, from the App delivery. The event is
// the oldest matching addition by the same account not yet recorded, so a
// delivery is never tied to a newer addition. No match records nothing.
export async function recordLabelHead({db, app, repository}, {pr, label, actor_id, head_sha, delivery}, {now = Date.now} = {}) {
  // A redelivery after a failure must not tie a newer addition to this head.
  const done = await db.prepare("SELECT event_id FROM label_events WHERE delivery_id = ?1").bind(delivery).first("event_id");
  if (done != null) return done;
  const [events, heads] = await Promise.all([app.issueEvents(pr), readLabelHeads(db, repository, pr)]);
  const known = new Set(Object.keys(heads).map(Number));
  const event = events.find((e) => e.event === "labeled" && e.label === label && e.actor.id === actor_id && !known.has(e.id));
  if (!event) return null;
  await statement(
    db,
    `INSERT INTO label_events (repo, pr, event_id, label, head_sha, delivery_id, recorded_at)
     VALUES (:repo, :pr, :event_id, :label, :head_sha, :delivery, :now) ON CONFLICT DO NOTHING`,
    {repo: repository, pr, event_id: event.id, label, head_sha, delivery, now: iso(now())}
  ).run();
  return event.id;
}

// GET /v1/label-heads: timeline event ID to the head it was added on.
export async function readLabelHeads(db, repo, pr) {
  const {results} = await db
    .prepare("SELECT event_id, head_sha FROM label_events WHERE repo = ?1 AND pr = ?2 ORDER BY event_id")
    .bind(repo, pr)
    .all();
  return Object.fromEntries(results.map((r) => [String(r.event_id), r.head_sha]));
}

// Replace a PR's related-PR links from its published grade. Unknown (null)
// related PRs keep no links: the gate already treats them as not fresh.
export async function linkRelated(db, grade) {
  const statements = [
    db.prepare("DELETE FROM related_links WHERE repo = ?1 AND pr = ?2").bind(grade.repo, grade.pr),
    ...(grade.related_prs ?? []).map((n) =>
      db.prepare("INSERT INTO related_links (repo, pr, related_pr) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING").bind(grade.repo, grade.pr, n)
    )
  ];
  await db.batch(statements);
}

// The PRs whose gate depends on PR `pr`.
export async function dependents(db, repo, pr) {
  const {results} = await db
    .prepare("SELECT pr FROM related_links WHERE repo = ?1 AND related_pr = ?2 ORDER BY pr")
    .bind(repo, pr)
    .all();
  return results.map((r) => r.pr);
}

function refusal(status, reason, message) {
  return {status, body: {state: "refused", reason, message}};
}

// --- Reads

// GET /v1/snapshot for one head, which must still be the PR's head.
export async function readSnapshot({db, app, repository}, head, {now = Date.now} = {}) {
  const live = await app.pullRequest(head.pr);
  if (live.head_sha !== head.sha) {
    return {status: 409, body: {state: "refused", reason: "stale-commit"}};
  }
  const at = now();
  const params = {...head, now: iso(at)};
  await statement(db, IMPORT_REGRADES, {repo: repository, now: params.now}).run();
  const grade = await statement(
    db,
    `SELECT grade FROM grades WHERE ${HEAD} ORDER BY started_at DESC LIMIT 1`,
    params
  ).first("grade");
  const facts = await statement(
    db,
    `SELECT grade_required FROM head_facts WHERE ${HEAD}`,
    params
  ).first();
  const {results: intents} = await statement(
    db,
    `SELECT i.state, i.reason, i.created_at,
       (SELECT r.ended_at FROM runs AS r WHERE r.scope = 'live' AND r.repo = i.repo AND r.pr = i.pr
          AND r.sha = i.sha AND r.kind = 'grade' AND r.request = i.request AND r.unit = 'pr'
          AND r.attempt = i.attempt) AS ended_at
     FROM grade_intents AS i WHERE i.repo = :repo AND i.pr = :pr AND i.sha = :sha`,
    params
  ).all();
  const {results: approvals} = await statement(
    db,
    "SELECT * FROM approval_snapshots WHERE repo = :repo AND pr = :pr ORDER BY approved_at, review_id",
    params
  ).all();
  const state = gradeState({
    graded: grade != null,
    head: facts ? {grade_required: facts.grade_required === 1} : null,
    intents: intents.map((i) => ({
      ...i,
      created_at: Date.parse(i.created_at),
      ended_at: i.ended_at === null ? null : Date.parse(i.ended_at)
    })),
    now: at
  });
  return {
    status: 200,
    body: {
      v: 1,
      ...pick(head, ["repo", "pr", "sha"]),
      grade: grade == null ? null : JSON.parse(grade),
      grade_state: state,
      approvals: approvals.map(toApproval),
      // Filled by gateInputs for the gate (rows C7 and D3).
      evidence: [],
      human_floor: null,
      escalation_request: null,
      walkthrough_pr_limit: false
    }
  };
}

// GET /v1/claims: one Claim per current open head with a verified positive
// product flag. A current grade decides; without one, a current, active
// manual classification from a checklist review. No review text.
export async function readClaims({db, app}, repo) {
  const {results: candidates} = await db
    .prepare(
      `SELECT pr FROM grades WHERE repo = ?1 AND product_claim = 1
       UNION SELECT pr FROM approval_snapshots WHERE repo = ?1 AND active = 1 AND manual_product_claim = 1
       ORDER BY pr`
    )
    .bind(repo)
    .all();
  const claims = [];
  for (const {pr} of candidates) {
    const live = await app.pullRequest(pr);
    if (!live.open) continue;
    const params = {repo, pr, sha: live.head_sha};
    const grade = await statement(
      db,
      `SELECT reservation_id, product_claim FROM grades WHERE ${HEAD} ORDER BY started_at DESC LIMIT 1`,
      params
    ).first();
    const head = {v: 1, repo, pr, sha: live.head_sha};
    if (grade) {
      if (grade.product_claim === 1)
        claims.push({...head, source: "grade", source_id: grade.reservation_id});
      continue;
    }
    const manual = await statement(
      db,
      `SELECT review_id FROM approval_snapshots WHERE ${HEAD} AND active = 1 AND manual_product_claim = 1
       ORDER BY approved_at, review_id LIMIT 1`,
      params
    ).first();
    if (manual) claims.push({...head, source: "manual", source_id: manual.review_id});
  }
  return claims;
}

function toApproval(row) {
  const manual =
    row.manual_product_claim === null
      ? null
      : {product_claim: row.manual_product_claim === 1, sdk_code: row.manual_sdk_code === 1};
  return {
    v: 1,
    repo: row.repo,
    pr: row.pr,
    sha: row.sha,
    review_id: row.review_id,
    reviewer_id: row.reviewer_id,
    approved_at: row.approved_at,
    level: row.level === null || row.level === "site" ? row.level : Number(row.level),
    active: row.active === 1,
    manual
  };
}

// True when any call reported a model other than the pinned one.
function otherModel(calls) {
  return calls !== null && calls.some((c) => c.model_id !== PINNED_MODEL);
}

// A run's stored Usage[] JSON; null means unknown usage.
function parseCalls(json) {
  return json === null ? null : JSON.parse(json);
}

function pick(obj, keys) {
  return Object.fromEntries(keys.map((k) => [k, obj[k]]));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- Walkthroughs (row D3)
//
// Spec: planning/docs-pr-automation/specs/14-walkthrough-agent.md
// - drainWalkthroughs copies each accepted `/docs-ai walkthrough` (A6's
//   command_intents) into walkthrough_requests once, reads the expected pages
//   from the trusted change list, and plans each open request
//   (scripts/docs-gate/walkthrough.mjs planWalkthrough): dispatch
//   docs-walkthrough.yml once per page, wait, stop, escalate to lv6, record
//   the PR-budget exception, or finish. The newest request supersedes older
//   ones; a push drops it. Reserve rechecks every spending rule per page.
// - recordWalkthroughPage stores one page's Evidence from docs-walkthrough.yml
//   after checking the attempt's run in the ledger, then plans the request
//   again. A pass or fail also needs the attempt's recording in the private
//   store (row D4): the ledger looks for itself and takes the upload time from
//   the store. A recording that is not there makes the page `missing`. A store
//   that cannot answer refuses the post, so nothing is recorded.
// - publishWalkthrough builds the one aggregate per head from the stored pages
//   and keeps it in C7's `evidence` table, where the snapshot reads it, and
//   shows it as the docs-walkthrough check. Escalations use C7's
//   `escalations`. A PR-limit request is the snapshot's walkthrough_pr_limit.

export const WALKTHROUGH_WORKFLOW = "docs-walkthrough.yml";
export {WALKTHROUGH_CHECK};
const IMPORT_WALKTHROUGHS = `
  INSERT INTO walkthrough_requests (repo, pr, request, sha, actor, state, created_at, updated_at)
  SELECT repo, pr, request, sha, actor, 'new', created_at, :now
  FROM command_intents WHERE repo = :repo AND kind = 'walkthrough' AND outcome = 'intent'
  ON CONFLICT DO NOTHING`;
const REQUEST_KEY = "repo = :repo AND pr = :pr AND request = :request";
const RUN_KEY = `${HEAD} AND kind = 'walkthrough' AND request = :request AND unit = :unit`;

// True when a newer walkthrough request was accepted on the PR.
async function superseded(db, row) {
  const newest = await statement(db, `SELECT ${NEWEST_WALKTHROUGH} AS request`, row).first("request");
  return newest !== row.request;
}

// Plan every open walkthrough request. deps: {db, app, repository}.
export async function drainWalkthroughs(deps, policy, {now = Date.now} = {}) {
  const {db, app, repository} = deps;
  const at = now();
  await statement(db, IMPORT_WALKTHROUGHS, {repo: repository, now: iso(at)}).run();
  const {results: rows} = await statement(
    db,
    "SELECT * FROM walkthrough_requests WHERE repo = :repo AND state IN ('new', 'active') ORDER BY pr, created_at",
    {repo: repository}
  ).all();
  if (!rows.length) return [];
  let paused;
  try {
    paused = await app.paused();
  } catch {
    return [];
  }
  const steps = [];
  for (const row of rows) {
    try {
      steps.push(await advance(deps, policy, row, paused, at));
    } catch {
      // GitHub could not be read: the next tick tries again.
    }
  }
  return steps;
}

async function advance(deps, policy, row, paused, at) {
  const {db, app} = deps;
  const step = (plan) => ({pr: row.pr, request: row.request, ...plan});
  if (await superseded(db, row)) {
    return step(await endRequest(deps, row, "dropped", "superseded by a newer request", at));
  }
  const pr = await app.pullRequest(row.pr);
  if (!pr.open || pr.head_sha !== row.sha) {
    return step(await endRequest(deps, row, "dropped", "the head moved on", at));
  }
  let pages = row.pages === null ? null : JSON.parse(row.pages);
  if (pages === null) {
    const listed = walkthroughPages(await app.pullRequestFiles(row.pr));
    if (listed.problem) return step({action: "wait", reason: listed.problem});
    pages = listed.pages;
    await statement(
      db,
      `UPDATE walkthrough_requests SET pages = :pages, state = 'active', updated_at = :now
       WHERE ${REQUEST_KEY} AND state = 'new'`,
      {...row, pages: JSON.stringify(pages), now: iso(at)}
    ).run();
  }
  const facts = await Promise.all(pages.map((unit) => pageFacts(db, row, unit)));
  const plan = planWalkthrough({
    pages: facts.map((f) => ({
      unit: f.unit,
      ...pageState({...f, retries: policy.limits.automatic_retries, now: at})
    })),
    cap: policy.jobs.walkthrough.max_usd_micros,
    budget: await prBudget(db, policy, row),
    paused
  });
  await actOnPlan(deps, {...row, pages: JSON.stringify(pages)}, plan, facts, at);
  return step(plan);
}

// One expected page's ledger facts for pageState.
async function pageFacts(db, row, unit) {
  const params = {...pick(row, ["repo", "pr", "sha", "request"]), unit};
  const run = await statement(
    db,
    `SELECT attempt, ended_at, expires_at, outcome FROM runs WHERE scope = 'live' AND ${RUN_KEY}
     ORDER BY attempt DESC LIMIT 1`,
    params
  ).first();
  const result =
    run &&
    (await statement(
      db,
      `SELECT attempt, status, reason FROM walkthrough_units
       WHERE ${REQUEST_KEY} AND unit = :unit AND attempt = :attempt AND status IS NOT NULL`,
      {...params, attempt: run.attempt}
    ).first());
  const ms = (t) => (t === null ? null : Date.parse(t));
  const base = {
    unit,
    run: run && {...run, ended_at: ms(run.ended_at), expires_at: ms(run.expires_at)}
  };
  // A finished page needs no queue, dispatch or refusal facts.
  if (result?.status === "pass" || result?.status === "fail") {
    return {
      ...base,
      result,
      next: {queued: false, refused: null, dispatched_at: null},
      dispatched_iso: null
    };
  }
  const next = {...params, attempt: run ? 2 : 1};
  const facts = await statement(
    db,
    `SELECT
       EXISTS (SELECT 1 FROM queue WHERE scope = 'live' AND ${RUN_KEY} AND attempt = :attempt) AS queued,
       u.dispatched_at, u.dispatches
     FROM (SELECT 1) LEFT JOIN walkthrough_units AS u
       ON u.repo = :repo AND u.pr = :pr AND u.request = :request AND u.unit = :unit AND u.attempt = :attempt`,
    next
  ).first();
  const decision = await statement(
    db,
    `SELECT outcome FROM reserve_decisions WHERE scope = 'live' AND decided_at >= :since
       AND json_extract(request_key, '$.repo') = :repo AND json_extract(request_key, '$.pr') = :pr
       AND json_extract(request_key, '$.sha') = :sha AND json_extract(request_key, '$.kind') = 'walkthrough'
       AND json_extract(request_key, '$.request') = :request AND json_extract(request_key, '$.unit') = :unit
       AND json_extract(request_key, '$.attempt') = :attempt
     ORDER BY decided_at DESC, decision_id DESC LIMIT 1`,
    {...next, since: facts.dispatched_at ?? row.created_at}
  ).first("outcome");
  return {
    ...base,
    result: result ?? null,
    next: {
      queued: facts.queued === 1,
      refused: decision && !["allowed", "queued"].includes(decision) ? decision : null,
      dispatched_at: ms(facts.dispatched_at),
      dispatches: facts.dispatches ?? 0
    },
    // The claim guard in actOnPlan compares the stored text.
    dispatched_iso: facts.dispatched_at
  };
}

// Whether the ledger dispatched this page attempt of a giant's request.
export async function walkthroughSent(db, request) {
  const row = await statement(
    db,
    `SELECT 1 AS sent FROM walkthrough_units AS u JOIN walkthrough_requests AS w
         ON w.repo = u.repo AND w.pr = u.pr AND w.request = u.request
       WHERE u.repo = :repo AND u.pr = :pr AND u.request = :request AND u.unit = :unit
         AND u.attempt = :attempt AND u.dispatched_at IS NOT NULL
         AND w.sha = :sha AND w.actor IS :actor`,
    request
  ).first();
  return row !== null;
}

async function actOnPlan(deps, row, plan, facts, at) {
  const {db, app} = deps;
  const nowIso = iso(at);
  if (plan.action === "dispatch") {
    for (const {unit, attempt} of plan.units) {
      const seen = facts.find((f) => f.unit === unit).dispatched_iso;
      // Claim the dispatch against the time last seen, so two drains send it once.
      const {meta} = await statement(
        db,
        `INSERT INTO walkthrough_units (repo, pr, request, unit, attempt, dispatched_at, dispatches)
         VALUES (:repo, :pr, :request, :unit, :attempt, :now, 1)
         ON CONFLICT (repo, pr, request, unit, attempt) DO UPDATE SET dispatched_at = :now,
           dispatches = walkthrough_units.dispatches + 1
         WHERE walkthrough_units.dispatched_at IS :seen AND walkthrough_units.status IS NULL`,
        {...pick(row, ["repo", "pr", "request"]), unit, attempt, now: nowIso, seen}
      ).run();
      if (meta.changes !== 1) continue;
      const inputs = {
        pr: String(row.pr),
        sha: row.sha,
        request: row.request,
        actor: row.actor,
        unit
      };
      if (attempt !== 1) inputs.attempt = String(attempt);
      try {
        await app.dispatchWorkflow(WALKTHROUGH_WORKFLOW, inputs);
      } catch {
        // Not dispatched: sent again once the dispatch lease lapses.
      }
    }
  } else if (plan.action === "wait") {
    await statement(
      db,
      `UPDATE walkthrough_requests SET reason = :reason
       WHERE ${REQUEST_KEY} AND state = 'active' AND reason IS NOT :reason`,
      {...row, reason: plan.reason}
    ).run();
  } else if (plan.action === "escalate") {
    // Once per request. The level shown becomes lv6 until a later request matches.
    await recordEscalation(db, {...pick(row, ["repo", "pr", "request"]), cause: plan.reason}, {now: () => at});
    await endRequest(deps, row, "stopped", `incomplete: ${plan.reason}`, at);
  } else if (plan.action === "stop") {
    await endRequest(deps, row, "stopped", plan.reason, at);
  } else if (plan.action === "pr-limit") {
    await endRequest(deps, row, "pr-limit", plan.reason, at);
  } else if (plan.action === "done") {
    const evidence = await requestEvidence(db, row);
    if (evidence?.status === "pass") {
      // A later request's complete match clears an earlier automatic escalation.
      await clearEscalations(db, {...pick(row, ["repo", "pr"]), before: row.request}, {now: () => at});
    }
    // Last: an ended request is never planned again.
    await endRequest(deps, row, "done", plan.reason, at);
  }
}

// End a request: no more dispatches, and its queued pages are dropped, leased or
// not (reserve refuses any page of an ended request).
async function endRequest(deps, row, state, reason, at) {
  const {db} = deps;
  await db.batch([
    statement(
      db,
      `UPDATE walkthrough_requests SET state = :state, reason = :reason, updated_at = :now
       WHERE ${REQUEST_KEY} AND state IN ('new', 'active')`,
      {...row, state, reason, now: iso(at)}
    ),
    statement(
      db,
      `DELETE FROM queue WHERE scope = 'live' AND repo = :repo AND pr = :pr AND kind = 'walkthrough'
         AND request = :request`,
      row
    )
  ]);
  // A superseded or stale request publishes nothing over the newer one.
  if (state !== "dropped") await publishWalkthrough(deps, row, at);
  return {action: state === "dropped" ? "drop" : state, reason};
}

// POST /v1/results with a page Evidence from docs-walkthrough.yml. caller: the
// verified Actions caller. Returns {status, body}: a `reason` with state recorded
// says why the ledger recorded less than the job claimed. GitHub and recording
// store failures throw.
export async function recordWalkthroughPage(deps, policy, evidence, caller, {now = Date.now} = {}) {
  const {db, app, repository, recordings} = deps;
  const errors = validatePageEvidence(evidence);
  if (errors.length || evidence.repo !== repository) {
    return {status: 400, body: {state: "refused", reason: "invalid-request", errors}};
  }
  if (evidence.run_id !== caller.run_id) {
    return refusal(400, "invalid-request", "the evidence is for another run");
  }
  const row = await statement(
    db,
    `SELECT * FROM walkthrough_requests WHERE ${REQUEST_KEY}`,
    evidence
  ).first();
  if (!row || row.pages === null)
    return refusal(409, "invalid-request", "no walkthrough request has these pages");
  if (row.sha !== evidence.sha || row.state === "dropped" || (await superseded(db, row))) {
    // A late result from an older request or head is ignored: it cannot clear anything.
    return refusal(409, "stale-commit", "the request was superseded or its head moved on");
  }
  if (!JSON.parse(row.pages).includes(evidence.unit)) {
    return refusal(400, "invalid-request", `${evidence.unit} is not an expected page`);
  }
  const run = await db
    .prepare("SELECT * FROM runs WHERE reservation_id = ?1")
    .bind(evidence.reservation_ids[0])
    .first();
  const why = pageProvenance(run, evidence);
  if (why) return refusal(409, why.reason, why.message);
  const live = await app.pullRequest(evidence.pr);
  if (!live.open || live.head_sha !== evidence.sha)
    return refusal(409, "stale-commit", "the head moved on");

  let result = pick(evidence, ["status", "reason", "completed_at"]);
  let unconfirmed = "";
  if (result.status !== "missing") {
    const recording = await confirmRecording(recordings, run);
    unconfirmed = recording.reason;
    result = unconfirmed
      ? {status: "missing", reason: `incomplete: ${unconfirmed}`, completed_at: null}
      : {...result, completed_at: recording.uploaded_at};
  }

  const at = now();
  const params = {
    ...pick(evidence, ["repo", "pr", "request", "unit", "run_id"]),
    ...result,
    attempt: run.attempt,
    reservation_id: run.reservation_id,
    now: iso(at)
  };
  const [insert, read] = await db.batch([
    statement(
      db,
      `INSERT INTO walkthrough_units (repo, pr, request, unit, attempt, run_id, reservation_id,
         status, reason, completed_at, recorded_at)
       VALUES (:repo, :pr, :request, :unit, :attempt, :run_id, :reservation_id, :status, :reason,
         :completed_at, :now)
       ON CONFLICT (repo, pr, request, unit, attempt) DO UPDATE SET run_id = :run_id,
         reservation_id = :reservation_id, status = :status, reason = :reason,
         completed_at = :completed_at, recorded_at = :now
       WHERE walkthrough_units.status IS NULL`,
      params
    ),
    statement(
      db,
      `SELECT * FROM walkthrough_units WHERE ${REQUEST_KEY} AND unit = :unit AND attempt = :attempt`,
      params
    )
  ]);
  const stored = read.results[0];
  const same = ["run_id", "reservation_id", "status", "reason", "completed_at"].every(
    (k) => stored[k] === params[k]
  );
  if (!same) {
    return {
      status: 409,
      body: {
        error: "conflict",
        message: `${evidence.unit} attempt ${run.attempt} is already recorded`
      }
    };
  }
  const repeated = insert.meta.changes !== 1;
  if (!repeated && row.state === "active") {
    let paused = true;
    try {
      paused = await app.paused();
    } catch {
      // Treated as paused: nothing is dispatched until the next tick.
    }
    await advance(deps, policy, row, paused, at).catch(() => {});
  }
  // A repeat stores the aggregate again if the first post failed before it.
  await publishWalkthrough(deps, row, at);
  return {
    status: 200,
    body: {
      state: "recorded",
      unit: evidence.unit,
      attempt: run.attempt,
      repeated,
      ...(unconfirmed ? {reason: unconfirmed} : {})
    }
  };
}

// Why this run cannot vouch for the page result, or null. Any settled attempt
// of this page and request on this head may report `missing`; a pass or fail
// needs a successful settlement on the pinned model with a prompt revision.
function pageProvenance(run, e) {
  const no = (reason, message) => ({reason, message});
  if (!run || run.scope !== "live" || run.kind !== "walkthrough") {
    return no("invalid-request", "the reservation is not a walkthrough run");
  }
  const same = run.repo === e.repo && run.pr === e.pr && run.sha === e.sha;
  if (!same || run.request !== e.request || run.unit !== e.unit) {
    return no("invalid-request", "the reservation is for another head, request or page");
  }
  if (run.ended_at === null) return no("invalid-request", "the page attempt has not settled");
  if (e.status === "missing") return null;
  const calls = parseCalls(run.calls);
  if (otherModel(calls)) return no("model", `a call did not report ${PINNED_MODEL}`);
  if (run.outcome !== "succeeded" || !calls?.length) {
    return no("invalid-request", `the page attempt ended ${run.outcome}`);
  }
  if (run.requested_model !== PINNED_MODEL || !run.prompt_revision) {
    return no("invalid-request", "the page attempt has no recorded model or prompt revision");
  }
  return null;
}

// The aggregate Evidence of one request, or null before any page result.
async function requestEvidence(db, row) {
  const {results} = await statement(
    db,
    `SELECT u.* FROM walkthrough_units AS u WHERE u.repo = :repo AND u.pr = :pr
       AND u.request = :request AND u.status IS NOT NULL
       AND u.attempt = (SELECT MAX(attempt) FROM walkthrough_units
         WHERE repo = u.repo AND pr = u.pr AND request = u.request AND unit = u.unit AND status IS NOT NULL)`,
    row
  ).all();
  const {results: runs} = await statement(
    db,
    `SELECT reservation_id FROM runs WHERE scope = 'live' AND ${HEAD} AND kind = 'walkthrough'
       AND request = :request`,
    row
  ).all();
  return aggregate({
    head: row,
    request: row.request,
    pages: JSON.parse(row.pages ?? "[]"),
    results,
    reservation_ids: runs.map((r) => r.reservation_id),
    state: row.state,
    reason: row.reason
  });
}

// Store the request's aggregate as the head's docs-walkthrough evidence and show
// it as the check. The ledger builds it from write-once page results, so it only
// moves forward: pending, then missing, then pass or fail. Two page posts at
// once can leave a stale one behind, and it is not stored over a further one.
const PROGRESS = (status) => `CASE ${status} WHEN 'pending' THEN 0 WHEN 'missing' THEN 1 ELSE 2 END`;

async function publishWalkthrough({db, app}, row, at) {
  const current = await statement(
    db,
    `SELECT * FROM walkthrough_requests WHERE ${REQUEST_KEY}`,
    row
  ).first();
  const evidence = await requestEvidence(db, current);
  if (!evidence) return;
  const params = evidenceRow(evidence, 1, at);
  await statement(
    db,
    `${INSERT_EVIDENCE}
     ON CONFLICT (repo, pr, sha, check_name, run_id) DO UPDATE SET status = excluded.status,
       evidence = excluded.evidence, stored_at = excluded.stored_at, check_run_id = NULL
     WHERE evidence.evidence <> excluded.evidence AND evidence.request = excluded.request
       AND ${PROGRESS("excluded.status")} >= ${PROGRESS("evidence.status")}`,
    params
  ).run();
  const shown = await statement(
    db,
    `SELECT 1 AS due FROM evidence WHERE ${HEAD} AND check_name = :check_name AND run_id = :run_id
       AND evidence = :evidence AND check_run_id IS NULL`,
    params
  ).first("due");
  if (shown !== 1) return;
  try {
    await showEvidence({db, app}, evidence, params);
  } catch {
    // The gate reads the stored evidence. The next publication shows it again.
  }
}
