// HTTP routes of the docs-ai-gate ledger service.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#ledger-service
// Contract: planning/docs-pr-automation/contract.md#ledger-service
//
// Every operation verifies the caller first (identity.mjs), loads the reviewed
// policy from main through the App, never from the request, and reads the PR,
// author, requester and off switch live from GitHub. Unknown is never approval:
// a failed lookup refuses. This row serves reserve, replay reserve, claim,
// settle, approve and report, and row A6 adds the comment commands. Row B4
// adds grade intents, grade publication and the snapshot and claims reads
// (results.mjs). Row A7 adds the spending alerts read by docs-ai-alerts.yml
// (alerts.mjs). Row C8 lets the daily nudge (docs-nudge.yml) read the report.
// Row C7 adds the gate: evidence publication, review snapshots, decisions,
// label heads, the gate's facts, reconcile requests and the App's webhook
// deliveries (events.mjs), which are signed by the App, not by a caller token.
// Row D3 drains walkthrough requests on every wake and takes page results from
// docs-walkthrough.yml. Row X1 drains review requests on every wake
// (reviews.mjs), which starts docs-review.yml and docs-sdk-snippets.yml.
// Row E1 adds replay decisions and the replay report (replays.mjs).
//
// deps: {db, app (app.mjs client), repository: "owner/name",
//   verify(authorization) => caller, webhookSecret?, recordings? (R2 bucket),
//   now?: () => ms, newId?: () => uuid}

import {headSeenBefore, parseCommand, runCommand} from "../commands.mjs";
import {ALERT_ID, syncAlerts} from "./alerts.mjs";
import {handleDelivery, requestGate, verifySignature} from "./events.mjs";
import {loadPolicy, PINNED_MODEL} from "../policy.mjs";
import {IdentityError} from "./identity.mjs";
import {replayReport, storeReplayDecision} from "./replays.mjs";
import {recordApproval, reserve, reserveReplay, validateRequest} from "./reserve.mjs";
import {claim, claimNext} from "./queue.mjs";
import {
  REVIEW_AGAIN,
  REVIEW_WORKFLOW,
  SDK_WORKFLOW,
  drainReviews,
  moveReviews,
  reviewLevel,
  reviewSent
} from "./reviews.mjs";
import {SettleError, settle} from "./settle.mjs";
import {
  GATE_WORKFLOW,
  GRADE_WORKFLOW,
  WALKTHROUGH_CHECK,
  WALKTHROUGH_WORKFLOW,
  dependents,
  drainGrades,
  drainWalkthroughs,
  gateInputs,
  gradeSent,
  linkRelated,
  publishDecision,
  publishEvidence,
  publishGrade,
  readClaims,
  readLabelHeads,
  readSnapshot,
  recordIntent,
  recordWalkthroughPage,
  storeReview,
  walkthroughSent
} from "./results.mjs";

// The workflow on main that runs each Actions job kind. A job's OIDC identity
// must come from this file to reserve or settle that kind. Product checks run
// only on a giant's machine and are never dispatched to Actions.
export const KIND_WORKFLOWS = Object.freeze({
  grade: GRADE_WORKFLOW,
  review: REVIEW_WORKFLOW,
  challenge: REVIEW_WORKFLOW,
  consistency: REVIEW_WORKFLOW,
  "sdk-method-check": SDK_WORKFLOW,
  walkthrough: WALKTHROUGH_WORKFLOW
});
export const COMMANDS_WORKFLOW = "docs-ai-commands.yml";
export const ALERTS_WORKFLOW = "docs-ai-alerts.yml";
export const NUDGE_WORKFLOW = "docs-nudge.yml";
// The weekly trial report (row E1): reads the live and replay reports and team
// membership, and writes nothing.
export const TRIAL_WORKFLOW = "docs-gate-report.yml";
export const REPORT_WORKFLOWS = Object.freeze([ALERTS_WORKFLOW, NUDGE_WORKFLOW, TRIAL_WORKFLOW]);
// The gate's reconciler (row C7) reads snapshots and publishes decisions. It
// runs on PR events, App dispatches, CI completions and a five-minute sweep.
export const SNAPSHOT_WORKFLOWS = Object.freeze([GATE_WORKFLOW]);
const GATE_EVENTS = ["pull_request_target", "workflow_dispatch", "schedule", "workflow_run"];
// Row B2's label refresh reads label heads and asks for reconciliation.
export const REFRESH_WORKFLOW = "docs-code-checked-refresh.yml";
// Verifiers that publish evidence outside the queue's dispatches.
export const RENDERED_POST_WORKFLOW = "docs-rendered-post.yml";
// docs-grade.yml also runs on PR events, only to record a grade intent.
const INTENT_EVENT = "pull_request_target";
// Allowed Actions callers for identity.mjs: workflow file to the events it may call on.
export const ACTIONS_WORKFLOWS = Object.freeze({
  ...Object.fromEntries(Object.values(KIND_WORKFLOWS).map((f) => [f, ["workflow_dispatch"]])),
  [KIND_WORKFLOWS.grade]: ["workflow_dispatch", INTENT_EVENT],
  [COMMANDS_WORKFLOW]: ["issue_comment"],
  [ALERTS_WORKFLOW]: ["schedule", "workflow_dispatch"],
  [NUDGE_WORKFLOW]: ["schedule", "workflow_dispatch"],
  [TRIAL_WORKFLOW]: ["schedule", "workflow_dispatch"],
  ...Object.fromEntries(SNAPSHOT_WORKFLOWS.map((f) => [f, GATE_EVENTS])),
  [REFRESH_WORKFLOW]: ["pull_request_target"],
  [RENDERED_POST_WORKFLOW]: ["workflow_run"]
});

const ROUTES = {
  "POST /v1/reserve": reserveRoute,
  "POST /v1/replays/reserve": replayReserveRoute,
  "POST /v1/replays/decisions": replayDecisionsRoute,
  "GET /v1/replays/report": replayReportRoute,
  "POST /v1/claim": claimRoute,
  "POST /v1/settle": settleRoute,
  "POST /v1/approve": approveRoute,
  "POST /v1/commands": commandsRoute,
  "GET /v1/report": reportRoute,
  "POST /v1/intents": intentsRoute,
  "POST /v1/results": resultsRoute,
  "GET /v1/snapshot": snapshotRoute,
  "GET /v1/claims": claimsRoute,
  "POST /v1/alerts": alertsRoute,
  "PUT /v1/reviews": reviewsRoute,
  "POST /v1/decisions": decisionsRoute,
  "GET /v1/label-heads": labelHeadsRoute,
  "GET /v1/gate-facts": gateFactsRoute,
  "POST /v1/reconcile": reconcileRoute
};
const PROMPT_REVISION = /^sha256:[0-9a-f]{64}$/;
const ACCOUNT_ID = /^[1-9]\d*$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA = /^[0-9a-f]{40}$/;
const POSITIVE = /^[1-9]\d{0,9}$/;
const SETTLE_STATUS = {
  "invalid-settlement": 400,
  "unknown-reservation": 404,
  conflict: 409,
  "ledger-unavailable": 503
};

export async function handle(req, deps) {
  const url = new URL(req.url);
  const key = `${req.method} ${url.pathname}`;
  if (key === "POST /v1/events") return eventsRoute(req, deps);
  const route = ROUTES[key];
  if (!route) return json(404, {error: "not-found"});

  let caller;
  try {
    caller = await deps.verify(req.headers.get("authorization"));
  } catch (err) {
    if (err instanceof IdentityError && err.reason !== "unavailable") {
      return refused(err.reason === "invalid-token" ? 401 : 403, "not-trusted");
    }
    return refused(503, "ledger-unavailable");
  }

  let body = null;
  if (req.method === "POST" || req.method === "PUT") {
    try {
      body = await req.json();
    } catch {
      return refused(400, "invalid-request");
    }
    if (!isObject(body)) return refused(400, "invalid-request");
  }
  return route({caller, body, url, deps});
}

// The minute tick: claim and dispatch queued Actions work. Also covers expiry
// and unpause, which free slots without a request.
export async function tick(deps) {
  const policy = await policyOf(deps);
  if (policy) await wakeAll(deps, policy);
}

// POST /v1/reserve: AnyRequest plus optional queue_id and the prompt revision.
async function reserveRoute({caller, body, deps}) {
  const {prompt_revision: promptRevision, ...request} = body;
  if (!PROMPT_REVISION.test(promptRevision ?? "") || !validateRequest(request).ok) {
    return refused(400, "invalid-request");
  }
  if (request.repo !== deps.repository) return refused(400, "invalid-request");
  if (!mayRun(caller, {scope: "live", kind: request.kind})) return refused(403, "not-trusted");

  // First, so a run by hand learns nothing else and writes no note on the PR.
  if (caller.type === "actions" && !(await wasSent(deps.db, request))) {
    return reply({state: "refused", reason: await unsentReason(deps.app, request)});
  }

  const policy = await policyOf(deps);
  if (!policy) return reply({state: "refused", reason: "budget-unverified"});
  if (await jobPaused(deps.db, "live", request)) return reply({state: "refused", reason: "model"});

  let live;
  try {
    live = await liveFacts(deps, request);
  } catch (err) {
    if (err instanceof RequestError) return reply({state: "refused", reason: "invalid-request"});
    return reply({state: "refused", reason: "ledger-unavailable"});
  }
  return reply(await reserve(deps.db, policy, request, live, {...opts(deps), promptRevision}));
}

// POST /v1/replays/reserve: an owner-approved one-off budget. Operators only:
// historical work is never dispatched to a live workflow.
async function replayReserveRoute({caller, body, deps}) {
  const {prompt_revision: promptRevision, ...request} = body;
  if (!PROMPT_REVISION.test(promptRevision ?? "")) return refused(400, "invalid-request");
  if (!mayRun(caller, {scope: "replay", kind: request.kind})) return refused(403, "not-trusted");
  const policy = await policyOf(deps);
  if (!policy) return reply({state: "refused", reason: "budget-unverified"});
  if (await jobPaused(deps.db, "replay", request))
    return reply({state: "refused", reason: "model"});
  let paused;
  try {
    paused = await deps.app.paused();
  } catch {
    return reply({state: "refused", reason: "ledger-unavailable"});
  }
  return reply(
    await reserveReplay(deps.db, policy, request, {paused}, {...opts(deps), promptRevision})
  );
}

// POST /v1/claim: the signed-in local client claims its own queued product
// check, or the replay runner its own replay. Never an Actions caller.
async function claimRoute({caller, body, deps}) {
  if (caller.type !== "operator") return refused(403, "not-trusted");
  if (!sameKeys(body, ["queue_id"]) || typeof body.queue_id !== "string") {
    return refused(400, "invalid-request");
  }
  const policy = await policyOf(deps);
  if (!policy) return reply({state: "refused", reason: "budget-unverified"});
  const row = await deps.db
    .prepare("SELECT scope FROM queue WHERE queue_id = ?1")
    .bind(body.queue_id)
    .first();
  let paused;
  try {
    paused = await deps.app.paused();
  } catch {
    return reply({state: "refused", reason: "ledger-unavailable"});
  }
  // The caller is verified, so `as` names its own kind of work.
  const as = row?.scope === "replay" ? "replay" : "local";
  return reply(
    await claim(deps.db, policy, body.queue_id, {as, paused, readPr: prReader(deps)}, opts(deps))
  );
}

// POST /v1/settle: Settlement to the stored settlement, then wake the queue.
async function settleRoute({caller, body, deps}) {
  const run =
    typeof body.reservation_id === "string"
      ? await deps.db
          .prepare("SELECT scope, kind FROM runs WHERE reservation_id = ?1")
          .bind(body.reservation_id)
          .first()
      : null;
  if (!run) return json(404, {error: "unknown-reservation"});
  if (!mayRun(caller, run)) return refused(403, "not-trusted");
  const policy = await policyOf(deps);
  if (!policy) return json(503, {error: "budget-unverified"});

  let stored;
  try {
    stored = await settle(deps.db, policy, body, opts(deps));
  } catch (err) {
    if (err instanceof SettleError) {
      return json(SETTLE_STATUS[err.code] ?? 500, {error: err.code, message: err.message});
    }
    throw err;
  }
  await wakeAll(deps, policy);
  return reply(stored);
}

// POST /v1/approve: Head plus actor and comment_id, from the commands workflow.
// Checked again here against GitHub: the comment is that account's
// `/docs-ai approve` on this PR, the account has Write and is not the PR's
// author, and the head is current. Only for spending, never a merge approval.
async function approveRoute({caller, body, deps}) {
  if (caller.type !== "actions" || caller.workflow !== COMMANDS_WORKFLOW) {
    return refused(403, "not-trusted");
  }
  const fields = ["v", "repo", "pr", "sha", "actor", "comment_id"];
  const ok =
    sameKeys(body, fields) &&
    body.v === 1 &&
    body.repo === deps.repository &&
    Number.isSafeInteger(body.pr) &&
    body.pr > 0 &&
    ACCOUNT_ID.test(body.actor ?? "") &&
    ACCOUNT_ID.test(body.comment_id ?? "");
  if (!ok) return refused(400, "invalid-request");

  let reason = null;
  try {
    const [comment, pr] = await Promise.all([
      deps.app.issueComment(Number(body.comment_id)),
      deps.app.pullRequest(body.pr)
    ]);
    if (!comment || comment.issue !== body.pr || String(comment.actor.id) !== body.actor) {
      reason = "invalid-request";
    } else if (parseCommand(comment.body) !== "approve") {
      reason = "invalid-request";
    } else if (
      !pr.open ||
      pr.head_sha !== body.sha ||
      !(await headSeenBefore(deps.db, body, pr, comment))
    ) {
      reason = "stale-commit";
    } else if (String(pr.author.id) === body.actor) {
      reason = "not-trusted";
    } else if (!(await deps.app.repoPermission(comment.actor.login)).write) {
      reason = "not-trusted";
    }
  } catch {
    return refused(503, "ledger-unavailable");
  }
  if (reason) return refused(reason === "invalid-request" ? 400 : 403, reason);

  const head = {v: 1, repo: body.repo, pr: body.pr, sha: body.sha};
  const record = await recordApproval(deps.db, head, body.actor, body.comment_id, opts(deps));
  const policy = await policyOf(deps);
  if (policy) await wakeAll(deps, policy); // resume work that waited for approval
  return reply(record);
}

// POST /v1/commands: {v, repo, pr, comment_id} from the commands workflow on
// issue_comment. commands.mjs rereads the comment, PR and roles live and
// records the accepted command. An approval resumes work that waited for it.
async function commandsRoute({caller, body, deps}) {
  if (caller.type !== "actions" || caller.workflow !== COMMANDS_WORKFLOW) {
    return refused(403, "not-trusted");
  }
  const ok =
    sameKeys(body, ["v", "repo", "pr", "comment_id"]) &&
    body.v === 1 &&
    body.repo === deps.repository &&
    Number.isSafeInteger(body.pr) &&
    body.pr > 0 &&
    typeof body.comment_id === "string" &&
    ACCOUNT_ID.test(body.comment_id);
  if (!ok) return refused(400, "invalid-request");
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  let result;
  try {
    result = await runCommand(body, {db: deps.db, app: deps.app, policy, now: deps.now});
  } catch {
    return refused(503, "ledger-unavailable");
  }
  if (["approved", "intent"].includes(result.outcome) && !result.repeated) {
    await wakeAll(deps, policy);
    // A new walkthrough request supersedes the head's older walkthrough evidence.
    if (result.command === "walkthrough") await reconcileAfter(deps, [body.pr], policy);
  }
  return reply(result);
}

// POST /v1/intents: {v, repo, pr, sha, grade_required, sdk_floor} from
// docs-grade.yml on a PR event, classified by main's code. Records the head's
// automatic grade intent, ready after the quiet period. No model, no spend.
async function intentsRoute({caller, body, deps}) {
  if (!isActions(caller, KIND_WORKFLOWS.grade, INTENT_EVENT)) return refused(403, "not-trusted");
  const ok =
    sameKeys(body, ["v", "repo", "pr", "sha", "grade_required", "sdk_floor"]) &&
    body.v === 1 &&
    body.repo === deps.repository &&
    Number.isSafeInteger(body.pr) &&
    body.pr > 0 &&
    SHA.test(body.sha ?? "") &&
    typeof body.grade_required === "boolean" &&
    typeof body.sdk_floor === "boolean";
  if (!ok) return refused(400, "invalid-request");
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  const pr = await deps.app.pullRequest(body.pr);
  if (!pr.open || pr.head_sha !== body.sha) return refused(409, "stale-commit");
  const head = {repo: body.repo, pr: body.pr, sha: body.sha};
  const facts = {grade_required: body.grade_required, sdk_floor: body.sdk_floor};
  const recorded = await recordIntent(deps.db, policy, head, facts, opts(deps));
  await moveReviews(deps.db, policy, head, opts(deps)); // in case the push's delivery was missed
  await wakeAll(deps, policy); // drops older heads' intents
  return reply({v: 1, ...head, ...recorded});
}

// POST /v1/results: a Grade from docs-grade.yml, published as the docs-grade
// check, or a verifier's Evidence from its producer workflow (row C7). Either
// reconciles the gate.
async function resultsRoute({caller, body, deps}) {
  if (body.check === WALKTHROUGH_CHECK) return walkthroughResultsRoute({caller, body, deps});
  if (Object.hasOwn(body, "check")) {
    const res = await publishEvidence(deps, body, caller, opts(deps));
    if (res.status === 200 && !res.body.repeated) await reconcileAfter(deps, [body.pr]);
    return json(res.status, res.body);
  }
  if (!isActions(caller, KIND_WORKFLOWS.grade, "workflow_dispatch"))
    return refused(403, "not-trusted");
  const res = await publishGrade(deps, body, opts(deps));
  if (res.status === 200 && !res.body.repeated) {
    await linkRelated(deps.db, body); // the reverse index of related PRs
    const policy = await policyOf(deps);
    if (policy) await wakeAll(deps, policy); // a published grade ends its intents
    await reconcileAfter(deps, [body.pr], policy);
  }
  return json(res.status, res.body);
}

// POST /v1/results with one page's docs-walkthrough Evidence (unit = the
// page) from docs-walkthrough.yml (row D3). The ledger checks the attempt,
// stores it by page, plans the request again, publishes the aggregate and
// reconciles the gate.
async function walkthroughResultsRoute({caller, body, deps}) {
  if (!isActions(caller, KIND_WORKFLOWS.walkthrough, "workflow_dispatch")) {
    return refused(403, "not-trusted");
  }
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  const res = await recordWalkthroughPage(deps, policy, body, caller, opts(deps));
  if (res.status === 200) await reconcileAfter(deps, [body.pr], policy);
  return json(res.status, res.body);
}

// --- The gate (row C7)

// Mark the heads pending and dispatch the gate after a publisher write. A
// failure here never undoes the write: the sweep reconciles within five minutes.
async function reconcileAfter(deps, prs, policy) {
  policy ??= await policyOf(deps);
  if (!policy) return;
  try {
    await requestGate(deps, policy, prs, opts(deps));
  } catch {
    // The sweep tries again.
  }
}

function isGate(caller) {
  return caller.type === "actions" && SNAPSHOT_WORKFLOWS.includes(caller.workflow);
}

// POST /v1/events: a GitHub App webhook delivery, signed with the App's
// webhook secret. Unsigned or wrongly signed deliveries change nothing.
async function eventsRoute(req, deps) {
  const text = await req.text();
  if (!(await verifySignature(deps.webhookSecret, text, req.headers.get("x-hub-signature-256")))) {
    return refused(401, "not-trusted");
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return refused(400, "invalid-request");
  }
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  const delivery = {
    event: req.headers.get("x-github-event"),
    delivery: req.headers.get("x-github-delivery"),
    payload
  };
  return reply(await handleDelivery(deps, policy, delivery, opts(deps)));
}

// PUT /v1/reviews: an ApprovalSnapshot from the gate's reconciler, revalidated
// against GitHub before it is stored.
async function reviewsRoute({caller, body, deps}) {
  if (!isGate(caller)) return refused(403, "not-trusted");
  const res = await storeReview(deps, body, opts(deps));
  return json(res.status, res.body);
}

// POST /v1/decisions: a Decision from the gate's reconciler. Stored for the
// trial and the report; only the active decision becomes the docs-gate check.
async function decisionsRoute({caller, body, deps}) {
  if (!isGate(caller)) return refused(403, "not-trusted");
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  const res = await publishDecision(deps, body, policy, opts(deps));
  return json(res.status, res.body);
}

// GET /v1/label-heads?repo=…&pr=…: the head each label event was added on,
// for the gate and the code-checked refresh.
async function labelHeadsRoute({caller, url, deps}) {
  const reader =
    caller.type === "operator" || isGate(caller) || isActions(caller, REFRESH_WORKFLOW, "pull_request_target");
  if (!reader) return refused(403, "not-trusted");
  const pr = prParam(url, deps);
  if (!pr) return refused(400, "invalid-request");
  return reply({v: 1, repo: deps.repository, pr, heads: await readLabelHeads(deps.db, deps.repository, pr)});
}

// GET /v1/gate-facts?repo=…&pr=…: what the gate reads through the App only:
// live team membership and whether the PR's author has the Write role.
// Unknown is never an answer: a failed lookup is an error.
async function gateFactsRoute({caller, url, deps}) {
  if (!(caller.type === "operator" || isGate(caller) || isTrialReport(caller))) return refused(403, "not-trusted");
  const pr = prParam(url, deps);
  if (!pr) return refused(400, "invalid-request");
  const [giants, sdkEngineers, permission] = await Promise.all([
    deps.app.teamMembers("giants"),
    deps.app.teamMembers("sdk_engineers"),
    deps.app.pullRequest(pr).then((live) => deps.app.repoPermission(live.author.login))
  ]);
  return reply({
    v: 1,
    repo: deps.repository,
    pr,
    author_write: permission.write,
    teams: {giants, sdk_engineers: sdkEngineers}
  });
}

// POST /v1/reconcile {v, repo, pr}: any allowed workflow on main (ACTIONS_WORKFLOWS)
// or a giant asks for the gate after a write of its own, such as a label removal. The bot's
// write cannot start another workflow, so the App dispatches the gate.
async function reconcileRoute({caller, body, deps}) {
  if (caller.type !== "actions" && caller.type !== "operator") return refused(403, "not-trusted");
  const ok =
    sameKeys(body, ["v", "repo", "pr"]) &&
    body.v === 1 &&
    body.repo === deps.repository &&
    Number.isSafeInteger(body.pr) &&
    body.pr > 0;
  if (!ok) return refused(400, "invalid-request");
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  await deps.app.pullRequest(body.pr); // an unknown PR is an error, not a dispatch
  const prs = [body.pr, ...(await dependents(deps.db, deps.repository, body.pr))];
  await requestGate(deps, policy, prs, opts(deps));
  return reply({v: 1, repo: deps.repository, pr: body.pr, state: "requested", reconcile: prs});
}

function prParam(url, deps) {
  const q = url.searchParams;
  if (q.get("repo") !== deps.repository || !POSITIVE.test(q.get("pr") ?? "")) return null;
  return Number(q.get("pr"));
}

// GET /v1/snapshot?repo=…&pr=…&sha=…: the gate's reconciler or a giant.
async function snapshotRoute({caller, url, deps}) {
  if (!(caller.type === "operator" || isGate(caller))) return refused(403, "not-trusted");
  const q = url.searchParams;
  const ok =
    q.get("repo") === deps.repository &&
    POSITIVE.test(q.get("pr") ?? "") &&
    SHA.test(q.get("sha") ?? "");
  if (!ok) return refused(400, "invalid-request");
  const head = {repo: deps.repository, pr: Number(q.get("pr")), sha: q.get("sha")};
  const res = await readSnapshot(deps, head, opts(deps));
  // Row C7: the current evidence, human raises and automatic escalation.
  if (res.status === 200) Object.assign(res.body, await gateInputs(deps, head));
  return json(res.status, res.body);
}

// GET /v1/claims?repo=…: the signed-in local product check only.
async function claimsRoute({caller, url, deps}) {
  if (caller.type !== "operator") return refused(403, "not-trusted");
  if (url.searchParams.get("repo") !== deps.repository) return refused(400, "invalid-request");
  return reply(await readClaims(deps, deps.repository));
}

// GET /v1/report?from=…&to=…: runs and queue entries for the half-open UTC
// range, including entries still open. Live work only: replays have their own report.
async function reportRoute({caller, url, deps}) {
  const reader =
    caller.type === "operator" ||
    (caller.type === "actions" && REPORT_WORKFLOWS.includes(caller.workflow));
  if (!reader) return refused(403, "not-trusted");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!ISO.test(from ?? "") || !ISO.test(to ?? "") || !(from < to)) {
    return refused(400, "invalid-request");
  }
  const runs = await deps.db
    .prepare(
      `SELECT * FROM runs WHERE scope = 'live' AND started_at < ?2
         AND (ended_at IS NULL OR ended_at >= ?1)
       ORDER BY started_at, reservation_id`
    )
    .bind(from, to)
    .all();
  const queue = await deps.db
    .prepare(
      `SELECT * FROM queue WHERE scope = 'live' AND queued_at < ?1
       ORDER BY queued_at, queue_id`
    )
    .bind(to)
    .all();
  const decisions = await deps.db
    .prepare(
      `SELECT decision FROM decisions WHERE evaluated_at >= ?1 AND evaluated_at < ?2
       ORDER BY evaluated_at, evaluation_id`
    )
    .bind(from, to)
    .all();
  return reply({
    runs: runs.results.map(toRun),
    queue: queue.results.map(toQueued),
    decisions: decisions.results.map((d) => JSON.parse(d.decision))
  });
}

// --- Replays (row E1)

function isTrialReport(caller) {
  return caller.type === "actions" && caller.workflow === TRIAL_WORKFLOW;
}

// POST /v1/replays/decisions: {budget_id, case_id, decision} from the operator
// running an approved replay. Stored under the budget ID only: never a live
// decision, check, label or evidence, whatever the PR's state.
async function replayDecisionsRoute({caller, body, deps}) {
  if (caller.type !== "operator") return refused(403, "not-trusted");
  const res = await storeReplayDecision(deps, body, opts(deps));
  return json(res.status, res.body);
}

// GET /v1/replays/report?budget_id=…: one budget's cases, runs, decisions and totals.
async function replayReportRoute({caller, url, deps}) {
  if (!(caller.type === "operator" || isTrialReport(caller))) return refused(403, "not-trusted");
  const res = await replayReport(deps.db, url.searchParams.get("budget_id"));
  return json(res.status, res.body);
}

// POST /v1/alerts: {v: 1, sent: alert IDs posted to Slack} from the alerts
// workflow on main. Marks those posted, records newly due alerts and returns
// {v: 1, pending: alerts still to post}. Never spends or calls a model.
async function alertsRoute({caller, body, deps}) {
  if (caller.type !== "actions" || caller.workflow !== ALERTS_WORKFLOW) {
    return refused(403, "not-trusted");
  }
  const ok =
    sameKeys(body, ["v", "sent"]) &&
    body.v === 1 &&
    Array.isArray(body.sent) &&
    body.sent.length <= 100 &&
    body.sent.every((id) => typeof id === "string" && ALERT_ID.test(id));
  if (!ok) return refused(400, "invalid-request");
  const policy = await policyOf(deps);
  if (!policy) return refused(503, "ledger-unavailable");
  return reply({v: 1, pending: await syncAlerts(deps.db, policy, body.sent, opts(deps))});
}

// --- Shared steps

// Which caller may reserve or settle which work: the kind's own workflow on
// main, or a signed-in giant for product checks and replays.
function mayRun(caller, {scope, kind}) {
  if (caller.type === "operator") return scope === "replay" || kind === "product-check";
  return (
    scope === "live" &&
    Object.hasOwn(KIND_WORKFLOWS, kind) &&
    isActions(caller, KIND_WORKFLOWS[kind], "workflow_dispatch")
  );
}

function isActions(caller, workflow, event) {
  return caller.type === "actions" && caller.workflow === workflow && caller.event_name === event;
}

async function policyOf(deps) {
  try {
    return loadPolicy(await deps.app.policyText());
  } catch {
    return null; // refuse as budget-unverified: no job runs on an unread policy
  }
}

// Whether the ledger itself sent this job to Actions. Anyone with Write can run
// a job's workflow on main by hand, with inputs of their choosing, and its OIDC
// token looks the same. So a job reserves only for a request the ledger
// recorded, for that head, actor and attempt, and has dispatched. The refusal
// is not stored as a decision: a run by hand cannot end the real request.
function wasSent(db, r) {
  if (r.kind === "grade") return gradeSent(db, r);
  return r.kind === "walkthrough" ? walkthroughSent(db, r) : reviewSent(db, r);
}

// A push replaces the request of the job it overtook, so say which it was.
async function unsentReason(app, request) {
  try {
    const {head_sha} = await app.pullRequest(request.pr);
    return head_sha === request.sha ? "not-trusted" : "stale-commit";
  } catch {
    return "not-trusted";
  }
}

// G31: a job whose response reported another model stays paused pending
// investigation. Its retry and every later request for the same job refuse,
// until a giant asks for that job again with /docs-ai regrade or
// /docs-ai walkthrough. Another mismatch pauses it again.
async function jobPaused(db, scope, r) {
  const key =
    scope === "live"
      ? "r.repo = ?2 AND r.pr = ?3 AND r.kind = ?4 AND r.unit = ?5"
      : "r.budget_id = ?2 AND r.case_id = ?3 AND r.kind = ?4 AND r.unit = ?5";
  const row = await db
    .prepare(
      `SELECT 1 AS paused FROM runs AS r, json_each(r.calls) AS c
       WHERE r.scope = '${scope}' AND ${key}
         AND json_extract(c.value, '$.model_id') IS NOT ?1
         AND NOT EXISTS (SELECT 1 FROM command_intents AS i WHERE r.scope = 'live'
           AND i.repo = r.repo AND i.pr = r.pr AND i.kind = r.kind AND i.outcome = 'intent'
           AND i.command IN ('regrade', 'walkthrough') AND i.created_at > r.ended_at)
       LIMIT 1`
    )
    .bind(
      PINNED_MODEL,
      ...(scope === "live" ? [r.repo, r.pr] : [r.budget_id ?? "", r.case_id ?? ""]),
      r.kind ?? "",
      r.unit ?? ""
    )
    .first();
  return row !== null;
}

class RequestError extends Error {}

// The facts reserve needs, read live from GitHub and the App.
async function liveFacts(deps, request) {
  const {app} = deps;
  const [paused, pr, requester] = await Promise.all([
    app.paused(),
    app.pullRequest(request.pr),
    requesterOf(app, request)
  ]);
  return {
    paused,
    open: pr.open,
    draft: pr.draft,
    head_sha: pr.head_sha,
    fork: pr.fork,
    author: await authorOf(app, pr.author),
    requester
  };
}

async function authorOf(app, author) {
  const roles = await app.roles(author.login);
  const group = roles.staff ? "team" : roles.write ? "writer" : "outside";
  return {id: String(author.id), group};
}

// The account that asked, verified from the comment or label event on GitHub.
// Automatic work has none.
async function requesterOf(app, request) {
  const [source, id] = request.request.split(":");
  if (source === "auto") return null;
  const event =
    source === "comment" ? await app.issueComment(Number(id)) : await app.issueEvent(Number(id));
  const ok =
    event &&
    event.issue === request.pr &&
    (source === "comment" || (event.event === "labeled" && event.label === REVIEW_AGAIN));
  if (!ok) throw new RequestError(`${request.request} is not a request on PR ${request.pr}`);
  return {
    id: String(event.actor.id),
    giant: await app.isTeamMember("giants", event.actor.login)
  };
}

// queue.mjs readPr contract: {open, draft, head_sha, author: {id, group}}.
function prReader(deps) {
  return async ({pr}) => {
    const live = await deps.app.pullRequest(pr);
    return {
      open: live.open,
      draft: live.draft,
      head_sha: live.head_sha,
      author: await authorOf(deps.app, live.author)
    };
  };
}

// Claim eligible Actions work and dispatch each with its queue_id. Pause stops
// claims. A dispatch that fails leaves the lease to lapse and be claimed again.
async function wake(deps, policy) {
  let paused;
  try {
    paused = await deps.app.paused();
  } catch {
    return {claimed: [], dropped: [], skipped: []};
  }
  const result = await claimNext(deps.db, policy, {paused, readPr: prReader(deps)}, opts(deps));
  for (const q of result.claimed) {
    try {
      const level = await reviewLevel(deps.db, q);
      await deps.app.dispatchWorkflow(KIND_WORKFLOWS[q.kind], dispatchInputs({...q, level}));
    } catch {
      // The lease lapses after two minutes and the next tick reclaims it.
    }
  }
  return result;
}

// Wake the queue, then plan grade, walkthrough and review requests. A failed
// drain leaves them for the next tick.
async function wakeAll(deps, policy) {
  await wake(deps, policy);
  try {
    await drainGrades(deps, policy, opts(deps));
  } catch {
    // The minute tick tries again.
  }
  try {
    const steps = await drainWalkthroughs(deps, policy, opts(deps));
    // An ended request can change the evidence, the escalation or the PR-budget flag.
    const ended = steps.filter((s) => ["done", "stop", "escalate", "pr-limit"].includes(s.action));
    if (ended.length) await reconcileAfter(deps, [...new Set(ended.map((s) => s.pr))], policy);
  } catch {
    // The minute tick tries again.
  }
  try {
    await drainReviews(deps, policy, opts(deps));
  } catch {
    // The minute tick tries again.
  }
}

// A workflow that runs several kinds (docs-review.yml) also needs the kind, so a
// queued challenge is redeemed as a challenge, and the level the round was asked
// for with. Single-kind workflows declare neither input and would reject them.
const SHARED_WORKFLOWS = new Set(
  Object.values(KIND_WORKFLOWS).filter((f, i, all) => all.indexOf(f) !== i)
);

export function dispatchInputs(q) {
  const inputs = {pr: String(q.pr), sha: q.sha, request: q.request, queue_id: q.queue_id};
  if (SHARED_WORKFLOWS.has(KIND_WORKFLOWS[q.kind])) {
    inputs.kind = q.kind;
    if (q.level) inputs.level = String(q.level);
  }
  if (q.actor !== null) inputs.actor = q.actor;
  if (q.unit !== "pr") inputs.unit = q.unit;
  if (q.round !== null) inputs.round = String(q.round);
  if (q.attempt !== 1) inputs.attempt = String(q.attempt);
  return inputs;
}

function toRun(row) {
  return {
    v: 1,
    repo: row.repo,
    pr: row.pr,
    sha: row.sha,
    kind: row.kind,
    request: row.request,
    unit: row.unit,
    attempt: row.attempt,
    actor: row.actor,
    round: row.round,
    author: row.author,
    policy_revision: row.policy_revision,
    reservation_id: row.reservation_id,
    requested_model: row.requested_model,
    prompt_revision: row.prompt_revision,
    max_usd_micros: row.max_usd_micros,
    charged_usd_micros: row.charged_usd_micros,
    started_at: row.started_at,
    ended_at: row.ended_at,
    settlement:
      row.ended_at === null
        ? null
        : {
            reservation_id: row.reservation_id,
            used_usd_micros: row.used_usd_micros,
            calls: row.calls === null ? null : JSON.parse(row.calls),
            outcome: row.outcome
          }
  };
}

function toQueued(row) {
  return {
    v: 1,
    repo: row.repo,
    pr: row.pr,
    sha: row.sha,
    kind: row.kind,
    request: row.request,
    unit: row.unit,
    attempt: row.attempt,
    actor: row.actor,
    round: row.round,
    queue_id: row.queue_id,
    queued_at: row.queued_at,
    lease_until: row.lease_until,
    urgent: row.urgent === 1
  };
}

function opts(deps) {
  const o = {};
  if (deps.now) o.now = deps.now;
  if (deps.newId) o.newId = deps.newId;
  return o;
}

function reply(body) {
  return json(200, body);
}

function refused(status, reason) {
  return json(status, {state: "refused", reason});
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {"content-type": "application/json"}
  });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}
