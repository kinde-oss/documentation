// Grade intents, the grade publisher, snapshot and claims reads (row B4)
// through the whole Worker: local D1, fake GitHub, fake clock, no model.
import {test} from "node:test";
import assert from "node:assert/strict";
import {reserve} from "../reserve.mjs";
import {MIN, policy, runRow, sha} from "./harness.mjs";
import {
  GIANT_TOKEN,
  ID,
  PROMPT,
  REPO,
  WRITER_TOKEN,
  opusCall,
  request,
  service,
  settlement
} from "./service.mjs";

const GRADE = "docs-grade.yml";
const QUIET = policy.limits.quiet_period_minutes;

function setup(o) {
  const s = service(o);
  // The PR event that records an intent (docs-grade.yml on pull_request_target).
  s.intent = (pr, o = {}) =>
    s.call("POST", "/v1/intents", {
      body: {
        v: 1,
        repo: REPO,
        pr,
        sha: s.gh.state.pulls[pr].head_sha,
        grade_required: true,
        sdk_floor: false,
        ...o
      },
      as: s.oidc(GRADE, "pull_request_target")
    });
  s.advance = async (minutes) => {
    s.clock.t += minutes * MIN;
    await s.tick();
  };
  s.grades = () => s.gh.dispatches.filter((d) => d.workflow === GRADE);
  s.reserve = (pr, o = {}) =>
    s.call("POST", "/v1/reserve", {
      body: request(pr, {sha: s.gh.state.pulls[pr].head_sha, ...o}),
      as: s.oidc(GRADE)
    });
  s.settle = (rid, o) =>
    s.call("POST", "/v1/settle", {body: settlement(rid, o), as: s.oidc(GRADE)});
  s.publish = (body, as = s.oidc(GRADE)) => s.call("POST", "/v1/results", {body, as});
  s.snapshot = (pr, sha_ = s.gh.state.pulls[pr].head_sha, as = GIANT_TOKEN) =>
    s.call("GET", `/v1/snapshot?repo=${REPO}&pr=${pr}&sha=${sha_}`, {as});
  s.claims = (as = GIANT_TOKEN) => s.call("GET", `/v1/claims?repo=${REPO}`, {as});
  // Reserve, settle and publish one grade for the PR's head.
  s.graded = async (pr, o = {}, req = {}) => {
    const rid = (await s.reserve(pr, req)).body.reservation_id;
    assert.ok(rid, "reserved");
    await s.settle(rid);
    const res = await s.publish(gradeOf(pr, rid, s.gh.state.pulls[pr].head_sha, o));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return {rid, res};
  };
  return s;
}

function gradeOf(pr, rid, head, o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: head,
    base_sha: sha(0xba5e),
    reservation_id: rid,
    raw_level: 3,
    non_sdk_level: 3,
    sdk_code: false,
    risks: [],
    product_claim: false,
    related_prs: [],
    reasons: ["Changes steps on one page: lv3."],
    approvals: [],
    ...o
  };
}

test("a PR event records one intent per head; the grade waits for the quiet period", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const first = await s.intent(1);
  assert.equal(first.status, 200);
  assert.equal(first.body.state, "recorded");
  assert.equal(first.body.ready_at, new Date(s.clock.t + QUIET * MIN).toISOString());
  // A repeated ready or reopen event for the same head is not a new request.
  s.clock.t += 5 * MIN;
  assert.equal((await s.intent(1)).body.ready_at, first.body.ready_at);
  await s.advance(4);
  assert.equal(s.grades().length, 0, "still quiet");
  await s.advance(1);
  assert.deepEqual(s.grades(), [
    {workflow: GRADE, ref: "main", inputs: {pr: "1", sha: sha(1), request: "auto", attempt: "1"}}
  ]);
  await s.advance(1);
  assert.equal(s.grades().length, 1, "dispatched once");
});

test("only docs-grade.yml on a PR event records intents, for the current head", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const body = {v: 1, repo: REPO, pr: 1, sha: sha(1), grade_required: true, sdk_floor: false};
  for (const as of [s.oidc(GRADE), s.oidc("docs-review.yml"), GIANT_TOKEN]) {
    assert.equal((await s.call("POST", "/v1/intents", {body, as})).status, 403);
  }
  assert.equal((await s.intent(1, {extra: 1})).status, 400);
  assert.equal((await s.intent(1, {sha: sha(99)})).body.reason, "stale-commit");
});

test("a burst of twelve pushes produces one grade", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  for (let n = 1; n <= 12; n++) {
    s.gh.state.pulls[1].head_sha = sha(0x100 + n);
    await s.intent(1);
    await s.advance(1);
  }
  await s.advance(QUIET);
  assert.deepEqual(
    s.grades().map((d) => d.inputs.sha),
    [sha(0x10c)]
  );
});

test("dependency-only and site-only heads get no grade and no state but not-required", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  assert.equal((await s.intent(1, {grade_required: false})).body.state, "not-required");
  await s.advance(QUIET + 1);
  assert.equal(s.grades().length, 0);
  assert.equal((await s.snapshot(1)).body.grade_state, "not-required");
});

test("dispatch, reserve, settle and publish: the grade is current and published once", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  await s.intent(1);
  await s.advance(QUIET);
  assert.equal((await s.snapshot(1)).body.grade_state, "pending");
  const {rid, res} = await s.graded(1, {product_claim: true});
  assert.deepEqual(res.body, {
    state: "published",
    reservation_id: rid,
    check_run_id: 9001,
    repeated: false
  });

  const [check] = s.gh.checkRuns;
  assert.equal(check.name, "docs-grade");
  assert.equal(check.head_sha, sha(1));
  assert.equal(check.conclusion, "neutral", "advisory in phase 1");
  assert.deepEqual(JSON.parse(check.output.text), gradeOf(1, rid, sha(1), {product_claim: true}));
  // Model provenance is on the check: exact model, prompt revision and reservation.
  assert.match(check.output.summary, /claude-opus-5-5/);
  assert.match(check.output.summary, new RegExp(PROMPT));
  assert.match(check.output.summary, new RegExp(rid));
  assert.match(check.output.summary, /Product claim: yes/);

  const snap = (await s.snapshot(1)).body;
  assert.equal(snap.grade_state, "current");
  assert.deepEqual(snap.grade, gradeOf(1, rid, sha(1), {product_claim: true}));
  await s.advance(1);
  const intent = await s.db.prepare("SELECT state, reason FROM grade_intents").first();
  assert.deepEqual(intent, {state: "done", reason: "succeeded"});
});

test("grade deduplication: a repeat publishes nothing new, a conflict fails, a head reuses its grade", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const {rid} = await s.graded(1);
  const again = await s.publish(gradeOf(1, rid, sha(1)));
  assert.deepEqual(again.body, {
    state: "published",
    reservation_id: rid,
    check_run_id: 9001,
    repeated: true
  });
  assert.equal(s.gh.checkRuns.length, 1);
  const changed = await s.publish(gradeOf(1, rid, sha(1), {raw_level: 4, non_sdk_level: 4}));
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, "conflict");
  assert.equal(await s.db.prepare("SELECT COUNT(*) AS n FROM grades").first("n"), 1);
  // A second automatic grade for the same head is refused by the ledger and never dispatched.
  assert.equal((await s.reserve(1)).body.reason, "already-ran");
  await s.intent(1);
  await s.advance(QUIET);
  assert.equal(s.grades().length, 0, "the graded head reuses its grade");
});

test("model provenance: only a settled, successful Opus run of this head's grade publishes", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  s.pull(2, "sdk-sam");
  const rid = (await s.reserve(1)).body.reservation_id;
  const publish = (o = {}, as) => s.publish(gradeOf(1, rid, sha(1), o), as);

  assert.equal((await publish()).body.reason, "invalid-request", "not settled yet");
  await s.settle(rid, {outcome: "failed", used_usd_micros: 1000, calls: [opusCall()]});
  assert.equal((await publish()).body.reason, "invalid-request", "a failed run");

  const other = (await s.reserve(2)).body.reservation_id;
  await s.settle(other);
  assert.equal(
    (await s.publish(gradeOf(1, other, sha(1)))).body.reason,
    "invalid-request",
    "another PR's run"
  );
  assert.equal((await publish({risks: ["lockout"]})).status, 400, "an invalid grade");
  assert.equal((await publish({}, s.oidc("docs-review.yml"))).status, 403);
  assert.equal((await publish({}, s.oidc(GRADE, "pull_request_target"))).status, 403);
  assert.equal(s.gh.checkRuns.length, 0);
});

test("a run that reported another model never publishes and the job stays paused", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const rid = (await s.reserve(1)).body.reservation_id;
  const res = await s.settle(rid, {
    outcome: "failed",
    calls: [opusCall({model_id: "claude-other"})]
  });
  assert.equal(res.status, 200);
  assert.equal((await s.publish(gradeOf(1, rid, sha(1)))).body.reason, "model");
  assert.equal(s.gh.checkRuns.length, 0);
});

test("a grade for a superseded head or an older request is ignored", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  s.gh.state.comments[701] = {author: "giant-gina", pr: 1, body: "/docs-ai regrade"};
  const old = (await s.reserve(1)).body.reservation_id;
  s.clock.t += MIN;
  const fresh = (await s.reserve(1, {request: "comment:701", actor: ID["giant-gina"]})).body
    .reservation_id;
  await s.settle(old);
  await s.settle(fresh);
  assert.equal(
    (await s.publish(gradeOf(1, fresh, sha(1), {raw_level: 2, non_sdk_level: 2}))).status,
    200
  );
  const late = await s.publish(gradeOf(1, old, sha(1)));
  assert.equal(late.body.reason, "stale-commit", "an older request's grade arrived last");
  assert.equal((await s.snapshot(1)).body.grade.raw_level, 2);

  s.gh.state.pulls[1].head_sha = sha(0x99);
  const moved = await s.publish(gradeOf(1, fresh, sha(1), {raw_level: 2, non_sdk_level: 2}));
  assert.equal(moved.body.reason, "stale-commit", "no labels for a head that moved on");
  s.pull(2, "sdk-sam");
  const r2 = (await s.reserve(2)).body.reservation_id;
  await s.settle(r2);
  s.gh.state.pulls[2].head_sha = sha(0x98);
  assert.equal((await s.publish(gradeOf(2, r2, sha(2)))).body.reason, "stale-commit");
  assert.equal(s.gh.checkRuns.length, 1);
});

test("waiting intents: an outside author's grade waits for /docs-ai approve on the head", async () => {
  const s = setup();
  s.pull(1, "outside-olly", {fork: true});
  await s.intent(1);
  await s.advance(QUIET + 5);
  assert.equal(s.grades().length, 0);
  assert.equal((await s.snapshot(1)).body.grade_state, "pending");
  s.gh.state.comments[801] = {author: "maintainer-mo", pr: 1, body: "/docs-ai approve"};
  const approve = await s.call("POST", "/v1/commands", {
    body: {v: 1, repo: REPO, pr: 1, comment_id: "801"},
    as: s.oidc("docs-ai-commands.yml", "issue_comment")
  });
  assert.equal(approve.body.outcome, "approved");
  assert.equal(s.grades().length, 1, "approval resumes the waiting intent at once");
});

test("waiting intents: paused, then resumed; a refused day limit tries again later", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  await s.intent(1);
  s.gh.state.variables.DOCS_AI_PAUSED = "true";
  await s.advance(QUIET + 3);
  assert.equal(s.grades().length, 0);
  s.gh.state.variables.DOCS_AI_PAUSED = "";
  await s.advance(1);
  assert.equal(s.grades().length, 1);

  // The dispatched job is refused by a limit that clears by itself.
  await s.db
    .prepare(`INSERT INTO reserve_decisions VALUES ('dec_x', 'live', ?1, ?2, 'day-limit', NULL)`)
    .bind(
      JSON.stringify({
        repo: REPO,
        pr: 1,
        sha: sha(1),
        kind: "grade",
        request: "auto",
        unit: "pr",
        attempt: 1,
        actor: null,
        round: null
      }),
      new Date(s.clock.t).toISOString()
    )
    .run();
  await s.advance(1);
  assert.equal(s.grades().length, 1);
  assert.equal((await s.snapshot(1)).body.grade_state, "pending");
  await s.advance(15);
  assert.equal(s.grades().length, 2, "tried again after the wait");
});

test("waiting intents: five automatic grades, then exhausted until a giant's regrade", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  for (let n = 1; n <= 6; n++) {
    s.gh.state.pulls[1].head_sha = sha(0x200 + n);
    await s.intent(1);
    await s.advance(QUIET);
    if (n <= 5) await s.graded(1);
  }
  assert.equal(s.grades().length, 5);
  assert.equal((await s.snapshot(1)).body.grade_state, "exhausted");

  // The same comment from someone who is not a giant does nothing.
  s.gh.state.comments[901] = {author: "writer-wren", pr: 1, body: "/docs-ai regrade"};
  const command = (id) =>
    s.call("POST", "/v1/commands", {
      body: {v: 1, repo: REPO, pr: 1, comment_id: id},
      as: s.oidc("docs-ai-commands.yml", "issue_comment")
    });
  assert.equal((await command("901")).body.outcome, "rejected");
  assert.equal(s.grades().length, 5);
  s.gh.state.comments[902] = {author: "giant-gina", pr: 1, body: "/docs-ai regrade"};
  assert.equal((await command("902")).body.outcome, "intent");
  assert.equal((await s.snapshot(1)).body.grade_state, "pending");
  assert.deepEqual(s.grades().at(-1).inputs, {
    pr: "1",
    sha: sha(0x206),
    request: "comment:902",
    actor: ID["giant-gina"],
    attempt: "1"
  });
  await s.graded(1, {}, {request: "comment:902", actor: ID["giant-gina"]});
  assert.equal((await s.snapshot(1)).body.grade_state, "current");
});

test("one retry after a failed grade, then unavailable", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  await s.intent(1);
  await s.advance(QUIET);
  const rid = (await s.reserve(1)).body.reservation_id;
  await s.settle(rid, {outcome: "failed", used_usd_micros: 1000, calls: [opusCall()]});
  await s.advance(1);
  assert.deepEqual(s.grades().at(-1).inputs, {pr: "1", sha: sha(1), request: "auto", attempt: "2"});
  const second = (await s.reserve(1, {attempt: 2})).body.reservation_id;
  assert.ok(second);
  await s.settle(second, {outcome: "timed-out", used_usd_micros: 1000, calls: [opusCall()]});
  await s.advance(1);
  assert.equal(s.grades().length, 2);
  assert.equal((await s.snapshot(1)).body.grade_state, "unavailable");
});

test("a dispatch that never reaches the ledger is sent again, three times at most", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  await s.intent(1);
  await s.advance(QUIET);
  for (let i = 0; i < 4; i++) await s.advance(10);
  assert.equal(s.grades().length, 3);
  assert.equal((await s.snapshot(1)).body.grade_state, "unavailable");
});

test("snapshot: authenticated readers, current head only, approvals included", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  await s.db
    .prepare(
      `INSERT INTO approval_snapshots VALUES ('${REPO}', 1, '55', ?1, '3001', '2026-12-18T11:00:00.000Z',
         '3', 1, NULL, NULL, '2026-12-18T11:00:00.000Z')`
    )
    .bind(sha(0x77))
    .run();
  const res = await s.snapshot(1);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    v: 1,
    repo: REPO,
    pr: 1,
    sha: sha(1),
    grade: null,
    grade_state: "pending",
    evidence: [],
    approvals: [
      {
        v: 1,
        repo: REPO,
        pr: 1,
        sha: sha(0x77),
        review_id: "55",
        reviewer_id: "3001",
        approved_at: "2026-12-18T11:00:00.000Z",
        level: 3,
        active: true,
        manual: null
      }
    ],
    human_floor: null,
    escalation_request: null,
    walkthrough_pr_limit: false
  });
  assert.equal((await s.snapshot(1, sha(1), s.oidc("docs-gate.yml"))).status, 200);
  assert.equal((await s.snapshot(1, sha(1), s.oidc(GRADE))).status, 403);
  assert.equal((await s.snapshot(1, sha(1), WRITER_TOKEN)).status, 403);
  assert.equal((await s.snapshot(1, sha(0x99))).body.reason, "stale-commit");
  assert.equal(
    (await s.call("GET", `/v1/snapshot?repo=${REPO}&pr=x&sha=${sha(1)}`, {as: GIANT_TOKEN})).status,
    400
  );
});

test("snapshot: an unreadable store is an error, never an empty snapshot", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  await s.db.exec("DROP TABLE grades");
  const res = await s.snapshot(1);
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, {state: "refused", reason: "ledger-unavailable"});
});

test("claims: current open heads with a graded or manual product claim, for giants only", async () => {
  const s = setup();
  for (const pr of [1, 2, 3, 4, 5]) s.pull(pr, "sdk-sam");
  const {rid} = await s.graded(1, {product_claim: true});
  await s.graded(2, {product_claim: false});
  // Manual claim fixtures until C7 stores reviews: PR 3 on its head, PR 4 on an older head.
  const manual = (pr, review, head, claim = 1) =>
    s.db
      .prepare(
        `INSERT INTO approval_snapshots VALUES ('${REPO}', ?1, ?2, ?3, '3002', '2026-12-18T11:00:00.000Z',
           '6', 1, ?4, 0, '2026-12-18T11:00:00.000Z')`
      )
      .bind(pr, review, head, claim)
      .run();
  await manual(3, "301", sha(3));
  await manual(4, "401", sha(0x44));
  // PR 5: a manual claim, then a current grade without one supersedes it.
  await manual(5, "501", sha(5));
  await s.graded(5, {product_claim: false});

  const res = await s.claims();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, [
    {v: 1, repo: REPO, pr: 1, sha: sha(1), source: "grade", source_id: rid},
    {v: 1, repo: REPO, pr: 3, sha: sha(3), source: "manual", source_id: "301"}
  ]);
  // A push withdraws a claim; a closed PR has none.
  s.gh.state.pulls[1].head_sha = sha(0x11);
  s.gh.state.pulls[3].state = "closed";
  assert.deepEqual((await s.claims()).body, []);

  assert.equal((await s.claims(WRITER_TOKEN)).status, 403);
  assert.equal((await s.claims(s.oidc(GRADE))).status, 403);
  assert.equal(
    (await s.call("GET", "/v1/claims?repo=kinde-oss/other", {as: GIANT_TOKEN})).status,
    400
  );
});

test("claims: an unreadable PR stops the feed", async () => {
  let fail = false;
  const s = setup({
    override: (call) =>
      fail && call.path.endsWith("/pulls/1") ? {status: 502, body: {}} : undefined
  });
  s.pull(1, "sdk-sam");
  await s.graded(1, {product_claim: true});
  fail = true;
  const res = await s.claims();
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, {state: "refused", reason: "ledger-unavailable"});
});

test("evidence goes to its own producer: the grade workflow cannot publish it", async () => {
  const s = setup();
  const res = await s.publish({v: 1, check: "docs-review"});
  assert.equal(res.status, 403);
  // Nor walkthrough pages, which row D3 takes from docs-walkthrough.yml.
  assert.equal((await s.publish({v: 1, check: "docs-walkthrough"})).status, 403);
});

// --- Only the ledger's own dispatches may spend

const refusedBy = (reason) => ({state: "refused", reason});

test("a workflow run by hand on a giant's ordinary comment is not a regrade", async () => {
  const s = setup({strict: true});
  s.pull(1, "sdk-sam");
  s.gh.state.comments[950] = {author: "giant-gina", pr: 1, body: "Looks good, thanks"};
  const byHand = {request: "comment:950", actor: ID["giant-gina"]};
  assert.deepEqual((await s.reserve(1, byHand)).body, refusedBy("not-trusted"));

  // The same comment as a command is accepted, recorded and dispatched first.
  s.gh.state.comments[951] = {author: "giant-gina", pr: 1, body: "/docs-ai regrade"};
  const regrade = {request: "comment:951", actor: ID["giant-gina"]};
  assert.deepEqual((await s.reserve(1, regrade)).body, refusedBy("not-trusted"), "not accepted yet");
  await s.call("POST", "/v1/commands", {
    body: {v: 1, repo: REPO, pr: 1, comment_id: "951"},
    as: s.oidc("docs-ai-commands.yml", "issue_comment")
  });
  assert.equal(s.grades().length, 1);
  assert.deepEqual((await s.reserve(1, {...regrade, actor: ID["sdk-sam"]})).body.state, "refused", "another actor");
  assert.deepEqual((await s.reserve(1, {...regrade, attempt: 2})).body, refusedBy("not-trusted"), "an attempt nobody sent");
  assert.equal((await s.reserve(1, regrade)).body.state, "allowed");
});

test("a workflow run by hand as auto skips neither the intent, the quiet period nor the classifier", async () => {
  const s = setup({strict: true});
  s.pull(1, "sdk-sam");
  assert.deepEqual((await s.reserve(1)).body, refusedBy("not-trusted"), "no recorded intent");
  await s.intent(1);
  assert.deepEqual((await s.reserve(1)).body, refusedBy("not-trusted"), "still quiet");
  assert.deepEqual((await s.reserve(1, {sha: sha(99)})).body, refusedBy("stale-commit"));

  s.pull(2, "sdk-sam");
  await s.intent(2, {grade_required: false});
  await s.advance(QUIET);
  assert.deepEqual((await s.reserve(2)).body, refusedBy("not-trusted"), "the head needs no grade");

  // None of that touched the real request, which the ledger sent and now allows.
  const {n} = await s.db.prepare("SELECT COUNT(*) AS n FROM reserve_decisions").first();
  assert.equal(n, 0, "refusals of a run by hand are not recorded as the request's own");
  assert.deepEqual(s.grades().map((d) => d.inputs.pr), ["1"]);
  assert.equal((await s.reserve(1)).body.state, "allowed");
});

test("a workflow run by hand hears only that it is not trusted, even on a paused job or a request that is not there", async () => {
  const s = setup({strict: true});
  s.pull(1, "sdk-sam");
  await s.intent(1);
  await s.advance(QUIET);
  const {reservation_id: rid} = (await s.reserve(1)).body;
  const res = await s.call("POST", "/v1/settle", {
    body: settlement(rid, {outcome: "failed", calls: [opusCall({model_id: "claude-other"})]}),
    as: s.oidc(GRADE)
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // The next push gets its own job, which the ledger sends and then refuses for the pause.
  s.gh.state.pulls[1].head_sha = sha(5);
  await s.intent(1);
  await s.advance(QUIET);
  assert.deepEqual((await s.reserve(1, {sha: sha(5)})).body, refusedBy("model"), "the ledger's own job hears of the pause");

  const byHand = {sha: sha(5), request: "comment:999", actor: ID["giant-gina"]};
  assert.deepEqual((await s.reserve(1, byHand)).body, refusedBy("not-trusted"));
  delete s.gh.state.files[".github/docs-ai-policy.yml"];
  assert.deepEqual((await s.reserve(1, byHand)).body, refusedBy("not-trusted"));
});

test("a grade whose reserve reply was lost is sent once more and then runs", async () => {
  const s = setup({strict: true});
  s.pull(1, "sdk-sam");
  await s.intent(1);
  await s.advance(QUIET);
  // The ledger committed this, but the runner never saw the answer.
  const lost = (await s.reserve(1)).body;
  assert.equal(lost.state, "allowed");
  const row = await runRow(s.db, lost.reservation_id);
  assert.equal(row.prompt_revision, PROMPT, "stored with the reservation, not after it");
  await s.advance(5);
  assert.equal(s.grades().length, 1, "it may still be running");
  await s.advance(60);
  assert.deepEqual(s.grades().map((d) => d.inputs.attempt), ["1", "2"]);
  assert.equal((await s.reserve(1, {attempt: 2})).body.state, "allowed");
  await s.advance(120);
  assert.equal(s.grades().length, 2, "one retry only");
});

test("a grade that Actions starts late still runs; one dropped meanwhile does not", async () => {
  const s = setup({strict: true});
  s.pull(1, "sdk-sam");
  await s.intent(1);
  await s.advance(QUIET);
  for (let n = 0; n < 12; n++) await s.advance(5);
  const state = () => s.db.prepare("SELECT state, reason FROM grade_intents WHERE pr = 1").first();
  assert.deepEqual({...(await state())}, {state: "done", reason: "not-started"});
  assert.equal((await s.reserve(1)).body.state, "allowed");
  assert.equal((await s.reserve(1)).body.reason, "already-ran", "still once only");

  // The drop lands after the dispatch check: reserve's own rule still refuses.
  s.pull(2, "sdk-sam");
  await s.intent(2);
  await s.advance(QUIET);
  await s.db.prepare("UPDATE grade_intents SET state = 'dropped' WHERE pr = 2").run();
  const live = {paused: false, open: true, draft: false, head_sha: sha(2), fork: false, author: {id: ID["sdk-sam"], group: "team"}, requester: null};
  const {prompt_revision, ...job} = request(2);
  const res = await reserve(s.db, policy, job, live, {now: () => s.clock.t, promptRevision: prompt_revision});
  assert.deepEqual(res, {state: "refused", reason: "already-ran"});
});
