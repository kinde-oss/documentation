import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPolicy } from "../../docs-ai-gate/policy.mjs";
import { collect, describe, gateLedger, logReader, reconcile, sweep } from "../reconcile.mjs";
import { checkoutLog } from "../../docs-ai-gate/worker/test/github.mjs";
import { service, request, settlement, REPO } from "../../docs-ai-gate/worker/test/service.mjs";
import { sha } from "../../docs-ai-gate/worker/test/harness.mjs";

// The gate's reconciler (row C7) end to end: main's reconciler against the
// real ledger Worker on a local D1, with one fake GitHub serving both the
// App and the workflow token. Fake clock, no model, no network. Each case
// replays deliveries, edits, dismissals and pushes, including missed and
// out-of-order deliveries, and checks the published docs-gate decision.

const PAGE = "src/content/docs/build/tokens/about-tokens.mdx";
const SDK_PAGE = "src/content/docs/developer-tools/sdks/backend/node-sdk.mdx";
const CI_OK = { "validate-links.yml": "success", "check-for-duplicate-page-ids.yml": "success" };
const CHECKLIST = "Plan: trial\nEnvironment: test\nAccounts: none\n- [x] Created the application\n- [x] Confirmed the result";
const iso = (t) => new Date(t).toISOString();
let ids = 0;

function setup({ gate = { mode: "report" } } = {}) {
  const s = service();
  s.gatePolicy(gate);
  s.policy = () => loadPolicy(s.gh.state.files[".github/docs-ai-policy.yml"]);
  // The workflow token's view of GitHub: the same fake, as docs-gate.yml reads it.
  const send = async (method, path, body) => {
    const res = await s.gh.fetch(`https://api.github.com${path}`, {
      method,
      headers: { authorization: "Bearer ghs_workflow" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
    return res;
  };
  const call = async (...request) => (await send(...request)).json();
  s.github = { rest: call, logStart: async (path) => (await send("GET", path)).text(), graphql: async (query, variables) => (await call("POST", "/graphql", { query, variables })).data };
  s.down = new Set(); // ledger reads to fail, simulating an outage
  const real = gateLedger({ url: "https://ledger.test", token: async () => s.oidc("docs-gate.yml"), fetch: s.ledgerFetch });
  s.ledger = { ...real, snapshot: (...a) => (s.down.has("snapshot") ? Promise.resolve(null) : real.snapshot(...a)) };
  s.run = (pr) => reconcile({ gh: s.github, ledger: s.ledger, repo: REPO, pr, policy: s.policy(), now: () => s.clock.t, newId: () => `ev-${++ids}` });
  s.sweep = (o = {}) => sweep({ gh: s.github, ledger: s.ledger, repo: REPO, policy: s.policy(), now: () => s.clock.t, newId: () => `ev-${++ids}`, ...o });
  s.open = (pr, author, files, o = {}) => {
    s.pull(pr, author, { files: files.map((f) => ({ filename: f, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" })), reviews: [], threads: {}, ...o });
    s.gh.state.runs ??= {};
    s.gh.state.runs[sha(pr)] = { ...CI_OK };
  };
  s.push = (pr, head) => {
    s.gh.state.pulls[pr].head_sha = head;
    s.gh.state.runs[head] = { ...CI_OK };
  };
  s.label = async (pr, id, actor, label, event = "labeled") => {
    s.gh.state.issue_events[id] = { pr, actor, label, event };
    const sender = { id: s.gh.state.users[actor].id, login: actor };
    const payload = { action: event, label: { name: label }, sender, pull_request: { number: pr, head: { sha: s.gh.state.pulls[pr].head_sha } } };
    return s.deliver("pull_request", payload);
  };
  s.review = (pr, id, user, state, body = "", at = iso(s.clock.t)) => {
    const r = { id, user, state, sha: s.gh.state.pulls[pr].head_sha, at, body };
    s.gh.state.pulls[pr].reviews.push(r);
    return r;
  };
  s.paid = async (pr, kind, workflow, o = {}) => {
    const res = await s.call("POST", "/v1/reserve", {
      body: request(pr, { kind, sha: s.gh.state.pulls[pr].head_sha, round: kind === "grade" ? null : 1, ...o }),
      as: s.oidc(workflow)
    });
    assert.equal(res.body.state, "allowed", JSON.stringify(res.body));
    await s.call("POST", "/v1/settle", { body: settlement(res.body.reservation_id), as: s.oidc(workflow) });
    return res.body.reservation_id;
  };
  s.grade = async (pr, o = {}) => {
    const rid = await s.paid(pr, "grade", "docs-grade.yml");
    const grade = {
      v: 1, repo: REPO, pr, sha: s.gh.state.pulls[pr].head_sha, base_sha: sha(0xba5e), reservation_id: rid,
      raw_level: 3, non_sdk_level: 3, sdk_code: false, risks: [], product_claim: false,
      related_prs: [], reasons: ["fixture"], approvals: [], ...o
    };
    const res = await s.call("POST", "/v1/results", { body: grade, as: s.oidc("docs-grade.yml") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  // Review and rendered evidence passing on the current head.
  s.evidence = async (pr, { threads = [] } = {}) => {
    const head = s.gh.state.pulls[pr].head_sha;
    const run = String(8000 + ++ids);
    const rid = await s.paid(pr, "review", "docs-review.yml");
    const review = {
      v: 1, repo: REPO, pr, sha: head, check: "docs-review", request: "auto", unit: "pr", run_id: run,
      reservation_ids: [rid], status: threads.length ? "fail" : "pass", reason: "", completed_at: iso(s.clock.t),
      review: { provider: "claude", round: 1, coverage: ["language", "logic"], thread_ids: threads }
    };
    let res = await s.call("POST", "/v1/results", { body: review, as: s.oidc("docs-review.yml", "workflow_dispatch", { run_id: run }) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rendered = { ...review, check: "docs-rendered", reservation_ids: [], status: "pass" };
    delete rendered.review;
    res = await s.call("POST", "/v1/results", { body: rendered, as: s.oidc("docs-rendered-post.yml", "workflow_run") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  // The grade could not run on this head and will not: grade_state unavailable.
  s.gradeFailed = async (pr) => {
    const head = s.gh.state.pulls[pr].head_sha;
    const at = iso(s.clock.t);
    await s.db.prepare("INSERT INTO head_facts VALUES (?1, ?2, ?3, 1, 0, ?4)").bind(REPO, pr, head, at).run();
    await s.db
      .prepare("INSERT INTO grade_intents (repo, pr, sha, request, actor, attempt, state, reason, ready_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'auto', NULL, 2, 'done', 'failed', ?4, ?4, ?4)")
      .bind(REPO, pr, head, at)
      .run();
  };
  // The CI results the gate reads for a PR now.
  s.ci = async (pr) => (await collect({ gh: s.github, ledger: s.ledger, repo: REPO, pr, policy: s.policy() })).input.ci;
  s.shown = () => s.gh.checkRuns.filter((c) => c.name === "docs-gate").at(-1);
  s.claims = async () => (await s.call("GET", `/v1/claims?repo=${REPO}`, { as: "ghu_giantGinaToken" })).body;
  s.paidRuns = async () => (await s.db.prepare("SELECT COUNT(*) AS n FROM runs").first()).n;
  return s;
}

const verdict = (r) => [r.decision.level, r.decision.verdict, r.decision.reasons, r.decision.route];

test("G32: a related PR's push or lost label restores lv3 without another paid grade, on delivery or the sweep", async () => {
  const s = setup({ gate: { mode: "enforce", lv1: true, lv2: true } });
  s.open(10, "writer-wren", [PAGE]);
  s.open(11, "writer-wren", [PAGE]);
  await s.grade(10, { related_prs: [11] });
  await s.evidence(10);
  await s.label(10, 1001, "giant-gina", "product-code-checked");
  // G07: the related PR's sign-off is not there yet, then it is.
  assert.deepEqual(verdict(await s.run(10)), [3, "hold", ["giant"], "normal"]);
  await s.label(11, 1101, "giant-gina", "product-code-checked");
  s.clock.t += 60_000;
  const pass = await s.run(10);
  assert.deepEqual(verdict(pass), [2, "pass", [], "normal"]);
  assert.equal(s.shown().conclusion, "success");
  const paid = await s.paidRuns();

  // On delivery: PR 11 is pushed. The App reconciles PR 10, its dependent,
  // and marks it pending first.
  s.clock.t += 60_000;
  s.push(11, sha(0x1111));
  const delivered = await s.deliver("pull_request", { action: "synchronize", pull_request: { number: 11, head: { sha: sha(0x1111) } } });
  assert.deepEqual(delivered.body.reconcile, [10]);
  assert.equal(s.shown().status, "in_progress");
  assert.equal(s.gh.dispatches.at(-1).inputs.pr, "10");
  s.clock.t += 1000;
  assert.deepEqual(verdict(await s.run(10)), [3, "hold", ["giant"], "normal"]);
  assert.equal(s.shown().conclusion, "failure");

  // A fresh sign-off on PR 11's new head restores lv2.
  await s.label(11, 1102, "giant-gina", "product-code-checked", "unlabeled");
  await s.label(11, 1103, "giant-gina", "product-code-checked");
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(10)), [2, "pass", [], "normal"]);

  // Missed delivery: PR 11 loses its label and nobody tells the App. The
  // five-minute sweep revisits every open PR and holds PR 10 again.
  s.gh.state.issue_events[1104] = { pr: 11, actor: "giant-gina", label: "product-code-checked", event: "unlabeled" };
  s.clock.t += 5 * 60_000;
  const swept = await s.sweep();
  assert.deepEqual(swept.map((r) => [r.pr, r.decision.verdict]), [[10, "hold"], [11, "hold"]]);
  assert.deepEqual(verdict(swept[0]), [3, "hold", ["giant"], "normal"]);
  assert.equal(await s.paidRuns(), paid, "no paid request from reconciliation");
  assert.ok(!s.gh.dispatches.some((d) => d.workflow !== "docs-gate.yml" && d.workflow !== "docs-grade.yml"));
});

test("G28: a manual product claim holds product and enters the claims feed, then a dismissal withdraws it", async () => {
  const s = setup();
  s.open(20, "writer-wren", [SDK_PAGE]);
  await s.gradeFailed(20);
  assert.deepEqual(verdict(await s.run(20)), [6, "hold", ["grade"], "manual-grade"]);
  // G27 with product yes: one SDK engineer's checklist with both fields.
  s.review(20, 2001, "sdk-sam", "APPROVED", `${CHECKLIST}\nProduct claim: yes\nSDK code: yes`);
  s.clock.t += 60_000;
  const held = await s.run(20);
  assert.deepEqual(verdict(held), [6, "hold", ["product"], "manual-grade"]);
  assert.deepEqual(held.reviews, [{ review_id: "2001", status: 200, reason: null }]);
  assert.deepEqual(await s.claims(), [{ v: 1, repo: REPO, pr: 20, sha: sha(20), source: "manual", source_id: "2001" }]);
  assert.equal(s.shown().conclusion, "neutral", "report mode never blocks");

  // A fresh product sign-off from a giant on this head.
  await s.label(20, 2101, "giant-gina", "product-code-checked");
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(20)), [6, "pass", [], "manual-grade"]);

  // The review is dismissed: delivered twice, reconciled once per delivery.
  s.gh.state.pulls[20].reviews[0].state = "DISMISSED";
  const payload = { action: "dismissed", pull_request: { number: 20, head: { sha: sha(20) } } };
  await s.deliver("pull_request_review", payload, { delivery: "dismiss-1" });
  await s.deliver("pull_request_review", payload, { delivery: "dismiss-1" });
  assert.equal(s.gh.dispatches.filter((d) => d.workflow === "docs-gate.yml" && d.inputs.pr === "20").length, 2, "label + one dismissal");
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(20)), [6, "hold", ["grade"], "manual-grade"]);
  assert.deepEqual(await s.claims(), []);
});

test("G29: an unreachable ledger holds inputs, never a pass; restored, the manual route passes; a pending grade holds grade", async () => {
  const s = setup({ gate: { mode: "enforce" } });
  s.open(30, "writer-wren", [PAGE]);
  s.review(30, 3001, "giant-gina", "APPROVED", `${CHECKLIST}\nProduct claim: no\nSDK code: no`);
  s.down.add("snapshot");
  const out = await s.run(30);
  assert.deepEqual(verdict(out), [null, "hold", ["inputs"], "normal"]);
  assert.equal(s.shown().conclusion, "failure");
  s.down.delete("snapshot");
  await s.gradeFailed(30);
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(30)), [6, "pass", [], "manual-grade"]);
  assert.equal(s.shown().conclusion, "success");
  // The same head with a waiting grade intent instead: pending, hold grade.
  s.open(31, "writer-wren", [PAGE], { reviews: [{ id: 3101, user: "giant-gina", state: "APPROVED", sha: sha(31), at: iso(s.clock.t), body: `${CHECKLIST}\nProduct claim: no\nSDK code: no` }] });
  await s.call("POST", "/v1/intents", {
    body: { v: 1, repo: REPO, pr: 31, sha: sha(31), grade_required: true, sdk_floor: false },
    as: s.oidc("docs-grade.yml", "pull_request_target")
  });
  assert.deepEqual(verdict(await s.run(31)), [null, "hold", ["grade"], "normal"]);
  // Unreadable team membership is not approval either.
  const facts = s.ledger.facts;
  s.ledger.facts = async () => null;
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(30)).slice(1, 3), ["hold", ["inputs"]]);
  s.ledger.facts = facts;
});

test("thread states, review edits and out-of-order deliveries change the gate with no push and no paid review", async () => {
  const s = setup({ gate: { mode: "report", lv1: true, lv2: true } });
  s.open(40, "writer-wren", [PAGE]);
  await s.grade(40, { raw_level: 2, non_sdk_level: 2 });
  await s.evidence(40, { threads: ["T1"] });
  s.gh.state.pulls[40].threads = { T1: false };
  const paid = await s.paidRuns();
  // G02: open, resolved, reopened. The deliveries arrive in the wrong order:
  // the reconciler reads live thread state, so order never matters.
  assert.deepEqual(verdict(await s.run(40)), [2, "hold", ["review"], "normal"]);
  s.gh.state.pulls[40].threads.T1 = true;
  const head = { number: 40, head: { sha: sha(40) } };
  await s.deliver("pull_request_review_thread", { action: "unresolved", pull_request: head });
  await s.deliver("pull_request_review_thread", { action: "resolved", pull_request: head });
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(40)), [2, "pass", [], "normal"]);
  s.gh.state.pulls[40].threads.T1 = false;
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(40)), [2, "hold", ["review"], "normal"]);
  // The trial counterfactual is recorded in report mode for an unqualified level only.
  assert.equal((await s.run(40)).trial, null);
  assert.equal(await s.paidRuns(), paid);

  // An edited lv6 checklist review: incomplete, then completed by an edit.
  s.open(41, "writer-wren", [PAGE]);
  await s.grade(41, { raw_level: 6, non_sdk_level: 6 });
  const r = s.review(41, 4101, "giant-gina", "APPROVED", "Plan: trial\nEnvironment: test\nAccounts: none\n- [ ] Created the application");
  assert.deepEqual(verdict(await s.run(41)), [6, "hold", ["checklist"], "normal"]);
  r.body = CHECKLIST;
  await s.deliver("pull_request_review", { action: "edited", pull_request: { number: 41, head: { sha: sha(41) } } });
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(41)), [6, "pass", [], "normal"]);
});

test("an approval survives a push only with its stored level and a grader delta of lv1", async () => {
  const s = setup({ gate: { mode: "enforce" } });
  s.open(50, "writer-wren", [PAGE]);
  await s.grade(50);
  await s.evidence(50);
  const first = s.review(50, 5001, "giant-gina", "APPROVED", "Looks right");
  const a = await s.run(50);
  assert.deepEqual(verdict(a), [3, "pass", [], "normal"]);
  // The snapshot recorded the level at receipt.
  const snap = await s.db.prepare("SELECT level, sha FROM approval_snapshots WHERE review_id = '5001'").first();
  assert.deepEqual({ ...snap }, { level: "3", sha: sha(50) });

  // A typo fix: the grader reports a delta of lv1 since the approval.
  s.push(50, sha(0x5051));
  await s.grade(50, { approvals: [{ review_id: "5001", sha: first.sha, since_approval_level: 1 }] });
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(50)), [3, "pass", [], "normal"]);
  // A step change: delta lv2. Approve again.
  s.push(50, sha(0x5052));
  await s.grade(50, { approvals: [{ review_id: "5001", sha: first.sha, since_approval_level: 2 }] });
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(50)), [3, "hold", ["giant"], "normal"]);
  // An approval first seen on an older head (a missed delivery) has no level, so it cannot survive.
  s.open(51, "writer-wren", [PAGE]);
  s.review(51, 5101, "giant-gina", "APPROVED", "ok");
  s.push(51, sha(0x5151));
  await s.grade(51, { approvals: [{ review_id: "5101", sha: sha(51), since_approval_level: 1 }] });
  await s.evidence(51);
  assert.deepEqual(verdict(await s.run(51)), [3, "hold", ["giant"], "normal"]);
  s.clock.t += 60_000;
  assert.deepEqual(verdict(await s.run(51)), [3, "hold", ["giant"], "normal"], "still no level after it is stored");
});

test("collect never guesses: unreadable GitHub inputs hold inputs; the sweep can target one head", async () => {
  const s = setup();
  s.open(60, "writer-wren", [PAGE]);
  await s.grade(60, { raw_level: 1, non_sdk_level: 1 });
  const rest = s.github.rest;
  s.github.rest = async (method, path, body) => {
    if (path.includes("/pulls/60/reviews")) throw new Error("502");
    return rest(method, path, body);
  };
  assert.deepEqual(verdict(await s.run(60)).slice(1, 3), ["hold", ["inputs"]]);
  s.github.rest = rest;
  delete s.gh.state.runs[sha(60)]["validate-links.yml"];
  const got = await collect({ gh: s.github, ledger: s.ledger, repo: REPO, pr: 60, policy: s.policy() });
  assert.deepEqual(got.input.ci, { "validate-links": "missing", "check-duplicates": "success" });
  // CI completions reconcile the PRs on that head only, forks included.
  s.open(61, "outside-olly", [PAGE], { fork: true });
  const one = await s.sweep({ sha: sha(61) });
  assert.deepEqual(one.map((r) => r.pr), [61]);
  assert.match(describe(one[0]), /^#61: .* hold/);
  s.gh.state.pulls[61].state = "closed";
  assert.deepEqual(await s.run(61), { state: "closed", pr: 61 });
});

// --- CI results count only on the PR's current test merge (contract, Merge integrity; row X2)

const LINKS = "validate-links.yml";
const GREEN = { "validate-links": "success", "check-duplicates": "success" };
const MISSING = { "validate-links": "missing", "check-duplicates": "missing" };
const OLD_MERGE = sha(0xa);
const both = (...runs) => Object.fromEntries(Object.keys(CI_OK).map((file) => [file, runs]));

test("CI: green on the current merge commit passes; the same runs on an older main are missing until CI runs again", async () => {
  const s = setup({ gate: { mode: "enforce", lv1: true, lv2: true } });
  s.open(70, "writer-wren", [PAGE]);
  await s.grade(70, { raw_level: 1, non_sdk_level: 1 });
  await s.evidence(70);
  assert.deepEqual(await s.ci(70), GREEN);
  assert.deepEqual(verdict(await s.run(70)).slice(0, 2), [1, "pass"]);

  // Main moves: GitHub makes a new test merge, after the runs were created.
  const ran = iso(s.clock.t);
  s.clock.t += 60_000;
  s.gh.state.main_sha = "beef".repeat(10);
  s.gh.state.pulls[70].merge = { at: iso(s.clock.t) };
  s.gh.state.runs[sha(70)] = both({ conclusion: "success", tested: OLD_MERGE, at: ran });
  assert.deepEqual(await s.ci(70), MISSING);
  assert.deepEqual(verdict(await s.run(70)).slice(1, 3), ["hold", ["ci"]]);
  assert.equal(s.shown().conclusion, "failure");

  // A re-run keeps its first creation time and merge commit, so it is no help.
  s.clock.t += 60_000;
  s.gh.state.runs[sha(70)] = both({ conclusion: "success", tested: OLD_MERGE, at: ran, run: { run_attempt: 2, run_started_at: iso(s.clock.t) } });
  assert.deepEqual(await s.ci(70), MISSING);

  // Closing and reopening starts new runs on the same head: green again.
  s.gh.state.runs[sha(70)] = both({ conclusion: "success", tested: OLD_MERGE, at: ran }, { conclusion: "success" });
  assert.deepEqual(await s.ci(70), GREEN);
  assert.deepEqual(verdict(await s.run(70)).slice(0, 2), [1, "pass"]);
});

test("CI: a run created after the merge commit that tested another one is missing, whatever later steps print", async () => {
  const s = setup();
  s.open(71, "writer-wren", [PAGE]);
  const run = async (o) => {
    s.gh.state.runs[sha(71)][LINKS] = [{ conclusion: "success", ...o }];
    return (await s.ci(71))["validate-links"];
  };
  assert.equal(await run({}), "success");
  assert.equal(await run({ tested: OLD_MERGE }), "missing");
  // The PR's own code prints the current merge after the checkout step.
  const current = (await s.github.graphql("potentialMergeCommit", { pr: 71 })).repository.pullRequest.potentialMergeCommit.oid;
  const forged = checkoutLog(current, 71);
  assert.equal(await run({ log: forged }), "success", "the fixture names the current merge");
  assert.equal(await run({ log: checkoutLog(OLD_MERGE, 71) + forged }), "missing");
  assert.equal(await run({ log: forged.replace("Run actions/checkout@", "Run echo ") }), "missing", "the first step is not the checkout");
  assert.equal(await run({ log: forged.replace("[command]/usr/bin/git", "git") }), "missing", "not a command the runner ran");
  assert.equal(await run({ log: "" }), "missing", "an empty log");
  // Unfinished and failed runs never pass, with or without a log.
  assert.equal(await run({ conclusion: "pending" }), "pending");
  assert.equal(await run({ conclusion: "failure" }), "failure");
  assert.equal(await run({ conclusion: "action_required", log: "" }), "action_required");
  // A log that cannot be read now is unreadable, not missing: the gate holds inputs.
  const { logStart } = s.github;
  s.github.logStart = async () => { throw new Error("403"); };
  s.gh.state.runs[sha(71)] = { ...CI_OK };
  assert.equal(await s.ci(71), null);
  s.github.logStart = async () => null;
  assert.deepEqual(await s.ci(71), MISSING, "the log expired");
  s.github.logStart = logStart;
  assert.deepEqual(await s.ci(71), GREEN);
});

test("CI: an unknown merge commit, or one that is not this head on the tip of main, is missing", async () => {
  const s = setup();
  s.open(72, "writer-wren", [PAGE]);
  const main = s.gh.state.main_sha;
  const cases = {
    "still being computed": null,
    "no known mergeability": { mergeable: "UNKNOWN" },
    "a conflict": { mergeable: "CONFLICTING" },
    "GitHub still offers the merge into an older main": { parents: [sha(0x01d), sha(72)] },
    "a merge of another head": { parents: [main, sha(73)] },
    "not a merge": { parents: [main] }
  };
  for (const [name, merge] of Object.entries(cases)) {
    s.gh.state.pulls[72].merge = merge;
    assert.deepEqual(await s.ci(72), MISSING, name);
  }
  delete s.gh.state.pulls[72].merge;
  assert.deepEqual(await s.ci(72), GREEN);
});

test("CI: runs of an untrusted workflow, a fork's copy or another PR are ignored", async () => {
  const s = setup();
  s.open(74, "outside-olly", [PAGE], { fork: true });
  const links = async (...runs) => {
    s.gh.state.runs[sha(74)][LINKS] = runs;
    return (await s.ci(74))["validate-links"];
  };
  const green = { conclusion: "success" };
  assert.equal(await links(green), "success", "a fork PR's run in this repository counts");
  const untrusted = {
    "the fork's copy": { repository: { full_name: `fork/${REPO.split("/")[1]}` } },
    "another workflow file": { path: ".github/workflows/lookalike.yml" },
    "another event": { event: "workflow_dispatch" },
    "another head": { head_sha: sha(75) }
  };
  for (const [name, run] of Object.entries(untrusted)) {
    assert.equal(await links({ ...green, run }), "missing", name);
    assert.equal(await links({ conclusion: "failure" }, { ...green, run }), "failure", `${name} never hides the real run`);
  }
  // Two PRs can share a head. The other PR's run neither passes nor hides this one's.
  assert.equal(await links({ ...green, pr: 75, tested: OLD_MERGE }), "missing");
  assert.equal(await links(green, { conclusion: "failure", pr: 75, tested: OLD_MERGE }), "success");
  // The PR changed the workflow itself, so main's version never ran.
  s.gh.state.runs[sha(74)] = { ...CI_OK };
  s.gh.state.pulls[74].merge = { workflows: { w0: { oid: "links-edited" } } };
  assert.deepEqual(await s.ci(74), { ...GREEN, "validate-links": "missing" });
  s.gh.state.pulls[74].merge = { workflows: { w0: null } };
  assert.deepEqual(await s.ci(74), { ...GREEN, "validate-links": "missing" }, "the PR deleted the workflow");
});

test("CI: the start of a job log is read with the workflow token; a log that is gone is null, any other failure throws", async () => {
  const seen = [];
  const read = (status) =>
    logReader({ GITHUB_TOKEN: "ghs_workflow" }, async (url, { headers }) => {
      seen.push([url, headers.authorization, headers.range]);
      return new Response("a log", { status });
    })("/repos/o/r/actions/jobs/1/logs");
  assert.equal(await read(206), "a log");
  assert.deepEqual(seen, [["https://api.github.com/repos/o/r/actions/jobs/1/logs", "Bearer ghs_workflow", "bytes=0-65535"]]);
  assert.equal(await read(404), null);
  assert.equal(await read(410), null);
  await assert.rejects(read(403), /403/);
});
