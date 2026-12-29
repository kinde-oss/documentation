// Replay decisions and the replay report: the ledger side of row E1.
// Contract: planning/docs-pr-automation/contract.md#one-off-budgets
//
// Replays run past PRs against an owner-approved one-off budget. Their
// reservations are reserve.mjs reserveReplay and their settlements the shared
// settle.mjs. Here their decisions are stored and read back, both under the
// budget ID only. Nothing in this file reads or writes a live decision, check,
// evidence record, grade, counter or label, so a replay can never become a
// gate pass.

import {REPLAY_ID, statement} from "./reserve.mjs";
import {DECISION_FIELDS, decisionErrors} from "./results.mjs";

const FIELDS = ["budget_id", "case_id", "decision"];

// POST /v1/replays/decisions. Returns {status, body}. The decision must be a
// report-mode Decision under the budget's policy revision, for the one head
// its case is bound to, and backed by this case's own settled runs: a grade
// for any level, and a review for a pass at lv1 or lv2.
export async function storeReplayDecision({db, repository}, body, {now = Date.now} = {}) {
  const {budget_id, case_id, decision: d} = body;
  const errors = FIELDS.filter((f) => !Object.hasOwn(body, f)).map((f) => `${f} is required`);
  errors.push(...Object.keys(body).filter((k) => !FIELDS.includes(k)).map((k) => `unknown field ${k}`));
  if (![budget_id, case_id].every(isKey)) errors.push("budget_id or case_id is malformed");
  errors.push(...decisionErrors(d));
  if (errors.length === 0 && d.repo !== repository) errors.push("the decision is for another repository");
  if (errors.length === 0 && d.mode !== "report") errors.push("a replay decision is report mode only");
  if (errors.length) return refusal(400, "invalid-request", errors);

  const params = {
    budget_id,
    case_id,
    trial_level: d.trial_level ?? 0,
    pr: d.pr,
    sha: d.sha,
    decision: JSON.stringify(Object.fromEntries(DECISION_FIELDS.map((k) => [k, d[k]]))),
    now: new Date(now()).toISOString()
  };
  const budget = await statement(db, "SELECT policy_revision FROM replay_budgets WHERE budget_id = :budget_id", params).first();
  if (!budget) return refusal(400, "invalid-request", ["no such replay budget"]);
  if (d.policy_revision !== budget.policy_revision) {
    return refusal(409, "stale-policy", ["the budget was approved for another policy revision"]);
  }

  const {results} = await statement(
    db,
    `SELECT DISTINCT kind FROM runs WHERE scope = 'replay' AND budget_id = :budget_id AND case_id = :case_id
       AND outcome = 'succeeded' AND json_array_length(calls) > 0`,
    params
  ).all();
  const ran = results.map((r) => r.kind);
  const missing = [];
  if (Number.isInteger(d.level) && !ran.includes("grade")) missing.push("no settled grade run for this case");
  if (d.verdict === "pass" && (d.level === 1 || d.level === 2) && !ran.includes("review")) {
    missing.push("no settled review run for this case");
  }
  if (missing.length) return refusal(409, "unverified", missing);

  // One statement checks the case's head and inserts, so two runners cannot
  // bind a case to two heads.
  const {meta} = await statement(
    db,
    `INSERT INTO replay_decisions (budget_id, case_id, trial_level, pr, sha, decision, stored_at)
     SELECT :budget_id, :case_id, :trial_level, :pr, :sha, :decision, :now
     WHERE NOT EXISTS (SELECT 1 FROM replay_decisions WHERE budget_id = :budget_id AND case_id = :case_id
       AND (pr <> :pr OR sha <> :sha))
     ON CONFLICT DO NOTHING`,
    params
  ).run();
  const stored = await statement(
    db,
    `SELECT decision FROM replay_decisions
     WHERE budget_id = :budget_id AND case_id = :case_id AND trial_level = :trial_level`,
    params
  ).first("decision");
  if (stored !== params.decision) return refusal(409, "conflict", ["this case is stored with another head or decision"]);
  return {
    status: 200,
    body: {state: "stored", budget_id, case_id, evaluation_id: d.evaluation_id, repeated: meta.changes === 0}
  };
}

// GET /v1/replays/report. Returns {status, body}: the budget's cases, its runs
// keyed by case, its decisions and its totals.
export async function replayReport(db, budgetId) {
  if (!isKey(budgetId)) return refusal(400, "invalid-request", ["budget_id is malformed"]);
  const params = {budget_id: budgetId};
  const read = (sql) => statement(db, sql, params);
  const [budgets, runRows, queued, decided] = await db.batch([
    read("SELECT * FROM replay_budgets WHERE budget_id = :budget_id"),
    read("SELECT * FROM runs WHERE scope = 'replay' AND budget_id = :budget_id ORDER BY started_at, reservation_id"),
    read("SELECT case_id FROM queue WHERE scope = 'replay' AND budget_id = :budget_id"),
    read(
      `SELECT case_id, stored_at, decision FROM replay_decisions WHERE budget_id = :budget_id
       ORDER BY case_id, trial_level`
    )
  ]);
  const budget = budgets.results[0];
  if (!budget) return {status: 404, body: {error: "unknown-budget"}};
  const runs = runRows.results.map(toReplayRun);

  const cases = new Map();
  const at = (id) => {
    if (!cases.has(id)) cases.set(id, {case_id: id, runs: 0, queued: 0, decisions: 0, charged_usd_micros: 0});
    return cases.get(id);
  };
  let charged = 0;
  let outstanding = 0;
  for (const r of runs) {
    const c = at(r.case_id);
    c.runs++;
    c.charged_usd_micros += r.charged_usd_micros;
    charged += r.charged_usd_micros;
    if (r.settlement === null) outstanding += r.charged_usd_micros;
  }
  for (const q of queued.results) at(q.case_id).queued++;
  for (const d of decided.results) at(d.case_id).decisions++;
  return {
    status: 200,
    body: {
      v: 1,
      budget_id: budgetId,
      cases: [...cases.values()].sort((a, b) => (a.case_id < b.case_id ? -1 : 1)),
      runs,
      decisions: decided.results.map((d) => ({...d, decision: JSON.parse(d.decision)})),
      totals: {
        runs: runs.length,
        limit_usd_micros: budget.limit_usd_micros,
        charged_usd_micros: charged,
        outstanding_usd_micros: outstanding,
        remaining_usd_micros: budget.limit_usd_micros - charged
      }
    }
  };
}

function toReplayRun(row) {
  const keep = [
    "budget_id", "case_id", "kind", "unit", "attempt", "policy_revision", "reservation_id", "requested_model",
    "prompt_revision", "max_usd_micros", "charged_usd_micros", "started_at", "ended_at"
  ];
  const settlement = {
    reservation_id: row.reservation_id,
    used_usd_micros: row.used_usd_micros,
    calls: row.calls === null ? null : JSON.parse(row.calls),
    outcome: row.outcome
  };
  return {
    v: 1,
    ...Object.fromEntries(keep.map((k) => [k, row[k]])),
    settlement: row.ended_at === null ? null : settlement
  };
}

function isKey(id) {
  return typeof id === "string" && REPLAY_ID.test(id);
}

function refusal(status, reason, errors) {
  return {status, body: {state: "refused", reason, errors}};
}
