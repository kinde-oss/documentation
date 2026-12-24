// The docs-ai-gate queue: jobs that reserve found no free slot for.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#ledger-service
// Contract: planning/docs-pr-automation/contract.md#ledger-service
//
// An entry holds no credit and no slot until it is leased. A lease lasts two
// minutes and holds one slot (the stricter reading A3 chose). The leaseholder
// redeems it once by repeating its request to reserve with the `queue_id`;
// reserve rechecks every rule, starts the run and removes the entry. A lease
// that is never redeemed lapses, and the entry can be claimed again.
//
// Two ways to lease:
// - claimNext runs on settlement, expiry, unpause and a minute tick (A5 wires
//   these). It leases Actions work in priority order for the route to dispatch.
// - claim is POST /v1/claim. The local client claims its own product checks,
//   and the replay runner its own replays. Neither is ever dispatched.
//
// The slot check and the lease are one statement, so concurrent claims never
// lease more than the free slots.

import {checkModel} from "../policy.mjs";
import {AUTHOR_GROUPS, ROUND_KINDS, liveSpend} from "./reserve.mjs";

export const LEASE_MINUTES = 2;
const MINUTE_MS = 60 * 1000;
const QUEUE_ID = /^q_[0-9a-f-]{36}$/;
// Entries whose own runner claims them: never dispatched to Actions.
const SELF_CLAIMED = "(scope = 'replay' OR kind = 'product-check')";
const LEASE_FREE = "(lease_until IS NULL OR lease_until <= ?2)";
// Running jobs plus unexpired leases, at the time bound to `param`.
function usedSlots(param) {
  return `(SELECT COUNT(*) FROM runs WHERE ended_at IS NULL AND expires_at > ${param})
    + (SELECT COUNT(*) FROM queue WHERE lease_until > ${param})`;
}

// Lease the next eligible Actions jobs while slots are free. Returns
// {claimed: Queued[], dropped: queue_id[], skipped: {queue_id, reason}[]}.
// The route dispatches each claimed entry with its queue_id.
// facts: {paused, readPr({repo, pr}) => {open, draft?, head_sha, author: {id, group}}}
export async function claimNext(db, policy, {paused, readPr}, {now = Date.now} = {}) {
  const result = {claimed: [], dropped: [], skipped: []};
  // Pause stops claims. Queued jobs stay queued.
  if (paused !== false || !checkModel(policy, policy?.model).ok) return result;
  const at = now();
  const nowIso = iso(at);
  const {results: rows} = await db
    .prepare(
      `SELECT * FROM queue WHERE NOT ${SELF_CLAIMED} AND (lease_until IS NULL OR lease_until <= ?1)
       ORDER BY urgent DESC, queued_at, queue_id`
    )
    .bind(nowIso)
    .all();

  const prs = new Map(); // One GitHub read per PR per cycle.
  for (const row of rows) {
    if ((await freeSlots(db, policy, nowIso)) <= 0) break;
    const key = `${row.repo}#${row.pr}`;
    if (!prs.has(key)) prs.set(key, readPrFacts(readPr, row));
    const outcome = await consider(db, policy, row, await prs.get(key), at);
    if (outcome.leased) result.claimed.push(outcome.leased);
    else if (outcome.dropped) result.dropped.push(row.queue_id);
    else if (outcome.reason) result.skipped.push({queue_id: row.queue_id, reason: outcome.reason});
  }
  return result;
}

// POST /v1/claim: the caller's own queued job. `as` is "local" for the signed-in
// local client (live product checks) or "replay" for the replay runner.
// Returns {state: "leased", queued} | {state: "queued", queue_id} | refusal.
export async function claim(db, policy, queueId, {as, paused, readPr}, {now = Date.now} = {}) {
  if (paused !== false) return refuse("paused");
  if (!checkModel(policy, policy?.model).ok) return refuse("model");
  if (typeof queueId !== "string" || !QUEUE_ID.test(queueId)) return refuse("invalid-request");
  const row = await db.prepare("SELECT * FROM queue WHERE queue_id = ?1").bind(queueId).first();
  const mine =
    row &&
    ((as === "local" && row.scope === "live" && row.kind === "product-check") ||
      (as === "replay" && row.scope === "replay"));
  if (!mine) return refuse("invalid-request");

  const facts = row.scope === "live" ? await readPrFacts(readPr, row) : null;
  const outcome = await consider(db, policy, row, facts, now());
  if (outcome.leased) return {state: "leased", queued: outcome.leased};
  if (outcome.dropped) return refuse("stale-commit");
  if (outcome.reason === "github-unavailable") return refuse("ledger-unavailable");
  if (outcome.reason) return refuse(outcome.reason);
  // No free slot, or another client holds the lease: still queued.
  return {state: "queued", queue_id: queueId};
}

// Drop stale work, skip blocked work, otherwise try to lease it.
// Returns {leased}, {dropped: true}, {reason} or {} when no slot was free.
async function consider(db, policy, row, facts, at) {
  const nowIso = iso(at);
  if (row.scope === "live") {
    if (!facts) return {reason: "github-unavailable"};
    if (!facts.open || facts.head_sha !== row.sha) {
      await db
        .prepare(`DELETE FROM queue WHERE queue_id = ?1 AND ${LEASE_FREE}`)
        .bind(row.queue_id, nowIso)
        .run();
      return {dropped: true};
    }
  }
  const reason = await blocked(db, policy, row, facts, at);
  if (reason) return {reason};

  const [update, read] = await db.batch([
    db
      .prepare(
        `UPDATE queue SET lease_until = ?3
         WHERE queue_id = ?1 AND ${LEASE_FREE} AND ${usedSlots("?2")} < ?4`
      )
      .bind(
        row.queue_id,
        nowIso,
        iso(at + LEASE_MINUTES * MINUTE_MS),
        policy.limits.concurrent_jobs
      ),
    db.prepare("SELECT * FROM queue WHERE queue_id = ?1").bind(row.queue_id)
  ]);
  return update.meta.changes === 1 ? {leased: toQueued(read.results[0])} : {};
}

// Rules that would refuse the job now and may clear later: a draft for review
// jobs, an approval for an outside author's head, and the budgets it would
// reserve against. Reserve rechecks every rule when the lease is redeemed.
async function blocked(db, policy, row, facts, at) {
  const max = policy.jobs[row.kind].max_usd_micros;
  if (row.scope === "replay") {
    const budget = await db
      .prepare(
        `SELECT limit_usd_micros, expires_at, policy_revision,
           (SELECT COALESCE(SUM(charged_usd_micros), 0) FROM runs
            WHERE scope = 'replay' AND budget_id = ?1) AS spent
         FROM replay_budgets WHERE budget_id = ?1`
      )
      .bind(row.budget_id)
      .first();
    const ok =
      budget &&
      budget.expires_at > iso(at) &&
      budget.policy_revision === policy.revision &&
      budget.spent + max <= budget.limit_usd_micros;
    return ok ? null : "replay-limit";
  }
  if (facts.draft === true && ROUND_KINDS.includes(row.kind)) return "draft";
  if (facts.author.group === "outside") {
    const approval = await db
      .prepare("SELECT 1 AS ok FROM approvals WHERE repo = ?1 AND pr = ?2 AND sha = ?3")
      .bind(row.repo, row.pr, row.sha)
      .first();
    if (!approval) return "awaiting-approval";
  }
  const spend = await liveSpend(db, {repo: row.repo, pr: row.pr, at});
  const {limits} = policy;
  if (spend.pr + max > limits.pr_usd_micros) return "pr-limit";
  if (spend.day + max > limits.day_usd_micros) return "day-limit";
  if (spend.month + max > limits.month_usd_micros) return "month-limit";
  return null;
}

async function freeSlots(db, policy, nowIso) {
  const used = await db
    .prepare(`SELECT ${usedSlots("?1")} AS used`)
    .bind(nowIso)
    .first("used");
  return policy.limits.concurrent_jobs - used;
}

// GitHub facts for the entry's PR, or null if they cannot be read or are malformed.
async function readPrFacts(readPr, row) {
  try {
    const f = await readPr({repo: row.repo, pr: row.pr});
    const ok =
      typeof f?.open === "boolean" &&
      typeof f.head_sha === "string" &&
      AUTHOR_GROUPS.includes(f.author?.group);
    return ok ? f : null;
  } catch {
    return null;
  }
}

// A queue row as the contract's Queued record.
function toQueued(row) {
  const request =
    row.scope === "live"
      ? {
          v: 1,
          repo: row.repo,
          pr: row.pr,
          sha: row.sha,
          kind: row.kind,
          request: row.request,
          unit: row.unit,
          attempt: row.attempt,
          actor: row.actor,
          round: row.round
        }
      : {
          budget_id: row.budget_id,
          case_id: row.case_id,
          kind: row.kind,
          unit: row.unit,
          attempt: row.attempt
        };
  return {
    ...request,
    queue_id: row.queue_id,
    queued_at: row.queued_at,
    lease_until: row.lease_until,
    urgent: row.urgent === 1
  };
}

function refuse(reason) {
  return {state: "refused", reason};
}

function iso(ms) {
  return new Date(ms).toISOString();
}
