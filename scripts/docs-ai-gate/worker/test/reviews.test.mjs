// Review rounds and SDK checks started by the ledger (row X1, worker/reviews.mjs):
// the initial intent, `@claude review`, a giant's review-again label, and the
// whole path from an opened PR to a gate decision. Everything goes through the
// Worker's own routes on a local D1, with fake GitHub, a fake clock and no model.
import {test} from "node:test";
import assert from "node:assert/strict";
import {gateLedger, reconcile} from "../../../docs-gate/reconcile.mjs";
import {loadPolicy} from "../../policy.mjs";
import {MIN, sha} from "./harness.mjs";
import {ID, REPO, request, service, settlement} from "./service.mjs";

const GRADE = "docs-grade.yml";
const REVIEW = "docs-review.yml";
const SDK = "docs-sdk-snippets.yml";
const GATE = "docs-gate.yml";
const PR = 7;
const QUIET = 10 * MIN;
const PAGE = "src/content/docs/build/page.mdx";
const iso = (t) => new Date(t).toISOString();

function setup(o) {
  const s = service(o);
  let id = 700;
  let run = 5000;
  const live = (pr) => s.gh.state.pulls[pr];

  // GitHub's two notices of a PR event: the App delivery and docs-grade's intent job.
  s.event = async (action, {pr = PR, sdk = false, notices = ["app", "workflow"]} = {}) => {
    if (notices.includes("app")) {
      const res = await s.deliver("pull_request", {action, pull_request: {number: pr, head: {sha: live(pr).head_sha}}});
      assert.equal(res.body.state, "handled", JSON.stringify(res.body));
    }
    if (notices.includes("workflow") && !["closed", "converted_to_draft"].includes(action)) {
      const res = await s.call("POST", "/v1/intents", {
        body: {v: 1, repo: REPO, pr, sha: live(pr).head_sha, grade_required: true, sdk_floor: sdk},
        as: s.oidc(GRADE, "pull_request_target")
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
  };
  s.open = async (author, {pr = PR, sdk, ...o} = {}) => {
    s.pull(pr, author, o);
    await s.event("opened", {pr, sdk});
  };
  s.push = async (n, {pr = PR, ...o} = {}) => {
    live(pr).head_sha = sha(n);
    await s.event("synchronize", {pr, ...o});
  };
  s.wait = async (ms = 0) => {
    s.clock.t += ms;
    await s.tick();
  };
  // Dispatches of a workflow since the last call.
  const seen = {};
  s.sent = (workflow) => {
    const all = s.gh.dispatches.filter((d) => d.workflow === workflow).map((d) => d.inputs);
    const fresh = all.slice(seen[workflow] ?? 0);
    seen[workflow] = all.length;
    return fresh;
  };
  // Reserve as the dispatched workflow does, with the inputs the ledger sent it.
  s.reserve = async (inputs, kind, workflow = REVIEW) => {
    const body = request(Number(inputs.pr), {
      kind,
      sha: inputs.sha,
      request: inputs.request,
      actor: inputs.actor ?? null,
      round: inputs.round ? Number(inputs.round) : null
    });
    if (inputs.queue_id) body.queue_id = inputs.queue_id;
    return (await s.call("POST", "/v1/reserve", {body, as: s.oidc(workflow)})).body;
  };
  s.settle = async (rid, workflow = REVIEW, o) => {
    const res = await s.call("POST", "/v1/settle", {body: settlement(rid, o), as: s.oidc(workflow)});
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  s.pay = async (inputs, kind, workflow = REVIEW) => {
    const res = await s.reserve(inputs, kind, workflow);
    assert.equal(res.state, "allowed", `${kind}: ${JSON.stringify(res)}`);
    await s.settle(res.reservation_id, workflow);
    return res.reservation_id;
  };
  s.publish = async (inputs, check, workflow, o, event) => {
    const evidence = {
      v: 1, repo: REPO, pr: Number(inputs.pr), sha: inputs.sha, check, request: inputs.request, unit: "pr",
      run_id: String(++run), reservation_ids: [], status: "pass", reason: "", completed_at: iso(s.clock.t), ...o
    };
    const res = await s.call("POST", "/v1/results", {body: evidence, as: s.oidc(workflow, event, {run_id: evidence.run_id})});
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  // The dispatched grade job, run to its published result.
  s.grade = async ({level = 1, sdk_code = false, before = () => {}, ...o} = {}) => {
    const [inputs, ...more] = s.sent(GRADE);
    assert.ok(inputs && !more.length, "one grade is dispatched");
    const rid = await s.pay(inputs, "grade", GRADE);
    before(); // whatever changes while the result is on its way
    const body = {
      v: 1, repo: REPO, pr: Number(inputs.pr), sha: inputs.sha, base_sha: sha(0xba5e), reservation_id: rid,
      raw_level: level, non_sdk_level: sdk_code ? 1 : level, sdk_code, risks: [], product_claim: false,
      related_prs: [], reasons: ["fixture"], approvals: [], ...o
    };
    const res = await s.call("POST", "/v1/results", {body, as: s.oidc(GRADE)});
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  // The dispatched review workflow at lv1 or lv2, run to its published result.
  s.review = async (inputs, o) => {
    const rid = await s.pay(inputs, "review");
    const coverage = inputs.level === "1" ? ["language"] : ["language", "logic"];
    await s.publish(inputs, "docs-review", REVIEW, {
      reservation_ids: [rid],
      reason: "no findings",
      review: {provider: "claude", round: Number(inputs.round), coverage, thread_ids: []},
      ...o
    });
  };
  s.comment = async (author, body, pr = PR) => {
    const comment = ++id;
    s.gh.state.comments[comment] = {author, pr, body};
    const res = await s.call("POST", "/v1/commands", {
      body: {v: 1, repo: REPO, pr, comment_id: String(comment)},
      as: s.oidc("docs-ai-commands.yml", "issue_comment")
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  s.label = async (actor, {pr = PR, label = "review-again", delivery} = {}) => {
    const event = ++id;
    s.gh.state.issue_events[event] = {pr, actor, label};
    await s.relabel(event, {pr, delivery});
    return `label:${event}`;
  };
  s.relabel = (event, {pr = PR, delivery} = {}) => {
    const {actor, label} = s.gh.state.issue_events[event];
    return s.deliver(
      "pull_request",
      {action: "labeled", label: {name: label}, sender: {id: Number(ID[actor]), login: actor}, pull_request: {number: pr, head: {sha: live(pr).head_sha}}},
      {delivery}
    );
  };
  s.intents = async (pr = PR) =>
    (await s.db.prepare("SELECT request, sha, state, reason FROM review_intents WHERE pr = ?1 ORDER BY created_at, request").bind(pr).all()).results;
  s.states = async (pr) => (await s.intents(pr)).map((i) => `${i.request} ${i.state} ${i.reason}`);
  s.rounds = async (pr = PR) =>
    (await s.db.prepare("SELECT opened_by FROM rounds WHERE pr = ?1 ORDER BY round").bind(pr).all()).results.map((r) => r.opened_by);
  s.spent = async (pr = PR) =>
    s.db.prepare("SELECT COALESCE(SUM(charged_usd_micros), 0) AS spent FROM runs WHERE pr = ?1").bind(pr).first("spent");
  // Opened, quiet for ten minutes and graded: the review is due.
  s.graded = async (author, {level, sdk_code, ...o} = {}) => {
    await s.open(author, o);
    await s.wait(QUIET);
    await s.grade({level, sdk_code});
  };
  // A finished first round.
  s.reviewed = async (author, o) => {
    await s.graded(author, o);
    const [inputs] = s.sent(REVIEW);
    await s.review(inputs);
    await s.wait(MIN);
  };
  return s;
}

const AUTO = {pr: "7", sha: sha(PR), request: "auto", round: "1", level: "1"};

// --- The initial review

test("an opened PR gets one initial review, once it is quiet and graded", async () => {
  const s = setup();
  await s.open("sdk-sam");
  await s.wait(QUIET);
  assert.deepEqual(s.sent(REVIEW), [], "no review before the grade");
  await s.grade();
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
  assert.deepEqual(s.sent(SDK), [], "no SDK code, no SDK check");
  // Nothing sends it again: not the tick, a repeated delivery or a repeated readiness event.
  for (const action of ["opened", "reopened", "ready_for_review"]) await s.event(action);
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual(await s.states(), ["auto dispatched dispatched"]);
});

test("after the initial round, readiness events, pushes and ticks never start another", async () => {
  const s = setup();
  await s.reviewed("sdk-sam");
  assert.deepEqual(await s.states(), ["auto done finished"]);
  const spent = await s.spent();
  for (const action of ["reopened", "converted_to_draft", "ready_for_review"]) await s.event(action);
  await s.push(0x70);
  await s.event("ready_for_review");
  await s.wait(QUIET);
  await s.grade();
  for (let i = 0; i < 12; i++) await s.wait(5 * MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual((await s.intents()).map((i) => [i.sha, i.state]), [[sha(PR), "done"]]);
  assert.deepEqual(await s.rounds(), ["auto"]);
  assert.equal(await s.spent(), spent + 18000, "only the new head's grade");
});

test("a draft gets nothing; marking it ready starts the one review", async () => {
  const s = setup();
  await s.graded("sdk-sam", {draft: true});
  await s.wait(QUIET);
  assert.deepEqual(await s.intents(), []);
  assert.deepEqual(s.sent(REVIEW), []);
  s.gh.state.pulls[PR].draft = false;
  await s.event("ready_for_review");
  await s.wait();
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
});

test("going back to draft suspends the review, and ready again resumes the same one", async () => {
  const s = setup();
  await s.open("sdk-sam");
  s.gh.state.pulls[PR].draft = true;
  await s.event("converted_to_draft");
  await s.wait(QUIET);
  await s.grade();
  await s.wait(QUIET);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual(await s.states(), ["auto waiting draft"]);
  s.gh.state.pulls[PR].draft = false;
  await s.event("ready_for_review");
  await s.wait();
  const [inputs] = s.sent(REVIEW);
  assert.deepEqual(inputs, AUTO);
  // Back to draft after the dispatch: the ledger refuses the job, and nothing is spent.
  s.gh.state.pulls[PR].draft = true;
  assert.deepEqual(await s.reserve(inputs, "review"), {state: "refused", reason: "stale-commit"});
  await s.wait(MIN);
  assert.deepEqual(await s.states(), ["auto waiting draft"]);
  assert.deepEqual(await s.rounds(), []);
});

test("a queued review of a PR that went back to draft is not claimed", async () => {
  const s = setup();
  await s.graded("sdk-sam");
  const [inputs] = s.sent(REVIEW);
  await fillSlots(s);
  assert.equal((await s.reserve(inputs, "review")).state, "queued");
  s.gh.state.pulls[PR].draft = true;
  await s.wait(30 * MIN); // the slots have freed
  assert.deepEqual(s.sent(REVIEW), []);
  s.gh.state.pulls[PR].draft = false;
  await s.wait(MIN);
  const [again, ...more] = s.sent(REVIEW);
  assert.equal(more.length, 0);
  // The redeemed job keeps the round and the level, so it reads the right pages in the right depth.
  assert.deepEqual({...again, queue_id: undefined}, {...AUTO, kind: "review", queue_id: undefined});
  await s.review(again);
  assert.deepEqual(await s.rounds(), ["auto"]);
});

test("a push before the first round moves the review to the new head, which needs its own grade", async () => {
  const s = setup();
  await s.graded("sdk-sam");
  const [old] = s.sent(REVIEW);
  await s.push(0x71);
  // The job sent for the old head is refused, and the old grade counts for nothing.
  assert.deepEqual(await s.reserve(old, "review"), {state: "refused", reason: "stale-commit"});
  await s.wait(QUIET);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual((await s.intents()).map((i) => [i.sha, i.state]), [[sha(0x71), "waiting"]]);
  await s.grade({level: 2});
  assert.deepEqual(s.sent(REVIEW), [{...AUTO, sha: sha(0x71), level: "2"}]);
});

test("either notice of a push moves the review, and a push never creates one", async () => {
  for (const notice of ["app", "workflow"]) {
    const s = setup();
    await s.open("sdk-sam");
    await s.push(0x72, {notices: [notice]});
    assert.deepEqual((await s.intents()).map((i) => i.sha), [sha(0x72)], notice);
  }
  const s = setup();
  s.pull(PR, "sdk-sam"); // its opening was never delivered
  await s.push(0x73);
  await s.wait(QUIET);
  await s.grade();
  for (let i = 0; i < 3; i++) await s.wait(5 * MIN);
  assert.deepEqual(await s.intents(), []);
  assert.deepEqual(s.sent(REVIEW), []);
});

test("closing the PR cancels the pending review; reopening asks for the one review again", async () => {
  const s = setup();
  await s.open("sdk-sam");
  s.gh.state.pulls[PR].state = "closed";
  await s.event("closed");
  assert.deepEqual(await s.states(), ["auto dropped closed"]);
  await s.wait(QUIET);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW)], [[], []]);
  s.gh.state.pulls[PR].state = "open";
  await s.wait(QUIET);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW)], [[], []], "only the reopening itself asks again");
  await s.event("reopened");
  await s.wait(QUIET);
  await s.grade();
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
  // Closed while the review is on its way: the job is refused and never sent again.
  s.gh.state.pulls[PR].state = "closed";
  await s.event("closed");
  assert.deepEqual(await s.reserve(AUTO, "review"), {state: "refused", reason: "stale-commit"});
  await s.wait(60 * MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual(await s.rounds(), []);
});

test("the off switch holds the review; clearing it sends the same one", async () => {
  const s = setup();
  await s.open("sdk-sam");
  await s.wait(QUIET);
  await s.grade({before: () => (s.gh.state.variables.DOCS_AI_PAUSED = "yes")});
  await s.wait(60 * MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual(await s.states(), ["auto waiting paused"]);
  delete s.gh.state.variables.DOCS_AI_PAUSED;
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
});

test("a dispatch GitHub lost is sent again, and the late twin cannot spend twice", async () => {
  const s = setup();
  await s.graded("sdk-sam");
  const [first] = s.sent(REVIEW);
  await s.wait(9 * MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  await s.wait(MIN);
  const [second] = s.sent(REVIEW);
  assert.deepEqual(second, first);
  await s.review(second);
  assert.deepEqual(await s.reserve(first, "review"), {state: "refused", reason: "already-ran"});
  assert.deepEqual(await s.rounds(), ["auto"]);
});

test("ticks that race send one review, for one request or for two", async () => {
  const s = setup();
  await s.open("sdk-sam");
  await s.wait(QUIET);
  await s.grade({before: () => (s.gh.state.variables.DOCS_AI_PAUSED = "yes")});
  delete s.gh.state.variables.DOCS_AI_PAUSED;
  await Promise.all([s.tick(), s.tick(), s.tick()]);
  const [first, ...more] = s.sent(REVIEW);
  assert.deepEqual([first, more], [AUTO, []]);
  await s.review(first);
  await s.wait(MIN);
  s.gh.state.variables.DOCS_AI_PAUSED = "yes";
  await s.comment("sdk-sam", "@claude review");
  await s.label("giant-gina");
  delete s.gh.state.variables.DOCS_AI_PAUSED;
  await Promise.all([s.tick(), s.tick(), s.tick()]);
  assert.equal(s.sent(REVIEW).length, 1);
});

test("a queued consistency job is redeemed with its kind and the round's level", async () => {
  const s = setup();
  await s.graded("sdk-sam", {level: 3});
  const [inputs] = s.sent(REVIEW);
  for (const pr of [31, 32]) {
    s.pull(pr, "sdk-sam");
    assert.equal((await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)})).body.state, "allowed");
  }
  const review = await s.reserve(inputs, "review");
  assert.equal(review.state, "allowed");
  assert.equal((await s.reserve(inputs, "consistency")).state, "queued");
  await s.settle(review.reservation_id);
  const [redeemed, ...more] = s.sent(REVIEW);
  assert.deepEqual([redeemed.kind, redeemed.level, redeemed.round, more.length], ["consistency", "3", "1", 0]);
  assert.equal((await s.reserve(redeemed, "consistency")).state, "allowed");
  assert.deepEqual(await s.rounds(), ["auto"]);
});

// --- Who may spend

test("an outsider's review waits for approval, before or after the grade, and a push discards it", async () => {
  // Approved before the grade: the grade and then the review follow.
  const s = setup();
  await s.open("outside-olly", {fork: true});
  await s.wait(QUIET);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW)], [[], []]);
  assert.equal((await s.comment("maintainer-mo", "/docs-ai approve")).outcome, "approved");
  await s.grade();
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
  // A push before the round starts: the new head needs approval and a grade of its own.
  await s.push(0x81);
  await s.wait(QUIET);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW)], [[], []]);
  await s.comment("maintainer-mo", "/docs-ai approve");
  await s.grade();
  assert.deepEqual(s.sent(REVIEW).map((d) => d.sha), [sha(0x81)]);

  // Graded first, for an author who then lost the Write role: approval releases the review.
  const t = setup();
  await t.open("writer-wren");
  await t.wait(QUIET);
  await t.grade({before: () => (t.gh.state.users["writer-wren"].permission = "read")});
  await t.wait(MIN);
  assert.deepEqual(t.sent(REVIEW), []);
  assert.deepEqual(await t.states(), ["auto waiting awaiting-approval"]);
  await t.comment("maintainer-mo", "/docs-ai approve");
  assert.deepEqual(t.sent(REVIEW), [AUTO]);
});

test("an outsider gets one approved round; another needs a giant's review-again and a fresh approval", async () => {
  const s = setup();
  await s.open("outside-olly", {fork: true});
  await s.wait(QUIET);
  await s.comment("maintainer-mo", "/docs-ai approve");
  await s.grade();
  await s.review(s.sent(REVIEW)[0]);
  await s.wait(MIN);
  assert.equal((await s.comment("outside-olly", "@claude review")).outcome, "rejected");
  await s.push(0x82);
  await s.wait(QUIET);
  await s.comment("maintainer-mo", "/docs-ai approve");
  await s.grade();
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), [], "approval alone buys no second round");

  const label = await s.label("giant-gina");
  await s.wait();
  const [again] = s.sent(REVIEW);
  assert.deepEqual(again, {pr: "7", sha: sha(0x82), request: label, round: "2", level: "1", actor: ID["giant-gina"]});
  await s.review(again);
  await s.push(0x83);
  await s.label("giant-gina");
  await s.wait(QUIET);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW)], [[], []], "a new head needs approval again");
});

// --- Requested rounds

test("@claude review starts the next round on a graded head, and waits for a grade otherwise", async () => {
  const s = setup();
  await s.reviewed("sdk-sam");
  const asked = await s.comment("sdk-sam", "@claude review");
  assert.equal(asked.outcome, "intent");
  const [second] = s.sent(REVIEW);
  assert.deepEqual(second, {...AUTO, request: asked.request, round: "2", actor: ID["sdk-sam"]});
  await s.review(second);
  await s.push(0x91);
  const third = await s.comment("sdk-sam", "@claude review");
  await s.wait(QUIET);
  assert.deepEqual(s.sent(REVIEW), []);
  await s.grade({level: 3});
  assert.deepEqual(s.sent(REVIEW), [{...AUTO, sha: sha(0x91), request: third.request, round: "3", level: "3", actor: ID["sdk-sam"]}]);
  assert.deepEqual(await s.rounds(), ["auto", asked.request]);
});

test("a push while a round runs moves nothing; a new request waits for that round to end", async () => {
  const s = setup();
  await s.graded("sdk-sam");
  const running = await s.reserve(s.sent(REVIEW)[0], "review");
  assert.equal(running.state, "allowed");
  await s.push(0x92);
  assert.deepEqual(await s.states(), ["auto dropped stale"]);
  const asked = await s.comment("sdk-sam", "@claude review");
  assert.equal(asked.outcome, "intent", "the old head's round is not this head's");
  await s.wait(QUIET);
  await s.grade();
  assert.deepEqual(s.sent(REVIEW), []);
  assert.equal((await s.states()).at(-1), `${asked.request} waiting round-open`);
  await s.settle(running.reservation_id);
  assert.deepEqual(s.sent(REVIEW).map((d) => [d.request, d.round]), [[asked.request, "2"]]);
});

test("overlapping requests share one round", async () => {
  const s = setup();
  await s.open("sdk-sam");
  // Asked while the initial review is pending: it joins that round.
  assert.equal((await s.comment("sdk-sam", "@claude review")).outcome, "coalesced");
  const label = await s.label("giant-gina");
  await s.wait(QUIET);
  await s.grade();
  const [first, ...more] = s.sent(REVIEW);
  assert.equal(more.length, 0);
  await s.review(first);
  await s.wait(QUIET);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.deepEqual(await s.rounds(), ["auto"]);
  assert.deepEqual(await s.states(), ["auto done finished", `${label} done coalesced`]);
  // The round is over, so the next comment is a new request.
  assert.equal((await s.comment("sdk-sam", "@claude review")).outcome, "intent");
  assert.equal(s.sent(REVIEW).length, 1);
});

test("two requests stored before either starts still open one round", async () => {
  const s = setup();
  s.pull(PR, "sdk-sam");
  const asked = await s.comment("sdk-sam", "@claude review");
  await s.event("opened"); // delivered late
  await s.wait(QUIET);
  await s.grade();
  assert.equal(s.sent(REVIEW).length, 1);
  const states = await s.states();
  assert.equal(states.length, 2);
  assert.equal(states.filter((x) => /done coalesced$/.test(x)).length, 1, states.join());
  // A request joined to a finished round does not block the next one.
  const [inputs] = s.gh.dispatches.filter((d) => d.workflow === REVIEW).map((d) => d.inputs);
  await s.review(inputs);
  await s.wait(MIN);
  const next = await s.comment("sdk-sam", "@claude review");
  assert.equal(next.outcome, "intent");
  assert.notEqual(next.request, asked.request);
  assert.equal(s.sent(REVIEW).length, 1);
});

test("a request made between the review and the challenge joins the open round", async () => {
  const s = setup();
  await s.graded("sdk-sam", {level: 3});
  const [first] = s.sent(REVIEW);
  const rid = await s.pay(first, "review");
  // No job runs at this moment: the challenge has not reserved yet.
  assert.equal((await s.comment("sdk-sam", "@claude review")).outcome, "coalesced");
  await s.label("giant-gina");
  await s.wait(MIN);
  const challenge = await s.pay(first, "challenge");
  await s.publish(first, "docs-review", REVIEW, {
    reservation_ids: [rid, challenge],
    review: {provider: "claude", round: 1, coverage: ["language", "logic", "challenge"], thread_ids: []}
  });
  // The result is out, so the next comment is a new request, even before the next tick.
  assert.equal((await s.comment("sdk-sam", "@claude review")).outcome, "intent");
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW).map((d) => d.round), ["2"]);
});

// Three jobs of other PRs hold every slot.
async function fillSlots(s) {
  for (const pr of [31, 32, 33]) {
    s.pull(pr, "sdk-sam");
    assert.equal((await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)})).body.state, "allowed");
  }
}

test("a request cancelled by a close or a push never runs, queued or on its way", async () => {
  const cancel = {
    close: async (s) => {
      s.gh.state.pulls[PR].state = "closed";
      await s.event("closed");
      s.gh.state.pulls[PR].state = "open";
      await s.event("reopened");
    },
    "push and back": async (s) => {
      await s.push(0xa1);
      await s.push(PR);
    }
  };
  for (const [name, act] of Object.entries(cancel)) {
    for (const queued of [true, false]) {
      const s = setup();
      await s.reviewed("sdk-sam");
      await s.comment("sdk-sam", "@claude review");
      const [old] = s.sent(REVIEW);
      if (queued) {
        await fillSlots(s);
        assert.equal((await s.reserve(old, "review")).state, "queued");
      }
      await act(s);
      const asked = await s.comment("sdk-sam", "@claude review");
      assert.equal(asked.outcome, "intent", name);
      if (!queued) assert.deepEqual(await s.reserve(old, "review"), {state: "refused", reason: "already-ran"}, name);
      await s.wait(30 * MIN); // the slots have freed
      const sent = s.sent(REVIEW);
      assert.deepEqual([...new Set(sent.map((d) => d.request))], [asked.request], name);
      await s.review(sent.at(-1));
      assert.deepEqual(await s.rounds(), ["auto", asked.request], name);
    }
  }
});

test("an initial review that was given up is asked for again by reopening, once", async () => {
  const s = setup();
  await s.graded("sdk-sam");
  await s.wait(40 * MIN);
  await s.wait(10 * MIN);
  await s.wait(10 * MIN);
  await s.wait(10 * MIN);
  assert.deepEqual(await s.states(), ["auto done not-started"]);
  s.sent(REVIEW);
  await s.event("reopened");
  await s.event("reopened");
  await s.wait(MIN);
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
});

test("a review run by hand is refused: no request, one still waiting, another actor or a moved head", async () => {
  const s = setup({strict: true});
  s.pull(PR, "sdk-sam");
  const refused = async (inputs, reason, why) =>
    assert.deepEqual(await s.reserve(inputs, "review"), {state: "refused", reason}, why);
  await refused(AUTO, "not-trusted", "no recorded request");
  await s.event("opened");
  await refused(AUTO, "not-trusted", "still waiting");
  await s.wait(QUIET);
  await s.grade();
  const [job] = s.sent(REVIEW);
  await refused({...job, request: "comment:999", actor: ID["sdk-sam"]}, "not-trusted", "a request nobody made");
  await refused({...job, sha: sha(0x99)}, "stale-commit", "another head");
  assert.deepEqual(await s.rounds(), []);
  await s.review(job);

  await s.wait(MIN);
  await s.comment("sdk-sam", "@claude review");
  const [asked] = s.sent(REVIEW);
  await refused({...asked, actor: ID["giant-gina"]}, "not-trusted", "another actor");
  assert.equal((await s.reserve(asked, "review")).state, "allowed");
});

test("a force-push back to an approved, graded head starts over: quiet again and a fresh approval", async () => {
  const s = setup();
  await s.open("outside-olly", {fork: true});
  await s.wait(QUIET);
  await s.comment("maintainer-mo", "/docs-ai approve");
  await s.grade();
  const [old] = s.sent(REVIEW);
  await s.push(0xb1);
  await s.push(PR);
  // The request starts over, so the job sent before the push no longer counts.
  assert.deepEqual(await s.reserve(old, "review"), {state: "refused", reason: "not-trusted"});
  await s.wait(QUIET);
  assert.deepEqual(s.sent(REVIEW), []);
  await s.push(0xb2);
  await s.push(PR);
  await s.comment("maintainer-mo", "/docs-ai approve");
  await s.wait(9 * MIN);
  assert.deepEqual(s.sent(REVIEW), [], "the quiet period counts from the last push");
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
});

test("an approved writer gets three rounds, then one per giant's review-again event", async () => {
  const s = setup();
  await s.reviewed("writer-wren");
  for (const round of ["2", "3"]) {
    assert.equal((await s.comment("writer-wren", "@claude review")).outcome, "intent");
    const [inputs] = s.sent(REVIEW);
    assert.equal(inputs.round, round);
    await s.review(inputs);
    await s.wait(MIN);
  }
  assert.equal((await s.comment("writer-wren", "@claude review")).reason, "counter-limit");
  // Only a giant's label counts, and each event once.
  await s.label("maintainer-mo");
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  const label = await s.label("giant-gina", {delivery: "again-1"});
  await s.relabel(Number(label.slice(6)), {delivery: "again-1"});
  await s.relabel(Number(label.slice(6)), {delivery: "again-2"});
  await s.wait();
  const [fourth, ...more] = s.sent(REVIEW);
  assert.deepEqual([fourth.request, fourth.round, more.length], [label, "4", 0]);
  await s.review(fourth);
  await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  assert.equal((await s.comment("writer-wren", "@claude review")).reason, "counter-limit");
});

test("review-again on a draft or an older head asks for nothing", async () => {
  const s = setup();
  await s.reviewed("writer-wren");
  s.gh.state.pulls[PR].draft = true;
  await s.label("giant-gina");
  s.gh.state.pulls[PR].draft = false;
  const old = s.gh.state.pulls[PR].head_sha;
  s.gh.state.issue_events[90] = {pr: PR, actor: "giant-gina", label: "review-again"};
  s.gh.state.pulls[PR].head_sha = sha(0x99);
  await s.deliver("pull_request", {
    action: "labeled",
    label: {name: "review-again"},
    sender: {id: Number(ID["giant-gina"]), login: "giant-gina"},
    pull_request: {number: PR, head: {sha: old}}
  });
  assert.deepEqual(await s.states(), ["auto done finished"]);
});

test("the Kinde team is limited by the PR budget only", async () => {
  const s = setup();
  await s.reviewed("sdk-sam");
  for (let round = 2; round <= 10; round++) {
    await s.comment("sdk-sam", "@claude review");
    const [inputs] = s.sent(REVIEW);
    assert.equal(inputs.round, String(round));
    await s.review(inputs);
    await s.wait(MIN);
  }
  await s.db.prepare("UPDATE runs SET charged_usd_micros = 19000000 WHERE pr = ?1 AND round = 1").bind(PR).run();
  await s.comment("sdk-sam", "@claude review");
  assert.deepEqual(await s.reserve(s.sent(REVIEW)[0], "review"), {state: "refused", reason: "pr-limit"});
  await s.wait(MIN);
  assert.equal((await s.intents()).at(-1).reason, "pr-limit");
  await s.wait(60 * MIN);
  assert.deepEqual(s.sent(REVIEW), []);
});

test("a day limit is asked again later, not given up and not hammered", async () => {
  const s = setup();
  await s.graded("sdk-sam");
  const [inputs] = s.sent(REVIEW);
  await s.db.prepare("UPDATE runs SET charged_usd_micros = 29000000, pr = 99").run();
  assert.equal((await s.reserve(inputs, "review")).reason, "day-limit");
  for (let i = 0; i < 14; i++) await s.wait(MIN);
  assert.deepEqual(s.sent(REVIEW), []);
  await s.db.prepare("UPDATE runs SET charged_usd_micros = 1000").run();
  await s.wait(3 * MIN);
  assert.deepEqual(s.sent(REVIEW), [AUTO]);
});

// --- The level and the SDK check

test("the level sent counts floors and raises, never a code-checked reduction", async () => {
  const s = setup();
  s.gh.state.issue_events[91] = {pr: PR, actor: "giant-gina", label: "product-code-checked"};
  await s.graded("sdk-sam", {level: 2, labels: ["product-code-checked"]});
  assert.equal(s.sent(REVIEW)[0].level, "2");
  const t = setup();
  t.gh.state.issue_events[92] = {pr: PR, actor: "writer-wren", label: "lv5"};
  await t.graded("sdk-sam", {level: 2, labels: ["lv5"]});
  assert.equal(t.sent(REVIEW)[0].level, "5");
});

test("an SDK change gets one SDK check in the same round, from the grade or the path", async () => {
  for (const o of [{sdk: true, level: 1}, {level: 4, sdk_code: true}]) {
    const s = setup();
    await s.graded("sdk-sam", o);
    const {level, ...rest} = AUTO;
    assert.deepEqual(s.sent(REVIEW), [{...AUTO, level: "4"}]);
    const [sdk, ...more] = s.sent(SDK);
    assert.deepEqual([sdk, more.length], [rest, 0]);
    // Whichever job starts first opens the round, and the other joins it.
    const rid = await s.pay(sdk, "sdk-method-check", SDK);
    await s.wait(12 * MIN); // the review was lost: only it is sent again
    assert.deepEqual([s.sent(REVIEW).length, s.sent(SDK).length], [1, 0]);
    await s.pay(rest, "review");
    assert.deepEqual(await s.rounds(), ["auto"]);
    await s.publish(sdk, "docs-sdk-snippets", SDK, {reservation_ids: [rid]});
  }
});

test("an SDK check GitHub would not take is sent once it does", async () => {
  let down = true;
  const s = setup({override: (call) => (down && call.method === "POST" && call.path.includes(SDK) ? {status: 502, body: {}} : undefined)});
  await s.graded("sdk-sam", {sdk: true});
  assert.equal(s.sent(REVIEW).length, 1);
  down = false;
  await s.wait(MIN);
  await s.wait(MIN);
  assert.deepEqual([s.sent(REVIEW).length, s.sent(SDK).length], [0, 1]);
});

// --- From an opened PR to a gate decision, with nothing stored by hand

// Run the gate as docs-gate.yml does on main: its real reconciler and evaluator.
function gate(s) {
  const send = async (method, path, body) => {
    const res = await s.gh.fetch(`https://api.github.com${path}`, {
      method,
      headers: {authorization: "Bearer ghs_workflow"},
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
    return res;
  };
  const rest = async (...call) => (await send(...call)).json();
  const gh = {
    rest,
    logStart: async (path) => (await send("GET", path)).text(),
    graphql: async (query, variables) => (await rest("POST", "/graphql", {query, variables})).data
  };
  const ledger = gateLedger({url: "https://ledger.test", token: async () => s.oidc(GATE), fetch: s.ledgerFetch});
  let n = 0;
  return async () => {
    s.clock.t += 1000;
    const policy = loadPolicy(s.gh.state.files[".github/docs-ai-policy.yml"]);
    const res = await reconcile({gh, ledger, repo: REPO, pr: PR, policy, now: () => s.clock.t, newId: () => `ev-${++n}`});
    assert.equal(res.posted.status, 200, JSON.stringify(res.posted.body));
    const {level, mode, verdict, reasons} = res.decision;
    return {level, mode, verdict, reasons};
  };
}

const FACTS = {
  files: [{filename: PAGE, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1 +1 @@\n-old\n+new"}],
  reviews: [],
  threads: {}
};
const ciGreen = (s) => {
  s.gh.state.runs = {[sha(PR)]: {"validate-links.yml": "success", "check-for-duplicate-page-ids.yml": "success"}};
};
const gateCheck = (s) => s.gh.checkRuns.filter((c) => c.name === "docs-gate").at(-1);

test("end to end: a team PR is opened, graded, reviewed once and reaches a gate decision in report mode", async () => {
  const s = setup();
  ciGreen(s);
  const evaluate = gate(s);
  await s.open("sdk-sam", structuredClone(FACTS));
  const early = await evaluate();
  assert.deepEqual([early.verdict, early.reasons], ["hold", ["grade"]]);
  await s.wait(QUIET);
  await s.grade({level: 2});
  assert.equal((await evaluate()).reasons.includes("review"), true, "held for the review the ledger has just started");

  const [inputs, ...more] = s.sent(REVIEW);
  assert.deepEqual([inputs, more], [{...AUTO, level: "2"}, []]);
  await s.review(inputs);
  // Publishing the evidence asked for the gate.
  assert.equal(s.sent(GATE).at(-1).pr, String(PR));
  const HELD = {level: 2, mode: "report", verdict: "hold", reasons: ["giant", "rendered"]};
  assert.deepEqual(await evaluate(), HELD, "the review and CI are settled");
  assert.equal(gateCheck(s).conclusion, "neutral", "report mode never blocks a merge");

  // The free rendered check and a giant's approval are all that was left.
  await s.publish(inputs, "docs-rendered", "docs-rendered-post.yml", {}, "workflow_run");
  s.gh.state.pulls[PR].reviews.push({id: 900, user: "giant-gina", state: "APPROVED", sha: sha(PR), at: iso(s.clock.t)});
  assert.deepEqual(await evaluate(), {...HELD, verdict: "pass", reasons: []});
  assert.equal(gateCheck(s).conclusion, "neutral");

  // Hours of reconciliation later: one grade, one review, one round.
  for (let i = 0; i < 24; i++) {
    await s.wait(5 * MIN);
    await evaluate();
  }
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW), s.sent(SDK)], [[], [], []]);
  assert.deepEqual(await s.rounds(), ["auto"]);
  assert.equal(await s.spent(), 2 * 18000);
});

test("end to end: an outsider's PR spends $0 until /docs-ai approve, then gets one grade and one review", async () => {
  const s = setup();
  ciGreen(s);
  const evaluate = gate(s);
  await s.open("outside-olly", {fork: true, ...structuredClone(FACTS)});
  for (let i = 0; i < 24; i++) {
    await s.wait(5 * MIN);
    assert.equal((await evaluate()).verdict, "hold");
  }
  // Neither the author nor a passer-by can release it.
  assert.equal((await s.comment("outside-olly", "/docs-ai approve")).outcome, "rejected");
  assert.equal((await s.comment("triage-tia", "/docs-ai approve")).outcome, "rejected");
  assert.equal((await s.comment("outside-olly", "@claude review")).outcome, "rejected");
  await s.wait(MIN);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW), s.sent(SDK)], [[], [], []]);
  assert.equal(await s.spent(), 0);
  assert.equal(await s.db.prepare("SELECT COUNT(*) AS n FROM runs").first("n"), 0);

  assert.equal((await s.comment("maintainer-mo", "/docs-ai approve")).outcome, "approved");
  await s.grade({level: 1});
  const [inputs, ...more] = s.sent(REVIEW);
  assert.deepEqual([inputs, more], [AUTO, []]);
  await s.review(inputs);
  assert.deepEqual(await evaluate(), {level: 1, mode: "report", verdict: "hold", reasons: ["giant", "rendered"]});
  assert.equal(gateCheck(s).conclusion, "neutral");
  await s.wait(60 * MIN);
  assert.deepEqual([s.sent(GRADE), s.sent(REVIEW)], [[], []]);
  assert.equal(await s.spent(), 2 * 18000);
});

test("a queued job redeems its entry even if its request went back to waiting", async () => {
  const s = setup({strict: true});
  await s.open("sdk-sam");
  await s.wait(QUIET);
  await s.grade();
  const [job] = s.sent(REVIEW);
  // Three other jobs hold every slot, so this one queues.
  for (const pr of [31, 32, 33]) {
    await s.db
      .prepare(
        `INSERT INTO runs (reservation_id, pr, expires_at, scope, repo, sha, kind, request, unit, attempt,
           author, policy_revision, requested_model, max_usd_micros, charged_usd_micros, day, month, started_at)
         SELECT 'rsv_' || ?1, ?1, ?2, scope, repo, sha, kind, request, unit, attempt,
           author, policy_revision, requested_model, max_usd_micros, 1, day, month, started_at FROM runs LIMIT 1`
      )
      .bind(pr, iso(s.clock.t + 20 * MIN))
      .run();
  }
  const queued = await s.reserve(job, "review");
  assert.equal(queued.state, "queued", JSON.stringify(queued));
  // Another job of the same request was refused, and a drain set it to wait.
  await s.db.prepare("UPDATE review_intents SET state = 'waiting'").run();
  assert.equal((await s.reserve(job, "review")).reason, "not-trusted", "not without its entry");
  await s.wait(21 * MIN);
  const again = s.sent(REVIEW).find((i) => i.queue_id === queued.queue_id);
  assert.ok(again, "dispatched when a slot frees");
  assert.equal((await s.reserve(again, "review")).state, "allowed");
});
