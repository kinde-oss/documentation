import {test} from "node:test";
import assert from "node:assert/strict";
import {createReplayBudget, recordApproval} from "../reserve.mjs";
import {settle} from "../settle.mjs";
import {claimNext, claim, LEASE_MINUTES} from "../queue.mjs";
import {
  policy,
  policyWith,
  REPO,
  T0,
  MIN,
  sha,
  TEAM,
  OUTSIDER,
  GIANT,
  grade,
  product,
  setup,
  allowed,
  queued,
  opus,
  queueRows
} from "./harness.mjs";

// A fake GitHub: every PR is open on sha(pr), by a team member, unless changed.
function github(overrides = {}) {
  const reads = [];
  const readPr = async ({repo, pr}) => {
    reads.push(pr);
    const o = overrides[pr] ?? {};
    if (o.error) throw new Error("GitHub unavailable");
    return {open: true, head_sha: sha(pr), author: TEAM, ...o};
  };
  return {readPr, reads};
}

// Fill all three slots with running grades on PRs 101 to 103.
async function fill(go) {
  const runs = [];
  for (const pr of [101, 102, 103]) runs.push(allowed(await go(grade(pr))));
  return runs;
}

const finish = (db, reservation_id, at) =>
  settle(
    db,
    policy,
    {reservation_id, used_usd_micros: 6000, calls: [opus()], outcome: "succeeded"},
    {now: () => at}
  );

const ids = (list) => list.map((q) => q.queue_id);

test("claims go urgent first, then oldest, then queue ID, with a two-minute lease", async () => {
  const use = policyWith({concurrent_jobs: 4});
  const {db, clock, opts, go} = setup({use, descending: true});
  const runs = [...(await fill(go)), allowed(await go(grade(104)))];
  const a = queued(await go(grade(1)));
  const b = queued(await go(grade(2), {urgent: true}));
  clock.t += MIN;
  const c = queued(await go(grade(3), {urgent: true}));
  const d = queued(await go(grade(4)));
  // Queued at the same time as d, with a lower queue ID.
  const e = queued(await go(grade(5)));
  assert.ok(e.queue_id < d.queue_id);

  for (const r of runs) await finish(db, r.reservation_id, clock.t);
  const gh = github();
  const result = await claimNext(db, use, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(result.claimed), [b.queue_id, c.queue_id, a.queue_id, e.queue_id]);
  assert.deepEqual(result.claimed[0], {
    v: 1,
    repo: REPO,
    pr: 2,
    sha: sha(2),
    kind: "grade",
    request: "auto",
    unit: "pr",
    attempt: 1,
    actor: null,
    round: null,
    queue_id: b.queue_id,
    queued_at: new Date(T0).toISOString(),
    lease_until: new Date(clock.t + LEASE_MINUTES * MIN).toISOString(),
    urgent: true
  });
  assert.equal(LEASE_MINUTES, 2);
  assert.deepEqual(result.dropped, []);

  // Leases hold the slots, so d waits.
  const again = await claimNext(db, use, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(again.claimed, []);
  assert.deepEqual(ids(await queueRows(db)).includes(d.queue_id), true);
});

test("an unexpired lease holds a slot against new reservations", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  queued(await go(grade(1)));
  await finish(db, runs[0].reservation_id, clock.t);
  const {claimed} = await claimNext(db, policy, {paused: false, readPr: github().readPr}, opts);
  assert.equal(claimed.length, 1);
  queued(await go(grade(2)));
});

test("the dispatched runner redeems the lease once through reserve", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const q = queued(await go(grade(1)));
  await finish(db, runs[0].reservation_id, clock.t);
  await claimNext(db, policy, {paused: false, readPr: github().readPr}, opts);

  const redeemed = allowed(await go({...grade(1), queue_id: q.queue_id}));
  assert.deepEqual(await queueRows(db), [], "redeeming removes the entry");
  assert.deepEqual(await go({...grade(1), queue_id: q.queue_id}), {
    state: "refused",
    reason: "already-ran"
  });
  assert.ok(redeemed.reservation_id);
});

test("a lost dispatch is reclaimed after its lease expires, not before", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const q = queued(await go(grade(1)));
  await finish(db, runs[0].reservation_id, clock.t);
  const gh = github();
  const first = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(first.claimed), [q.queue_id]);

  clock.t += LEASE_MINUTES * MIN - 1;
  assert.deepEqual(
    (await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts)).claimed,
    []
  );
  clock.t += 1;
  const second = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(second.claimed), [q.queue_id]);
  assert.equal(second.claimed[0].lease_until, new Date(clock.t + 2 * MIN).toISOString());

  // A runner holding the expired first lease cannot redeem with it after the
  // second lease expires too.
  clock.t += LEASE_MINUTES * MIN;
  assert.deepEqual(await go({...grade(1), queue_id: q.queue_id}), {
    state: "refused",
    reason: "invalid-request"
  });
});

test("a settlement frees a slot for the next queued job", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const q1 = queued(await go(grade(1)));
  const q2 = queued(await go(grade(2)));
  const gh = github();
  assert.deepEqual(
    (await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts)).claimed,
    []
  );
  await finish(db, runs[1].reservation_id, clock.t);
  const {claimed} = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(claimed), [q1.queue_id]);
  assert.ok(q2.queue_id);
});

test("an expired run frees its slot on the reconciliation tick", async () => {
  const {db, clock, opts, go} = setup();
  await fill(go);
  const q = queued(await go(grade(1)));
  const gh = github();
  clock.t = T0 + 10 * MIN - 1;
  assert.deepEqual(
    (await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts)).claimed,
    []
  );
  clock.t = T0 + 10 * MIN;
  const {claimed} = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(claimed), [q.queue_id]);
});

test("pause stops claims, not settlement, and unpause resumes eligible work once", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const q = queued(await go(grade(1)));
  const gh = github();

  // Paused: a settlement is stored but wakes nothing.
  await finish(db, runs[0].reservation_id, clock.t);
  let result = await claimNext(db, policy, {paused: true, readPr: gh.readPr}, opts);
  assert.deepEqual(result, {claimed: [], dropped: [], skipped: []});
  assert.equal(gh.reads.length, 0);

  // The final runners are lost and expire while paused.
  clock.t = T0 + 30 * MIN;
  result = await claimNext(db, policy, {paused: true, readPr: gh.readPr}, opts);
  assert.deepEqual(result.claimed, []);
  assert.equal((await queueRows(db)).length, 1, "queued jobs stay queued");

  // Unpause: claimed once without another settlement.
  result = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(result.claimed), [q.queue_id]);
  result = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(result.claimed, []);
});

test("stale work is dropped: a new head or a closed PR", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const moved = queued(await go(grade(1)));
  const closed = queued(await go(grade(2)));
  const fresh = queued(await go(grade(3)));
  for (const r of runs) await finish(db, r.reservation_id, clock.t);

  const gh = github({1: {head_sha: sha(999)}, 2: {open: false}});
  const result = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(result.dropped.sort(), [moved.queue_id, closed.queue_id].sort());
  assert.deepEqual(ids(result.claimed), [fresh.queue_id]);
  assert.deepEqual(ids(await queueRows(db)), [fresh.queue_id]);
});

test("a lease redeemed after the head moved is refused as stale", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const q = queued(await go(grade(1)));
  await finish(db, runs[0].reservation_id, clock.t);
  await claimNext(db, policy, {paused: false, readPr: github().readPr}, opts);
  assert.deepEqual(await go({...grade(1), queue_id: q.queue_id}, {head_sha: sha(999)}), {
    state: "refused",
    reason: "stale-commit"
  });
});

test("blocked entries are skipped without starving other PRs", async () => {
  const tight = policyWith({pr_usd: 6});
  const {db, clock, opts, go} = setup({use: tight});
  const runs = await fill(go);
  const overBudget = queued(await go(grade(1)));
  const demoted = queued(await go(grade(2)));
  const ok = queued(await go(grade(3)));
  // A giant's regrade on PR 1 takes a freed slot and runs over its cap, so
  // PR 1 has spent $5.50 of its $6.
  await finish(db, runs[0].reservation_id, clock.t);
  const regrade = allowed(
    await go(grade(1, {request: "comment:11", actor: GIANT.id}), {requester: GIANT})
  );
  await settle(
    db,
    tight,
    {
      reservation_id: regrade.reservation_id,
      used_usd_micros: 5_500_000,
      calls: null,
      outcome: "limit"
    },
    opts
  );
  for (const r of runs.slice(1)) await finish(db, r.reservation_id, clock.t);

  // PR 2's author is now an outside contributor with no approval of this head.
  const gh = github({2: {author: OUTSIDER}});
  const result = await claimNext(db, tight, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(result.claimed), [ok.queue_id]);
  assert.deepEqual(result.skipped, [
    {queue_id: overBudget.queue_id, reason: "pr-limit"},
    {queue_id: demoted.queue_id, reason: "awaiting-approval"}
  ]);
  assert.equal((await queueRows(db)).length, 3, "skipped entries stay queued");

  // Once a maintainer approves the head, the skipped entry is claimed.
  await recordApproval(db, {v: 1, repo: REPO, pr: 2, sha: sha(2)}, "4004", "77", opts);
  const next = await claimNext(db, tight, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(next.claimed), [demoted.queue_id]);
});

test("the day limit blocks a claim", async () => {
  const use = policyWith({pr_usd: 6, day_usd: 6});
  const {db, opts, go} = setup({use});
  const runs = await fill(go);
  const q = queued(await go(grade(1)));
  // The first run settles over its cap at $5, so today holds $6.20.
  await settle(
    db,
    use,
    {
      reservation_id: runs[0].reservation_id,
      used_usd_micros: 5_000_000,
      calls: null,
      outcome: "limit"
    },
    opts
  );
  const result = await claimNext(db, use, {paused: false, readPr: github().readPr}, opts);
  assert.deepEqual(result.skipped, [{queue_id: q.queue_id, reason: "day-limit"}]);
  assert.deepEqual(result.claimed, []);
});

test("an unreadable PR is skipped, not dropped", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const broken = queued(await go(grade(1)));
  const ok = queued(await go(grade(2)));
  for (const r of runs) await finish(db, r.reservation_id, clock.t);
  const gh = github({1: {error: true}});
  const result = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.deepEqual(ids(result.claimed), [ok.queue_id]);
  assert.deepEqual(result.skipped, [{queue_id: broken.queue_id, reason: "github-unavailable"}]);
  assert.equal((await queueRows(db)).length, 2);
});

test("each PR is read from GitHub once per cycle", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  queued(await go(grade(1)));
  queued(await go(grade(1, {kind: "review", round: 1})));
  for (const r of runs) await finish(db, r.reservation_id, clock.t);
  const gh = github({1: {head_sha: sha(999)}});
  const result = await claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts);
  assert.equal(result.dropped.length, 2);
  assert.deepEqual(gh.reads, [1]);
});

test("concurrent claim cycles never lease more than the free slots", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  for (const pr of [1, 2, 3, 4, 5]) queued(await go(grade(pr)));
  await finish(db, runs[0].reservation_id, clock.t);
  const gh = github();
  const results = await Promise.all(
    [1, 2, 3, 4].map(() => claimNext(db, policy, {paused: false, readPr: gh.readPr}, opts))
  );
  assert.equal(results.flatMap((r) => r.claimed).length, 1);
  const leased = (await queueRows(db)).filter((q) => q.lease_until !== null);
  assert.equal(leased.length, 1);
});

// --- Local product jobs and replays: claimed by their own runner, never dispatched

test("a local product job stays queued while offline and is claimed only by the local client", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const p = queued(await go(product(1)));
  for (const r of runs) await finish(db, r.reservation_id, clock.t);
  const gh = github();
  const facts = {paused: false, readPr: gh.readPr};

  // Free slots, but Actions never gets it, now or an hour later.
  assert.deepEqual(await claimNext(db, policy, facts, opts), {
    claimed: [],
    dropped: [],
    skipped: []
  });
  clock.t += 60 * MIN;
  assert.deepEqual((await claimNext(db, policy, facts, opts)).claimed, []);
  assert.equal((await queueRows(db))[0].lease_until, null);

  // Only the local client may claim it.
  assert.deepEqual(await claim(db, policy, p.queue_id, {...facts, as: "replay"}, opts), {
    state: "refused",
    reason: "invalid-request"
  });
  const got = await claim(db, policy, p.queue_id, {...facts, as: "local"}, opts);
  assert.equal(got.state, "leased");
  assert.equal(got.queued.kind, "product-check");
  assert.equal(got.queued.lease_until, new Date(clock.t + 2 * MIN).toISOString());

  // The client goes offline: the lease lapses and the job is still queued for it.
  clock.t += 5 * MIN;
  assert.deepEqual((await claimNext(db, policy, facts, opts)).claimed, []);
  const again = await claim(db, policy, p.queue_id, {...facts, as: "local"}, opts);
  assert.equal(again.state, "leased");
  allowed(await go({...product(1), queue_id: p.queue_id}));
  assert.deepEqual(await queueRows(db), []);
});

test("a local claim checks pause, slots, staleness and a held lease", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const p1 = queued(await go(product(1)));
  const p2 = queued(await go(product(2)));
  const local = (id, o = {}) =>
    claim(db, policy, id, {as: "local", paused: false, readPr: github(o).readPr, ...o.facts}, opts);

  assert.deepEqual(await local(p1.queue_id, {facts: {paused: true}}), {
    state: "refused",
    reason: "paused"
  });
  assert.deepEqual(
    await local(p1.queue_id),
    {state: "queued", queue_id: p1.queue_id},
    "no free slot"
  );

  await finish(db, runs[0].reservation_id, clock.t);
  const [x, y] = await Promise.all([local(p1.queue_id), local(p1.queue_id)]);
  assert.deepEqual([x.state, y.state].sort(), ["leased", "queued"]);

  await finish(db, runs[1].reservation_id, clock.t);
  assert.deepEqual(await local(p2.queue_id, {2: {head_sha: sha(999)}}), {
    state: "refused",
    reason: "stale-commit"
  });
  assert.deepEqual(ids(await queueRows(db)), [p1.queue_id]);
  assert.deepEqual(await local("q_00000000-0000-4000-8000-0000000000ff"), {
    state: "refused",
    reason: "invalid-request"
  });
  assert.deepEqual(await local("nope"), {state: "refused", reason: "invalid-request"});
});

test("a local claim cannot take a dispatched job", async () => {
  const {db, clock, opts, go} = setup();
  const runs = await fill(go);
  const g = queued(await go(grade(1)));
  await finish(db, runs[0].reservation_id, clock.t);
  assert.deepEqual(
    await claim(
      db,
      policy,
      g.queue_id,
      {as: "local", paused: false, readPr: github().readPr},
      opts
    ),
    {state: "refused", reason: "invalid-request"}
  );
});

test("replays are never dispatched; the replay runner claims and redeems them", async () => {
  const {db, clock, opts, go, replay} = setup();
  const budget = (id, limit) =>
    createReplayBudget(
      db,
      {
        budget_id: id,
        approved_by: "4004",
        limit_usd_micros: limit,
        expires_at: "2026-12-19T00:00:00.000Z",
        policy_revision: policy.revision
      },
      opts
    );
  await budget("b1", 5_000_000);
  await budget("b2", 600_000);
  const runs = await fill(go);
  const r1 = {budget_id: "b1", case_id: "c1", kind: "grade", unit: "pr", attempt: 1};
  const r2 = {budget_id: "b2", case_id: "c1", kind: "grade", unit: "pr", attempt: 1};
  const q1 = queued(await replay(r1));
  const q2 = queued(await replay(r2));
  for (const r of runs) await finish(db, r.reservation_id, clock.t);

  const facts = {paused: false, readPr: github().readPr};
  assert.deepEqual((await claimNext(db, policy, facts, opts)).claimed, []);
  assert.deepEqual(await claim(db, policy, q1.queue_id, {...facts, as: "local"}, opts), {
    state: "refused",
    reason: "invalid-request"
  });
  const got = await claim(db, policy, q1.queue_id, {...facts, as: "replay"}, opts);
  assert.equal(got.state, "leased");
  assert.deepEqual(Object.keys(got.queued).sort(), [
    "attempt",
    "budget_id",
    "case_id",
    "kind",
    "lease_until",
    "queue_id",
    "queued_at",
    "unit",
    "urgent"
  ]);
  allowed(await replay({...r1, queue_id: q1.queue_id}));

  // b2 is spent by a settled run of another case.
  const other = allowed(await replay({...r2, case_id: "c2"}));
  await settle(
    db,
    policy,
    {reservation_id: other.reservation_id, used_usd_micros: 1, calls: null, outcome: "failed"},
    opts
  );
  assert.deepEqual(await claim(db, policy, q2.queue_id, {...facts, as: "replay"}, opts), {
    state: "refused",
    reason: "replay-limit"
  });
});
