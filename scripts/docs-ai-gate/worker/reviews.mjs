// Review rounds in the docs-ai-gate ledger (row X1): when to start docs-review.yml
// and, for SDK changes, docs-sdk-snippets.yml.
// Spec: planning/docs-pr-automation/specs/06-reviewer.md, 13-sdk-snippet-check.md
// Contract: planning/docs-pr-automation/contract.md#event-flow
//
// - recordReviewEvent handles the App's pull_request deliveries. A PR opened or
//   reopened ready, or marked ready, gets one initial intent (`auto`). A push
//   moves it to the new head until a round has started. Closing the PR cancels
//   everything pending or queued. A giant's review-again label is one request of its own.
// - drainReviews copies each accepted `@claude review` (commands.mjs) in once,
//   plans every open intent on a graded head (scripts/docs-gate/intents.mjs
//   planReview) and dispatches the ones that are due. It never creates a
//   request, so no tick or sweep can start a new paid round.
//
// This decides only when to ask. Reserve rechecks the head, the approval, the
// round limits and every allowance when the job starts, and queues it when the
// slots are full. Overlapping requests on a head share one round.

import {effectiveLevel} from "../../docs-gate/evaluate.mjs";
import {planReview} from "../../docs-gate/intents.mjs";
import {OPEN_REVIEW} from "../commands.mjs";
import {LATEST_ROUND, statement} from "./reserve.mjs";
import {humanFloor, prFacts} from "./results.mjs";

export const REVIEW_WORKFLOW = "docs-review.yml";
export const SDK_WORKFLOW = "docs-sdk-snippets.yml";
export const REVIEW_AGAIN = "review-again";
const READY = ["opened", "reopened", "ready_for_review"];
const MINUTE_MS = 60 * 1000;
const HEAD = "repo = :repo AND pr = :pr AND sha = :sha";
const PENDING = "state IN ('waiting', 'dispatched')";
const STARTED = "EXISTS (SELECT 1 FROM rounds WHERE repo = :repo AND pr = :pr)";
// The head's quiet period, the same one its grade waits for.
const READY_AT = `COALESCE((SELECT ready_at FROM grade_intents WHERE ${HEAD} AND request = 'auto'), :quiet)`;
// A row as if it had never been dispatched, on head :sha.
const RESET = `sha = :sha, state = 'waiting', reason = 'grade', round = NULL, level = NULL,
  sdk = 'none', dispatched_at = NULL, dispatches = 0, updated_at = :now`;
const IMPORT_COMMENTS = `
  INSERT INTO review_intents (repo, pr, request, sha, actor, state, reason, ready_at, created_at, updated_at)
  SELECT repo, pr, request, sha, actor, 'waiting', 'grade', created_at, created_at, :now
  FROM command_intents WHERE repo = :repo AND kind = 'review' AND outcome = 'intent'
  ON CONFLICT DO NOTHING`;

// --- Recording

// One pull_request delivery, judged on the live PR and not on the payload.
// eventId and headSha are the label event's and its head, for `labeled` only.
export async function recordReviewEvent(deps, policy, {action, pr, label, eventId, headSha}, {now = Date.now} = {}) {
  const {db, app, repository} = deps;
  const again = action === "labeled" && label === REVIEW_AGAIN && eventId !== null;
  if (!again && !["synchronize", "closed", ...READY].includes(action)) return;
  const live = await app.pullRequest(pr);
  const head = {repo: repository, pr, sha: live.head_sha};
  if (!live.open) return cancelReviews(db, head, {now});
  await moveReviews(db, policy, head, {now});
  if (live.draft) return;
  if (READY.includes(action)) await recordReady(db, policy, head, {now});
  if (again && headSha === live.head_sha) await recordAgain(deps, head, eventId, {now});
}

// The PR's one initial review. A repeated readiness event changes nothing. An
// intent that ended before any round started, or was left on an older head,
// asks again.
async function recordReady(db, policy, head, {now}) {
  await statement(
    db,
    `INSERT INTO review_intents (repo, pr, request, sha, state, reason, ready_at, created_at, updated_at)
     SELECT :repo, :pr, 'auto', :sha, 'waiting', 'grade', ${READY_AT}, :now, :now
     WHERE NOT ${STARTED}
     ON CONFLICT (repo, pr, request) DO UPDATE SET ${RESET}, ready_at = ${READY_AT}
     WHERE review_intents.state IN ('done', 'dropped') OR review_intents.sha <> :sha`,
    times(policy, head, now())
  ).run();
}

// A push: the initial review follows it until a round has started, and every
// other request and queued review job belonged to the old head. The spending
// approvals of older heads go too, so a push back to one needs a new approval.
export async function moveReviews(db, policy, head, {now = Date.now} = {}) {
  const params = times(policy, head, now());
  const older = `repo = :repo AND pr = :pr AND sha <> :sha AND ${PENDING}`;
  await db.batch([
    statement(
      db,
      `UPDATE review_intents SET ${RESET}, ready_at = :quiet WHERE ${older} AND request = 'auto' AND NOT ${STARTED}`,
      params
    ),
    statement(
      db,
      `UPDATE review_intents SET state = 'dropped', reason = 'stale', updated_at = :now WHERE ${older}`,
      params
    ),
    statement(
      db,
      "DELETE FROM queue WHERE scope = 'live' AND repo = :repo AND pr = :pr AND sha <> :sha AND round IS NOT NULL",
      params
    ),
    statement(db, "DELETE FROM approvals WHERE repo = :repo AND pr = :pr AND sha <> :sha", params)
  ]);
}

// A close: nothing pending or queued survives it, even if the PR reopens.
// Reserve refuses a dropped request, so a job already on its way stops too.
async function cancelReviews(db, head, {now}) {
  await db.batch([
    statement(
      db,
      `UPDATE review_intents SET state = 'dropped', reason = 'closed', updated_at = :now
       WHERE repo = :repo AND pr = :pr AND ${PENDING}`,
      {...head, now: iso(now())}
    ),
    statement(db, "DELETE FROM queue WHERE scope = 'live' AND repo = :repo AND pr = :pr AND round IS NOT NULL", head)
  ]);
}

// A giant's review-again: one request per label event. It joins a round already
// pending or running on this head, like `@claude review` does.
async function recordAgain({db, app}, head, eventId, {now}) {
  const event = await app.issueEvent(eventId);
  if (event?.issue !== head.pr || !(await app.isTeamMember("giants", event.actor.login))) return;
  await statement(
    db,
    `INSERT INTO review_intents (repo, pr, request, sha, actor, state, reason, ready_at, created_at, updated_at)
     SELECT :repo, :pr, :request, :sha, :actor, CASE WHEN s.open THEN 'done' ELSE 'waiting' END,
       CASE WHEN s.open THEN 'coalesced' ELSE 'grade' END, :now, :now, :now
     FROM (SELECT (${OPEN_REVIEW}) AS open) AS s WHERE true
     ON CONFLICT DO NOTHING`,
    {...head, request: `label:${eventId}`, actor: String(event.actor.id), now: iso(now())}
  ).run();
}

// --- Draining

// Plan every open review intent whose head has a grade, and act on it. A PR
// whose GitHub facts cannot be read is left for the next tick.
export async function drainReviews({db, app, repository}, policy, {now = Date.now} = {}) {
  const at = now();
  await statement(db, IMPORT_COMMENTS, {repo: repository, now: iso(at)}).run();
  const {results: rows} = await statement(
    db,
    `SELECT * FROM review_intents AS i WHERE repo = :repo AND ${PENDING}
       AND EXISTS (SELECT 1 FROM grades AS g WHERE g.repo = i.repo AND g.pr = i.pr AND g.sha = i.sha)
     ORDER BY created_at, pr, request`,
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
      const pr = await prFacts(app, row.pr);
      const facts = await reviewFacts(db, row, at);
      const plan = planReview(toIntent(row), {
        ...facts,
        now: at,
        paused,
        pr: {...pr, approved: facts.approved}
      });
      steps.push({pr: row.pr, request: row.request, ...plan});
      await act({db, app}, policy, row, plan, {at, head_sha: pr.head_sha, round: facts.round});
    } catch {
      // The next tick tries again.
    }
  }
  return steps;
}

async function reviewFacts(db, row, at) {
  const mine = `scope = 'live' AND ${HEAD} AND request = :request AND round IS NOT NULL`;
  const other = "repo = :repo AND pr = :pr AND request <> :request";
  const f = await statement(
    db,
    `SELECT
       EXISTS (SELECT 1 FROM approvals WHERE ${HEAD}) AS approved,
       ${STARTED} AS started,
       ${LATEST_ROUND} AS latest,
       (SELECT round FROM rounds WHERE ${HEAD} AND opened_by = :request) AS own,
       EXISTS (SELECT 1 FROM runs WHERE ${mine} AND kind = 'review') AS ran,
       EXISTS (SELECT 1 FROM runs WHERE ${mine} AND ended_at IS NULL AND expires_at > :now) AS running,
       (SELECT MAX(COALESCE(ended_at, expires_at)) FROM runs WHERE ${mine}) AS ended_at,
       EXISTS (SELECT 1 FROM queue WHERE ${mine}) AS queued,
       EXISTS (SELECT 1 FROM evidence WHERE ${HEAD} AND check_name = 'docs-review' AND request = :request
         AND status <> 'pending' AND stored_at >= :dispatched_at) AS published,
       (SELECT outcome FROM reserve_decisions WHERE scope = 'live' AND decided_at >= :dispatched_at
          AND json_extract(request_key, '$.repo') = :repo AND json_extract(request_key, '$.pr') = :pr
          AND json_extract(request_key, '$.sha') = :sha AND json_extract(request_key, '$.kind') = 'review'
          AND json_extract(request_key, '$.request') = :request
        ORDER BY decided_at DESC, decision_id DESC LIMIT 1) AS decision,
       EXISTS (SELECT 1 FROM review_intents WHERE ${other} AND state = 'dispatched')
         OR EXISTS (SELECT 1 FROM queue WHERE ${other} AND round IS NOT NULL)
         OR EXISTS (SELECT 1 FROM runs WHERE ${other} AND round IS NOT NULL
           AND ended_at IS NULL AND expires_at > :now) AS busy`,
    {...row, now: iso(at)}
  ).first();
  return {
    approved: f.approved === 1,
    started: f.started === 1,
    own_round: f.own !== null,
    // The round this request opened, or the next one.
    round: f.own ?? f.latest + 1,
    busy: f.busy === 1,
    job: {
      ran: f.ran === 1,
      running: f.running === 1,
      queued: f.queued === 1,
      ended_at: f.ended_at === null ? null : Date.parse(f.ended_at),
      published: f.published === 1,
      refused: f.decision && !["allowed", "queued"].includes(f.decision) ? f.decision : null
    }
  };
}

// Write the plan, guarded by the row's last update, so two drains never act on
// the same intent twice.
async function act({db, app}, policy, row, plan, {at, head_sha, round}) {
  const params = {...row, now: iso(at)};
  const key = "repo = :repo AND pr = :pr AND request = :request";
  const where = `${key} AND state = :state AND updated_at = :updated_at`;
  if (plan.action === "dispatch") {
    const {level, sdk} = await levelOf(db, app, row);
    const [claimed] = await db.batch([
      statement(
        db,
        `UPDATE review_intents SET state = 'dispatched', reason = :reason, round = :round, level = :level,
           sdk = CASE sdk WHEN 'none' THEN :sdk ELSE sdk END, dispatches = dispatches + 1,
           dispatched_at = :now, updated_at = :now
         WHERE ${where}`,
        {...params, reason: plan.reason, round, level, sdk: sdk ? "due" : "none"}
      ),
      // The head's other requests join this round, so a racing drain cannot open another.
      statement(
        db,
        `UPDATE review_intents SET state = 'done', reason = 'coalesced', updated_at = :now
         WHERE ${HEAD} AND request <> :request AND state = 'waiting' AND EXISTS (SELECT 1 FROM review_intents
           WHERE ${key} AND state = 'dispatched' AND dispatched_at = :now)`,
        params
      )
    ]);
    if (claimed.meta.changes !== 1) return;
    try {
      await app.dispatchWorkflow(REVIEW_WORKFLOW, {...inputsOf(row, round), level: String(level)});
    } catch {
      // Not dispatched: sent again once the dispatch lease lapses.
    }
    await sendSdkCheck(db, app, row, round);
  } else if (plan.action === "move") {
    await moveReviews(db, policy, {...row, sha: head_sha}, {now: () => at});
  } else if (plan.requeue) {
    // An SDK check with no job to show for it is asked for again with the review.
    const jobs = (table) =>
      `EXISTS (SELECT 1 FROM ${table} WHERE scope = 'live' AND ${HEAD} AND request = :request AND kind = 'sdk-method-check')`;
    await statement(
      db,
      `UPDATE review_intents SET state = 'waiting', reason = :reason, ready_at = :ready_at, dispatches = 0,
         sdk = CASE WHEN ${jobs("runs")} OR ${jobs("queue")} THEN sdk ELSE 'none' END, updated_at = :now
       WHERE ${where}`,
      {...params, reason: plan.reason, ready_at: iso(plan.ready_at)}
    ).run();
  } else if (plan.action === "wait") {
    await statement(
      db,
      `UPDATE review_intents SET reason = :reason WHERE ${where} AND reason IS NOT :reason`,
      {...params, reason: plan.reason}
    ).run();
    if (row.sdk === "due") await sendSdkCheck(db, app, row, row.round);
  } else {
    await statement(
      db,
      `UPDATE review_intents SET state = :next, reason = :reason, updated_at = :now WHERE ${where}`,
      {...params, next: plan.action === "drop" ? "dropped" : "done", reason: plan.reason}
    ).run();
  }
}

// Send a due SDK check once. A newer run cancels an older one, so it is never
// sent again while GitHub may have taken the first.
async function sendSdkCheck(db, app, row, round) {
  const mark = (from, to) =>
    statement(
      db,
      `UPDATE review_intents SET sdk = '${to}' WHERE repo = :repo AND pr = :pr AND request = :request
         AND state = 'dispatched' AND sdk = '${from}'`,
      row
    ).run();
  if ((await mark("due", "sent")).meta.changes !== 1) return;
  try {
    await app.dispatchWorkflow(SDK_WORKFLOW, inputsOf(row, round));
  } catch {
    await mark("sent", "due"); // the next tick tries again
  }
}

function inputsOf(row, round) {
  const inputs = {pr: String(row.pr), sha: row.sha, request: row.request, round: String(round)};
  if (row.actor !== null) inputs.actor = row.actor;
  return inputs;
}

// The head's level for the review's depth, and whether SDK checks apply. No
// code-checked label counts here: it cannot shrink the review or skip the
// evidence it would be judged by. The gate computes its own level.
async function levelOf(db, app, row) {
  const f = await statement(
    db,
    `SELECT
       (SELECT grade FROM grades WHERE ${HEAD} ORDER BY started_at DESC LIMIT 1) AS grade,
       (SELECT sdk_floor FROM head_facts WHERE ${HEAD}) AS sdk_floor,
       (SELECT request FROM escalations WHERE repo = :repo AND pr = :pr AND cleared_at IS NULL LIMIT 1) AS escalation`,
    row
  ).first();
  const grade = JSON.parse(f.grade);
  const {level, problem} = effectiveLevel({
    grade,
    floor: f.sdk_floor === 1 ? 4 : null,
    human_floor: await humanFloor(app, row.pr),
    escalation: f.escalation
  });
  if (problem) throw new Error(problem);
  return {level, sdk: f.sdk_floor === 1 || grade.sdk_code};
}

// Whether the ledger dispatched the round this job belongs to. The jobs of a
// round reserve at different times, so a finished request still counts here:
// reserve's own rules stop a second round or a repeated job. Reserve also
// refuses a dropped request, with its own reason. A queued job redeeming its own
// entry counts too, even if another job's refusal has since set the request to
// wait: the request in turn waits for that entry to clear.
export async function reviewSent(db, request) {
  const row = await statement(
    db,
    `SELECT 1 AS sent FROM review_intents WHERE ${HEAD} AND request = :request
       AND actor IS :actor AND dispatched_at IS NOT NULL
       AND (state <> 'waiting' OR EXISTS (SELECT 1 FROM queue WHERE queue_id = :queue_id
         AND repo = :repo AND pr = :pr AND request = :request))`,
    {...request, queue_id: request.queue_id ?? null}
  ).first();
  return row !== null;
}

// The level a queued review job was asked for with, or null.
export async function reviewLevel(db, {repo, pr, request}) {
  return statement(db, "SELECT level FROM review_intents WHERE repo = :repo AND pr = :pr AND request = :request", {
    repo,
    pr,
    request
  }).first("level");
}

function toIntent(row) {
  return {
    ...row,
    ready_at: Date.parse(row.ready_at),
    dispatched_at: row.dispatched_at === null ? null : Date.parse(row.dispatched_at)
  };
}

function times(policy, head, at) {
  return {...head, now: iso(at), quiet: iso(at + policy.limits.quiet_period_minutes * MINUTE_MS)};
}

function iso(ms) {
  return new Date(ms).toISOString();
}
