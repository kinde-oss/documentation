// Spending alerts (row A7): the ledger side, the alerts route, the Actions
// script against the whole service with a stub Slack, and the weekly breakdown
// reconciled against settlements.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#alerts-and-the-off-switch

import {test} from "node:test";
import assert from "node:assert/strict";
import {
  createAlertsLedger,
  formatBreakdown,
  previousWeek,
  runAlerts,
  weeklyBreakdown
} from "../../alerts.mjs";
import {createLedgerClient} from "../../client.mjs";
import {createReplayBudget} from "../reserve.mjs";
import {syncAlerts} from "../alerts.mjs";
import {meteredMicros, settle} from "../settle.mjs";
import {MIN, T0, allowed, grade, policy, policyWith, setup} from "./harness.mjs";
import {GIANT_TOKEN, ID, WRITER_TOKEN, opusCall, request, service} from "./service.mjs";

const usd = (n) => Math.round(n * 1_000_000);
const HOUR = 60 * MIN;
const ids = (alerts) => alerts.map((a) => a.alert_id);

// A ledger where one grade is $0.60 of a $10 month: 50% is nine grades. The
// policy needs PR <= day <= month, and every job's cap within the PR's.
function ledger(limits = {}) {
  const l = setup({use: policyWith({month_usd: 10, day_usd: 10, pr_usd: 10, ...limits})});
  let pr = 0;
  // Reserve one automatic grade on a fresh PR, settled at its full cap unless held.
  l.spend = async ({hold = false, onPr} = {}) => {
    const r = allowed(await l.go(grade(onPr ?? ++pr)));
    if (!hold) await l.full(r.reservation_id);
    return r;
  };
  l.full = (id) =>
    settle(
      l.db,
      l.use,
      {reservation_id: id, used_usd_micros: null, calls: null, outcome: "failed"},
      l.opts
    );
  l.sync = (sent = []) => syncAlerts(l.db, l.use, sent, l.opts);
  return l;
}

test("each monthly threshold alerts once, at 50%, 75% and 90%", async () => {
  const l = ledger();
  for (let i = 0; i < 8; i++) await l.spend(); // $4.80, 48%
  assert.deepEqual(await l.sync(), []);

  await l.spend(); // $5.40
  const [half] = await l.sync();
  assert.deepEqual(half, {
    alert_id: "month:2026-12:50",
    kind: "month",
    month: "2026-12",
    threshold_pct: 50,
    repo: null,
    pr: null,
    spent_usd_micros: usd(5.4),
    limit_usd_micros: usd(10),
    detected_at: new Date(T0).toISOString()
  });
  // Unacknowledged, it stays pending: detecting again adds nothing.
  assert.deepEqual(ids(await l.sync()), ["month:2026-12:50"]);
  // Once posted it never comes back, however often detection runs.
  assert.deepEqual(await l.sync(["month:2026-12:50"]), []);
  assert.deepEqual(await l.sync(), []);

  // 75% and 90% crossed between two runs: one alert each.
  for (let i = 0; i < 6; i++) await l.spend(); // $9.00
  assert.deepEqual(ids(await l.sync()), ["month:2026-12:75", "month:2026-12:90"]);
  assert.deepEqual(await l.sync(["month:2026-12:75", "month:2026-12:90"]), []);
  await l.spend();
  assert.deepEqual(await l.sync(), []);
  const rows = await l.db.prepare("SELECT COUNT(*) AS n FROM alerts").first();
  assert.equal(rows.n, 3);
});

test("open holds count; spend that falls back and rises again does not alert twice", async () => {
  const l = ledger();
  for (let i = 0; i < 8; i++) await l.spend();
  const held = await l.spend({hold: true}); // the hold takes the month to 54%
  assert.deepEqual(ids(await l.sync()), ["month:2026-12:50"]);
  await l.sync(["month:2026-12:50"]);
  // Settling for a few cents drops the month back under half.
  await settle(
    l.db,
    l.use,
    {reservation_id: held.reservation_id, used_usd_micros: 1000, calls: [], outcome: "failed"},
    l.opts
  );
  assert.deepEqual(await l.sync(), []);
  await l.spend();
  assert.deepEqual(await l.sync(), [], "50% already alerted this month");
});

test("a new month alerts again, and a crossing missed at month end is still sent", async () => {
  const l = ledger({month_usd: 6, day_usd: 6, pr_usd: 6});
  l.clock.t = Date.UTC(2026, 11, 31, 23, 50);
  // $3.00 of $6: half of December, with no run to see it before midnight.
  for (let i = 0; i < 5; i++) await l.spend();
  l.clock.t = Date.UTC(2027, 0, 1, 0, 7);
  assert.deepEqual(ids(await l.sync()), ["month:2026-12:50"]);
  await l.sync(["month:2026-12:50"]);
  for (let i = 0; i < 5; i++) await l.spend();
  assert.deepEqual(ids(await l.sync()), ["month:2027-01:50"]);
});

test("replay spending never counts toward the month's alerts", async () => {
  const l = ledger({month_usd: 6, day_usd: 6, pr_usd: 6});
  await createReplayBudget(
    l.db,
    {
      budget_id: "qual-1",
      approved_by: "6006",
      limit_usd_micros: usd(5),
      expires_at: "2026-12-31T00:00:00.000Z",
      policy_revision: l.use.revision
    },
    l.opts
  );
  // $3.60 of replays: past half of $6 if it counted.
  for (const case_id of ["a", "b", "c", "d", "e", "f"]) {
    const r = allowed(
      await l.replay({budget_id: "qual-1", case_id, kind: "grade", unit: "pr", attempt: 1})
    );
    await l.full(r.reservation_id);
  }
  assert.deepEqual(await l.sync(), []);
});

test("a PR that reaches its allowance alerts once", async () => {
  const l = ledger({pr_usd: 5.1, day_usd: 30, month_usd: 30});
  const first = await l.spend({onPr: 7, hold: true});
  await settle(
    l.db,
    l.use,
    {reservation_id: first.reservation_id, used_usd_micros: usd(5), calls: [], outcome: "failed"},
    l.opts
  );
  assert.deepEqual(await l.sync(), [], "$5.00 of PR 7's $5.10");
  // The next grade would take it past $5.10: refused, and that is the alert.
  const refused = await l.go(grade(7, {sha: "7".repeat(40)}));
  assert.deepEqual(refused, {state: "refused", reason: "pr-limit"});
  const [alert] = await l.sync();
  assert.deepEqual(alert, {
    alert_id: "pr:kinde-oss/documentation#7",
    kind: "pr",
    month: null,
    threshold_pct: null,
    repo: "kinde-oss/documentation",
    pr: 7,
    spent_usd_micros: usd(5),
    limit_usd_micros: usd(5.1),
    detected_at: new Date(T0).toISOString()
  });
  await l.sync([alert.alert_id]);
  // Further refusals on the same PR are not new alerts.
  await l.go(grade(7, {sha: "8".repeat(40)}));
  assert.deepEqual(await l.sync(), []);

  // A settlement reported above the cap takes a PR to its allowance with no refusal.
  const r = await l.spend({hold: true, onPr: 9});
  await settle(
    l.db,
    l.use,
    {reservation_id: r.reservation_id, used_usd_micros: usd(5.2), calls: [], outcome: "failed"},
    l.opts
  );
  assert.deepEqual(ids(await l.sync()), ["pr:kinde-oss/documentation#9"]);
});

// --- The route and the Actions script against the whole service

function slack({fail = 0} = {}) {
  const posted = [];
  let failures = fail;
  return {
    posted,
    async post(text) {
      if (failures > 0) {
        failures--;
        throw new Error("Slack returned 500");
      }
      posted.push(text);
    }
  };
}

// The service with PR 1 at its allowance: the PR limit is lowered to $5.10 (the
// lowest the policy allows), a grade settles at $5.00 and the next is refused.
async function crossedPr(s) {
  s.gh.state.files[".github/docs-ai-policy.yml"] = s.gh.state.files[
    ".github/docs-ai-policy.yml"
  ].replace("pr_usd: 20", "pr_usd: 5.10");
  s.pull(1, "sdk-sam");
  const grader = s.oidc("docs-grade.yml");
  const first = await s.call("POST", "/v1/reserve", {body: request(1), as: grader});
  assert.equal(first.body.state, "allowed", JSON.stringify(first.body));
  const settled = await s.call("POST", "/v1/settle", {
    body: {
      reservation_id: first.body.reservation_id,
      used_usd_micros: 5_000_000,
      calls: [],
      outcome: "failed"
    },
    as: grader
  });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  s.pull(1, "sdk-sam", {head_sha: "a".repeat(40)});
  const second = await s.call("POST", "/v1/reserve", {
    body: request(1, {sha: "a".repeat(40)}),
    as: s.oidc("docs-grade.yml")
  });
  assert.deepEqual(second.body, {state: "refused", reason: "pr-limit"});
}

test("only the alerts workflow on main may read and acknowledge alerts", async () => {
  const s = service();
  await crossedPr(s);
  const call = (as, body = {v: 1, sent: []}) => s.call("POST", "/v1/alerts", {body, as});

  assert.equal((await call(s.oidc("docs-grade.yml"))).status, 403);
  assert.equal((await call(GIANT_TOKEN)).status, 403);
  assert.equal((await call(WRITER_TOKEN)).status, 403);
  assert.equal((await call(s.oidc("docs-ai-alerts.yml", "push"))).status, 403);
  const as = s.oidc("docs-ai-alerts.yml", "schedule");
  for (const bad of [
    {v: 1},
    {v: 2, sent: []},
    {v: 1, sent: "x"},
    {v: 1, sent: [7]},
    {v: 1, sent: [], x: 1}
  ]) {
    assert.equal((await call(as, bad)).status, 400, JSON.stringify(bad));
  }
  const res = await call(as);
  assert.equal(res.status, 200);
  assert.deepEqual(ids(res.body.pending), ["pr:kinde-oss/documentation#1"]);
  const manual = await call(s.oidc("docs-ai-alerts.yml", "workflow_dispatch"), {
    v: 1,
    sent: ["pr:kinde-oss/documentation#1"]
  });
  assert.deepEqual(manual.body, {v: 1, pending: []});
});

test("the alerts script posts each alert to Slack once, and retries a failed post", async () => {
  const s = service();
  await crossedPr(s);
  const alertsLedger = createAlertsLedger({
    url: "https://ledger.test",
    token: async () => s.oidc("docs-ai-alerts.yml", "schedule"),
    fetch: s.ledgerFetch
  });

  // Slack is down: nothing is acknowledged and the run fails visibly.
  const down = slack({fail: 1});
  await assert.rejects(runAlerts({ledger: alertsLedger, post: down.post}), /Slack returned 500/);
  assert.deepEqual(down.posted, []);

  const up = slack();
  assert.deepEqual(await runAlerts({ledger: alertsLedger, post: up.post}), {
    sent: ["pr:kinde-oss/documentation#1"]
  });
  assert.equal(up.posted.length, 1);
  assert.match(up.posted[0], /PR #1 .*\$5\.10 allowance with \$5\.00 spent/);
  assert.match(up.posted[0], /https:\/\/github\.com\/kinde-oss\/documentation\/pull\/1/);

  // The next hourly run has nothing new.
  s.clock.t += HOUR;
  assert.deepEqual(await runAlerts({ledger: alertsLedger, post: up.post}), {sent: []});
  assert.equal(up.posted.length, 1);
});

test("the alerts script fails visibly when the ledger is unreachable", async () => {
  const unreachable = createAlertsLedger({
    url: "https://ledger.test",
    token: async () => "t",
    fetch: async () => {
      throw new Error("connect ECONNREFUSED");
    }
  });
  const stub = slack();
  await assert.rejects(runAlerts({ledger: unreachable, post: stub.post}));
  assert.deepEqual(stub.posted, []);
  const noUrl = createAlertsLedger({url: "", token: async () => "t", fetch: async () => {}});
  await assert.rejects(runAlerts({ledger: noUrl, post: stub.post}), /DOCS_AI_LEDGER_URL/);
});

test("alerts keep running while DOCS_AI_PAUSED stops new jobs", async () => {
  const s = service();
  await crossedPr(s);
  s.gh.state.variables = {...s.gh.state.variables, DOCS_AI_PAUSED: "1"};
  s.pull(2, "sdk-sam");
  const paused = await s.call("POST", "/v1/reserve", {
    body: request(2),
    as: s.oidc("docs-grade.yml")
  });
  assert.deepEqual(paused.body, {state: "refused", reason: "paused"});
  const res = await s.call("POST", "/v1/alerts", {
    body: {v: 1, sent: []},
    as: s.oidc("docs-ai-alerts.yml", "schedule")
  });
  assert.deepEqual(ids(res.body.pending), ["pr:kinde-oss/documentation#1"]);
});

// --- Weekly breakdown

test("the previous week is the last whole UTC calendar week, Monday to Monday", () => {
  const week = {from: "2026-12-14T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z"};
  assert.deepEqual(previousWeek(Date.UTC(2026, 11, 21, 0, 15)), week); // Monday
  assert.deepEqual(previousWeek(Date.UTC(2026, 11, 27, 23, 59)), week); // Sunday
  assert.deepEqual(previousWeek(Date.UTC(2026, 11, 28)), {
    from: "2026-12-21T00:00:00.000Z",
    to: "2026-12-28T00:00:00.000Z"
  });
});

test("weekly totals by job, PR and author reconcile to the settlements", async () => {
  const s = service();
  const week = previousWeek(Date.UTC(2026, 11, 21, 0, 15));
  const grader = s.oidc.bind(null, "docs-grade.yml");
  const reserve = async (pr, author, o = {}) => {
    s.pull(pr, author);
    const product = o.kind === "product-check";
    const res = await s.call("POST", "/v1/reserve", {
      body: request(pr, o),
      as: product ? GIANT_TOKEN : grader()
    });
    assert.equal(res.body.state, "allowed", JSON.stringify(res.body));
    return {id: res.body.reservation_id, as: product ? GIANT_TOKEN : null};
  };
  const settleRun = async (run, o) => {
    const body = {reservation_id: run.id, ...o};
    const res = await s.call("POST", "/v1/settle", {body, as: run.as ?? grader()});
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const known = (used, calls) => ({used_usd_micros: used, calls, outcome: "succeeded"});

  // Started the Sunday before, settled inside the week: last week's spend.
  s.clock.t = Date.UTC(2026, 11, 13, 23, 58);
  const before = await reserve(1, "sdk-sam");
  s.clock.t = Date.UTC(2026, 11, 14, 0, 2);
  await settleRun(before, known(10_000, [opusCall()]));

  s.clock.t = T0;
  const b = await reserve(2, "sdk-sam");
  const c = await reserve(3, "staff-sid");
  const d = await reserve(2, "sdk-sam", {kind: "product-check"});
  s.clock.t += 2 * MIN;
  // Known usage: charged the larger of the report and the metered calls.
  await settleRun(b, known(5_000, [opusCall()]));
  await settleRun(d, known(400_000, [opusCall()]));
  // Unknown usage: charged in full.
  await settleRun(c, {used_usd_micros: null, calls: null, outcome: "timed-out"});
  // Still running when the week ends: its hold counts, not yet a settlement.
  s.clock.t = Date.UTC(2026, 11, 20, 23, 59);
  const e = await reserve(4, "staff-sid");
  // Started after the week.
  s.clock.t = Date.UTC(2026, 11, 21, 0, 5);
  await reserve(5, "sdk-sam");

  s.clock.t = Date.UTC(2026, 11, 21, 0, 15);
  const client = createLedgerClient({
    url: "https://ledger.test",
    token: async () => s.oidc("docs-ai-alerts.yml", "schedule"),
    fetch: s.ledgerFetch
  });
  const report = await client.report(week.from, week.to);
  assert.ok(
    report.runs.some((r) => r.reservation_id === before.id),
    "the report overlaps"
  );
  const sheet = weeklyBreakdown(report, week, policy);

  // Expected charges, worked out from each settlement on its own.
  const grade = policy.jobs.grade.max_usd_micros;
  const product = policy.jobs["product-check"].max_usd_micros;
  const metered = meteredMicros(policy.pricing, [opusCall()]);
  const settled = Math.max(5_000, metered) + Math.max(400_000, metered) + grade;
  assert.equal(sheet.runs, 4);
  assert.equal(sheet.settled_usd_micros, settled);
  assert.equal(sheet.outstanding_usd_micros, grade);
  assert.equal(sheet.total_usd_micros, settled + grade);
  assert.deepEqual(sheet.unreconciled, []);
  for (const by of ["by_kind", "by_pr", "by_author"]) {
    const sum = sheet[by].reduce((n, g) => n + g.usd_micros, 0);
    assert.equal(sum, sheet.total_usd_micros, `${by} sums to the total`);
  }
  assert.deepEqual(
    sheet.by_kind.map((g) => [g.key, g.runs]),
    [
      ["grade", 3],
      ["product-check", 1]
    ]
  );
  assert.deepEqual(
    sheet.by_pr.find((g) => g.key === "kinde-oss/documentation#2"),
    {
      key: "kinde-oss/documentation#2",
      runs: 2,
      usd_micros: Math.max(5_000, metered) + Math.max(400_000, metered)
    }
  );
  assert.deepEqual(
    sheet.by_author.map((g) => g.key).sort(),
    [ID["sdk-sam"], ID["staff-sid"]].sort()
  );
  // The total also matches the ledger's own sum for runs started in the week.
  const ledgerSum = await s.db
    .prepare(
      `SELECT SUM(charged_usd_micros) AS n FROM runs
       WHERE scope = 'live' AND started_at >= ?1 AND started_at < ?2`
    )
    .bind(week.from, week.to)
    .first();
  assert.equal(sheet.total_usd_micros, ledgerSum.n);
  assert.ok(e.id);

  const text = formatBreakdown(sheet);
  assert.match(text, /14 Dec 2026 to 20 Dec 2026/);
  assert.match(text, /\$\d+\.\d{2} in 4 runs/);
  assert.match(text, /PR #2/);

  // A charge that does not match its settlement is reported, never hidden.
  await s.db
    .prepare("UPDATE runs SET charged_usd_micros = 1 WHERE reservation_id = ?1")
    .bind(b.id)
    .run();
  const tampered = weeklyBreakdown(await client.report(week.from, week.to), week, policy);
  assert.deepEqual(tampered.unreconciled, [b.id]);
  assert.match(formatBreakdown(tampered), /1 run does not match its settlement/);
});
