// Row D3: walkthroughs replayed through the whole ledger service with a fake
// driver and a fake model, then through the gate evaluator. A giant's
// `/docs-ai walkthrough` (A6) becomes a request; the ledger reads the pages
// from the change list, checks the PR budget, dispatches one job per page;
// each page job reserves, "drives" the fake product, settles and posts its
// page Evidence; the snapshot gives the gate the aggregate, the escalation and
// the PR-budget flag. G11 to G14 and G30 end in C6's evaluate().
// Local D1, fake GitHub, fake clock. No network, no browser, no Claude.

import {test} from "node:test";
import assert from "node:assert/strict";
import {evaluate} from "../../../docs-gate/evaluate.mjs";
import {gateLedger, reconcile} from "../../../docs-gate/reconcile.mjs";
import {recordingPrefix, uploadRecording} from "../../../docs-gate/recordings.mjs";
import {buildPage} from "../../../docs-gate/walkthrough.mjs";
import {fakeStore, STORE, WEBM} from "../../../docs-gate/test/fixtures/walkthrough/fake-store.mjs";
import {
  attemptFor,
  fakeDriver,
  GOOGLE_PAGE,
  GOOGLE_PRODUCT,
  GOOGLE_STEPS,
  HOSTS
} from "../../../docs-gate/test/fixtures/walkthrough/fake-driver.mjs";
import {loadPolicy} from "../../policy.mjs";
import {MIN, sha} from "./harness.mjs";
import {GIANT_TOKEN, ID, POLICY_TEXT, REPO, request, service, settlement} from "./service.mjs";

const WALK = "docs-walkthrough.yml";
const COMMANDS = "docs-ai-commands.yml";
const GRADE = "docs-grade.yml";
const APPLE = "src/content/docs/authenticate/social-sign-in/apple.mdx";
const PAGES = [APPLE, GOOGLE_PAGE];
const CAP = 5_100_000;
const PR = 860;
const modified = (filename) => ({filename, status: "modified"});
const iso = (t) => new Date(t).toISOString();

function setup({policy, strict} = {}) {
  const s = service({strict});
  if (policy) s.gh.state.files[".github/docs-ai-policy.yml"] = policy(POLICY_TEXT);
  // The private recording store, bound to the Worker as RECORDINGS (row D4).
  s.store = fakeStore({now: () => s.clock.t});
  s.env.RECORDINGS = s.store.bucket;
  let comment = 700;
  let runId = 5000;
  let spent = 0;
  let seen = 0;
  // An open lv5 PR by a team member changing two pages.
  s.open = (pr = PR, o = {}) =>
    s.pull(pr, "staff-sid", {labels: ["lv5"], files: PAGES.map(modified), ...o});
  // A comment `/docs-ai walkthrough`, through the commands workflow.
  s.ask = async (pr = PR, author = "giant-gina") => {
    const id = ++comment;
    s.gh.state.comments[id] = {author, pr, body: "/docs-ai walkthrough"};
    const res = await s.call("POST", "/v1/commands", {
      body: {v: 1, repo: REPO, pr, comment_id: String(id)},
      as: s.oidc(COMMANDS, "issue_comment")
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return {request: `comment:${id}`, outcome: res.body.outcome, reason: res.body.reason};
  };
  // Walkthrough dispatches since the last call, by page.
  s.dispatched = () => {
    const all = s.gh.dispatches.filter((d) => d.workflow === WALK);
    const fresh = all.slice(seen);
    seen = all.length;
    return Object.fromEntries(fresh.map((d) => [d.inputs.unit, d.inputs]));
  };
  // The page job's reserve step.
  s.reserve = async (inputs) => {
    const body = request(Number(inputs.pr), {
      sha: inputs.sha,
      kind: "walkthrough",
      request: inputs.request,
      unit: inputs.unit,
      attempt: Number(inputs.attempt ?? "1"),
      actor: inputs.actor
    });
    if (inputs.queue_id) body.queue_id = inputs.queue_id;
    return (await s.call("POST", "/v1/reserve", {body, as: s.oidc(WALK)})).body;
  };
  // The rest of the page job: drive, settle, build, upload, post.
  s.finish = async (inputs, reserved, o = {}) => {
    const {driver = {}, outcome = "succeeded", model, upload = true, minutes = 5, run} = o;
    const trusted = {
      v: 1,
      repo: REPO,
      pr: Number(inputs.pr),
      sha: inputs.sha,
      request: inputs.request,
      unit: inputs.unit,
      attempt: Number(inputs.attempt ?? "1"),
      run_id: run ?? String(++runId),
      hosts: HOSTS
    };
    if (o.lost) return {}; // the runner died: nothing settles or posts
    if (reserved.state !== "allowed") return {built: buildPage({trusted, job: reserved})};
    const rid = reserved.reservation_id;
    const drove = fakeDriver({
      page: inputs.unit,
      steps: GOOGLE_STEPS,
      product: GOOGLE_PRODUCT,
      ...driver
    });
    s.clock.t += minutes * MIN;
    const attempt = attemptFor(rid, {outcome, model});
    const settled = await s.call("POST", "/v1/settle", {
      body: attempt.settlement,
      as: s.oidc(WALK)
    });
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    const recording =
      upload === "claimed"
        ? {uploaded: true, uploaded_at: iso(s.clock.t)} // says so, and stored nothing
        : upload
          ? await uploadRecording(
              {videos: [WEBM], attempt: {...trusted, reservation_id: rid}, store: STORE},
              {fetch: s.store.fetch, now: () => s.clock.t}
            )
          : {uploaded: false};
    if (o.stored) o.stored(s.store, recordingPrefix({...trusted, reservation_id: rid}));
    const built = buildPage({
      trusted,
      job: {state: "allowed", reservation_id: rid, attempt},
      ...drove,
      recording
    });
    const posted = built.publish ? await s.post(built.evidence) : null;
    return {built, posted, rid};
  };
  // Posted by the page's own Actions run, whose ID is in its OIDC token.
  s.post = (evidence, as = s.oidc(WALK, "workflow_dispatch", {run_id: evidence.run_id})) => s.call("POST", "/v1/results", {body: evidence, as});
  s.page = async (inputs, o) => s.finish(inputs, await s.reserve(inputs), o);
  s.snapshot = async (pr = PR, head = s.gh.state.pulls[pr].head_sha) => {
    const res = await s.call("GET", `/v1/snapshot?repo=${REPO}&pr=${pr}&sha=${head}`, {
      as: GIANT_TOKEN
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  s.request = async (req) =>
    s.db.prepare("SELECT * FROM walkthrough_requests WHERE request = ?1").bind(req).first();
  // Earlier spend on a PR, straight into the ledger: settled, or an outstanding hold.
  s.spend = async (pr, micros, {settled = true} = {}) => {
    const rid = `rsv_00000000-0000-4000-8000-${(0xf000 + ++spent).toString(16).padStart(12, "0")}`;
    const now = iso(s.clock.t);
    await s.db
      .prepare(
        `INSERT INTO runs (reservation_id, scope, repo, pr, sha, request, kind, unit, attempt, author,
           policy_revision, requested_model, max_usd_micros, charged_usd_micros, day, month,
           started_at, expires_at, ended_at, outcome, used_usd_micros, calls)
         VALUES (?1, 'live', ?2, ?3, ?4, ?5, 'grade', 'pr', 1, '3003', 'sha256:fixture',
           'claude-opus-5-5', ?6, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`
      )
      .bind(
        rid,
        REPO,
        pr,
        sha(0xe000 + spent),
        `comment:${9000 + spent}`,
        micros,
        now.slice(0, 10),
        now.slice(0, 7),
        now,
        iso(s.clock.t + 30 * MIN),
        settled ? now : null,
        settled ? "succeeded" : null,
        settled ? micros : null,
        settled ? "[]" : null
      )
      .run();
    return rid;
  };
  return s;
}

// --- The gate's other inputs are fixtures: the grade (B4), review and
// rendered evidence (C2, C4), labels, reviews and membership (C7).

const AUTHOR = {id: 3003, login: "staff-sid", type: "User"};
const GIANT = {id: 3001, login: "giant-gina", type: "User"};
const CHECKLIST = [
  "Plan: trial",
  "Environment: test business",
  "Accounts: Google Cloud",
  "- [x] Followed every page by hand",
  "- [x] Confirmed the end state"
].join("\n");
let reviewId = 100;
const approve = (head, at, body = "") => ({
  id: ++reviewId,
  user: GIANT,
  state: "APPROVED",
  commit_id: head,
  body,
  submitted_at: iso(at)
});

function gate(snapshot, {reviews = [], fork = false, human_floor = snapshot.human_floor} = {}) {
  const head = {v: 1, repo: REPO, pr: snapshot.pr, sha: snapshot.sha};
  const verifier = (check) => ({
    ...head,
    check,
    request: "auto",
    unit: "pr",
    run_id: "7001",
    reservation_ids: check === "docs-rendered" ? [] : ["res-review"],
    status: "pass",
    reason: "",
    completed_at: "2026-12-18T11:00:00Z",
    ...(check === "docs-review"
      ? {
          review: {
            provider: "claude",
            round: 1,
            coverage: ["language", "logic", "challenge"],
            thread_ids: []
          }
        }
      : {})
  });
  const grade = {
    ...head,
    base_sha: sha(0xba5e),
    reservation_id: "res-grade",
    raw_level: 5,
    non_sdk_level: 5,
    sdk_code: false,
    risks: [],
    product_claim: false,
    related_prs: [],
    reasons: ["Steps in the product: lv5."],
    approvals: []
  };
  const absent = {active: false, counted: false, reason: "absent"};
  return evaluate({
    head,
    evaluation_id: "eval-d3",
    evaluated_at: "2026-12-18T23:00:00Z",
    policy_revision: `sha256:${"0".repeat(64)}`,
    mode: "enforce",
    trial_level: null,
    pr: {draft: false, fork, author: AUTHOR, author_write: !fork},
    files: {files: PAGES.map(modified), complete: true},
    ci: {"validate-links": "success", "check-duplicates": "success"},
    snapshot: {
      ...snapshot,
      grade,
      grade_state: "current",
      evidence: [verifier("docs-review"), verifier("docs-rendered"), ...snapshot.evidence],
      human_floor
    },
    labels: {
      labels: {"product-code-checked": absent, "sdk-code-checked": absent},
      remove: [],
      problem: null
    },
    related: {},
    reviews,
    threads: {},
    teams: {giants: [GIANT.id], sdk_engineers: [3002], legal: []},
    flags: {lv1: true, lv2: true}
  }).decision;
}
const verdict = (d) => [d.level, d.verdict, d.reasons, d.route];

test("a walkthrough run by hand is refused: no request, another page, actor or attempt, or a moved head", async () => {
  const s = setup({strict: true});
  s.open();
  const refused = async (inputs, reason, why) =>
    assert.deepEqual(await s.reserve(inputs), {state: "refused", reason}, why);
  const byHand = {pr: String(PR), sha: sha(PR), request: "comment:999", actor: ID["giant-gina"], unit: APPLE};
  await refused(byHand, "not-trusted", "no recorded request");
  await s.ask();
  const job = s.dispatched()[APPLE];
  await refused({...job, unit: "src/content/docs/other.mdx"}, "not-trusted", "a page nobody sent");
  await refused({...job, actor: ID["sdk-sam"]}, "not-trusted", "another actor");
  await refused({...job, attempt: "2"}, "not-trusted", "an attempt nobody sent");
  await refused({...job, sha: sha(0x99)}, "stale-commit", "another head");
  assert.equal((await s.reserve(job)).state, "allowed");
});

// --- G11 to G14

test("G11: two pages, two reservations; one waiting page holds; approval must follow the last recording; a push resets", async () => {
  const s = setup();
  s.open();
  const {request: req, outcome} = await s.ask();
  assert.equal(outcome, "intent");
  const pages = s.dispatched();
  assert.deepEqual(Object.keys(pages).sort(), PAGES, "one dispatch per changed page");
  assert.deepEqual(pages[APPLE], {
    pr: String(PR),
    sha: sha(PR),
    request: req,
    actor: ID["giant-gina"],
    unit: APPLE
  });

  const first = await s.page(pages[APPLE]);
  assert.equal(first.posted.status, 200, JSON.stringify(first.posted.body));
  let snap = await s.snapshot();
  assert.equal(snap.evidence[0].status, "pending", "one page still waiting");
  assert.deepEqual(verdict(gate(snap)), [
    5,
    "hold",
    ["walkthrough", "walkthrough-approval"],
    "normal"
  ]);

  const second = await s.page(pages[GOOGLE_PAGE]);
  assert.notEqual(first.rid, second.rid, "two pages, two distinct reservations");
  snap = await s.snapshot();
  const [walk] = snap.evidence;
  assert.deepEqual(
    [walk.unit, walk.status, walk.request, walk.reservation_ids, walk.completed_at],
    ["pr", "pass", req, [first.rid, second.rid].sort(), second.built.evidence.completed_at]
  );
  assert.deepEqual([snap.escalation_request, snap.walkthrough_pr_limit], [null, false]);
  const checks = s.gh.checkRuns.filter((c) => c.name === "docs-walkthrough");
  assert.deepEqual(
    checks.map((c) => c.conclusion ?? c.status),
    ["in_progress", "success"],
    "one check per result, as for every verifier"
  );
  assert.deepEqual(JSON.parse(checks[1].output.text), walk);

  const recorded = Date.parse(walk.completed_at);
  const before = approve(sha(PR), recorded - MIN);
  assert.deepEqual(verdict(gate(snap, {reviews: [before]})), [
    5,
    "hold",
    ["walkthrough-approval"],
    "normal"
  ]);
  const after = approve(sha(PR), recorded + MIN);
  const pass = gate(snap, {reviews: [before, after]});
  assert.deepEqual(verdict(pass), [5, "pass", [], "normal"]);
  assert.ok(pass.evidence_ids.includes(`docs-walkthrough:${walk.run_id}`));

  // A push: the walkthrough on the old head is gone for the gate.
  s.gh.state.pulls[PR].head_sha = sha(0x861);
  await s.tick();
  assert.equal((await s.request(req)).state, "done");
  const pushed = await s.snapshot();
  assert.deepEqual(pushed.evidence, []);
  assert.deepEqual(verdict(gate(pushed, {reviews: [after]})), [
    5,
    "hold",
    ["walkthrough", "walkthrough-approval"],
    "normal"
  ]);
});

test("G13 and G14: queued is pending, an incomplete attempt escalates to lv6, a later full match returns lv5", async () => {
  // Two slots, one taken by another PR's grade, so the second page queues.
  const s = setup({policy: (t) => t.replace("concurrent_jobs: 3", "concurrent_jobs: 2")});
  s.open();
  s.pull(861, "staff-sid");
  const grade = await s.call("POST", "/v1/reserve", {body: request(861), as: s.oidc(GRADE)});
  assert.equal(grade.body.state, "allowed");

  const {request: r1} = await s.ask();
  const pages = s.dispatched();
  const apple = await s.reserve(pages[APPLE]);
  assert.equal(apple.state, "allowed");
  const google = await s.reserve(pages[GOOGLE_PAGE]);
  assert.equal(google.state, "queued");
  let snap = await s.snapshot();
  assert.deepEqual([snap.evidence, snap.escalation_request], [[], null]);
  assert.deepEqual(
    verdict(gate(snap)),
    [5, "hold", ["walkthrough", "walkthrough-approval"], "normal"],
    "queued: lv5 pending"
  );

  // The grade settles: the queued page is claimed and dispatched with its queue ID.
  await s.call("POST", "/v1/settle", {
    body: {
      reservation_id: grade.body.reservation_id,
      used_usd_micros: 100000,
      calls: [],
      outcome: "failed"
    },
    as: s.oidc(GRADE)
  });
  const claimed = s.dispatched()[GOOGLE_PAGE];
  assert.equal(claimed.queue_id, google.queue_id);
  const googleRun = await s.reserve(claimed);
  assert.equal(googleRun.state, "allowed");

  // Attempt 1 of the first page times out: one retry, never a pass.
  const timedOut = await s.finish(pages[APPLE], apple, {outcome: "timed-out"});
  assert.match(timedOut.built.evidence.reason, /^incomplete: .*timed-out/);
  const retry = s.dispatched()[APPLE];
  assert.equal(retry.attempt, "2");
  assert.equal(
    (await s.snapshot()).escalation_request,
    null,
    "a permitted retry is not an escalation yet"
  );
  // Attempt 2 stops halfway: partial, so the walkthrough cannot finish.
  const partial = await s.page(retry, {driver: {stopAfter: 2}});
  assert.equal(partial.built.evidence.reason, "incomplete: partial run, steps 3, 4 not run");
  assert.equal((await s.request(r1)).state, "stopped");
  snap = await s.snapshot();
  assert.equal(snap.escalation_request, r1);
  assert.equal(snap.evidence[0].status, "missing");
  assert.deepEqual(verdict(gate(snap)), [6, "hold", ["checklist"], "normal"], "lv6 manual");
  const checklist = approve(sha(PR), s.clock.t, CHECKLIST);
  assert.deepEqual(verdict(gate(snap, {reviews: [checklist]})), [6, "pass", [], "normal"]);
  // The stopped request starts no more pages.
  assert.equal((await s.reserve({...retry, unit: GOOGLE_PAGE, attempt: "2"})).state, "refused");

  // A giant asks again. The first request's late result changes nothing.
  s.clock.t += MIN;
  const {request: r2} = await s.ask();
  const late = await s.finish(claimed, googleRun);
  assert.deepEqual([late.posted.status, late.posted.body.reason], [409, "stale-commit"]);
  assert.equal(
    (await s.snapshot()).escalation_request,
    r1,
    "a late result cannot clear the escalation"
  );

  const again = s.dispatched();
  for (const unit of PAGES) assert.equal((await s.page(again[unit])).posted.status, 200);
  assert.equal((await s.request(r2)).state, "done");
  snap = await s.snapshot();
  assert.deepEqual(
    [snap.escalation_request, snap.evidence[0].status, snap.evidence[0].request],
    [null, "pass", r2]
  );
  // Back to lv5: the earlier approval predates the recording.
  assert.deepEqual(verdict(gate(snap, {reviews: [checklist]})), [
    5,
    "hold",
    ["walkthrough-approval"],
    "normal"
  ]);
  const fresh = approve(sha(PR), s.clock.t + MIN);
  assert.deepEqual(verdict(gate(snap, {reviews: [fresh]})), [5, "pass", [], "normal"]);
  // G14: an independent human lv6 raise (C7's) stays after the match.
  assert.deepEqual(verdict(gate(snap, {reviews: [fresh], human_floor: 6})), [
    6,
    "hold",
    ["checklist"],
    "normal"
  ]);
});

test("G12: a fork PR never starts a walkthrough; a giant's complete checklist passes the manual route", async () => {
  const s = setup();
  s.open(PR, {fork: true});
  const asked = await s.ask();
  assert.deepEqual([asked.outcome, asked.reason], ["rejected", "not-trusted"]);
  await s.tick();
  assert.deepEqual(s.dispatched(), {});
  const snap = await s.snapshot();
  assert.deepEqual(verdict(gate(snap, {fork: true, reviews: [approve(sha(PR), s.clock.t)]})), [
    5,
    "hold",
    ["checklist"],
    "manual-walkthrough"
  ]);
  const done = gate(snap, {fork: true, reviews: [approve(sha(PR), s.clock.t, CHECKLIST)]});
  assert.deepEqual(verdict(done), [5, "pass", [], "manual-walkthrough"]);
});

// --- G30 and the PR-budget exception

test("G30: $8 PR credit left after settlement starts neither page; the full checklist passes via manual-walkthrough", async () => {
  const s = setup();
  s.open();
  await s.spend(PR, 12_000_000);
  const {request: req} = await s.ask();
  assert.deepEqual(s.dispatched(), {}, "start neither");
  const row = await s.request(req);
  assert.deepEqual([row.state, row.reason], ["pr-limit", "2 pages need $10.20, $8.00 left"]);
  const runs = await s.db
    .prepare("SELECT COUNT(*) AS n FROM runs WHERE kind = 'walkthrough'")
    .first("n");
  assert.equal(runs, 0);
  const snap = await s.snapshot();
  assert.deepEqual(
    [snap.walkthrough_pr_limit, snap.evidence, snap.escalation_request],
    [true, [], null]
  );
  assert.deepEqual(verdict(gate(snap)), [5, "hold", ["checklist"], "manual-walkthrough"]);
  const done = gate(snap, {reviews: [approve(sha(PR), s.clock.t, CHECKLIST)]});
  assert.deepEqual(verdict(done), [5, "pass", [], "manual-walkthrough"]);
  assert.deepEqual(
    done.evidence_ids.filter((id) => id.startsWith("docs-walkthrough")),
    [],
    "no synthetic recording"
  );
  assert.deepEqual(
    s.gh.checkRuns.filter((c) => c.name === "docs-walkthrough"),
    []
  );
});

test("G30: exactly $10.20 left starts both pages and both reservations fit; one microdollar less starts neither", async () => {
  const s = setup();
  s.open();
  await s.spend(PR, 20_000_000 - 2 * CAP);
  await s.ask();
  const pages = s.dispatched();
  assert.deepEqual(Object.keys(pages).sort(), PAGES);
  for (const unit of PAGES) assert.equal((await s.reserve(pages[unit])).state, "allowed");

  const t = setup();
  t.open();
  await t.spend(PR, 20_000_000 - 2 * CAP + 1);
  const {request: req} = await t.ask();
  assert.deepEqual(t.dispatched(), {});
  assert.equal((await t.request(req)).state, "pr-limit");
});

test("temporary holds: wait while settlement could free the credit, then dispatch; never the exception", async () => {
  const s = setup();
  s.open();
  await s.spend(PR, 4_000_000);
  const hold = await s.spend(PR, 8_000_000, {settled: false});
  const {request: req} = await s.ask();
  assert.deepEqual(s.dispatched(), {}, "$8 free now: wait");
  const row = await s.request(req);
  assert.deepEqual([row.state, row.reason], ["active", "outstanding holds may free enough credit"]);
  const snap = await s.snapshot();
  assert.equal(snap.walkthrough_pr_limit, false);
  assert.deepEqual(verdict(gate(snap)), [
    5,
    "hold",
    ["walkthrough", "walkthrough-approval"],
    "normal"
  ]);

  // The hold settles for $1: both pages fit.
  await s.call("POST", "/v1/settle", {
    body: {reservation_id: hold, used_usd_micros: 1_000_000, calls: [], outcome: "failed"},
    as: s.oidc(GRADE)
  });
  assert.deepEqual(Object.keys(s.dispatched()).sort(), PAGES);
});

test("a pr-limit refusal at reservation time is rechecked with holds and retried, not final", async () => {
  const s = setup();
  s.open();
  await s.spend(PR, 20_000_000 - 2 * CAP);
  await s.ask();
  const pages = s.dispatched();
  const apple = await s.reserve(pages[APPLE]);
  assert.equal(apple.state, "allowed");
  // Another job on the PR takes $1 between the plan and the second reservation.
  await s.spend(PR, 1_000_000, {settled: false});
  assert.deepEqual(await s.reserve(pages[GOOGLE_PAGE]), {state: "refused", reason: "pr-limit"});
  await s.tick();
  assert.deepEqual(s.dispatched(), {}, "the holds could free enough: wait");
  // The first page settles at $2.10: $7.10 left covers the second page again.
  await s.finish(pages[APPLE], apple);
  const redo = s.dispatched()[GOOGLE_PAGE];
  assert.ok(redo, "dispatched again");
  assert.equal((await s.reserve(redo)).state, "allowed");
});

test("G30: a daily limit alone holds walkthrough, never the manual route", async () => {
  const s = setup();
  s.open();
  // $26 of today's $30 spent on other PRs.
  await s.spend(900, 13_000_000);
  await s.spend(901, 13_000_000);
  const {request: req} = await s.ask();
  const pages = s.dispatched();
  assert.deepEqual(await s.reserve(pages[APPLE]), {state: "refused", reason: "day-limit"});
  await s.tick();
  const row = await s.request(req);
  assert.deepEqual([row.state, row.reason], ["stopped", "day-limit"]);
  const snap = await s.snapshot();
  assert.deepEqual(
    [snap.walkthrough_pr_limit, snap.escalation_request, snap.evidence],
    [false, null, []]
  );
  const d = gate(snap, {reviews: [approve(sha(PR), s.clock.t, CHECKLIST)]});
  assert.deepEqual(verdict(d), [5, "hold", ["walkthrough", "walkthrough-approval"], "normal"]);
});

// --- Page results

test("page results: only the walkthrough workflow, only expected pages, only Opus attempts, write-once", async () => {
  const s = setup();
  s.open();
  await s.ask();
  const pages = s.dispatched();
  const apple = await s.reserve(pages[APPLE]);
  const {built, posted} = await s.finish(pages[APPLE], apple);
  assert.deepEqual(posted.body, {state: "recorded", unit: APPLE, attempt: 1, repeated: false});
  assert.equal((await s.post(built.evidence)).body.repeated, true);
  assert.equal(
    (await s.post({...built.evidence, reason: "other"})).status,
    409,
    "conflicting repeat"
  );
  assert.equal((await s.post(built.evidence, s.oidc(GRADE))).status, 403);
  assert.equal((await s.post(built.evidence, s.oidc(WALK))).status, 400, "another run's result");
  assert.equal(
    (await s.post({...built.evidence, unit: "src/content/docs/elsewhere.mdx"})).status,
    400
  );
  assert.equal((await s.post({...built.evidence, extra: 1})).status, 400);

  // A pass from an attempt that reported another model is refused, and the page job marks it missing.
  const google = await s.reserve(pages[GOOGLE_PAGE]);
  const other = await s.finish(pages[GOOGLE_PAGE], google, {
    model: "claude-sonnet-4-5",
    outcome: "failed"
  });
  assert.equal(other.built.evidence.status, "missing");
  const forged = {
    ...other.built.evidence,
    status: "pass",
    reason: "matched",
    completed_at: iso(s.clock.t)
  };
  const res = await s.post(forged);
  assert.equal(res.status, 409);
  assert.equal(res.body.reason, "model");
});

test("a recording that could not be uploaded leaves the page not finished and escalates", async () => {
  const s = setup();
  s.open();
  const {request: req} = await s.ask();
  const pages = s.dispatched();
  await s.page(pages[APPLE]);
  const lost = await s.page(pages[GOOGLE_PAGE], {upload: false});
  assert.equal(lost.built.evidence.reason, "incomplete: the recording was not uploaded");
  const snap = await s.snapshot();
  assert.deepEqual([snap.evidence[0].status, snap.escalation_request], ["missing", req]);
});

// --- The real gate (C7): its reconciler on main reads this ledger, in enforce
// mode, with one published lv5 grade. No snapshot field is a fixture here.

const GATE = "docs-gate.yml";
const MISMATCH = GOOGLE_PRODUCT.map((shown, i) => (i === 1 ? "Another screen" : shown));

async function gated() {
  const s = setup();
  s.gatePolicy({mode: "enforce"});
  // An approved writer: the gate trusts an author by the live Write role (C7).
  s.pull(PR, "writer-wren", {labels: ["lv5"], files: PAGES.map(modified), reviews: [], threads: {}});
  s.gh.state.runs = {
    [sha(PR)]: {"validate-links.yml": "success", "check-for-duplicate-page-ids.yml": "success"}
  };
  const reserved = await s.call("POST", "/v1/reserve", {body: request(PR), as: s.oidc(GRADE)});
  const rid = reserved.body.reservation_id;
  await s.call("POST", "/v1/settle", {body: settlement(rid), as: s.oidc(GRADE)});
  const grade = {
    v: 1,
    repo: REPO,
    pr: PR,
    sha: sha(PR),
    base_sha: sha(0xba5e),
    reservation_id: rid,
    raw_level: 5,
    non_sdk_level: 5,
    sdk_code: false,
    risks: [],
    product_claim: false,
    related_prs: [],
    reasons: ["Steps in the product."],
    approvals: []
  };
  const published = await s.call("POST", "/v1/results", {body: grade, as: s.oidc(GRADE)});
  assert.equal(published.status, 200, JSON.stringify(published.body));

  const send = async (method, path, body) => {
    const res = await s.gh.fetch(`https://api.github.com${path}`, {
      method,
      headers: {authorization: "Bearer ghs_workflow"},
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
    return res;
  };
  const rest = async (...request) => (await send(...request)).json();
  const gh = {
    rest,
    logStart: async (path) => (await send("GET", path)).text(),
    graphql: async (query, variables) => (await rest("POST", "/graphql", {query, variables})).data
  };
  const ledger = gateLedger({url: "https://ledger.test", token: async () => s.oidc(GATE), fetch: s.ledgerFetch});
  let evaluation = 0;
  // Run the gate as docs-gate.yml would: [level, verdict, reasons, route].
  s.evaluate = async () => {
    s.clock.t += MIN;
    const policy = loadPolicy(s.gh.state.files[".github/docs-ai-policy.yml"]);
    const res = await reconcile({
      gh,
      ledger,
      repo: REPO,
      pr: PR,
      policy,
      now: () => s.clock.t,
      newId: () => `ev-${++evaluation}`
    });
    assert.equal(res.posted.status, 200, JSON.stringify(res.posted.body));
    return verdict(res.decision);
  };
  let review = 100;
  s.approve = (body = "") => {
    s.clock.t += MIN;
    s.gh.state.pulls[PR].reviews.push(
      {id: ++review, user: "giant-gina", state: "APPROVED", sha: sha(PR), at: iso(s.clock.t), body}
    );
  };
  // The docs-gate check shown now, and gate runs asked for since the last call.
  s.shown = () => s.gh.checkRuns.filter((c) => c.name === "docs-gate").at(-1);
  let asked = 0;
  s.gateAsked = () => {
    const all = s.gh.dispatches.filter((d) => d.workflow === GATE).length;
    const fresh = all - asked;
    asked = all;
    return fresh;
  };
  s.escalations = async () =>
    (await s.db.prepare("SELECT request, cause, cleared_at FROM escalations").all()).results;
  s.gateAsked();
  return s;
}
const LV5_PENDING = [5, "hold", ["walkthrough", "walkthrough-approval"], "normal"];

test("the gate reads the escalation the walkthrough writes: lv6 until a newer request matches in full", async () => {
  const s = await gated();
  const file = ".github/docs-ai-policy.yml"; // room for three requests on one PR
  s.gh.state.files[file] = s.gh.state.files[file].replace("pr_usd: 20", "pr_usd: 30");
  assert.deepEqual(await s.evaluate(), LV5_PENDING);
  const {request: r1} = await s.ask();
  const pages = s.dispatched();
  await s.page(pages[APPLE]);
  // The other page's runner is lost: nothing settles, nothing is posted.
  await s.finish(pages[GOOGLE_PAGE], await s.reserve(pages[GOOGLE_PAGE]), {lost: true});
  assert.deepEqual(await s.evaluate(), LV5_PENDING);
  s.gateAsked();
  s.clock.t += 60 * MIN; // past the page job's limit and grace
  await s.tick();
  assert.ok(s.gateAsked() >= 1, "ending the request asks for the gate");

  assert.deepEqual(await s.escalations(), [
    {request: r1, cause: `${GOOGLE_PAGE}: the runner was lost`, cleared_at: null}
  ]);
  assert.equal((await s.snapshot()).escalation_request, r1);
  assert.deepEqual(await s.evaluate(), [6, "hold", ["checklist"], "normal"]);
  s.approve(CHECKLIST);
  assert.deepEqual(await s.evaluate(), [6, "pass", [], "normal"]);
  assert.equal(s.shown().conclusion, "success");
  await s.tick();
  assert.equal((await s.escalations()).length, 1, "once per request");

  // A newer request that finds a mismatch finished, but did not match.
  await s.ask();
  const wrong = s.dispatched();
  await s.page(wrong[APPLE]);
  await s.page(wrong[GOOGLE_PAGE], {driver: {product: MISMATCH}});
  assert.equal((await s.snapshot()).escalation_request, r1, "a mismatch clears nothing");
  assert.deepEqual(await s.evaluate(), [6, "hold", ["mismatch"], "normal"]);

  // Asking again marks the check pending, and clears nothing by itself.
  await s.ask();
  assert.equal(s.shown().status, "in_progress");
  assert.equal((await s.snapshot()).escalation_request, r1);
  const again = s.dispatched();
  await s.page(again[APPLE]);
  assert.equal((await s.snapshot()).escalation_request, r1, "a partial match clears nothing");
  await s.page(again[GOOGLE_PAGE]);
  assert.notEqual((await s.escalations())[0].cleared_at, null);
  assert.deepEqual(await s.evaluate(), [5, "hold", ["walkthrough-approval"], "normal"]);
  s.approve();
  assert.deepEqual(await s.evaluate(), [5, "pass", [], "normal"]);
});

test("the PR-budget exception reaches the gate as its own flag, never as an escalation", async () => {
  const s = await gated();
  await s.spend(PR, 12_000_000);
  s.gateAsked();
  await s.ask();
  assert.deepEqual(s.dispatched(), {});
  assert.ok(s.gateAsked() >= 1);
  assert.deepEqual(await s.escalations(), []);
  assert.deepEqual(await s.evaluate(), [5, "hold", ["checklist"], "manual-walkthrough"]);
  s.approve(CHECKLIST);
  assert.deepEqual(await s.evaluate(), [5, "pass", [], "manual-walkthrough"]);
  // The flag belongs to the newest request: a new one ends the exception at once.
  await s.db
    .prepare(
      `INSERT INTO command_intents (repo, pr, request, command, kind, sha, actor, outcome, created_at)
       VALUES (?1, ?2, 'comment:799', 'walkthrough', 'walkthrough', ?3, ?4, 'intent', ?5)`
    )
    .bind(REPO, PR, sha(PR), ID["giant-gina"], iso(s.clock.t))
    .run();
  assert.equal((await s.snapshot()).walkthrough_pr_limit, false);
});

test("timed-out, capped, partial, unrecorded and missing pages never count as a pass at the gate", async () => {
  const cases = {
    "timed out twice": {outcome: "timed-out"},
    "hit the page cap": {outcome: "limit"},
    "stopped halfway": {driver: {stopAfter: 2}},
    "skipped the UI": {driver: {via: "api"}},
    "no recording": {upload: false},
    "runner lost": {lost: true}
  };
  for (const [name, o] of Object.entries(cases)) {
    const s = await gated();
    const {request: req} = await s.ask();
    const pages = s.dispatched();
    await s.page(pages[APPLE]);
    await s.page(pages[GOOGLE_PAGE], o);
    s.approve();
    assert.equal((await s.evaluate())[1], "hold", `${name}: while the page is unfinished`);
    const retry = s.dispatched()[GOOGLE_PAGE];
    assert.equal(retry !== undefined, o.outcome === "timed-out", `${name}: only a timeout is retried`);
    if (retry) await s.page(retry, o);
    s.clock.t += 60 * MIN; // past the page job's limit and grace
    await s.tick();
    const snap = await s.snapshot();
    assert.notEqual(snap.evidence[0].status, "pass", name);
    assert.equal(snap.escalation_request, req, name);
    s.approve();
    assert.deepEqual(await s.evaluate(), [6, "hold", ["checklist"], "normal"], name);
  }
});

test("a new request ends an older pass at once, before any page reports", async () => {
  const s = await gated();
  await s.ask();
  // The page with the lower run ID finishes last: the aggregate still wins.
  const pages = s.dispatched();
  await s.page(pages[APPLE], {run: "6002"});
  await s.page(pages[GOOGLE_PAGE], {run: "6001"});
  s.approve();
  assert.deepEqual(await s.evaluate(), [5, "pass", [], "normal"]);
  await s.ask();
  assert.deepEqual((await s.snapshot()).evidence, []);
  assert.equal(s.shown().status, "in_progress");
  assert.deepEqual(await s.evaluate(), LV5_PENDING);
});

test("a known mismatch blocks on its head through a new request, its budget limit and its partial results", async () => {
  const s = await gated();
  await s.ask();
  const pages = s.dispatched();
  await s.page(pages[APPLE]);
  await s.page(pages[GOOGLE_PAGE], {driver: {product: MISMATCH}});
  const blocked = [5, "hold", ["walkthrough", "walkthrough-approval", "mismatch"], "normal"];
  assert.deepEqual(await s.evaluate(), blocked);

  await s.ask();
  assert.deepEqual(await s.evaluate(), blocked);
  const again = s.dispatched();
  await s.page(again[APPLE]);
  assert.deepEqual(await s.evaluate(), blocked, "one page matched is not a full match");
  await s.page(again[GOOGLE_PAGE]);
  assert.deepEqual(await s.evaluate(), [5, "hold", ["walkthrough-approval"], "normal"]);

  // Out of PR budget: the exception's checklist does not hide the mismatch.
  const t = await gated();
  await t.ask();
  const first = t.dispatched();
  await t.page(first[APPLE]);
  await t.page(first[GOOGLE_PAGE], {driver: {product: MISMATCH}});
  await t.spend(PR, 8_000_000);
  await t.ask();
  t.approve(CHECKLIST);
  assert.equal((await t.snapshot()).walkthrough_pr_limit, true);
  assert.deepEqual(await t.evaluate(), [5, "hold", ["mismatch"], "manual-walkthrough"]);
});

test("a page result that was aggregated before the others and stored last changes nothing", async () => {
  const s = await gated();
  await s.ask();
  const pages = s.dispatched();
  await s.page(pages[APPLE]);
  // The last page is posted, then again as if the repeat had read the page
  // results before the last one was stored: it aggregates "1 of 2 pages".
  const post = s.post;
  s.post = async () => null;
  const last = (await s.page(pages[GOOGLE_PAGE])).built.evidence;
  s.post = post;
  const early = (
    await s.db.prepare("SELECT * FROM walkthrough_units WHERE status IS NOT NULL").all()
  ).results.map((r) => ({...r, run_id: last.run_id}));
  assert.equal((await s.post(last)).status, 200);
  const prepare = s.db.prepare.bind(s.db);
  s.db.prepare = (sql) => {
    const st = prepare(sql);
    if (!sql.startsWith("SELECT u.* FROM walkthrough_units")) return st;
    return {bind: () => ({all: async () => ({results: early})})};
  };
  assert.equal((await s.post(last)).body.repeated, true);
  s.db.prepare = prepare;
  assert.equal((await s.snapshot()).evidence[0].status, "pass");
});

// --- Row D4: the ledger looks for the recording itself

test("D4: a page job that only says it uploaded a recording is recorded as not finished, and escalates", async () => {
  const s = setup();
  s.open(PR, {files: [modified(GOOGLE_PAGE)]});
  const {request: req} = await s.ask();
  const {built, posted} = await s.page(s.dispatched()[GOOGLE_PAGE], {upload: "claimed"});
  assert.equal(built.evidence.status, "pass", "the job claims a pass");
  assert.deepEqual(
    [posted.status, posted.body.state, posted.body.reason],
    [200, "recorded", "the recording is not in the private store"]
  );
  const snap = await s.snapshot();
  assert.deepEqual([snap.evidence[0].status, snap.evidence[0].completed_at], ["missing", null]);
  assert.equal(snap.escalation_request, req);
  assert.equal(gate(snap).level, 6);
});

test("D4: a mismatch without its recording is not finished either, and a partly stored one is not a recording", async () => {
  for (const o of [
    {upload: "claimed", driver: {product: ["Something else", ...GOOGLE_PRODUCT.slice(1)]}},
    {stored: (store, prefix) => store.objects.delete(`${prefix}1.webm`)}
  ]) {
    const s = setup();
    s.open(PR, {files: [modified(GOOGLE_PAGE)]});
    await s.ask();
    const {built, posted} = await s.page(s.dispatched()[GOOGLE_PAGE], o);
    assert.notEqual(built.evidence.status, "missing");
    assert.match(posted.body.reason, /recording/);
    assert.equal((await s.snapshot()).evidence[0].status, "missing");
  }
});

test("D4: approval counts from the store's upload time, not the time the page job gives", async () => {
  const s = setup();
  s.open(PR, {files: [modified(GOOGLE_PAGE)]});
  await s.ask();
  const stored_at = [];
  const {built, posted} = await s.page(s.dispatched()[GOOGLE_PAGE], {
    stored: (store) => {
      // The store finished the upload two minutes after the job's clock says.
      for (const o of store.objects.values()) o.uploaded = new Date(o.uploaded.getTime() + 2 * MIN);
      stored_at.push(iso(s.clock.t + 2 * MIN));
    }
  });
  assert.equal(posted.body.reason, undefined);
  const snap = await s.snapshot();
  assert.equal(snap.evidence[0].completed_at, stored_at[0]);
  const claimed = Date.parse(built.evidence.completed_at);
  const between = gate(snap, {reviews: [approve(sha(PR), claimed + MIN)]});
  assert.deepEqual(verdict(between), [5, "hold", ["walkthrough-approval"], "normal"]);
  assert.equal(gate(snap, {reviews: [approve(sha(PR), claimed + 3 * MIN)]}).verdict, "pass");
});

test("D4: with no store bound, or one that does not answer, nothing is recorded and nothing passes", async () => {
  for (const broken of [undefined, {get: async () => Promise.reject(new Error("R2 down"))}]) {
    const s = setup();
    s.env.RECORDINGS = broken;
    s.open(PR, {files: [modified(GOOGLE_PAGE)]});
    const {request: req} = await s.ask();
    const {built, posted} = await s.page(s.dispatched()[GOOGLE_PAGE]);
    assert.deepEqual([posted.status, posted.body.state], [503, "refused"]);
    assert.deepEqual((await s.snapshot()).evidence, []);
    // The store answers again in time: the same post is then confirmed.
    s.env.RECORDINGS = s.store.bucket;
    if (broken) {
      assert.equal((await s.post(built.evidence)).status, 200);
      assert.equal((await s.snapshot()).evidence[0].status, "pass");
    } else {
      // It never does: the attempt did not finish.
      s.clock.t += 11 * MIN;
      await s.tick();
      assert.equal((await s.snapshot()).escalation_request, req);
    }
  }
});
