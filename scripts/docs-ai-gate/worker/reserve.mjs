// Reservations for the docs-ai-gate ledger: the reserve side of the Worker.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#what-it-checks-in-order
// Contract: planning/docs-pr-automation/contract.md#one-record-per-request-one-charge-per-attempt
//
// D1 has no interactive transactions, so a reservation is never "read, decide in
// JavaScript, write". Checks that need no ledger data (request shape, policy,
// off switch, who asked, current head) run first. Everything that depends on
// ledger state (duplicates, approvals, retries, rounds, counters, the PR, day
// and month allowances and the concurrency slots) is one CASE expression inside
// one D1 batch that records the decision and, only if it allows or queues, the
// run, round or queue entry. A batch is one transaction, so concurrent requests
// cannot both spend the last of an allowance or both take one request key.
//
// Queue claims, leases and settlement belong to A4 (settle.mjs, queue.mjs).
// Here a full set of slots returns `queued`, and a runner redeems an entry that
// A4 leased by repeating its request with the `queue_id`.

import {randomUUID} from "node:crypto";
import {JOB_KINDS, PINNED_MODEL, checkModel} from "../policy.mjs";

// Kinds that share one review round per PR.
export const ROUND_KINDS = Object.freeze([
  "review",
  "challenge",
  "consistency",
  "sdk-method-check"
]);
export const AUTHOR_GROUPS = Object.freeze(["team", "writer", "outside"]);
// A lost runner frees its slot this long after the job's timeout.
const EXPIRY_GRACE_MINUTES = 5;
const MINUTE_MS = 60 * 1000;

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const ACCOUNT_ID = /^[1-9]\d*$/;
const REQUEST_ID = /^(auto|comment:[1-9]\d*|label:[1-9]\d*)$/;
const QUEUE_ID = /^q_[0-9a-f-]{36}$/;
export const REPLAY_ID = /^[\w.:-]{1,200}$/;
const REQUEST_FIELDS = [
  "v",
  "repo",
  "pr",
  "sha",
  "kind",
  "request",
  "unit",
  "attempt",
  "actor",
  "round"
];
const LIVE_KEY_FIELDS = REQUEST_FIELDS.filter((k) => k !== "v");
const REPLAY_FIELDS = ["budget_id", "case_id", "kind", "unit", "attempt"];
// Run and queue columns that copy the request.
const KEY_COLUMNS = [
  "scope",
  "repo",
  "pr",
  "sha",
  "request",
  "budget_id",
  "case_id",
  "kind",
  "unit",
  "attempt",
  "actor",
  "round",
  "author"
];

// Reserve one live job attempt. Returns the contract's Reserve shape.
// request: Request, plus an optional queue_id when redeeming a leased entry.
// live: facts the route has just read from GitHub and verified:
//   {paused, open, draft?, head_sha, fork, author: {id, group: team|writer|outside},
//    requester: {id, giant} | null, urgent?}
export async function reserve(db, policy, request, live, opts = {}) {
  checkLive(live);
  if (!validateRequest(request).ok) return refuse("invalid-request");
  const early = preflight(policy, request, live);
  if (early) return refuse(early);

  // 2. Who may spend. 3. Still current.
  if (request.actor !== (live.requester?.id ?? null)) return refuse("invalid-request");
  const untrusted = whoMaySpend(request, live);
  if (untrusted) return refuse(untrusted);
  if (!live.open || live.head_sha !== request.sha) return refuse("stale-commit");
  // No review job runs on a draft. The contract has no reason of its own for it.
  if (live.draft === true && ROUND_KINDS.includes(request.kind)) return refuse("stale-commit");

  // 4 to 8, atomically.
  const roundLimit = {team: null, writer: policy.limits.approved_writer_review_rounds, outside: 1};
  const params = {
    ...commonParams(policy, request, opts),
    ...pick(request, ["repo", "pr", "sha", "request", "actor", "round"]),
    scope: "live",
    key: JSON.stringify(pick(request, LIVE_KEY_FIELDS)),
    author: live.author.id,
    author_group: live.author.group,
    urgent: live.urgent === true ? 1 : 0,
    pr_limit: policy.limits.pr_usd_micros,
    day_limit: policy.limits.day_usd_micros,
    month_limit: policy.limits.month_usd_micros,
    auto_grades: policy.limits.automatic_grades_per_pr,
    round_limit: roundLimit[live.author.group]
  };
  return decide(db, LIVE, params);
}

// Reserve one replay attempt against an owner-approved one-off budget.
// request: {budget_id, case_id, kind, unit, attempt}, plus an optional queue_id.
// live: {paused}. Never touches live PR, day or month balances.
export async function reserveReplay(db, policy, request, live, opts = {}) {
  if (typeof live?.paused !== "boolean") throw new TypeError("live.paused must be a boolean");
  if (!validateReplayRequest(request).ok) return refuse("invalid-request");
  const early = preflight(policy, request, live);
  if (early) return refuse(early);

  const params = {
    ...commonParams(policy, request, opts),
    scope: "replay",
    key: JSON.stringify(pick(request, REPLAY_FIELDS)),
    budget_id: request.budget_id,
    case_id: request.case_id
  };
  return decide(db, REPLAY, params);
}

// Store a maintainer's /docs-ai approve for one head. The command is validated
// before this (A6). Repeating it returns the first stored record.
export async function recordApproval(db, head, actor, commentId, {now = Date.now} = {}) {
  const ok =
    isObject(head) &&
    sameKeys(head, ["v", "repo", "pr", "sha"]) &&
    head.v === 1 &&
    validHead(head) &&
    ACCOUNT_ID.test(actor ?? "") &&
    ACCOUNT_ID.test(commentId ?? "");
  if (!ok) throw new Error("invalid approval: expected a Head, an account ID and a comment ID");
  const params = {
    ...pick(head, ["repo", "pr", "sha"]),
    actor,
    comment_id: commentId,
    now: iso(now())
  };
  const [, read] = await db.batch([
    statement(
      db,
      `INSERT INTO approvals (repo, pr, sha, actor, comment_id, approved_at)
       VALUES (:repo, :pr, :sha, :actor, :comment_id, :now) ON CONFLICT DO NOTHING`,
      params
    ),
    statement(db, "SELECT * FROM approvals WHERE repo = :repo AND pr = :pr AND sha = :sha", params)
  ]);
  return {v: 1, ...read.results[0]};
}

// Store an owner-approved replay budget. Write-once: repeating the same budget
// returns it, and any different value for an existing ID is a conflict.
export async function createReplayBudget(db, budget, {now = Date.now} = {}) {
  const fields = ["budget_id", "approved_by", "limit_usd_micros", "expires_at", "policy_revision"];
  const ok =
    isObject(budget) &&
    sameKeys(budget, fields) &&
    REPLAY_ID.test(budget.budget_id ?? "") &&
    ACCOUNT_ID.test(budget.approved_by ?? "") &&
    Number.isSafeInteger(budget.limit_usd_micros) &&
    budget.limit_usd_micros > 0 &&
    isIso(budget.expires_at) &&
    typeof budget.policy_revision === "string" &&
    budget.policy_revision !== "";
  if (!ok) throw new Error("invalid replay budget");
  const params = {...budget, now: iso(now())};
  const [, read] = await db.batch([
    statement(
      db,
      `INSERT INTO replay_budgets (budget_id, approved_by, limit_usd_micros, expires_at, policy_revision, created_at)
       VALUES (:budget_id, :approved_by, :limit_usd_micros, :expires_at, :policy_revision, :now)
       ON CONFLICT DO NOTHING`,
      params
    ),
    statement(db, "SELECT * FROM replay_budgets WHERE budget_id = :budget_id", params)
  ]);
  const stored = read.results[0];
  if (fields.some((f) => stored[f] !== budget[f])) {
    throw new Error(`replay budget conflict: ${budget.budget_id} already exists with other values`);
  }
  return stored;
}

// Live spend in microdollars for one PR and for the UTC day and month of `at`:
// settled charges plus outstanding holds. Replays are excluded.
export async function liveSpend(db, {repo, pr, at}) {
  const day = iso(at).slice(0, 10);
  const row = await statement(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN repo = :repo AND pr = :pr THEN charged_usd_micros END), 0) AS pr,
       COALESCE(SUM(CASE WHEN day = :day THEN charged_usd_micros END), 0) AS day,
       COALESCE(SUM(CASE WHEN month = :month THEN charged_usd_micros END), 0) AS month
     FROM runs WHERE scope = 'live'`,
    {repo, pr, day, month: day.slice(0, 7)}
  ).first();
  return {pr: row.pr, day: row.day, month: row.month};
}

// One PR's allowance for the walkthrough plan (row D3): settled charges and
// outstanding holds kept apart, so the plan can tell whether settlement could
// free enough credit. Read-only: it reserves nothing, and every page
// reservation still rechecks all rules atomically in reserve().
export async function prBudget(db, policy, {repo, pr}) {
  const row = await statement(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN charged_usd_micros END), 0) AS settled,
       COALESCE(SUM(CASE WHEN ended_at IS NULL THEN charged_usd_micros END), 0) AS holds
     FROM runs WHERE scope = 'live' AND repo = :repo AND pr = :pr`,
    {repo, pr}
  ).first();
  return {limit: policy.limits.pr_usd_micros, settled: row.settled, holds: row.holds};
}

// Check a live Request against the contract. Ambient requests and `shepherd`
// are rejected until the parked agents are revived.
export function validateRequest(r) {
  const common = checkCommon(r, REQUEST_FIELDS);
  if (common) return fail(common);
  if (r.v !== 1) return fail("v must be 1");
  if (!validHead(r)) return fail("repo, pr or sha is malformed");
  if (typeof r.request !== "string" || !REQUEST_ID.test(r.request)) {
    return fail("request is malformed");
  }
  const source = sourceOf(r);
  const sources = {
    grade: ["auto", "comment"],
    walkthrough: ["comment"],
    "product-check": ["auto"]
  }[r.kind] ?? ["auto", "comment", "label"];
  if (!sources.includes(source)) return fail(`${r.kind} cannot come from ${source}`);
  const actorOk =
    source === "auto" ? r.actor === null : typeof r.actor === "string" && ACCOUNT_ID.test(r.actor);
  if (!actorOk) return fail("actor must be null for auto and an account ID otherwise");
  const roundOk = ROUND_KINDS.includes(r.kind)
    ? Number.isSafeInteger(r.round) && r.round > 0
    : r.round === null;
  if (!roundOk) return fail("round is required for review kinds and null otherwise");
  return {ok: true};
}

export function validateReplayRequest(r) {
  const common = checkCommon(r, REPLAY_FIELDS);
  if (common) return fail(common);
  if (!REPLAY_ID.test(r.budget_id ?? "") || !REPLAY_ID.test(r.case_id ?? "")) {
    return fail("budget_id or case_id is malformed");
  }
  return {ok: true};
}

// Checks every request shares: exact fields plus an optional queue_id, an active
// kind, the attempt, the unit and the queue ID. Returns a problem or null.
function checkCommon(r, fields) {
  if (!isObject(r)) return "request must be an object";
  const extra = Object.keys(r).filter((k) => !fields.includes(k) && k !== "queue_id");
  if (extra.length) return `unknown fields: ${extra.join(", ")}`;
  if (!fields.every((k) => Object.hasOwn(r, k))) return "missing fields";
  if (!JOB_KINDS.includes(r.kind)) return `kind ${r.kind} is not an active job`;
  if (r.attempt !== 1 && r.attempt !== 2) return "attempt must be 1 or 2";
  if (!validUnit(r.kind, r.unit)) return "unit is malformed";
  if (Object.hasOwn(r, "queue_id") && !QUEUE_ID.test(r.queue_id ?? "")) {
    return "queue_id is malformed";
  }
  return null;
}

// --- The atomic decision

const LIVE_KEY = (t = "") =>
  `${t}repo = :repo AND ${t}pr = :pr AND ${t}sha = :sha AND ${t}kind = :kind AND ${t}request = :request AND ${t}unit = :unit`;
const REPLAY_KEY = (t = "") =>
  `${t}budget_id = :budget_id AND ${t}case_id = :case_id AND ${t}kind = :kind AND ${t}unit = :unit`;
const decided = (outcome) =>
  `EXISTS (SELECT 1 FROM reserve_decisions WHERE decision_id = :decision_id AND outcome = '${outcome}')`;
const ALLOWED = decided("allowed");
export const LATEST_ROUND = "(SELECT COALESCE(MAX(round), 0) FROM rounds WHERE repo = :repo AND pr = :pr)";
const NEW_ROUND = `:round IS NOT NULL AND :attempt = 1 AND :round = ${LATEST_ROUND} + 1`;
// Running jobs, live or replay, plus unexpired leases other than the one being redeemed.
const SLOTS_FULL = `(SELECT COUNT(*) FROM runs WHERE ended_at IS NULL AND expires_at > :now)
  + (SELECT COUNT(*) FROM queue WHERE lease_until > :now AND queue_id IS NOT :queue_id) >= :slots`;
const SPENT = (where) =>
  `(SELECT COALESCE(SUM(charged_usd_micros), 0) FROM runs WHERE ${where}) + :max_usd_micros`;

// Checks shared by live and replay requests, before their own: duplicates and retries.
function identityRules(scope, key) {
  return [
    // Already ran: the same key has a run, or a queue entry the caller does not hold.
    [
      "already-ran",
      `EXISTS (SELECT 1 FROM runs WHERE scope = '${scope}' AND ${key()} AND attempt = :attempt)`
    ],
    [
      "queued",
      `:queue_id IS NULL AND EXISTS (SELECT 1 FROM queue WHERE scope = '${scope}' AND ${key()} AND attempt = :attempt)`
    ],
    [
      "invalid-request",
      `:queue_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM queue WHERE queue_id = :queue_id
         AND scope = '${scope}' AND ${key()} AND attempt = :attempt AND lease_until > :now)`
    ]
  ];
}

// One retry, only after a transient failure on the pinned model: a settled one,
// or a first attempt that expired unsettled because its runner or the reserve
// reply was lost. An unsettled attempt keeps its full hold.
function retryRules(scope, key) {
  return [
    [
      "invalid-request",
      `:attempt = 2 AND NOT EXISTS (SELECT 1 FROM runs WHERE scope = '${scope}' AND ${key()}
         AND attempt = 1 AND round IS :round
         AND (outcome IN ('failed', 'timed-out') OR (ended_at IS NULL AND expires_at <= :now)))`
    ],
    [
      "model",
      `:attempt = 2 AND EXISTS (SELECT 1 FROM runs AS r, json_each(r.calls) AS c
         WHERE r.scope = '${scope}' AND ${key("r.")} AND r.attempt = 1
         AND json_extract(c.value, '$.model_id') IS NOT :model)`
    ]
  ];
}

const LIVE = batchSql({
  queueKey: `scope = 'live' AND ${LIVE_KEY()}`,
  rules: [
    ...identityRules("live", LIVE_KEY),
    // A comment or label request belongs to the head it was made on.
    [
      "already-ran",
      `:request <> 'auto' AND EXISTS (SELECT 1 FROM runs WHERE scope = 'live'
         AND repo = :repo AND pr = :pr AND request = :request AND sha <> :sha)`
    ],
    // A walkthrough request that ended (done, budget-limited, stopped or
    // superseded) starts no more pages, even one dispatched or queued before it ended.
    [
      "already-ran",
      `:kind = 'walkthrough' AND EXISTS (SELECT 1 FROM walkthrough_requests WHERE repo = :repo
         AND pr = :pr AND request = :request AND state IN ('done', 'pr-limit', 'stopped', 'dropped'))`
    ],
    // A review request cancelled by a close or a push starts nothing, even one
    // dispatched before it was cancelled (reviews.mjs).
    [
      "already-ran",
      `:round IS NOT NULL AND EXISTS (SELECT 1 FROM review_intents WHERE repo = :repo
         AND pr = :pr AND request = :request AND state = 'dropped')`
    ],
    // Nor does a grade dropped by a close or a newer push (results.mjs).
    [
      "already-ran",
      `:kind = 'grade' AND EXISTS (SELECT 1 FROM grade_intents WHERE repo = :repo
         AND pr = :pr AND sha = :sha AND request = :request AND state = 'dropped')`
    ],
    // Who may spend: an outside author needs a maintainer's approval of this head.
    [
      "awaiting-approval",
      `:author_group = 'outside' AND NOT EXISTS (SELECT 1 FROM approvals
         WHERE repo = :repo AND pr = :pr AND sha = :sha)`
    ],
    ...retryRules("live", LIVE_KEY),
    // Rounds: join the latest round on its head, or open the next one.
    [
      "invalid-request",
      `:round IS NOT NULL AND :attempt = 1 AND :round NOT IN (${LATEST_ROUND}, ${LATEST_ROUND} + 1)`
    ],
    [
      "invalid-request",
      `:round IS NOT NULL AND EXISTS (SELECT 1 FROM rounds
         WHERE repo = :repo AND pr = :pr AND round = :round AND sha <> :sha)`
    ],
    // Overlapping requests coalesce: one job per kind and unit in a round.
    [
      "already-ran",
      `:round IS NOT NULL AND EXISTS (SELECT 1 FROM runs WHERE scope = 'live' AND repo = :repo
         AND pr = :pr AND round = :round AND kind = :kind AND unit = :unit AND attempt = :attempt)`
    ],
    // No new round while the previous one is still running.
    [
      "already-ran",
      `${NEW_ROUND} AND EXISTS (SELECT 1 FROM runs WHERE scope = 'live' AND repo = :repo
         AND pr = :pr AND round = :round - 1 AND ended_at IS NULL AND expires_at > :now)`
    ],
    // Each request opens at most one round: auto once, each comment or review-again once.
    [
      "already-ran",
      `${NEW_ROUND} AND EXISTS (SELECT 1 FROM rounds
         WHERE repo = :repo AND pr = :pr AND opened_by = :request)`
    ],
    // Round counters. A giant's review-again label grants one extra round.
    [
      "counter-limit",
      `${NEW_ROUND} AND :round_limit IS NOT NULL AND :request NOT LIKE 'label:%'
         AND (SELECT COUNT(*) FROM rounds WHERE repo = :repo AND pr = :pr
           AND opened_by NOT LIKE 'label:%') >= :round_limit`
    ],
    // Five automatic grades per PR. Retries reuse the counter.
    [
      "counter-limit",
      `:kind = 'grade' AND :request = 'auto' AND :attempt = 1 AND (SELECT COUNT(*) FROM runs
         WHERE scope = 'live' AND repo = :repo AND pr = :pr AND kind = 'grade'
         AND request = 'auto' AND attempt = 1) >= :auto_grades`
    ],
    // Allowances: settled charges plus outstanding holds.
    ["pr-limit", `${SPENT("scope = 'live' AND repo = :repo AND pr = :pr")} > :pr_limit`],
    ["day-limit", `${SPENT("scope = 'live' AND day = :day")} > :day_limit`],
    ["month-limit", `${SPENT("scope = 'live' AND month = :month")} > :month_limit`],
    ["queued", SLOTS_FULL]
  ]
});

const REPLAY = batchSql({
  queueKey: `scope = 'replay' AND ${REPLAY_KEY()}`,
  rules: [
    ...identityRules("replay", REPLAY_KEY),
    [
      "replay-limit",
      `NOT EXISTS (SELECT 1 FROM replay_budgets WHERE budget_id = :budget_id
         AND expires_at > :now AND policy_revision = :policy_revision)`
    ],
    ...retryRules("replay", REPLAY_KEY),
    [
      "replay-limit",
      `${SPENT("scope = 'replay' AND budget_id = :budget_id")} >
         (SELECT limit_usd_micros FROM replay_budgets WHERE budget_id = :budget_id)`
    ],
    ["queued", SLOTS_FULL]
  ]
});

// The statements of one reservation batch, built once at load. The first records
// the decision; the others act on it.
function batchSql({queueKey, rules}) {
  const whens = rules.map(([reason, when]) => `WHEN ${when} THEN '${reason}'`).join("\n");
  const columns = KEY_COLUMNS.join(", ");
  const values = KEY_COLUMNS.map((c) => `:${c}`).join(", ");
  return [
    `INSERT INTO reserve_decisions (decision_id, scope, request_key, decided_at, outcome, ref_id)
         SELECT :decision_id, :scope, :key, :now, d.outcome, CASE d.outcome
           WHEN 'allowed' THEN :reservation_id
           WHEN 'queued' THEN COALESCE(:queue_id,
             (SELECT queue_id FROM queue WHERE ${queueKey} AND attempt = :attempt), :new_queue_id)
         END
         FROM (SELECT CASE ${whens} ELSE 'allowed' END AS outcome) AS d`,
    `INSERT INTO runs (reservation_id, ${columns}, queue_id, policy_revision, requested_model,
       prompt_revision, max_usd_micros, charged_usd_micros, day, month, started_at, expires_at)
     SELECT :reservation_id, ${values}, :queue_id, :policy_revision, :model,
       :prompt_revision, :max_usd_micros, :max_usd_micros, :day, :month, :now, :expires_at
     WHERE ${ALLOWED}`,
    `INSERT INTO rounds (repo, pr, round, sha, opened_by, reservation_id, opened_at)
     SELECT :repo, :pr, :round, :sha, :request, :reservation_id, :now
     WHERE ${ALLOWED} AND ${NEW_ROUND}`,
    `INSERT INTO queue (queue_id, ${columns}, urgent, policy_revision, queued_at)
     SELECT :new_queue_id, ${values}, :urgent, :policy_revision, :now
     WHERE ${decided("queued")} AND EXISTS (SELECT 1 FROM reserve_decisions
       WHERE decision_id = :decision_id AND ref_id = :new_queue_id)`,
    // Redeeming a lease consumes the queue entry.
    `DELETE FROM queue WHERE queue_id = :queue_id AND ${ALLOWED}`,
    "SELECT outcome, ref_id FROM reserve_decisions WHERE decision_id = :decision_id"
  ];
}

async function decide(db, sqls, params) {
  try {
    const results = await db.batch(sqls.map((sql) => statement(db, sql, params)));
    const {outcome: state, ref_id: ref} = results.at(-1).results[0];
    if (state === "allowed") {
      return {state, reservation_id: ref, max_usd_micros: params.max_usd_micros};
    }
    if (state === "queued") return {state, queue_id: ref};
    return refuse(state);
  } catch {
    // Fail closed: an unreadable or unwritable ledger never allows a job.
    return refuse("ledger-unavailable");
  }
}

// Parameters for both batches. Live-only and replay-only fields default to null.
function commonParams(
  policy,
  request,
  {now: clock = Date.now, newId = randomUUID, promptRevision = null}
) {
  const job = policy.jobs[request.kind];
  const nowMs = clock();
  const now = iso(nowMs);
  return {
    repo: null,
    pr: null,
    sha: null,
    request: null,
    actor: null,
    round: null,
    author: null,
    budget_id: null,
    case_id: null,
    urgent: 0,
    decision_id: `dec_${newId()}`,
    reservation_id: `rsv_${newId()}`,
    new_queue_id: `q_${newId()}`,
    queue_id: request.queue_id ?? null,
    kind: request.kind,
    unit: request.unit,
    attempt: request.attempt,
    now,
    day: now.slice(0, 10),
    month: now.slice(0, 7),
    expires_at: iso(nowMs + (job.minutes + EXPIRY_GRACE_MINUTES) * MINUTE_MS),
    max_usd_micros: job.max_usd_micros,
    policy_revision: policy.revision,
    model: PINNED_MODEL,
    // Stored with the run: a second write could fail and strand the hold.
    prompt_revision: promptRevision,
    slots: policy.limits.concurrent_jobs
  };
}

// --- Checks that need no ledger data

// The route reads these from GitHub and the policy. A malformed set is a bug in
// the caller, so it throws, and no reservation is made.
function checkLive(live) {
  const ok =
    isObject(live) &&
    typeof live.paused === "boolean" &&
    typeof live.open === "boolean" &&
    typeof live.fork === "boolean" &&
    typeof live.head_sha === "string" &&
    (live.draft === undefined || typeof live.draft === "boolean") &&
    isObject(live.author) &&
    ACCOUNT_ID.test(live.author.id ?? "") &&
    AUTHOR_GROUPS.includes(live.author.group) &&
    (live.requester === null ||
      (isObject(live.requester) &&
        ACCOUNT_ID.test(live.requester.id ?? "") &&
        typeof live.requester.giant === "boolean")) &&
    (live.urgent === undefined || typeof live.urgent === "boolean");
  if (!ok) throw new TypeError("live facts are malformed");
}

function whoMaySpend(r, live) {
  const source = sourceOf(r);
  const giant = live.requester?.giant === true;
  let ok = true;
  if (r.kind === "walkthrough") {
    // Same-repo PRs from the two trusted groups only, started by a giant.
    ok = giant && !live.fork && live.author.group !== "outside";
  } else if (source === "label" || (source === "comment" && r.kind === "grade")) {
    ok = giant; // a giant's review-again, or /docs-ai regrade
  } else if (source === "comment") {
    // @claude review: the PR's author, in the team or an approved writer.
    ok = live.requester.id === live.author.id && live.author.group !== "outside";
  }
  return ok ? null : "not-trusted";
}

// Checks before ledger data, shared by live and replay requests: a usable
// policy, the off switch (step 1) and whether a retry is allowed at all.
function preflight(policy, request, live) {
  return (
    checkPolicy(policy, request.kind) ??
    (live.paused ? "paused" : null) ??
    (request.attempt === 2 && policy.limits.automatic_retries < 1 ? "counter-limit" : null)
  );
}

function checkPolicy(policy, kind) {
  const job = policy?.jobs?.[kind];
  const ok =
    isObject(policy) &&
    typeof policy.revision === "string" &&
    policy.revision.startsWith("sha256:") &&
    isObject(policy.limits) &&
    Number.isSafeInteger(job?.max_usd_micros) &&
    job.max_usd_micros > 0 &&
    Number.isSafeInteger(job.minutes);
  if (!ok) return "budget-unverified";
  // A policy that skipped validatePolicy may still name another model.
  return checkModel(policy, policy.model).ok ? null : "model";
}

function validHead(h) {
  return (
    typeof h.repo === "string" &&
    REPOSITORY.test(h.repo) &&
    Number.isSafeInteger(h.pr) &&
    h.pr > 0 &&
    typeof h.sha === "string" &&
    SHA.test(h.sha)
  );
}

// `pr` for every job but a walkthrough, whose unit is the changed page's path.
function validUnit(kind, unit) {
  if (kind !== "walkthrough") return unit === "pr";
  if (typeof unit !== "string" || unit.length > 300 || !unit.startsWith("src/content/"))
    return false;
  return unit.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

// --- Helpers

// D1 binds positional parameters only. Write SQL with :name placeholders and
// bind them by name; each statement binds just the names it uses.
export function statement(db, sql, params) {
  let parsed = positional.get(sql);
  if (!parsed) {
    const names = [];
    const text = sql.replace(/(?<![\w:]):([a-z_]\w*)/g, (_, name) => {
      let i = names.indexOf(name);
      if (i < 0) i = names.push(name) - 1;
      return `?${i + 1}`;
    });
    parsed = {text, names};
    positional.set(sql, parsed);
  }
  const values = parsed.names.map((name) => {
    if (params[name] === undefined) throw new Error(`missing SQL parameter :${name}`);
    return params[name];
  });
  return db.prepare(parsed.text).bind(...values);
}
const positional = new Map();

// auto, comment or label.
function sourceOf(r) {
  return r.request.split(":")[0];
}

function fail(message) {
  return {ok: false, message};
}

function refuse(reason) {
  return {state: "refused", reason};
}

function pick(obj, keys) {
  return Object.fromEntries(keys.map((k) => [k, obj[k]]));
}

function sameKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function isIso(text) {
  return (
    typeof text === "string" && !Number.isNaN(Date.parse(text)) && iso(Date.parse(text)) === text
  );
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
