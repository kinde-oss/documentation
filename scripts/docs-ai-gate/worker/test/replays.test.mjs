// Replay decisions and the replay report (row E1) through the whole Worker.
// The point of every case: a replay stays under its budget ID and never
// reaches live spend, counters, evidence, checks or gate decisions.
import {test} from "node:test";
import assert from "node:assert/strict";
import {ACTIONS_WORKFLOWS, REPORT_WORKFLOWS, TRIAL_WORKFLOW} from "../routes.mjs";
import {createReplayBudget, liveSpend} from "../reserve.mjs";
import {MIN, T0, policy, sha} from "./harness.mjs";
import {GIANT_TOKEN, ID, PROMPT, REPO, WRITER_TOKEN, opusCall, service, settlement} from "./service.mjs";

const iso = (t) => new Date(t).toISOString();
const BUDGET = "trial-2026-12";
const REPORT = `/v1/replays/report?budget_id=${BUDGET}`;

async function setup({budget = BUDGET, limit = 10_000_000} = {}) {
  const s = service();
  s.budget = (id, o = {}) =>
    createReplayBudget(
      s.db,
      {
        budget_id: id,
        approved_by: ID["giant-gina"],
        limit_usd_micros: limit,
        expires_at: iso(T0 + 24 * 60 * MIN),
        policy_revision: policy.revision,
        ...o
      },
      {now: () => T0}
    );
  await s.budget(budget);
  s.reserve = (case_id, kind = "grade", o = {}) =>
    s.call("POST", "/v1/replays/reserve", {
      body: {budget_id: budget, case_id, kind, unit: "pr", attempt: 1, prompt_revision: PROMPT, ...o},
      as: GIANT_TOKEN
    });
  s.ran = async (case_id, kind = "grade", o = {}) => {
    const {body} = await s.reserve(case_id, kind);
    assert.equal(body.state, "allowed", JSON.stringify(body));
    const res = await s.call("POST", "/v1/settle", {body: settlement(body.reservation_id, o), as: GIANT_TOKEN});
    assert.equal(res.status, 200);
    return body.reservation_id;
  };
  s.decide = (case_id, d, {as = GIANT_TOKEN, budget_id = budget} = {}) =>
    s.call("POST", "/v1/replays/decisions", {body: {budget_id, case_id, decision: d}, as});
  s.count = (table) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n");
  return s;
}

const decision = (pr, o = {}) => ({
  v: 1,
  repo: REPO,
  pr,
  sha: sha(pr),
  evaluation_id: `replay-${pr}`,
  evaluated_at: "2026-10-01T10:00:00.000Z",
  policy_revision: policy.revision,
  mode: "report",
  level: 1,
  trial_level: 1,
  verdict: "pass",
  reasons: [],
  route: "normal",
  review_ids: [],
  evidence_ids: ["docs-review:1"],
  ...o
});

test("a replay decision is stored under its budget and touches nothing live", async () => {
  const s = await setup();
  s.pull(1, "sdk-sam"); // even when the PR is open on that head
  await s.ran("c1");
  await s.ran("c1", "review");
  const res = await s.decide("c1", decision(1));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, {state: "stored", budget_id: BUDGET, case_id: "c1", evaluation_id: "replay-1", repeated: false});

  for (const table of ["decisions", "gate_checks", "evidence", "grades", "rounds", "grade_intents", "approval_snapshots"]) {
    assert.equal(await s.count(table), 0, table);
  }
  assert.equal(s.gh.checkRuns.length, 0, "no check is published");
  assert.equal(s.gh.dispatches.length, 0, "nothing is dispatched");
  assert.deepEqual(await liveSpend(s.db, {repo: REPO, pr: 1, at: T0}), {pr: 0, day: 0, month: 0});

  // The live report and the live gate's snapshot do not see it.
  const live = await s.call("GET", `/v1/report?from=${iso(T0 - MIN)}&to=${iso(T0 + MIN)}`, {as: GIANT_TOKEN});
  assert.deepEqual(live.body, {runs: [], queue: [], decisions: []});
  const snap = await s.call("GET", `/v1/snapshot?repo=${REPO}&pr=1&sha=${sha(1)}`, {as: s.oidc("docs-gate.yml")});
  assert.equal(snap.body.grade, null);
  assert.deepEqual(snap.body.evidence, []);
});

test("live endpoints refuse the replay operator, and replay endpoints refuse live workflows", async () => {
  const s = await setup();
  s.pull(1, "sdk-sam");
  await s.ran("c1");
  await s.ran("c1", "review");
  assert.equal((await s.call("POST", "/v1/decisions", {body: decision(1), as: GIANT_TOKEN})).status, 403);
  assert.equal((await s.call("POST", "/v1/results", {body: {v: 1, check: "docs-review"}, as: GIANT_TOKEN})).status, 403);
  for (const wf of ["docs-gate.yml", "docs-review.yml", "docs-grade.yml", TRIAL_WORKFLOW]) {
    assert.equal((await s.decide("c1", decision(1), {as: s.oidc(wf)})).status, 403, wf);
  }
  assert.equal((await s.decide("c1", decision(1), {as: WRITER_TOKEN})).status, 403);
  assert.equal(await s.count("replay_decisions"), 0);
});

test("a replay decision needs settled Opus runs of its own case behind it", async () => {
  const s = await setup();
  const why = async (c, d) => {
    const res = await s.decide(c, d);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    return res.body.reason;
  };
  assert.equal(await why("c1", decision(1)), "unverified", "no grade run");
  // A reserved or failed run is not a result.
  const {body} = await s.reserve("c1");
  assert.equal(await why("c1", decision(1)), "unverified", "unsettled");
  await s.call("POST", "/v1/settle", {body: settlement(body.reservation_id, {outcome: "failed"}), as: GIANT_TOKEN});
  assert.equal(await why("c1", decision(1)), "unverified", "failed");
  // A success with no model call graded nothing, so it does not settle as one.
  const empty = (await s.reserve("c0")).body.reservation_id;
  const settle = (o) => s.call("POST", "/v1/settle", {body: settlement(empty, {calls: [], used_usd_micros: 0, ...o}), as: GIANT_TOKEN});
  assert.equal((await settle({})).status, 400);
  assert.equal((await settle({outcome: "failed"})).status, 200);
  assert.equal(await why("c0", decision(9, {verdict: "hold", reasons: ["review"]})), "unverified", "no calls");
  // A grade alone supports a hold, not a would-pass at lv1.
  await s.ran("c2");
  assert.equal(await why("c2", decision(2)), "unverified", "no review run");
  assert.equal((await s.decide("c2", decision(2, {verdict: "hold", reasons: ["review"]}))).status, 200);
  // Another case's runs do not count.
  assert.equal(await why("c3", decision(3)), "unverified");
});

test("replay decisions are write-once per case, bound to one head and the budget's policy", async () => {
  const s = await setup();
  await s.ran("c1");
  await s.ran("c1", "review");
  assert.equal((await s.decide("c1", decision(1))).body.repeated, false);
  assert.equal((await s.decide("c1", decision(1))).body.repeated, true);
  // A second evaluation cannot replace the first, so scores cannot be picked.
  const second = await s.decide("c1", decision(1, {evaluation_id: "again", verdict: "hold", reasons: ["review"]}));
  assert.equal(second.status, 409);
  assert.equal(second.body.reason, "conflict");
  // The plain evaluation of the same case is separate, but only for the same head.
  assert.equal((await s.decide("c1", decision(1, {evaluation_id: "plain", trial_level: null}))).status, 200);
  await s.ran("c2");
  assert.equal((await s.decide("c2", decision(2, {trial_level: null, verdict: "hold", reasons: ["giant"]}))).status, 200);
  assert.equal((await s.decide("c2", decision(2, {evaluation_id: "x", sha: sha(77), verdict: "hold", reasons: ["giant"]}))).body.reason, "conflict");

  const bad = async (d, o) => (await s.decide("c1", d, o)).status;
  assert.equal(await bad(decision(1, {mode: "enforce", trial_level: null})), 400);
  assert.equal(await bad(decision(1, {repo: "kinde-oss/other"})), 400);
  assert.equal(await bad(decision(1, {verdict: "pass", reasons: ["ci"]})), 400);
  assert.equal(await bad(decision(1), {budget_id: "nope"}), 400);
  assert.equal(await bad(decision(1, {policy_revision: `sha256:${"0".repeat(64)}`})), 409);
  const extra = await s.call("POST", "/v1/replays/decisions", {body: {budget_id: BUDGET, case_id: "c1", decision: decision(1), publish: true}, as: GIANT_TOKEN});
  assert.equal(extra.status, 400);
});

test("the replay report returns one budget's cases, runs, decisions and totals", async () => {
  const s = await setup({limit: 5_000_000});
  await s.budget("other");
  const a = await s.ran("c1");
  await s.ran("c1", "review");
  await s.decide("c1", decision(1));
  const open = (await s.reserve("c2")).body.reservation_id;
  await s.call("POST", "/v1/replays/reserve", {
    body: {budget_id: "other", case_id: "c1", kind: "grade", unit: "pr", attempt: 1, prompt_revision: PROMPT},
    as: GIANT_TOKEN
  });

  for (const as of [GIANT_TOKEN, s.oidc(TRIAL_WORKFLOW, "schedule")]) {
    const {status, body} = await s.call("GET", REPORT, {as});
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ["budget_id", "cases", "decisions", "runs", "totals", "v"]);
    assert.deepEqual(body.cases.map((c) => [c.case_id, c.runs, c.decisions, c.queued]), [["c1", 2, 1, 0], ["c2", 1, 0, 0]]);
    assert.equal(body.runs.length, 3);
    const run = body.runs.find((r) => r.reservation_id === a);
    assert.equal(run.case_id, "c1");
    assert.equal(run.prompt_revision, PROMPT);
    assert.deepEqual(run.settlement.calls, [opusCall()]);
    assert.ok(!("pr" in run) && !("sha" in run), "keyed by case, not a live head");
    assert.equal(body.runs.find((r) => r.reservation_id === open).settlement, null);
    assert.deepEqual(body.decisions.map((d) => [d.case_id, d.decision]), [["c1", decision(1)]]);
    const spent = 2 * 18000 + policy.jobs.grade.max_usd_micros;
    assert.deepEqual(body.totals, {
      runs: 3,
      limit_usd_micros: 5_000_000,
      charged_usd_micros: spent,
      outstanding_usd_micros: policy.jobs.grade.max_usd_micros,
      remaining_usd_micros: 5_000_000 - spent
    });
  }
  assert.equal((await s.call("GET", REPORT, {as: s.oidc("docs-review.yml")})).status, 403);
  assert.equal((await s.call("GET", REPORT, {as: WRITER_TOKEN})).status, 403);
  assert.equal((await s.call("GET", "/v1/replays/report", {as: GIANT_TOKEN})).status, 400);
  assert.equal((await s.call("GET", "/v1/replays/report?budget_id=nope", {as: GIANT_TOKEN})).status, 404);
});

test("the trial report workflow only reads: reports and team facts, on schedule or by hand", async () => {
  const s = await setup();
  s.pull(1, "sdk-sam");
  assert.deepEqual(ACTIONS_WORKFLOWS[TRIAL_WORKFLOW], ["schedule", "workflow_dispatch"]);
  assert.ok(REPORT_WORKFLOWS.includes(TRIAL_WORKFLOW));
  const as = s.oidc(TRIAL_WORKFLOW, "schedule");
  assert.equal((await s.call("GET", `/v1/report?from=${iso(T0)}&to=${iso(T0 + MIN)}`, {as})).status, 200);
  const facts = await s.call("GET", `/v1/gate-facts?repo=${REPO}&pr=1`, {as});
  assert.equal(facts.status, 200);
  assert.ok(facts.body.teams.giants.some((u) => String(u.id) === ID["giant-gina"]));
  assert.equal((await s.call("GET", REPORT, {as: s.oidc(TRIAL_WORKFLOW, "push")})).status, 403);
  for (const [method, path, body] of [
    ["POST", "/v1/decisions", decision(1)],
    ["POST", "/v1/replays/reserve", {budget_id: BUDGET, case_id: "c", kind: "grade", unit: "pr", attempt: 1, prompt_revision: PROMPT}],
    ["PUT", "/v1/reviews", {v: 1}],
    ["POST", "/v1/results", {v: 1, check: "docs-review"}],
    ["GET", `/v1/snapshot?repo=${REPO}&pr=1&sha=${sha(1)}`]
  ]) {
    assert.equal((await s.call(method, path, {body, as})).status, 403, `${method} ${path}`);
  }
});
