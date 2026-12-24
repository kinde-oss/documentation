import {test} from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import {loadPolicy, validatePolicy} from "../../policy.mjs";
import {
  reserve,
  reserveReplay,
  recordApproval,
  createReplayBudget,
  liveSpend,
  validateRequest
} from "../reserve.mjs";
import {createD1} from "./d1.mjs";
import {POLICY_TEXT} from "./policy-text.mjs";

const policy = loadPolicy(POLICY_TEXT);
// The reviewed policy with some limits changed, for tests that need slots or budgets out of the way.
function policyWith(limits) {
  const obj = yaml.load(POLICY_TEXT);
  Object.assign(obj.limits, limits);
  return validatePolicy(obj);
}
const manySlots = policyWith({concurrent_jobs: 1000});

const REPO = "kinde-oss/documentation";
const sha = (n) => n.toString(16).padStart(40, "0");
const T0 = Date.UTC(2026, 11, 18, 12); // 18 December 2026 12:00 UTC
const MIN = 60 * 1000;
const PAGE = (n) => `src/content/docs/page-${n}.mdx`;
const usd = (x) => Math.round(x * 1e6);

const TEAM = {id: "1001", group: "team"};
const WRITER = {id: "2002", group: "writer"};
const OUTSIDER = {id: "3003", group: "outside"};
const GIANT = {id: "4004", giant: true};
const NOT_GIANT = {id: "5005", giant: false};

function req(o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr: 7,
    sha: sha(1),
    kind: "grade",
    request: "auto",
    unit: "pr",
    attempt: 1,
    actor: null,
    round: null,
    ...o
  };
}
const review = (o = {}) => req({kind: "review", round: 1, ...o});
const walk = (page, o = {}) =>
  req({kind: "walkthrough", unit: PAGE(page), request: "comment:900", actor: GIANT.id, ...o});

// Facts the route reads live from GitHub before reserving (A5).
function live(r, o = {}) {
  const requester =
    r.actor === null ? null : r.actor === GIANT.id ? GIANT : {id: r.actor, giant: false};
  return {paused: false, open: true, head_sha: r.sha, fork: false, author: TEAM, requester, ...o};
}

function setup({now = T0, use = policy} = {}) {
  const db = createD1();
  const clock = {t: now};
  const opts = {now: () => clock.t};
  const go = (r, l = {}, p = use) => reserve(db, p, r, live(r, l), opts);
  const replay = (r, l = {paused: false}, p = use) => reserveReplay(db, p, r, l, opts);
  return {db, clock, opts, go, replay};
}

const count = async (db, sql, ...args) =>
  (await db
    .prepare(`SELECT COUNT(*) AS c FROM ${sql}`)
    .bind(...args)
    .first("c")) ?? 0;

// A4 owns settlement. These fixtures write its output directly.
async function settleFixture(db, reservationId, {charged, outcome = "succeeded", calls, at}) {
  const usage =
    calls === undefined
      ? [{model_id: "claude-opus-5-5", input: 1, cache_write_5m: 0, cache_read: 0, output: 1}]
      : calls;
  await db
    .prepare(
      `UPDATE runs SET ended_at = ?1, outcome = ?2, used_usd_micros = ?3, charged_usd_micros = ?3, calls = ?4
       WHERE reservation_id = ?5`
    )
    .bind(
      new Date(at ?? T0).toISOString(),
      outcome,
      charged,
      usage === null ? null : JSON.stringify(usage),
      reservationId
    )
    .run();
}
async function leaseFixture(db, queueId, until) {
  await db
    .prepare("UPDATE queue SET lease_until = ?1 WHERE queue_id = ?2")
    .bind(new Date(until).toISOString(), queueId)
    .run();
}
// Spend already on the ledger from earlier, settled jobs on other PRs.
async function seedSpend(db, {charged, at, pr = 900, scope = "live"}) {
  const day = new Date(at).toISOString();
  await db
    .prepare(
      `INSERT INTO runs (reservation_id, scope, repo, pr, sha, kind, request, unit, attempt, author,
         policy_revision, requested_model, max_usd_micros, charged_usd_micros, day, month,
         started_at, expires_at, ended_at, outcome, used_usd_micros, calls)
       VALUES (?1, ?2, ?3, ?4, ?5, 'grade', 'auto', 'pr', 1, '1001', 'seed', 'claude-opus-5-5',
         ?6, ?6, ?7, ?8, ?9, ?9, ?9, 'succeeded', ?6, '[]')`
    )
    .bind(
      `seed-${pr}-${at}-${charged}`,
      scope,
      REPO,
      pr,
      sha(pr),
      charged,
      day.slice(0, 10),
      day.slice(0, 7),
      day
    )
    .run();
}

const allowed = (res) => {
  assert.equal(res.state, "allowed", JSON.stringify(res));
  return res;
};
const refused = (res, reason) => assert.deepEqual(res, {state: "refused", reason});
const tally = (results) =>
  results.reduce((acc, r) => {
    const k = r.state === "refused" ? r.reason : r.state;
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});

// --- Request identity and validation

test("an allowed reservation stores the request, author, policy revision and UTC attribution", async () => {
  const {db, go} = setup();
  const res = allowed(await go(req()));
  assert.match(res.reservation_id, /^rsv_[0-9a-f-]{36}$/);
  assert.equal(res.max_usd_micros, policy.jobs.grade.max_usd_micros);

  const run = await db
    .prepare("SELECT * FROM runs WHERE reservation_id = ?")
    .bind(res.reservation_id)
    .first();
  assert.equal(run.scope, "live");
  assert.equal(run.repo, REPO);
  assert.equal(run.pr, 7);
  assert.equal(run.sha, sha(1));
  assert.equal(run.kind, "grade");
  assert.equal(run.request, "auto");
  assert.equal(run.unit, "pr");
  assert.equal(run.attempt, 1);
  assert.equal(run.actor, null);
  assert.equal(run.author, TEAM.id);
  assert.equal(run.policy_revision, policy.revision);
  assert.equal(run.requested_model, "claude-opus-5-5");
  assert.equal(run.max_usd_micros, 600_000);
  assert.equal(run.charged_usd_micros, 600_000, "the hold is the full cap until settlement");
  assert.equal(run.day, "2026-12-18");
  assert.equal(run.month, "2026-12");
  assert.equal(run.started_at, "2026-12-18T12:00:00.000Z");
  assert.equal(run.expires_at, "2026-12-18T12:10:00.000Z", "grade timeout 5 minutes plus 5");
  assert.equal(run.ended_at, null);
});

test("invalid requests are refused without touching the ledger", async () => {
  const {db, go} = setup();
  const bad = [
    req({v: 2}),
    req({extra: true}),
    req({repo: "documentation"}),
    req({pr: 0}),
    req({sha: "abc"}),
    req({sha: sha(1).toUpperCase().replace(/0/g, "A")}),
    req({kind: "shepherd"}),
    req({kind: "drift-scan"}),
    req({attempt: 3}),
    req({request: "push:1"}),
    req({request: "auto", actor: "1001"}),
    req({request: "comment:5", actor: null}),
    req({unit: PAGE(1)}),
    req({round: 1}),
    review({round: null}),
    review({round: 0}),
    req({kind: "walkthrough", unit: "pr", request: "comment:1", actor: GIANT.id}),
    walk(1, {unit: "src/content/docs/../../.env"}),
    walk(1, {request: "auto", actor: null}),
    req({kind: "product-check", request: "comment:5", actor: GIANT.id}),
    req({request: "label:5", actor: GIANT.id}),
    req({queue_id: ""})
  ];
  for (const r of bad) {
    refused(await go(r), "invalid-request");
  }
  // Ambient requests exist only for the parked drift watcher.
  const ambient = {
    v: 1,
    repo: REPO,
    kind: "drift-scan",
    request: "auto",
    unit: "2026-12-18",
    attempt: 1,
    actor: null
  };
  refused(await reserve(db, policy, ambient, live(req()), {now: () => T0}), "invalid-request");
  refused(
    await go(req({actor: GIANT.id, request: "comment:5"}), {requester: NOT_GIANT}),
    "invalid-request"
  );
  assert.equal(await count(db, "runs"), 0);
  assert.equal(await count(db, "reserve_decisions"), 0);
  assert.equal(validateRequest(req()).ok, true);
});

test("the policy must be validated and pin the model", async () => {
  const {go} = setup();
  refused(await go(req(), {}, {jobs: {grade: {max_usd_micros: 1}}}), "budget-unverified");
  refused(await go(req(), {}, null), "budget-unverified");
  refused(await go(req(), {}, {...policy, model: "claude-sonnet-5"}), "model");
});

test("pause, a stale head and a closed PR refuse before any write", async () => {
  const {db, go} = setup();
  refused(await go(req(), {paused: true}), "paused");
  refused(await go(req(), {head_sha: sha(2)}), "stale-commit");
  refused(await go(req(), {open: false}), "stale-commit");
  assert.equal(await count(db, "runs"), 0);
});

test("a repeated request key is refused: one reservation per (repo, pr, sha, kind, request, unit, attempt)", async () => {
  const {db, go} = setup({use: manySlots});
  allowed(await go(req()));
  refused(await go(req()), "already-ran");
  // A different head or unit is a different request.
  allowed(await go(req({sha: sha(2)})));
  allowed(await go(walk(1)));
  allowed(await go(walk(2)));
  refused(await go(walk(1)), "already-ran");
  assert.equal(await count(db, "runs"), 4);
});

test("100 simultaneous requests for the same review make one reservation", async () => {
  const {db, go} = setup();
  const results = await Promise.all(Array.from({length: 100}, () => go(review())));
  assert.deepEqual(tally(results), {allowed: 1, "already-ran": 99});
  assert.equal(await count(db, "runs"), 1);
});

test("the schema itself rejects a second run for one request key, or another model", async () => {
  const {db, go} = setup();
  const a = allowed(await go(req()));
  // Same key under a new reservation ID.
  await assert.rejects(
    db
      .prepare(
        `INSERT INTO runs (reservation_id, scope, repo, pr, sha, kind, request, unit, attempt,
           policy_revision, requested_model, max_usd_micros, charged_usd_micros, day, month,
           started_at, expires_at)
         SELECT 'dup', scope, repo, pr, sha, kind, request, unit, attempt, policy_revision,
           requested_model, max_usd_micros, charged_usd_micros, day, month, started_at, expires_at
         FROM runs WHERE reservation_id = ?`
      )
      .bind(a.reservation_id)
      .run(),
    /UNIQUE constraint failed: runs.repo/
  );
  // Only the pinned model can be stored as the requested model.
  await assert.rejects(
    db
      .prepare(
        `INSERT INTO runs (reservation_id, scope, repo, pr, sha, kind, request, unit, attempt,
           policy_revision, requested_model, max_usd_micros, charged_usd_micros, day, month,
           started_at, expires_at)
         SELECT 'other-model', scope, repo, pr, sha, kind, 'comment:1', unit, attempt, policy_revision,
           'claude-sonnet-5', max_usd_micros, charged_usd_micros, day, month, started_at, expires_at
         FROM runs WHERE reservation_id = ?`
      )
      .bind(a.reservation_id)
      .run(),
    /CHECK constraint failed/
  );
});

test("a comment request is bound to the head it was made on", async () => {
  const {go} = setup();
  allowed(await go(walk(1)));
  refused(await go(walk(1, {sha: sha(2)})), "already-ran");
});

// --- Who may spend

test("an outside author needs a maintainer approval on this exact head", async () => {
  const {db, go, opts} = setup();
  const r = req({sha: sha(1)});
  refused(await go(r, {author: OUTSIDER}), "awaiting-approval");

  const approval = await recordApproval(
    db,
    {v: 1, repo: REPO, pr: 7, sha: sha(1)},
    "6006",
    "777",
    opts
  );
  assert.deepEqual(approval, {
    v: 1,
    repo: REPO,
    pr: 7,
    sha: sha(1),
    actor: "6006",
    comment_id: "777",
    approved_at: "2026-12-18T12:00:00.000Z"
  });
  // Repeating it returns the same record.
  assert.deepEqual(
    await recordApproval(db, {v: 1, repo: REPO, pr: 7, sha: sha(1)}, "6007", "778", opts),
    approval
  );
  allowed(await go(r, {author: OUTSIDER}));

  // A push needs approval again.
  refused(await go(req({sha: sha(2)}), {author: OUTSIDER}), "awaiting-approval");
  await assert.rejects(
    recordApproval(db, {v: 1, repo: REPO, pr: 7, sha: "nope"}, "1", "2", opts),
    /invalid/
  );
});

test("walkthroughs and comment commands check who asked", async () => {
  const {go} = setup({use: manySlots});
  refused(await go(walk(1), {author: OUTSIDER}), "not-trusted");
  refused(await go(walk(1), {fork: true}), "not-trusted");
  refused(await go(walk(1, {actor: NOT_GIANT.id})), "not-trusted");
  allowed(await go(walk(1), {author: WRITER}));

  // /docs-ai regrade is for giants.
  refused(await go(req({request: "comment:10", actor: NOT_GIANT.id})), "not-trusted");
  allowed(await go(req({request: "comment:11", actor: GIANT.id})));

  // @claude review is for the PR's author, in the team or an approved writer.
  const ask = (actor, author, n) =>
    go(review({request: `comment:${n}`, actor, round: 1, pr: 20 + n}), {author});
  allowed(await ask(TEAM.id, TEAM, 1));
  allowed(await ask(WRITER.id, WRITER, 2));
  refused(await ask(GIANT.id, TEAM, 3), "not-trusted");
  refused(await ask(OUTSIDER.id, OUTSIDER, 4), "not-trusted");

  // review-again comes from a giant's label event.
  refused(await go(review({request: "label:55", actor: NOT_GIANT.id, pr: 40})), "not-trusted");
  allowed(await go(review({request: "label:56", actor: GIANT.id, pr: 41})));
});

// --- Budgets

test("PR, day and month allowances: exactly the maximum fits, one microdollar over does not", async () => {
  const {db, go} = setup();
  const grade = policy.jobs.grade.max_usd_micros;

  // PR: $20 less one grade already held on this PR, then the grade fits exactly.
  await seedSpend(db, {charged: usd(20) - grade, at: T0 - 60 * MIN, pr: 7});
  allowed(await go(req()));
  refused(await go(req({sha: sha(2)})), "pr-limit");

  // Day: $20 spent so far. Leave one grade plus one microdollar short of $30.
  await seedSpend(db, {charged: usd(10) - grade + 1, at: T0 - 60 * MIN, pr: 901});
  refused(await go(req({pr: 8})), "day-limit");
  await db
    .prepare("UPDATE runs SET charged_usd_micros = charged_usd_micros - 1 WHERE pr = 901")
    .run();
  allowed(await go(req({pr: 8})));
  refused(await go(req({pr: 9})), "day-limit");
  assert.equal((await liveSpend(db, {repo: REPO, pr: 8, at: T0})).day, usd(30));
});

test("the month allowance counts earlier days of the same UTC month", async () => {
  const {go, db} = setup();
  for (let d = 1; d < 18; d++) {
    await seedSpend(db, {charged: usd(20), at: Date.UTC(2026, 11, d, 9), pr: 900 + d});
  }
  // $340 earlier this month, nothing today.
  await seedSpend(db, {charged: usd(9) - 1, at: Date.UTC(2026, 10, 30, 9), pr: 950});
  const spend = await liveSpend(db, {repo: REPO, pr: 7, at: T0});
  assert.deepEqual(spend, {pr: 0, day: 0, month: usd(340)});
  allowed(await go(walk(1)));
  refused(await go(walk(2)), "month-limit");
});

test("concurrent requests never overspend the PR, day or month allowance", async () => {
  // Slots out of the way, so only money limits apply.
  const {db, go} = setup();
  const p = manySlots;
  const page = p.jobs.walkthrough.max_usd_micros; // $5.10

  // Day: 60 pages across 20 PRs at once. $30 fits five.
  const day = await Promise.all(
    Array.from({length: 60}, (_, i) => go(walk(i, {pr: 100 + (i % 20)}), {}, p))
  );
  assert.equal(tally(day).allowed, 5);
  assert.ok((await liveSpend(db, {repo: REPO, pr: 100, at: T0})).day <= usd(30));
  assert.equal(await count(db, "runs WHERE scope = 'live'"), 5);

  // PR: the next day, 20 pages on one PR at once. $20 fits three.
  const next = setup({now: T0 + 24 * 60 * MIN});
  const pr = await Promise.all(
    Array.from({length: 20}, (_, i) => next.go(walk(i, {sha: sha(5)}), {}, p))
  );
  assert.deepEqual(tally(pr), {allowed: 3, "pr-limit": 17});
  assert.equal((await liveSpend(next.db, {repo: REPO, pr: 7, at: next.clock.t})).pr, 3 * page);

  // Two reservations that together exceed the day's remainder, at the same moment: exactly one.
  const two = setup();
  await seedSpend(two.db, {charged: usd(30) - page - 1, at: T0 - MIN});
  const pair = await Promise.all([
    two.go(walk(1, {pr: 1}), {}, p),
    two.go(walk(1, {pr: 2}), {}, p)
  ]);
  assert.deepEqual(tally(pair), {allowed: 1, "day-limit": 1});

  // Month: demand far above budget across a whole month stays inside $350 and $30 a day.
  const month = setup({now: Date.UTC(2027, 0, 1, 0, 30)});
  for (let d = 0; d < 31; d++) {
    month.clock.t = Date.UTC(2027, 0, 1 + d, 0, 30);
    await Promise.all(
      Array.from({length: 12}, (_, i) =>
        month.go(walk(i, {pr: 1000 + d * 12 + i, sha: sha(d + 1)}), {}, p)
      )
    );
  }
  const byDay = await month.db
    .prepare("SELECT day, SUM(charged_usd_micros) AS s FROM runs GROUP BY day")
    .all();
  assert.ok(byDay.results.every((r) => r.s <= usd(30)));
  const total = await month.db
    .prepare("SELECT SUM(charged_usd_micros) AS s FROM runs WHERE month = '2027-01'")
    .first("s");
  assert.ok(total <= usd(350), `month total ${total}`);
  assert.ok(total > usd(340), "the month allowance is the binding limit");
});

test("spend is attributed to the reservation's UTC start day and month; settlement replaces the hold", async () => {
  const {db, go, clock} = setup({now: Date.UTC(2026, 11, 31, 23, 58)});
  const a = allowed(await go(walk(1)));
  clock.t = Date.UTC(2027, 0, 1, 0, 3);
  // Settled after midnight: still counts on 31 December.
  await settleFixture(db, a.reservation_id, {charged: usd(2), at: clock.t});
  assert.deepEqual(await liveSpend(db, {repo: REPO, pr: 7, at: clock.t}), {
    pr: usd(2),
    day: 0,
    month: 0
  });
  assert.deepEqual(await liveSpend(db, {repo: REPO, pr: 7, at: Date.UTC(2026, 11, 31)}), {
    pr: usd(2),
    day: usd(2),
    month: usd(2)
  });
  // An unsettled hold counts in full, never both the hold and the charge.
  const b = allowed(await go(walk(2, {sha: sha(2), request: "comment:901"})));
  assert.equal(
    (await liveSpend(db, {repo: REPO, pr: 7, at: clock.t})).pr,
    usd(2) + b.max_usd_micros
  );
});

test("a lost runner frees its slot after timeout plus five minutes, but keeps its charge", async () => {
  const {db, go, clock} = setup();
  const p = policyWith({concurrent_jobs: 1});
  const a = allowed(await go(req(), {}, p));
  assert.equal((await go(req({pr: 8}), {}, p)).state, "queued");
  clock.t = T0 + 10 * MIN - 1;
  assert.equal((await go(req({pr: 9}), {}, p)).state, "queued");
  clock.t = T0 + 10 * MIN;
  allowed(await go(req({pr: 10}), {}, p));
  const run = await db
    .prepare("SELECT charged_usd_micros AS c FROM runs WHERE reservation_id = ?")
    .bind(a.reservation_id)
    .first("c");
  assert.equal(run, policy.jobs.grade.max_usd_micros);
  assert.equal(
    (await liveSpend(db, {repo: REPO, pr: 7, at: T0})).pr,
    policy.jobs.grade.max_usd_micros
  );
});

// --- Concurrency and the queue

test("a fourth concurrent job is queued; a queue entry holds no credit and repeats return the same entry", async () => {
  const {db, go} = setup();
  for (let pr = 1; pr <= 3; pr++) allowed(await go(req({pr})));
  const q = await go(req({pr: 4}));
  assert.equal(q.state, "queued");
  assert.match(q.queue_id, /^q_[0-9a-f-]{36}$/);
  assert.deepEqual(await go(req({pr: 4})), q);
  const entry = await db.prepare("SELECT * FROM queue WHERE queue_id = ?").bind(q.queue_id).first();
  assert.equal(entry.pr, 4);
  assert.equal(entry.author, TEAM.id);
  assert.equal(entry.policy_revision, policy.revision);
  assert.equal(entry.queued_at, "2026-12-18T12:00:00.000Z");
  assert.equal(entry.lease_until, null);
  assert.equal(entry.urgent, 0);
  assert.equal((await liveSpend(db, {repo: REPO, pr: 4, at: T0})).pr, 0);
  assert.equal(
    (await liveSpend(db, {repo: REPO, pr: 4, at: T0})).day,
    3 * policy.jobs.grade.max_usd_micros
  );
  // Over-budget work is refused, never queued.
  await seedSpend(db, {charged: usd(20), at: T0, pr: 5});
  refused(await go(req({pr: 5})), "pr-limit");
});

test("20 simultaneous distinct jobs: three run, seventeen queue", async () => {
  const {db, go} = setup();
  const results = await Promise.all(Array.from({length: 20}, (_, i) => go(req({pr: i + 1}))));
  assert.deepEqual(tally(results), {allowed: 3, queued: 17});
  assert.equal(await count(db, "queue"), 17);
  assert.equal(await count(db, "runs WHERE ended_at IS NULL"), 3);
});

test("a leased queue entry is redeemed once with its queue_id; a lease holds a slot until it expires", async () => {
  const {db, go, clock} = setup();
  const running = [];
  for (let pr = 1; pr <= 3; pr++) running.push(allowed(await go(req({pr}))));
  const q = await go(req({pr: 4}));
  // A4 settles one job and leases the entry for two minutes.
  await settleFixture(db, running[0].reservation_id, {charged: 100_000});
  await leaseFixture(db, q.queue_id, T0 + 2 * MIN);
  // The lease holds the freed slot against newcomers.
  assert.equal((await go(req({pr: 5}))).state, "queued");
  // Redeeming needs the same key.
  refused(await go(req({pr: 6, queue_id: q.queue_id})), "invalid-request");
  const redeemed = await Promise.all([
    go(req({pr: 4, queue_id: q.queue_id})),
    go(req({pr: 4, queue_id: q.queue_id}))
  ]);
  assert.deepEqual(tally(redeemed), {allowed: 1, "already-ran": 1});
  const run = await db.prepare("SELECT queue_id FROM runs WHERE pr = 4").first("queue_id");
  assert.equal(run, q.queue_id);
  assert.equal(await count(db, "queue WHERE queue_id = ?", q.queue_id), 0);

  // An expired lease cannot be redeemed and no longer holds a slot.
  const q5 = await db.prepare("SELECT queue_id FROM queue WHERE pr = 5").first("queue_id");
  await settleFixture(db, running[1].reservation_id, {charged: 100_000});
  await leaseFixture(db, q5, T0 + 2 * MIN);
  clock.t = T0 + 2 * MIN;
  refused(await go(req({pr: 5, queue_id: q5})), "invalid-request");
  allowed(await go(req({pr: 7})));
});

test("urgent is stored on the queue entry for A4's claim order", async () => {
  const {db, go} = setup();
  for (let pr = 1; pr <= 3; pr++) allowed(await go(req({pr})));
  const q = await go(req({pr: 4}), {urgent: true});
  assert.equal(
    await db
      .prepare("SELECT urgent FROM queue WHERE queue_id = ?")
      .bind(q.queue_id)
      .first("urgent"),
    1
  );
});

// --- Counters

test("a team PR with 33 pushes gets five automatic grades, then one per /docs-ai regrade", async () => {
  const {db, go} = setup();
  const results = [];
  for (let n = 1; n <= 33; n++) {
    const r = await go(req({sha: sha(n)}));
    results.push(r);
    if (r.state === "allowed") await settleFixture(db, r.reservation_id, {charged: 100_000});
  }
  assert.deepEqual(tally(results), {allowed: 5, "counter-limit": 28});
  allowed(await go(req({sha: sha(33), request: "comment:70", actor: GIANT.id})));
  refused(await go(req({sha: sha(33), request: "comment:70", actor: GIANT.id})), "already-ran");
  allowed(await go(req({sha: sha(33), request: "comment:71", actor: GIANT.id})));
});

test("five automatic grades hold under concurrency", async () => {
  const {db, go} = setup();
  const results = await Promise.all(
    Array.from({length: 30}, (_, n) => go(req({sha: sha(n + 1)}), {}, manySlots))
  );
  assert.deepEqual(tally(results), {allowed: 5, "counter-limit": 25});
  assert.equal(await count(db, "runs"), 5);
});

test("one retry after a recorded transient failure, reusing the counters", async () => {
  const {db, go} = setup();
  // Attempt 2 needs a settled, failed attempt 1.
  refused(await go(req({attempt: 2})), "invalid-request");
  const first = allowed(await go(req()));
  refused(await go(req({attempt: 2})), "invalid-request");
  await settleFixture(db, first.reservation_id, {charged: 200_000, outcome: "timed-out"});
  allowed(await go(req({attempt: 2})));
  refused(await go(req({attempt: 2})), "already-ran");
  // The retry did not use an automatic grade.
  assert.equal(await count(db, "runs WHERE kind = 'grade' AND attempt = 1"), 1);

  // No retry after a refusal-like outcome or a model mismatch.
  const limit = allowed(await go(req({sha: sha(2)})));
  await settleFixture(db, limit.reservation_id, {charged: 600_000, outcome: "limit"});
  refused(await go(req({sha: sha(2), attempt: 2})), "invalid-request");
  const wrong = allowed(await go(req({sha: sha(3)})));
  await settleFixture(db, wrong.reservation_id, {
    charged: 300_000,
    outcome: "failed",
    calls: [{model_id: "claude-sonnet-5", input: 1, cache_write_5m: 0, cache_read: 0, output: 1}]
  });
  refused(await go(req({sha: sha(3), attempt: 2})), "model");
  // No retries when the policy allows none.
  const none = policyWith({automatic_retries: 0});
  const fail = allowed(await go(req({sha: sha(4)})));
  await settleFixture(db, fail.reservation_id, {charged: 1, outcome: "failed"});
  refused(await go(req({sha: sha(4), attempt: 2}), {}, none), "counter-limit");
});

test("a review, its challenge, consistency and SDK check share one round, charged once", async () => {
  const {db, go} = setup();
  for (const kind of ["review", "challenge", "consistency", "sdk-method-check"]) {
    allowed(await go(review({kind}), {}, manySlots));
  }
  assert.equal(await count(db, "rounds"), 1);
  const round = await db.prepare("SELECT * FROM rounds").first();
  assert.equal(round.opened_by, "auto");
  assert.equal(round.sha, sha(1));
  // A second comment while the round is open coalesces into it: no second review.
  refused(await go(review({request: "comment:81", actor: TEAM.id})), "already-ran");
  // Round numbers must be the latest or the next, on the same head.
  refused(await go(review({round: 3, request: "comment:82", actor: TEAM.id})), "invalid-request");
  // The next round cannot overlap a running one.
  refused(await go(review({round: 2, request: "comment:83", actor: TEAM.id})), "already-ran");
});

test("approved writers get three rounds plus one per review-again; the team has no round limit", async () => {
  const {db, go} = setup();
  const round = async (n, request, author, actor) => {
    const r = await go(review({round: n, request, actor, pr: author === TEAM ? 30 : 31}), {author});
    if (r.state === "allowed") await settleFixture(db, r.reservation_id, {charged: 1000});
    return r;
  };
  allowed(await round(1, "auto", WRITER, null));
  allowed(await round(2, "comment:1", WRITER, WRITER.id));
  allowed(await round(3, "comment:2", WRITER, WRITER.id));
  refused(await round(4, "comment:3", WRITER, WRITER.id), "counter-limit");
  allowed(await round(4, "label:900", WRITER, GIANT.id));
  // A consumed review-again grants one round only.
  refused(await round(5, "label:900", WRITER, GIANT.id), "already-ran");
  refused(await round(5, "comment:4", WRITER, WRITER.id), "counter-limit");
  // The automatic initial round happens once.
  refused(await round(5, "auto", WRITER, null), "already-ran");

  allowed(await round(1, "auto", TEAM, null));
  for (let n = 2; n <= 10; n++) allowed(await round(n, `comment:${100 + n}`, TEAM, TEAM.id));
});

test("an outside author gets one approved round, then one per review-again with approval on the head", async () => {
  const {db, go, opts} = setup();
  const head = {v: 1, repo: REPO, pr: 7, sha: sha(1)};
  await recordApproval(db, head, "6006", "1", opts);
  const r1 = allowed(await go(review(), {author: OUTSIDER}));
  await settleFixture(db, r1.reservation_id, {charged: 1000});
  refused(
    await go(review({round: 2, request: "comment:9", actor: OUTSIDER.id}), {author: OUTSIDER}),
    "not-trusted"
  );
  allowed(await go(review({round: 2, request: "label:9", actor: GIANT.id}), {author: OUTSIDER}));
  // review-again on a new head still needs spending approval for it.
  refused(
    await go(review({round: 3, request: "label:10", actor: GIANT.id, sha: sha(2)}), {
      author: OUTSIDER
    }),
    "awaiting-approval"
  );
});

test("simultaneous requests for one round never duplicate a unit or open two rounds", async () => {
  const {db, go} = setup();
  const results = await Promise.all(
    Array.from({length: 30}, (_, i) =>
      go(
        review({
          request: i % 3 ? `comment:${i}` : "auto",
          actor: i % 3 ? TEAM.id : null,
          kind: i % 2 ? "review" : "challenge"
        }),
        {},
        manySlots
      )
    )
  );
  assert.equal(tally(results).allowed, 2);
  assert.equal(await count(db, "runs WHERE kind = 'review'"), 1);
  assert.equal(await count(db, "runs WHERE kind = 'challenge'"), 1);
  assert.equal(await count(db, "rounds"), 1);
});

// --- Replays

async function budget(db, o = {}, opts = {now: () => T0}) {
  return createReplayBudget(
    db,
    {
      budget_id: "qual-1",
      approved_by: "6006",
      limit_usd_micros: usd(3),
      expires_at: "2026-12-31T00:00:00.000Z",
      policy_revision: policy.revision,
      ...o
    },
    opts
  );
}
const rep = (o = {}) => ({
  budget_id: "qual-1",
  case_id: "case-1",
  kind: "grade",
  unit: "pr",
  attempt: 1,
  ...o
});

test("replays charge only their approved budget, never live PR, day or month balances", async () => {
  const {db, go, replay} = setup();
  await budget(db);
  const results = [];
  for (let i = 1; i <= 6; i++) {
    const r = await replay(rep({case_id: `case-${i}`}));
    if (r.state === "allowed")
      await settleFixture(db, r.reservation_id, {charged: r.max_usd_micros});
    results.push(r);
  }
  // $3 holds five grades at $0.60.
  assert.deepEqual(tally(results), {allowed: 5, "replay-limit": 1});
  assert.deepEqual(await liveSpend(db, {repo: REPO, pr: 7, at: T0}), {pr: 0, day: 0, month: 0});
  const run = await db.prepare("SELECT * FROM runs WHERE scope = 'replay' LIMIT 1").first();
  assert.equal(run.budget_id, "qual-1");
  assert.equal(run.repo, null);

  // Live spending is unaffected by the exhausted replay budget, and the reverse.
  await seedSpend(db, {charged: usd(30), at: T0, pr: 900});
  refused(await go(req()), "day-limit");
  await budget(db, {budget_id: "qual-2"});
  allowed(await replay(rep({budget_id: "qual-2"})));
});

test("replay budgets: missing, expired, other policy, duplicate case and retry rules", async () => {
  const {db, replay, clock} = setup();
  refused(await replay(rep()), "replay-limit");
  await budget(db);
  refused(await replay(rep(), {paused: true}), "paused");
  refused(await replay(rep({extra: 1})), "invalid-request");
  refused(await replay(rep({kind: "shepherd"})), "invalid-request");
  const a = allowed(await replay(rep()));
  refused(await replay(rep()), "already-ran");
  // Dedupe on all five fields: another unit or attempt is a different key.
  refused(await replay(rep({attempt: 2})), "invalid-request");
  await settleFixture(db, a.reservation_id, {charged: 1000, outcome: "failed"});
  allowed(await replay(rep({attempt: 2})));

  await budget(db, {budget_id: "old-policy", policy_revision: "sha256:other"});
  refused(await replay(rep({budget_id: "old-policy"})), "replay-limit");

  clock.t = Date.parse("2026-12-31T00:00:00.000Z");
  refused(await replay(rep({case_id: "case-9"})), "replay-limit");

  // Budgets are write-once.
  assert.deepEqual(await budget(db), await budget(db));
  await assert.rejects(budget(db, {limit_usd_micros: usd(300)}), /conflict/);
  await assert.rejects(budget(db, {budget_id: "x", limit_usd_micros: 0}), /invalid/);
});

test("concurrent replays never exceed the approved budget and share the live slot limit", async () => {
  const {db} = setup();
  await budget(db, {policy_revision: manySlots.revision});
  const many = await Promise.all(
    Array.from({length: 40}, (_, i) =>
      reserveReplay(db, manySlots, rep({case_id: `c${i}`}), {paused: false}, {now: () => T0})
    )
  );
  assert.deepEqual(tally(many), {allowed: 5, "replay-limit": 35});

  const fresh = setup();
  await budget(fresh.db, {limit_usd_micros: usd(100)});
  const r = await Promise.all(
    Array.from({length: 5}, (_, i) => fresh.replay(rep({case_id: `c${i}`})))
  );
  assert.deepEqual(tally(r), {allowed: 3, queued: 2});
  // Replays fill the shared slots, so a live job queues too.
  assert.equal((await fresh.go(req())).state, "queued");
  // A repeated queued case returns its entry; the replay runner redeems it later.
  const q = r.find((x) => x.state === "queued");
  const entry = await fresh.db
    .prepare("SELECT * FROM queue WHERE queue_id = ?")
    .bind(q.queue_id)
    .first();
  assert.equal(entry.scope, "replay");
  assert.equal(entry.budget_id, "qual-1");
  assert.deepEqual(await fresh.replay(rep({case_id: entry.case_id})), q);
});

test("an unreachable ledger refuses: fail closed", async () => {
  const broken = {
    prepare() {
      throw new Error("D1 is down");
    },
    batch() {
      throw new Error("D1 is down");
    }
  };
  const r = req();
  refused(await reserve(broken, policy, r, live(r), {now: () => T0}), "ledger-unavailable");
  refused(
    await reserveReplay(broken, policy, rep(), {paused: false}, {now: () => T0}),
    "ledger-unavailable"
  );
});
