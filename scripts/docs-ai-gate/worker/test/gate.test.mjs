// The gate's ledger side (row C7) through the whole Worker: evidence
// publication, review snapshots, decisions, label heads, the gate's facts,
// reconcile requests and App webhook deliveries. Local D1, fake GitHub, fake
// clock, no model.
import {test} from "node:test";
import assert from "node:assert/strict";
import {loadPolicy} from "../../policy.mjs";
import {MIN, sha} from "./harness.mjs";
import {GIANT_TOKEN, ID, POLICY_TEXT, REPO, opusCall, request, service, settlement} from "./service.mjs";

const GATE = "docs-gate.yml";
const REVIEW = "docs-review.yml";
const GRADE = "docs-grade.yml";
const RUN = "9876543210"; // the OIDC fixture's run_id

function setup(o) {
  const s = service(o);
  s.gate = (event = "workflow_dispatch") => s.oidc(GATE, event);
  s.reserve = async (pr, kind, o = {}, workflow = REVIEW) => {
    const res = await s.call("POST", "/v1/reserve", {
      body: request(pr, {kind, round: kind === "grade" ? null : 1, sha: s.gh.state.pulls[pr].head_sha, ...o}),
      as: s.oidc(workflow)
    });
    assert.equal(res.body.state, "allowed", JSON.stringify(res.body));
    return res.body.reservation_id;
  };
  s.settle = (rid, o, workflow = REVIEW) =>
    s.call("POST", "/v1/settle", {body: settlement(rid, o), as: s.oidc(workflow)});
  s.publish = (body, as = s.oidc(REVIEW)) => s.call("POST", "/v1/results", {body, as});
  s.snapshot = (pr) =>
    s.call("GET", `/v1/snapshot?repo=${REPO}&pr=${pr}&sha=${s.gh.state.pulls[pr].head_sha}`, {as: s.gate()});
  s.decide = (body, as = s.gate()) => s.call("POST", "/v1/decisions", {body, as});
  s.putReview = (body, as = s.gate()) => s.call("PUT", "/v1/reviews", {body, as});
  s.gateRuns = () => s.gh.checkRuns.filter((c) => c.name === "docs-gate");
  s.gateDispatches = () => s.gh.dispatches.filter((d) => d.workflow === GATE);
  return s;
}

const iso = (t) => new Date(t).toISOString();

function reviewEvidence(pr, head, rids, o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: head,
    check: "docs-review",
    request: "auto",
    unit: "pr",
    run_id: RUN,
    reservation_ids: rids,
    status: "pass",
    reason: "",
    completed_at: "2026-12-18T12:05:00.000Z",
    review: {provider: "claude", round: 1, coverage: ["language", "logic"], thread_ids: []},
    ...o
  };
}

function plainEvidence(check, pr, head, o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: head,
    check,
    request: "auto",
    unit: "pr",
    run_id: RUN,
    reservation_ids: [],
    status: "pass",
    reason: "",
    completed_at: "2026-12-18T12:05:00.000Z",
    ...o
  };
}

function decision(s, pr, o = {}) {
  const policy = loadPolicy(s.gh.state.files[".github/docs-ai-policy.yml"]);
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: s.gh.state.pulls[pr].head_sha,
    evaluation_id: `eval-${s.clock.t}-${Math.random().toString(16).slice(2, 8)}`,
    evaluated_at: iso(s.clock.t),
    policy_revision: policy.revision,
    mode: policy.gate.mode,
    level: 3,
    trial_level: null,
    verdict: "hold",
    reasons: ["giant"],
    route: "normal",
    review_ids: [],
    evidence_ids: [],
    ...o
  };
}

// --- Evidence

test("review evidence is published only with settled Opus review runs for its head and round", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const rid = await s.reserve(1, "review");
  // Not yet settled: refused, nothing stored.
  let res = await s.publish(reviewEvidence(1, sha(1), [rid]));
  assert.equal(res.status, 409);
  assert.equal(res.body.reason, "unverified");
  assert.match(res.body.errors.join(), /not settled as succeeded/);
  await s.settle(rid);
  res = await s.publish(reviewEvidence(1, sha(1), [rid]));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, "published");
  const check = s.gh.checkRuns.at(-1);
  assert.deepEqual([check.name, check.head_sha, check.conclusion], ["docs-review", sha(1), "success"]);
  // The same result again is a repeat, not a second check run.
  const again = await s.publish(reviewEvidence(1, sha(1), [rid]));
  assert.equal(again.body.repeated, true);
  assert.equal(s.gh.checkRuns.filter((c) => c.name === "docs-review").length, 1);
  // The publication reconciles the gate.
  assert.deepEqual(s.gateDispatches().at(-1), {workflow: GATE, ref: "main", inputs: {pr: "1"}});
  const snap = await s.snapshot(1);
  assert.deepEqual(snap.body.evidence, [reviewEvidence(1, sha(1), [rid])]);
});

test("review evidence claiming coverage no run supplied, or from another model, is refused", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const rid = await s.reserve(1, "review");
  await s.settle(rid);
  const challenge = reviewEvidence(1, sha(1), [rid], {
    review: {provider: "claude", round: 1, coverage: ["language", "logic", "challenge"], thread_ids: []}
  });
  assert.match((await s.publish(challenge)).body.errors.join(), /no challenge run/);
  s.pull(2, "sdk-sam");
  const other = await s.reserve(2, "review");
  await s.settle(other, {calls: [opusCall({model_id: "claude-sonnet-4-5"})]});
  const res = await s.publish(reviewEvidence(2, sha(2), [other]));
  assert.equal(res.status, 409);
  assert.match(res.body.errors.join(), /not settled as succeeded|claude-sonnet/);
  // A timed-out or hit-limit attempt never backs a pass; reported as missing, it is stored and holds.
  for (const [pr, outcome] of [[3, "timed-out"], [4, "limit"]]) {
    s.pull(pr, "sdk-sam");
    const r = await s.reserve(pr, "review");
    await s.settle(r, {outcome, used_usd_micros: null, calls: null});
    assert.equal((await s.publish(reviewEvidence(pr, sha(pr), [r]))).status, 409, outcome);
    const missing = reviewEvidence(pr, sha(pr), [r], {status: "missing", reason: outcome, completed_at: null});
    assert.equal((await s.publish(missing)).status, 200, outcome);
    assert.equal((await s.snapshot(pr)).body.evidence[0].status, "missing");
  }
  // CodeRabbit is never an evidence producer.
  const rabbit = reviewEvidence(1, sha(1), [rid], {
    review: {provider: "coderabbit", round: 1, coverage: ["language"], thread_ids: []}
  });
  assert.equal((await s.publish(rabbit)).status, 400);
  assert.equal((await s.snapshot(1)).body.evidence.length, 0);
});

test("consistency and SDK evidence need their own settled kinds; rendered evidence is model-free", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const consistency = await s.reserve(1, "consistency");
  await s.settle(consistency);
  const review = await s.reserve(1, "review", {round: 1});
  await s.settle(review);
  const c = plainEvidence("docs-consistency", 1, sha(1), {reservation_ids: [consistency]});
  assert.equal((await s.publish(c)).status, 200);
  const wrong = plainEvidence("docs-consistency", 1, sha(1), {reservation_ids: [review], run_id: "9876543211"});
  assert.equal((await s.publish(wrong, s.oidc(REVIEW, "workflow_dispatch", {run_id: "9876543211"}))).status, 409);

  const SDK = "docs-sdk-snippets.yml";
  const method = await s.reserve(1, "sdk-method-check", {round: 1}, SDK);
  await s.settle(method, undefined, SDK);
  const sdk = plainEvidence("docs-sdk-snippets", 1, sha(1), {reservation_ids: [method]});
  assert.equal((await s.publish(sdk, s.oidc(SDK))).status, 200);
  // A paid pass with no attempt is refused.
  const bare = plainEvidence("docs-sdk-snippets", 1, sha(1), {run_id: "9876543212"});
  assert.equal((await s.publish(bare, s.oidc(SDK, "workflow_dispatch", {run_id: "9876543212"}))).status, 409);

  const POST = "docs-rendered-post.yml";
  const rendered = plainEvidence("docs-rendered", 1, sha(1), {run_id: "555"});
  assert.equal((await s.publish(rendered, s.oidc(POST, "workflow_run"))).status, 200);
  const paid = plainEvidence("docs-rendered", 1, sha(1), {run_id: "556", reservation_ids: [review]});
  assert.equal((await s.publish(paid, s.oidc(POST, "workflow_run"))).status, 400);
  const checks = (await s.snapshot(1)).body.evidence.map((e) => e.check);
  assert.deepEqual(checks, ["docs-consistency", "docs-rendered", "docs-sdk-snippets"]);
});

test("evidence is accepted only from its producer, for its own run and the current head", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const pending = reviewEvidence(1, sha(1), [], {status: "pending", completed_at: null});
  assert.equal((await s.publish(pending, s.oidc(GRADE))).status, 403);
  assert.equal((await s.publish(pending, s.oidc("docs-sdk-snippets.yml"))).status, 403);
  assert.equal((await s.publish(pending, GIANT_TOKEN)).status, 403);
  assert.equal((await s.publish({...pending, run_id: "123"})).status, 400);
  assert.equal((await s.publish({...pending, extra: 1})).status, 400);
  s.gh.state.pulls[1].head_sha = sha(0x11);
  const stale = await s.publish(pending);
  assert.deepEqual([stale.status, stale.body.reason], [409, "stale-commit"]);
});

test("a newer request supersedes evidence; a late completion of an older run is ignored", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const POST = "docs-rendered-post.yml";
  const as = s.oidc(POST, "workflow_run");
  const old = plainEvidence("docs-rendered", 1, sha(1), {run_id: "100", status: "pending", completed_at: null});
  assert.equal((await s.publish(old, as)).status, 200);
  const newer = plainEvidence("docs-rendered", 1, sha(1), {run_id: "200", status: "fail", reason: "broken page"});
  assert.equal((await s.publish(newer, as)).status, 200);
  // The older run finishes last with a pass: ignored.
  const late = plainEvidence("docs-rendered", 1, sha(1), {run_id: "100"});
  const res = await s.publish(late, as);
  assert.deepEqual([res.status, res.body.reason], [409, "superseded"]);
  assert.equal((await s.snapshot(1)).body.evidence[0].status, "fail");
  // A terminal result is final for its attempt; a rerun may replace it.
  const flip = plainEvidence("docs-rendered", 1, sha(1), {run_id: "200"});
  assert.equal((await s.publish(flip, as)).body.reason, "conflict");
  const rerun = await s.publish(flip, s.oidc(POST, "workflow_run", {run_attempt: "2"}));
  assert.equal(rerun.status, 200);
  assert.equal((await s.snapshot(1)).body.evidence[0].status, "pass");
  // A push makes every result missing for the new head.
  s.gh.state.pulls[1].head_sha = sha(0x11);
  assert.deepEqual((await s.snapshot(1)).body.evidence, []);
});

// --- Snapshot: human raises and escalations

test("a person's level label is a human raise; bot labels are projections; only a giant removes a raise", async () => {
  const s = setup();
  s.pull(1, "writer-wren");
  s.gh.state.users["github-actions[bot]"] = {id: 41898282, type: "Bot", permission: "write", role_name: "write"};
  const event = (id, actor, label, ev = "labeled") => (s.gh.state.issue_events[id] = {pr: 1, actor, label, event: ev});
  event(1, "github-actions[bot]", "lv2");
  assert.equal((await s.snapshot(1)).body.human_floor, null);
  event(2, "giant-gina", "lv6");
  event(3, "github-actions[bot]", "lv6", "unlabeled");
  assert.equal((await s.snapshot(1)).body.human_floor, 6, "the grader's relabel does not clear a raise");
  event(4, "writer-wren", "lv6", "unlabeled");
  assert.equal((await s.snapshot(1)).body.human_floor, 6, "the author cannot remove a raise");
  event(5, "writer-wren", "lv4");
  event(6, "giant-gina", "lv6", "unlabeled");
  assert.equal((await s.snapshot(1)).body.human_floor, 4);
  // An unreadable label history is an error, never a lower level.
  const broken = setup({override: (call) => (call.path.endsWith("/issues/1/events") ? {status: 502, body: {}} : undefined)});
  broken.pull(1, "writer-wren");
  assert.equal((await broken.snapshot(1)).status, 503);
});

test("an automatic escalation shows until cleared", async () => {
  const {recordEscalation, clearEscalations} = await import("../results.mjs");
  const s = setup();
  s.pull(1, "sdk-sam");
  await recordEscalation(s.db, {repo: REPO, pr: 1, request: "comment:77", cause: "timed out"}, {now: () => s.clock.t});
  assert.equal((await s.snapshot(1)).body.escalation_request, "comment:77");
  await clearEscalations(s.db, {repo: REPO, pr: 1, before: "comment:77"});
  assert.equal((await s.snapshot(1)).body.escalation_request, "comment:77", "only an older request's");
  await clearEscalations(s.db, {repo: REPO, pr: 1, before: "comment:78"});
  assert.equal((await s.snapshot(1)).body.escalation_request, null);
});

// --- Review snapshots

const CHECKLIST = "Plan: trial\nEnvironment: test\nAccounts: none\n- [x] Created the application\n- [x] Confirmed the result";

function approval(s, pr, review, o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: review.sha,
    review_id: String(review.id),
    reviewer_id: ID[review.user],
    approved_at: review.at,
    level: 3,
    active: review.state === "APPROVED",
    manual: null,
    ...o
  };
}

test("approval snapshots keep the level and SHA at receipt; edits and dismissals follow GitHub", async () => {
  const s = setup();
  s.pull(1, "writer-wren");
  const r = {id: 71, user: "giant-gina", state: "APPROVED", sha: sha(1), at: "2026-12-18T12:01:00Z", body: "LGTM"};
  s.gh.state.pulls[1].reviews = [r];
  let res = await s.putReview(approval(s, 1, r));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.level, res.body.sha, res.body.active], [3, sha(1), true]);
  // Seen again after a push, with no level known for the old head: the level stays.
  s.gh.state.pulls[1].head_sha = sha(0x11);
  res = await s.putReview(approval(s, 1, r, {level: null}));
  assert.deepEqual([res.body.level, res.body.sha], [3, sha(1)]);
  // A body that disagrees with GitHub is refused.
  for (const bad of [{sha: sha(0x11)}, {reviewer_id: ID["sdk-sam"]}, {active: false}, {approved_at: "2026-12-18T12:02:00Z"}]) {
    assert.equal((await s.putReview(approval(s, 1, r, bad))).status, 409, JSON.stringify(bad));
  }
  assert.equal((await s.putReview(approval(s, 1, {...r, id: 72}))).status, 409);
  // Dismissed on GitHub: inactive.
  r.state = "DISMISSED";
  res = await s.putReview(approval(s, 1, r, {active: false}));
  assert.deepEqual([res.body.active, res.body.level], [false, 3]);
  const snap = await s.snapshot(1);
  assert.equal(snap.body.approvals[0].active, false);
  // Only the gate's reconciler writes snapshots.
  assert.equal((await s.putReview(approval(s, 1, r), s.oidc(REVIEW))).status, 403);
  assert.equal((await s.putReview(approval(s, 1, r), GIANT_TOKEN)).status, 403);
});

test("G28 storage: a manual product claim enters the claims feed and a dismissal withdraws it", async () => {
  const s = setup();
  s.pull(1, "writer-wren");
  const body = `${CHECKLIST}\nProduct claim: yes\nSDK code: yes`;
  const r = {id: 81, user: "sdk-sam", state: "APPROVED", sha: sha(1), at: "2026-12-18T12:01:00Z", body};
  s.gh.state.pulls[1].reviews = [r];
  const manual = {product_claim: true, sdk_code: true};
  // A giant outside the SDK team cannot carry SDK code: yes.
  const giant = {...r, id: 82, user: "giant-gina"};
  s.gh.state.pulls[1].reviews.push(giant);
  assert.equal((await s.putReview(approval(s, 1, giant, {level: 6, manual}))).status, 409);
  // A classification the body does not carry is refused.
  assert.equal((await s.putReview(approval(s, 1, r, {level: 6, manual: {product_claim: false, sdk_code: true}}))).status, 409);
  const res = await s.putReview(approval(s, 1, r, {level: 6, manual}));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.manual, manual);
  const claims = await s.call("GET", `/v1/claims?repo=${REPO}`, {as: GIANT_TOKEN});
  assert.deepEqual(claims.body, [{v: 1, repo: REPO, pr: 1, sha: sha(1), source: "manual", source_id: "81"}]);
  // Dismissed: the reconciler sends it inactive with no classification.
  r.state = "DISMISSED";
  assert.equal((await s.putReview(approval(s, 1, r, {level: 6, active: false}))).status, 200);
  assert.deepEqual((await s.call("GET", `/v1/claims?repo=${REPO}`, {as: GIANT_TOKEN})).body, []);
  // An inactive or old-head review cannot carry one.
  assert.equal((await s.putReview(approval(s, 1, r, {active: false, manual}))).status, 409);
});

// --- Decisions

test("only the active decision is published; report mode is neutral; trials stay in the ledger", async () => {
  const s = setup();
  s.pull(1, "writer-wren");
  const d = decision(s, 1);
  const res = await s.decide(d);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, "published");
  const check = s.gateRuns().at(-1);
  assert.deepEqual([check.head_sha, check.conclusion, check.external_id], [sha(1), "neutral", d.evaluation_id]);
  assert.deepEqual(JSON.parse(check.output.text), d);
  assert.match(check.output.summary, /Report only/);
  assert.match(check.output.summary, /`giant`: needs an approval from a non-author giant/);
  // A trial comparison is stored, never published.
  s.clock.t += MIN;
  const trial = await s.decide(decision(s, 1, {level: 2, trial_level: 2, verdict: "pass", reasons: []}));
  assert.deepEqual([trial.body.state, trial.body.reason, trial.body.stored], ["stored", "trial", true]);
  assert.equal(s.gateRuns().length, 1);
  // The same outcome again is neither stored nor republished.
  s.clock.t += MIN;
  const same = await s.decide(decision(s, 1));
  assert.deepEqual([same.body.state, same.body.reason, same.body.stored], ["stored", "unchanged", false]);
  assert.equal(s.gateRuns().length, 1);
  // The report lists each distinct evaluation.
  const report = await s.call("GET", `/v1/report?from=${iso(s.clock.t - 60 * MIN)}&to=${iso(s.clock.t + MIN)}`, {as: GIANT_TOKEN});
  assert.deepEqual(report.body.decisions.map((x) => x.trial_level), [null, 2]);
});

test("enforce mode maps a hold to failure and a pass to success; stale modes and policies are never shown", async () => {
  const s = setup();
  s.gatePolicy({mode: "enforce"});
  s.pull(1, "writer-wren");
  await s.decide(decision(s, 1));
  assert.equal(s.gateRuns().at(-1).conclusion, "failure");
  // G33: a report-mode decision made under the old mode arrives late.
  s.clock.t += MIN;
  const report = await s.decide(decision(s, 1, {mode: "report", verdict: "pass", reasons: []}));
  assert.deepEqual([report.body.state, report.body.reason], ["stored", "stale-mode"]);
  const oldPolicy = await s.decide(decision(s, 1, {verdict: "pass", reasons: [], policy_revision: loadPolicy(POLICY_TEXT).revision}));
  assert.equal(oldPolicy.body.reason, "stale-policy");
  assert.equal(s.gateRuns().length, 1);
  assert.equal(s.gateRuns().at(-1).conclusion, "failure");
  // A newer active pass replaces it; an older evaluation arriving last does not.
  const older = decision(s, 1, {evaluated_at: iso(s.clock.t - 30 * 1000)});
  s.clock.t += MIN;
  assert.equal((await s.decide(decision(s, 1, {verdict: "pass", reasons: []}))).body.state, "published");
  assert.equal(s.gateRuns().at(-1).conclusion, "success");
  const late = await s.decide(older);
  assert.deepEqual([late.body.state, late.body.reason], ["stored", "late"]);
  assert.equal(s.gateRuns().at(-1).conclusion, "success");
  // Ignore decisions for an older SHA even if they arrive last.
  const stale = decision(s, 1);
  s.gh.state.pulls[1].head_sha = sha(0x11);
  assert.deepEqual((await s.decide(stale)).body.reason, "stale-commit");
});

test("decisions are validated against the contract and accepted only from the gate", async () => {
  const s = setup();
  s.pull(1, "writer-wren");
  const bad = [
    {verdict: "pass"},
    {reasons: ["giant", "inputs"]},
    {reasons: []},
    {verdict: "skip", reasons: ["giant"]},
    {route: "manual"},
    {mode: "enforce", trial_level: 1},
    {evaluated_at: "2026-12-18T12:00:00Z"},
    {extra: true}
  ];
  for (const o of bad) assert.equal((await s.decide(decision(s, 1, o))).status, 400, JSON.stringify(o));
  assert.equal((await s.decide(decision(s, 1), s.oidc(REVIEW))).status, 403);
  assert.equal((await s.decide(decision(s, 1), GIANT_TOKEN)).status, 403);
  for (const event of ["pull_request_target", "schedule", "workflow_run"]) {
    const res = await s.decide(decision(s, 1, {evaluation_id: `e-${event}`}), s.gate(event));
    assert.equal(res.status, 200, event);
  }
  // One evaluation ID cannot carry two decisions.
  const d = decision(s, 1, {evaluation_id: "fixed", verdict: "pass", reasons: []});
  s.clock.t += MIN;
  assert.equal((await s.decide({...d, evaluated_at: iso(s.clock.t)})).status, 200);
  assert.equal((await s.decide({...d, evaluated_at: iso(s.clock.t), verdict: "hold", reasons: ["ci"]})).status, 409);
});

// --- Deliveries

test("a review delivery marks the head pending in enforce mode and dispatches the gate once per delivery", async () => {
  const s = setup();
  s.gatePolicy({mode: "enforce"});
  s.pull(1, "writer-wren");
  await s.decide(decision(s, 1, {verdict: "pass", reasons: []}));
  assert.equal(s.gateRuns().at(-1).conclusion, "success");
  s.clock.t += MIN;
  const payload = {action: "dismissed", pull_request: {number: 1, head: {sha: sha(1)}}};
  const res = await s.deliver("pull_request_review", payload, {delivery: "abc-1"});
  assert.deepEqual(res.body, {state: "handled", reconcile: [1]});
  assert.equal(s.gateRuns().at(-1).status, "in_progress", "no green check outlives its inputs");
  assert.equal(s.gateDispatches().length, 1);
  // Replayed: nothing more.
  assert.equal((await s.deliver("pull_request_review", payload, {delivery: "abc-1"})).body.state, "repeated");
  assert.equal(s.gateDispatches().length, 1);
  // A decision evaluated before the invalidation cannot clear it.
  const before = await s.decide(decision(s, 1, {evaluated_at: iso(s.clock.t - 1000), verdict: "pass", reasons: []}));
  assert.equal(before.body.reason, "began-before-invalidation");
  assert.equal(s.gateRuns().at(-1).status, "in_progress");
  // The re-evaluation is published even with the same outcome as before.
  s.clock.t += 1000;
  assert.equal((await s.decide(decision(s, 1, {verdict: "pass", reasons: []}))).body.state, "published");
  assert.equal(s.gateRuns().at(-1).conclusion, "success");
  // Thread resolution reconciles too; an unsigned or wrongly signed delivery changes nothing.
  const thread = {action: "resolved", pull_request: {number: 1, head: {sha: sha(1)}}};
  assert.equal((await s.deliver("pull_request_review_thread", thread)).body.state, "handled");
  assert.equal((await s.deliver("pull_request_review", payload, {secret: "wrong"})).status, 401);
  assert.equal((await s.deliver("issues", {action: "opened"})).body.state, "ignored");
});

test("a label delivery records the head the label was added on, for label-heads", async () => {
  const s = setup();
  s.pull(1, "writer-wren");
  s.gh.state.issue_events[501] = {pr: 1, actor: "giant-gina", label: "product-code-checked"};
  const labeled = (head) => ({
    action: "labeled",
    label: {name: "product-code-checked"},
    sender: {id: ID["giant-gina"] * 1, login: "giant-gina"},
    pull_request: {number: 1, head: {sha: head}}
  });
  await s.deliver("pull_request", labeled(sha(1)));
  // Removed and added again after a push: the second addition gets the new head.
  s.gh.state.issue_events[502] = {pr: 1, actor: "giant-gina", label: "product-code-checked", event: "unlabeled"};
  s.gh.state.issue_events[503] = {pr: 1, actor: "giant-gina", label: "product-code-checked"};
  s.gh.state.pulls[1].head_sha = sha(0x11);
  await s.deliver("pull_request", labeled(sha(0x11)));
  // A delivery with no matching event records nothing.
  await s.deliver("pull_request", labeled(sha(0x12)));
  const res = await s.call("GET", `/v1/label-heads?repo=${REPO}&pr=1`, {as: s.oidc("docs-code-checked-refresh.yml", "pull_request_target")});
  assert.deepEqual(res.body, {v: 1, repo: REPO, pr: 1, heads: {501: sha(1), 503: sha(0x11)}});
  assert.equal(s.gateDispatches().length, 3);
  assert.equal((await s.call("GET", `/v1/label-heads?repo=${REPO}&pr=1`, {as: s.oidc(REVIEW)})).status, 403);
});

test("a published grade's related PRs are reconciled when the related PR changes", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  s.pull(2, "sdk-sam");
  const rid = await s.reserve(1, "grade", {}, GRADE);
  await s.settle(rid, undefined, GRADE);
  const grade = {
    v: 1, repo: REPO, pr: 1, sha: sha(1), base_sha: sha(0xba5e), reservation_id: rid,
    raw_level: 3, non_sdk_level: 3, sdk_code: false, risks: [], product_claim: true,
    related_prs: [2], reasons: ["fixture"], approvals: []
  };
  assert.equal((await s.call("POST", "/v1/results", {body: grade, as: s.oidc(GRADE)})).status, 200);
  const before = s.gateDispatches().length;
  // A push to PR 2, delivered to the App: PR 1 depends on it.
  const res = await s.deliver("pull_request", {action: "synchronize", pull_request: {number: 2, head: {sha: sha(0x22)}}});
  assert.deepEqual(res.body.reconcile, [1]);
  assert.deepEqual(s.gateDispatches().slice(before).map((d) => d.inputs.pr), ["1"]);
  // The label refresh asks for reconciliation after its own write.
  const asked = await s.call("POST", "/v1/reconcile", {
    body: {v: 1, repo: REPO, pr: 2},
    as: s.oidc("docs-code-checked-refresh.yml", "pull_request_target")
  });
  assert.deepEqual(asked.body.reconcile, [2, 1]);
});

test("gate facts: live team members and the author's Write role, for the gate only", async () => {
  const s = setup();
  s.pull(1, "outside-olly");
  const res = await s.call("GET", `/v1/gate-facts?repo=${REPO}&pr=1`, {as: s.gate("schedule")});
  assert.equal(res.status, 200);
  assert.equal(res.body.author_write, false);
  assert.deepEqual(res.body.teams, {
    giants: [{login: "giant-gina", id: 3001}],
    sdk_engineers: [{login: "sdk-sam", id: 3002}]
  });
  assert.equal((await s.call("GET", `/v1/gate-facts?repo=${REPO}&pr=1`, {as: s.oidc(REVIEW)})).status, 403);
  const broken = setup({override: (call) => (call.path.endsWith("/members") ? {status: 502, body: {}} : undefined)});
  broken.pull(1, "outside-olly");
  assert.equal((await broken.call("GET", `/v1/gate-facts?repo=${REPO}&pr=1`, {as: broken.gate()})).status, 503);
});

test("a label delivery redelivered after a failure never ties a newer addition to its head", async () => {
  let fail = true;
  const s = setup({override: (call) => (fail && call.method === "POST" && call.path.endsWith("/check-runs") ? {status: 502, body: {}} : undefined)});
  s.gatePolicy({mode: "enforce"});
  s.pull(1, "writer-wren");
  s.gh.state.issue_events[601] = {pr: 1, actor: "giant-gina", label: "product-code-checked"};
  s.gh.state.issue_events[602] = {pr: 1, actor: "giant-gina", label: "product-code-checked", event: "unlabeled"};
  s.gh.state.issue_events[603] = {pr: 1, actor: "giant-gina", label: "product-code-checked"};
  const payload = {
    action: "labeled",
    label: {name: "product-code-checked"},
    sender: {id: 3001, login: "giant-gina"},
    pull_request: {number: 1, head: {sha: sha(1)}}
  };
  assert.equal((await s.deliver("pull_request", payload, {delivery: "lab-1"})).status, 503, "pending mark failed");
  fail = false;
  assert.equal((await s.deliver("pull_request", payload, {delivery: "lab-1"})).body.state, "handled");
  const heads = await s.call("GET", `/v1/label-heads?repo=${REPO}&pr=1`, {as: s.gate()});
  assert.deepEqual(heads.body.heads, {601: sha(1)});
});
