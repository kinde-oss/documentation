import {test} from "node:test";
import assert from "node:assert/strict";
import {liveSpend, createReplayBudget} from "../reserve.mjs";
import {settle, meteredMicros, validateSettlement, SettleError} from "../settle.mjs";
import {policy, T0, MIN, grade, setup, allowed, queued, opus, runRow} from "./harness.mjs";

const done = (reservation_id, o = {}) => ({
  reservation_id,
  used_usd_micros: 6000,
  calls: [opus()],
  outcome: "succeeded",
  ...o
});

async function rejects(promise, code) {
  await assert.rejects(promise, (err) => err instanceof SettleError && err.code === code);
}

test("metered cost uses the policy's meter prices and rounds up once", () => {
  // 1000 input at $4, 100 output at $20 per million tokens.
  assert.equal(meteredMicros(policy.pricing, [opus()]), 6000);
  assert.equal(meteredMicros(policy.pricing, []), 0);
  // 1 cache read at $0.20 per million is 0.2 microdollars, charged as 1.
  assert.equal(meteredMicros(policy.pricing, [opus({input: 0, output: 0, cache_read: 1})]), 1);
  // Cache writes are metered at $5.
  assert.equal(
    meteredMicros(policy.pricing, [opus({input: 0, output: 0, cache_write_5m: 1000})]),
    5000
  );
});

test("settlement replaces the hold with the actual charge and stores start and end", async () => {
  const {db, clock, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  assert.equal((await liveSpend(db, {repo: grade(1).repo, pr: 1, at: T0})).pr, 600_000);

  clock.t = T0 + 3 * MIN;
  const stored = await settle(db, policy, done(reservation_id), {now: () => clock.t});
  assert.deepEqual(stored, done(reservation_id));

  const run = await runRow(db, reservation_id);
  assert.equal(run.started_at, "2026-12-18T12:00:00.000Z");
  assert.equal(run.ended_at, "2026-12-18T12:03:00.000Z");
  assert.equal(run.charged_usd_micros, 6000);
  assert.equal(run.outcome, "succeeded");
  const spend = await liveSpend(db, {repo: grade(1).repo, pr: 1, at: T0});
  assert.deepEqual(spend, {pr: 6000, day: 6000, month: 6000});
});

test("the charge is never below the metered usage the caller reported", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  await settle(db, policy, done(reservation_id, {used_usd_micros: 10}), opts);
  assert.equal((await runRow(db, reservation_id)).charged_usd_micros, 6000);
});

test("usage above the reservation is charged in full", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  await settle(
    db,
    policy,
    done(reservation_id, {used_usd_micros: 700_000, outcome: "limit"}),
    opts
  );
  assert.equal((await runRow(db, reservation_id)).charged_usd_micros, 700_000);
});

test("unknown usage holds the full cap", async () => {
  const {db, opts, go} = setup();
  const a = allowed(await go(grade(1)));
  const b = allowed(await go(grade(2)));
  const c = allowed(await go(grade(3)));
  await settle(db, policy, done(a.reservation_id, {calls: null, outcome: "failed"}), opts);
  await settle(
    db,
    policy,
    done(b.reservation_id, {used_usd_micros: null, outcome: "timed-out"}),
    opts
  );
  await settle(
    db,
    policy,
    done(c.reservation_id, {calls: null, used_usd_micros: 900_000, outcome: "cancelled"}),
    opts
  );
  assert.equal((await runRow(db, a.reservation_id)).charged_usd_micros, 600_000);
  assert.equal((await runRow(db, b.reservation_id)).charged_usd_micros, 600_000);
  assert.equal((await runRow(db, c.reservation_id)).charged_usd_micros, 900_000);
});

test("no calls is an empty list and charges what was reported", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  const s = done(reservation_id, {calls: [], used_usd_micros: 0, outcome: "cancelled"});
  assert.deepEqual(await settle(db, policy, s, opts), s);
  assert.equal((await runRow(db, reservation_id)).charged_usd_micros, 0);
});

test("a repeated settlement returns the stored one and conflicting data fails", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  const first = await settle(db, policy, done(reservation_id), opts);
  assert.deepEqual(await settle(db, policy, done(reservation_id), opts), first);

  await rejects(
    settle(db, policy, done(reservation_id, {used_usd_micros: 7000}), opts),
    "conflict"
  );
  await rejects(settle(db, policy, done(reservation_id, {outcome: "failed"}), opts), "conflict");
  await rejects(
    settle(db, policy, done(reservation_id, {calls: [opus({output: 101})]}), opts),
    "conflict"
  );
  assert.equal((await runRow(db, reservation_id)).charged_usd_micros, 6000);
});

test("concurrent duplicate settlements release credit once", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  const results = await Promise.allSettled([
    settle(db, policy, done(reservation_id), opts),
    settle(db, policy, done(reservation_id), opts),
    settle(db, policy, done(reservation_id, {calls: null, outcome: "failed"}), opts)
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 2);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].reason.code, "conflict");
  assert.equal((await runRow(db, reservation_id)).charged_usd_micros, 6000);
});

test("a lost runner frees its slot after timeout plus five minutes but keeps its charge", async () => {
  const {db, clock, go} = setup();
  const runs = [];
  for (const pr of [1, 2, 3]) runs.push(allowed(await go(grade(pr))));
  queued(await go(grade(4)));

  // Grade timeout is 5 minutes, so the hold expires at 10.
  clock.t = T0 + 10 * MIN - 1;
  queued(await go(grade(5)));
  clock.t = T0 + 10 * MIN;
  allowed(await go(grade(6)));

  const spend = await liveSpend(db, {repo: grade(1).repo, pr: 1, at: T0});
  assert.equal(spend.pr, 600_000, "the expired run still holds its full cap");
  assert.equal(spend.day, 4 * 600_000);
  assert.equal((await runRow(db, runs[0].reservation_id)).ended_at, null);
});

test("a late settlement is reconciled once", async () => {
  const {db, clock, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  clock.t = T0 + 60 * MIN;
  const opts = {now: () => clock.t};
  const late = done(reservation_id, {outcome: "timed-out"});
  assert.deepEqual(await settle(db, policy, late, opts), late);
  const run = await runRow(db, reservation_id);
  assert.equal(run.charged_usd_micros, 6000);
  assert.equal(run.ended_at, "2026-12-18T13:00:00.000Z");
  assert.equal(run.day, "2026-12-18", "spend stays on the reservation's start day");

  clock.t = T0 + 120 * MIN;
  assert.deepEqual(await settle(db, policy, late, opts), late);
  assert.equal((await runRow(db, reservation_id)).ended_at, "2026-12-18T13:00:00.000Z");
  await rejects(
    settle(db, policy, done(reservation_id, {calls: null, outcome: "timed-out"}), opts),
    "conflict"
  );
  assert.equal((await liveSpend(db, {repo: grade(1).repo, pr: 1, at: T0})).pr, 6000);
});

test("spend settled after midnight stays on the reservation's start day and month", async () => {
  const {db, clock, go} = setup();
  clock.t = Date.UTC(2026, 11, 31, 23, 58);
  const {reservation_id} = allowed(await go(grade(1)));
  clock.t = Date.UTC(2027, 0, 1, 0, 2);
  await settle(db, policy, done(reservation_id), {now: () => clock.t});
  const before = await liveSpend(db, {repo: grade(1).repo, pr: 1, at: Date.UTC(2026, 11, 31)});
  const after = await liveSpend(db, {repo: grade(1).repo, pr: 1, at: Date.UTC(2027, 0, 1)});
  assert.deepEqual(before, {pr: 6000, day: 6000, month: 6000});
  assert.deepEqual(after, {pr: 6000, day: 0, month: 0});
});

test("success needs known usage and the pinned model on every call", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  for (const bad of [
    done(reservation_id, {calls: null}),
    done(reservation_id, {used_usd_micros: null}),
    done(reservation_id, {calls: [opus(), opus({model_id: "claude-sonnet-4-5"})]}),
    done(reservation_id, {calls: [opus({model_id: null})]})
  ]) {
    await rejects(settle(db, policy, bad, opts), "invalid-settlement");
  }
  assert.equal((await runRow(db, reservation_id)).ended_at, null, "nothing was stored");
});

test("a mismatched model is charged as a failure and its retry is refused", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  const calls = [opus({model_id: "claude-other"})];
  await settle(db, policy, done(reservation_id, {calls, outcome: "failed"}), opts);
  assert.equal((await runRow(db, reservation_id)).charged_usd_micros, 6000);
  assert.deepEqual(await go(grade(1, {attempt: 2})), {state: "refused", reason: "model"});
});

test("one retry follows a settled transient failure only", async () => {
  const {db, opts, go} = setup();
  // Failed: retry allowed once.
  const a = allowed(await go(grade(1)));
  await settle(db, policy, done(a.reservation_id, {outcome: "failed"}), opts);
  allowed(await go(grade(1, {attempt: 2})));
  assert.deepEqual(await go(grade(1, {attempt: 2})), {state: "refused", reason: "already-ran"});

  // Timed out: retry allowed.
  const b = allowed(await go(grade(2)));
  await settle(db, policy, done(b.reservation_id, {calls: null, outcome: "timed-out"}), opts);
  allowed(await go(grade(2, {attempt: 2})));

  // Succeeded, refused by a limit, or never settled: no retry.
  const c = allowed(await go(grade(3)));
  await settle(db, policy, done(c.reservation_id), opts);
  assert.deepEqual(await go(grade(3, {attempt: 2})), {state: "refused", reason: "invalid-request"});
  const d = allowed(await go(grade(4)));
  await settle(db, policy, done(d.reservation_id, {outcome: "limit"}), opts);
  assert.deepEqual(await go(grade(4, {attempt: 2})), {state: "refused", reason: "invalid-request"});
});

test("an attempt that expired unsettled gets one retry and keeps its full hold", async () => {
  const {db, clock, go} = setup();
  const lost = allowed(await go(grade(1)));
  // Still inside its lease: it may be running.
  assert.deepEqual(await go(grade(1, {attempt: 2})), {state: "refused", reason: "invalid-request"});
  clock.t = T0 + 30 * MIN;
  const retry = allowed(await go(grade(1, {attempt: 2})));
  const {results} = await db
    .prepare("SELECT reservation_id, charged_usd_micros AS held FROM runs ORDER BY attempt")
    .all();
  assert.deepEqual(
    results.map((r) => [r.reservation_id, r.held]),
    [lost, retry].map((r) => [r.reservation_id, policy.jobs.grade.max_usd_micros])
  );
  assert.deepEqual(await go(grade(1, {attempt: 3})), {state: "refused", reason: "invalid-request"});
});

test("a settlement cannot claim success without any output", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  for (const calls of [[], [{model_id: "claude-opus-5-5", input: 0, cache_write_5m: 0, cache_read: 0, output: 0}]]) {
    await assert.rejects(settle(db, policy, done(reservation_id, {calls, used_usd_micros: 0}), opts), /output/);
  }
});

test("pause stops new jobs but not settlement", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  assert.deepEqual(await go(grade(2), {paused: true}), {state: "refused", reason: "paused"});
  assert.deepEqual(await settle(db, policy, done(reservation_id), opts), done(reservation_id));
});

test("a replay settles against its approved budget, never live balances", async () => {
  const {db, opts, replay} = setup();
  await createReplayBudget(
    db,
    {
      budget_id: "b1",
      approved_by: "4004",
      limit_usd_micros: 2_000_000,
      expires_at: "2026-12-19T00:00:00.000Z",
      policy_revision: policy.revision
    },
    opts
  );
  const r = {budget_id: "b1", case_id: "c1", kind: "grade", unit: "pr", attempt: 1};
  const {reservation_id} = allowed(await replay(r));
  await settle(db, policy, done(reservation_id), opts);
  const row = await runRow(db, reservation_id);
  assert.equal(row.scope, "replay");
  assert.equal(row.charged_usd_micros, 6000);
  assert.deepEqual(await liveSpend(db, {repo: grade(1).repo, pr: 1, at: T0}), {
    pr: 0,
    day: 0,
    month: 0
  });
});

test("malformed settlements and unknown reservations are rejected", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  const bad = [
    null,
    [],
    {...done(reservation_id), extra: 1},
    {reservation_id, used_usd_micros: 1, calls: []},
    done("rsv_1"),
    done(reservation_id, {used_usd_micros: -1}),
    done(reservation_id, {used_usd_micros: 1.5}),
    done(reservation_id, {used_usd_micros: "6000"}),
    done(reservation_id, {outcome: "passed"}),
    done(reservation_id, {calls: {}}),
    done(reservation_id, {calls: [{...opus(), extra: 1}]}),
    done(reservation_id, {calls: [{model_id: "claude-opus-5-5", input: 1}]}),
    done(reservation_id, {calls: [opus({input: -1})]}),
    done(reservation_id, {calls: [opus({output: 2 ** 60})]}),
    done(reservation_id, {calls: [opus({model_id: 5})]})
  ];
  for (const s of bad) {
    assert.equal(validateSettlement(s).ok, false, JSON.stringify(s));
    await rejects(settle(db, policy, s, opts), "invalid-settlement");
  }
  await rejects(
    settle(db, policy, done("rsv_00000000-0000-4000-8000-0000000000ff"), opts),
    "unknown-reservation"
  );
  assert.equal((await runRow(db, reservation_id)).ended_at, null);
});

test("an unreadable ledger fails closed", async () => {
  const {db, opts, go} = setup();
  const {reservation_id} = allowed(await go(grade(1)));
  const broken = {
    ...db,
    batch: async () => Promise.reject(new Error("D1 down")),
    prepare: db.prepare.bind(db)
  };
  await rejects(settle(broken, policy, done(reservation_id), opts), "ledger-unavailable");
});
