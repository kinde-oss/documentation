import {test} from "node:test";
import assert from "node:assert/strict";
import {createReplayBudget, liveSpend} from "../reserve.mjs";
import {KIND_WORKFLOWS, ACTIONS_WORKFLOWS} from "../routes.mjs";
import worker from "../index.mjs";
import {MIN, T0, policy, sha} from "./harness.mjs";
import {
  GIANT_TOKEN,
  ID,
  PROMPT,
  WRITER_TOKEN,
  opusCall,
  request,
  service,
  settlement
} from "./service.mjs";

const GRADE = "docs-grade.yml";
const REVIEW = "docs-review.yml";
const COMMANDS = "docs-ai-commands.yml";

async function runRow(db, id) {
  return db.prepare("SELECT * FROM runs WHERE reservation_id = ?1").bind(id).first();
}

test("the Worker entry is a fetch handler plus a scheduled handler", () => {
  assert.equal(typeof worker.fetch, "function");
  assert.equal(typeof worker.scheduled, "function");
  // Every Actions job workflow calls the ledger when dispatched. docs-grade.yml
  // also records grade intents on PR events, and may not reserve from one (below).
  for (const file of Object.values(KIND_WORKFLOWS)) {
    const events =
      file === GRADE ? ["workflow_dispatch", "pull_request_target"] : ["workflow_dispatch"];
    assert.deepEqual(ACTIONS_WORKFLOWS[file], events);
  }
  assert.ok(!Object.hasOwn(KIND_WORKFLOWS, "product-check"), "product checks never run in Actions");
});

test("a live reservation through OIDC is allowed and records the prompt revision", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  const res = await s.call("POST", "/v1/reserve", {body: request(1), as: s.oidc(GRADE)});
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ["max_usd_micros", "reservation_id", "state"]);
  assert.equal(res.body.state, "allowed");
  assert.equal(res.body.max_usd_micros, policy.jobs.grade.max_usd_micros);
  const row = await runRow(s.db, res.body.reservation_id);
  assert.equal(row.prompt_revision, PROMPT);
  assert.equal(row.requested_model, "claude-opus-5-5");
  assert.equal(row.author, ID["sdk-sam"]);
  assert.equal(row.policy_revision, policy.revision);
  assert.equal(s.jwksFetches(), 1);
});

test("callers are bound to their own work", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  const reserve = (body, as) => s.call("POST", "/v1/reserve", {body, as});

  assert.deepEqual(await reserve(request(1)), {
    status: 401,
    body: {state: "refused", reason: "not-trusted"}
  });
  assert.equal((await reserve(request(1), "not-a-token")).status, 401);
  // A grade reserved from the review workflow, from a branch or from the
  // grade workflow's PR-event job, is refused.
  assert.equal((await reserve(request(1), s.oidc(REVIEW))).status, 403);
  assert.equal((await reserve(request(1), s.oidc(GRADE, "pull_request_target"))).status, 403);
  const branch = `kinde-oss/documentation/.github/workflows/${GRADE}@refs/heads/x`;
  const fromBranch = s.oidc(GRADE, "workflow_dispatch", {
    ref: "refs/heads/x",
    workflow_ref: branch,
    job_workflow_ref: branch
  });
  assert.equal((await reserve(request(1), fromBranch)).status, 403);
  // Product checks only from a giant's machine; a giant's machine only product checks.
  const product = request(1, {kind: "product-check"});
  assert.equal((await reserve(product, s.oidc(GRADE))).status, 403);
  assert.equal((await reserve(request(1), GIANT_TOKEN)).status, 403);
  assert.equal((await reserve(product, WRITER_TOKEN)).status, 403, "not a giant");
  assert.equal((await reserve(product, GIANT_TOKEN)).body.state, "allowed");
  // The request must name this repository and carry a prompt revision.
  assert.equal((await reserve(request(2, {repo: "kinde-oss/other"}), s.oidc(GRADE))).status, 400);
  const {prompt_revision: _, ...bare} = request(1);
  assert.equal((await reserve(bare, s.oidc(GRADE))).status, 400);
  assert.equal(
    (await reserve(request(1, {prompt_revision: "sha256:xyz"}), s.oidc(GRADE))).status,
    400
  );
  assert.equal((await reserve(request(1, {model: "claude-opus-5-5"}), s.oidc(GRADE))).status, 400);
});

test("the off switch, policy and GitHub are read live and fail closed", async () => {
  let failPulls = false;
  const s = service({
    override: (call) =>
      failPulls && call.path.includes("/pulls/") ? {status: 502, body: {}} : undefined
  });
  s.pull(1, "sdk-sam");
  const reserve = () => s.call("POST", "/v1/reserve", {body: request(1), as: s.oidc(GRADE)});

  s.gh.state.variables.DOCS_AI_PAUSED = "true";
  assert.deepEqual((await reserve()).body, {state: "refused", reason: "paused"});
  s.gh.state.variables.DOCS_AI_PAUSED = "";
  delete s.gh.state.files[".github/docs-ai-policy.yml"];
  assert.deepEqual((await reserve()).body, {state: "refused", reason: "budget-unverified"});
  s.gh.state.files[".github/docs-ai-policy.yml"] = "model: claude-opus-latest\n";
  assert.deepEqual((await reserve()).body, {state: "refused", reason: "budget-unverified"});
  s.gh.state.files[".github/docs-ai-policy.yml"] = (await import("./service.mjs")).POLICY_TEXT;
  failPulls = true;
  assert.deepEqual((await reserve()).body, {state: "refused", reason: "ledger-unavailable"});
  failPulls = false;
  assert.equal((await reserve()).body.state, "allowed");
});

test("a job for a head that is no longer current is refused", async () => {
  const s = service();
  s.pull(1, "sdk-sam", {head_sha: sha(99)});
  s.pull(2, "sdk-sam", {state: "closed"});
  for (const pr of [1, 2]) {
    const res = await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)});
    assert.deepEqual(res.body, {state: "refused", reason: "stale-commit"});
  }
});

test("the requester is read from the comment or label event on GitHub", async () => {
  const s = service();
  s.pull(1, "writer-wren");
  s.gh.state.comments[501] = {author: "writer-wren", pr: 1, body: "@claude review"};
  s.gh.state.comments[502] = {author: "writer-wren", pr: 2, body: "@claude review"};
  s.gh.state.issue_events[601] = {actor: "giant-gina", pr: 1, label: "review-again"};
  s.gh.state.issue_events[602] = {actor: "giant-gina", pr: 1, label: "documentation"};
  const review = (o) =>
    s.call("POST", "/v1/reserve", {
      body: request(1, {kind: "review", round: 1, ...o}),
      as: s.oidc(REVIEW)
    });

  assert.equal(
    (await review({request: "comment:502", actor: ID["writer-wren"]})).body.reason,
    "invalid-request",
    "a comment on another PR"
  );
  assert.equal(
    (await review({request: "comment:501", actor: ID["giant-gina"]})).body.reason,
    "invalid-request",
    "the actor must be the comment's author"
  );
  assert.equal(
    (await review({request: "label:602", actor: ID["giant-gina"]})).body.reason,
    "invalid-request",
    "only a review-again label event"
  );
  assert.equal(
    (await review({request: "comment:501", actor: ID["writer-wren"]})).body.state,
    "allowed"
  );
});

test("an outside author needs a maintainer's approval for each head", async () => {
  const s = service();
  s.pull(1, "outside-olly");
  const reserve = () => s.call("POST", "/v1/reserve", {body: request(1), as: s.oidc(GRADE)});
  const approve = (o = {}, as = s.oidc(COMMANDS, "issue_comment")) =>
    s.call("POST", "/v1/approve", {
      body: {
        v: 1,
        repo: "kinde-oss/documentation",
        pr: 1,
        sha: sha(1),
        actor: ID["maintainer-mo"],
        comment_id: "701",
        ...o
      },
      as
    });
  s.gh.state.comments[701] = {author: "maintainer-mo", pr: 1, body: "/docs-ai approve"};
  s.gh.state.comments[702] = {author: "outside-olly", pr: 1, body: "/docs-ai approve"};
  s.gh.state.comments[703] = {author: "triage-tia", pr: 1, body: "/docs-ai approve"};
  s.gh.state.comments[704] = {author: "maintainer-mo", pr: 1, body: "looks fine"};

  assert.deepEqual((await reserve()).body, {state: "refused", reason: "awaiting-approval"});
  assert.equal((await approve({}, s.oidc(GRADE))).status, 403, "only the commands workflow");
  assert.equal(
    (await approve({actor: ID["outside-olly"], comment_id: "702"})).body.reason,
    "not-trusted",
    "the PR's author"
  );
  assert.equal(
    (await approve({actor: ID["triage-tia"], comment_id: "703"})).body.reason,
    "not-trusted",
    "no Write role"
  );
  assert.equal((await approve({comment_id: "704"})).body.reason, "invalid-request");
  assert.equal((await approve({actor: ID["giant-gina"]})).body.reason, "invalid-request");
  assert.equal((await approve({sha: sha(98)})).body.reason, "stale-commit");

  const ok = await approve();
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, {
    v: 1,
    repo: "kinde-oss/documentation",
    pr: 1,
    sha: sha(1),
    actor: ID["maintainer-mo"],
    comment_id: "701",
    approved_at: new Date(T0).toISOString()
  });
  assert.equal((await reserve()).body.state, "allowed");

  // A push needs approval again.
  s.pull(1, "outside-olly", {head_sha: sha(77)});
  const pushed = await s.call("POST", "/v1/reserve", {
    body: request(1, {sha: sha(77)}),
    as: s.oidc(GRADE)
  });
  assert.deepEqual(pushed.body, {state: "refused", reason: "awaiting-approval"});
});

test("a fourth job is queued, then dispatched with its queue ID when a slot frees", async () => {
  const s = service();
  const allowed = [];
  for (const pr of [1, 2, 3]) {
    s.pull(pr, "sdk-sam");
    const res = await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)});
    allowed.push(res.body.reservation_id);
  }
  s.pull(4, "sdk-sam");
  const fourth = await s.call("POST", "/v1/reserve", {body: request(4), as: s.oidc(GRADE)});
  assert.equal(fourth.body.state, "queued");
  assert.match(fourth.body.queue_id, /^q_/);
  assert.equal(s.gh.dispatches.length, 0);

  const settled = await s.call("POST", "/v1/settle", {
    body: settlement(allowed[0]),
    as: s.oidc(GRADE)
  });
  assert.equal(settled.status, 200);
  assert.deepEqual(s.gh.dispatches, [
    {
      workflow: GRADE,
      ref: "main",
      inputs: {pr: "4", sha: sha(4), request: "auto", queue_id: fourth.body.queue_id}
    }
  ]);
  // The dispatched run redeems its lease once.
  const redeem = (o = {}) =>
    s.call("POST", "/v1/reserve", {
      body: request(4, {queue_id: fourth.body.queue_id, ...o}),
      as: s.oidc(GRADE)
    });
  assert.equal((await redeem()).body.state, "allowed");
  assert.equal((await redeem()).body.reason, "already-ran");
});

test("a queued review-workflow job is dispatched with its kind; single-kind workflows get none", async () => {
  const s = service();
  const allowed = [];
  for (const pr of [1, 2, 3]) {
    s.pull(pr, "sdk-sam");
    const res = await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)});
    allowed.push(res.body.reservation_id);
  }
  s.pull(4, "sdk-sam");
  const queued = await s.call("POST", "/v1/reserve", {
    body: request(4, {kind: "review", round: 1}),
    as: s.oidc(REVIEW)
  });
  assert.equal(queued.body.state, "queued");
  await s.call("POST", "/v1/settle", {body: settlement(allowed[0]), as: s.oidc(GRADE)});
  assert.deepEqual(s.gh.dispatches, [
    {
      workflow: REVIEW,
      ref: "main",
      inputs: {
        pr: "4",
        sha: sha(4),
        request: "auto",
        queue_id: queued.body.queue_id,
        kind: "review",
        round: "1"
      }
    }
  ]);
});

test("the minute tick dispatches nothing while paused and resumes on unpause", async () => {
  const s = service();
  for (const pr of [1, 2, 3, 4]) {
    s.pull(pr, "sdk-sam");
    await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)});
  }
  s.gh.state.variables.DOCS_AI_PAUSED = "1";
  // The runners are lost: their slots free after timeout plus five minutes.
  s.clock.t += (policy.jobs.grade.minutes + 5) * MIN + 1;
  await s.tick();
  assert.equal(s.gh.dispatches.length, 0);
  s.gh.state.variables.DOCS_AI_PAUSED = "";
  await s.tick();
  assert.equal(s.gh.dispatches.length, 1);
  await s.tick();
  assert.equal(s.gh.dispatches.length, 1, "the lease holds; no second dispatch");
});

test("a giant's machine claims its own queued product check", async () => {
  const s = service();
  const ids = [];
  for (const pr of [1, 2, 3]) {
    s.pull(pr, "sdk-sam");
    ids.push(
      (await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)})).body
        .reservation_id
    );
  }
  s.pull(5, "sdk-sam");
  const product = request(5, {kind: "product-check"});
  const queued = await s.call("POST", "/v1/reserve", {body: product, as: GIANT_TOKEN});
  assert.equal(queued.body.state, "queued");
  const claim = (as, body = {queue_id: queued.body.queue_id}) =>
    s.call("POST", "/v1/claim", {body, as});

  assert.equal((await claim(s.oidc(GRADE))).status, 403, "Actions never claims");
  assert.equal((await claim(WRITER_TOKEN)).status, 403);
  assert.equal(
    (await claim(GIANT_TOKEN, {queue_id: queued.body.queue_id, as: "replay"})).status,
    400
  );
  assert.deepEqual((await claim(GIANT_TOKEN)).body, {
    state: "queued",
    queue_id: queued.body.queue_id
  });

  await s.call("POST", "/v1/settle", {body: settlement(ids[0]), as: s.oidc(GRADE)});
  assert.equal(s.gh.dispatches.length, 0, "a product check is never dispatched to Actions");
  const leased = await claim(GIANT_TOKEN);
  assert.equal(leased.body.state, "leased");
  assert.equal(leased.body.queued.kind, "product-check");
  const run = await s.call("POST", "/v1/reserve", {
    body: {...product, queue_id: queued.body.queue_id},
    as: GIANT_TOKEN
  });
  assert.equal(run.body.state, "allowed");
  // Only a giant may settle it.
  const done = settlement(run.body.reservation_id);
  assert.equal((await s.call("POST", "/v1/settle", {body: done, as: s.oidc(GRADE)})).status, 403);
  assert.equal((await s.call("POST", "/v1/settle", {body: done, as: GIANT_TOKEN})).status, 200);
});

test("settlement is idempotent, conflicts fail and unknown usage holds the full cap", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  s.pull(2, "sdk-sam");
  const a = (await s.call("POST", "/v1/reserve", {body: request(1), as: s.oidc(GRADE)})).body;
  const b = (await s.call("POST", "/v1/reserve", {body: request(2), as: s.oidc(GRADE)})).body;
  const settle = (body, as = s.oidc(GRADE)) => s.call("POST", "/v1/settle", {body, as});

  const first = await settle(settlement(a.reservation_id));
  assert.deepEqual(first, {status: 200, body: settlement(a.reservation_id)});
  assert.deepEqual(await settle(settlement(a.reservation_id)), first);
  assert.equal((await settle(settlement(a.reservation_id, {outcome: "failed"}))).status, 409);
  assert.equal((await settle(settlement(a.reservation_id), s.oidc(REVIEW))).status, 403);
  assert.equal(
    (await settle(settlement(`rsv_${"0".repeat(8)}-0000-4000-8000-${"9".repeat(12)}`))).status,
    404
  );
  assert.equal((await settle({...settlement(b.reservation_id), extra: 1})).status, 400);

  const unknown = settlement(b.reservation_id, {
    used_usd_micros: null,
    calls: null,
    outcome: "timed-out"
  });
  assert.equal((await settle(unknown)).status, 200);
  const row = await runRow(s.db, b.reservation_id);
  assert.equal(row.charged_usd_micros, policy.jobs.grade.max_usd_micros);
  assert.equal((await runRow(s.db, a.reservation_id)).charged_usd_micros, 18000);
});

test("G31: a response from another model is charged, rejected and pauses the job", async () => {
  const s = service();
  s.pull(1, "writer-wren");
  s.gh.state.comments[801] = {author: "writer-wren", pr: 1, body: "@claude review"};
  const reserve = (o) =>
    s.call("POST", "/v1/reserve", {
      body: request(1, {kind: "review", round: 1, ...o}),
      as: s.oidc(REVIEW)
    });
  const first = (await reserve({})).body;
  assert.equal(first.state, "allowed");

  const wrong = [opusCall(), opusCall({model_id: "claude-sonnet-5", input: 50000, output: 4000})];
  // Evidence from it can never pass: success is refused outright.
  const asSuccess = settlement(first.reservation_id, {used_usd_micros: 0, calls: wrong});
  const rejected = await s.call("POST", "/v1/settle", {body: asSuccess, as: s.oidc(REVIEW)});
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, "invalid-settlement");

  const failed = {...asSuccess, outcome: "failed"};
  assert.equal(
    (await s.call("POST", "/v1/settle", {body: failed, as: s.oidc(REVIEW)})).status,
    200
  );
  const row = await runRow(s.db, first.reservation_id);
  // Charged at the metered usage of every call, including the mismatched one.
  assert.equal(row.charged_usd_micros, 18000 + 50000 * 4 + 4000 * 20);
  assert.equal(row.outcome, "failed");

  // Paused: no retry, no new request for the same job on this PR.
  assert.deepEqual((await reserve({attempt: 2})).body, {state: "refused", reason: "model"});
  assert.deepEqual(
    (await reserve({request: "comment:801", actor: ID["writer-wren"], round: 2})).body,
    {state: "refused", reason: "model"}
  );
  // Other jobs on the PR are not paused.
  const grade = await s.call("POST", "/v1/reserve", {body: request(1), as: s.oidc(GRADE)});
  assert.equal(grade.body.state, "allowed");
});

test("G31: a giant's regrade clears the pause for that job; another mismatch pauses it again", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  const mismatch = async (rid) =>
    s.call("POST", "/v1/settle", {
      body: settlement(rid, {outcome: "failed", calls: [opusCall({model_id: "claude-other"})]}),
      as: s.oidc(GRADE)
    });
  const reserve = (o) =>
    s.call("POST", "/v1/reserve", {body: request(1, o), as: s.oidc(GRADE)}).then((r) => r.body);
  const regrade = async (id) => {
    s.clock.t += MIN;
    s.gh.state.comments[id] = {author: "giant-gina", pr: 1, body: "/docs-ai regrade"};
    const {body} = await s.call("POST", "/v1/commands", {
      body: {v: 1, repo: "kinde-oss/documentation", pr: 1, comment_id: String(id)},
      as: s.oidc(COMMANDS, "issue_comment")
    });
    assert.equal(body.outcome, "intent");
    return {request: `comment:${id}`, actor: ID["giant-gina"]};
  };
  await mismatch((await reserve({})).reservation_id);
  assert.deepEqual(await reserve({attempt: 2}), {state: "refused", reason: "model"});
  const first = await reserve(await regrade(811));
  assert.equal(first.state, "allowed", JSON.stringify(first));
  await mismatch(first.reservation_id);
  assert.deepEqual(await reserve({attempt: 2}), {state: "refused", reason: "model"});
  assert.equal((await reserve(await regrade(812))).state, "allowed");
});

test("bad tokens cost GitHub little: refusals are remembered, unknown keys refetched once a minute", async () => {
  const s = service();
  const checks = () => s.gh.calls.filter((c) => c.path.startsWith("/applications/")).length;
  const report = (as) => s.call("GET", "/v1/report?from=x&to=y", {as}).then((r) => r.status);
  for (let n = 0; n < 3; n++) assert.equal(await report("ghu_madeUp"), 401);
  assert.equal(checks(), 1, "asked GitHub once");
  assert.equal(await report("not-a-user-token"), 401);
  assert.equal(checks(), 1, "the wrong kind of token is never sent to GitHub");
  s.clock.t += 6 * MIN;
  assert.equal(await report("ghu_madeUp"), 401);
  assert.equal(checks(), 2, "asked again after five minutes");

  await s.call("GET", "/v1/report", {as: s.oidc(GRADE)});
  assert.equal(s.jwksFetches(), 1);
  const [, claims, signature] = s.oidc(GRADE).split(".");
  const header = Buffer.from(JSON.stringify({alg: "RS256", typ: "JWT", kid: "nobody"})).toString("base64url");
  const forged = [header, claims, signature].join(".");
  for (let n = 0; n < 3; n++) assert.equal(await report(forged), 401);
  assert.equal(s.jwksFetches(), 1, "the keys are under a minute old");
  s.clock.t += MIN;
  // Callers that arrive together share one fetch.
  assert.deepEqual(await Promise.all([report(forged), report(forged), report(forged)]), [401, 401, 401]);
  assert.equal(await report(forged), 401);
  assert.equal(s.jwksFetches(), 2);
});

test("the report returns runs with model, usage and prompt revision, and the queue", async () => {
  const s = service();
  const ids = [];
  for (const pr of [1, 2, 3, 4]) {
    s.pull(pr, "sdk-sam");
    ids.push((await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)})).body);
    s.clock.t += MIN;
  }
  await s.call("POST", "/v1/settle", {body: settlement(ids[0].reservation_id), as: s.oidc(GRADE)});
  const from = new Date(T0).toISOString();
  const to = new Date(T0 + 60 * MIN).toISOString();
  const report = (as, q = `from=${from}&to=${to}`) => s.call("GET", `/v1/report?${q}`, {as});

  assert.equal((await report(s.oidc(GRADE))).status, 403);
  assert.equal((await report(WRITER_TOKEN)).status, 403);
  assert.equal((await report(GIANT_TOKEN, `from=${to}&to=${from}`)).status, 400);
  assert.equal((await report(GIANT_TOKEN, "from=yesterday&to=today")).status, 400);
  const alerts = await report(s.oidc("docs-ai-alerts.yml", "schedule"));
  assert.equal(alerts.status, 200);

  const {body} = await report(GIANT_TOKEN);
  assert.deepEqual(Object.keys(body).sort(), ["decisions", "queue", "runs"]);
  assert.equal(body.runs.length, 3, "one settled run and two still open");
  const settled = body.runs.find((r) => r.reservation_id === ids[0].reservation_id);
  assert.equal(settled.prompt_revision, PROMPT);
  assert.equal(settled.requested_model, "claude-opus-5-5");
  assert.deepEqual(settled.settlement, settlement(ids[0].reservation_id));
  assert.equal(settled.charged_usd_micros, 18000);
  assert.equal(body.runs.filter((r) => r.settlement === null).length, 2, "open runs included");
  assert.equal(body.queue.length, 1, "the fourth job, leased and dispatched");
  assert.ok(body.queue[0].lease_until);
  assert.deepEqual(body.decisions, []);

  // Before the range: nothing.
  const early = await report(
    GIANT_TOKEN,
    `from=${new Date(T0 - 60 * MIN).toISOString()}&to=${from}`
  );
  assert.deepEqual(early.body, {runs: [], queue: [], decisions: []});
});

test("the report lists queued work still waiting", async () => {
  const s = service();
  for (const pr of [1, 2, 3, 4]) {
    s.pull(pr, "sdk-sam");
    await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc(GRADE)});
  }
  const from = new Date(T0).toISOString();
  const to = new Date(T0 + MIN).toISOString();
  const {body} = await s.call("GET", `/v1/report?from=${from}&to=${to}`, {as: GIANT_TOKEN});
  assert.equal(body.runs.length, 3);
  assert.equal(body.queue.length, 1);
  assert.equal(body.queue[0].pr, 4);
  assert.equal(body.queue[0].urgent, false);
});

test("replays reserve against their own budget, never the live allowance", async () => {
  const s = service();
  await createReplayBudget(
    s.db,
    {
      budget_id: "replay-2026-12",
      approved_by: ID["giant-gina"],
      limit_usd_micros: 2 * policy.jobs.review.max_usd_micros,
      expires_at: new Date(T0 + 24 * 60 * MIN).toISOString(),
      policy_revision: policy.revision
    },
    {now: () => T0}
  );
  const replay = (o, as = GIANT_TOKEN) =>
    s.call("POST", "/v1/replays/reserve", {
      body: {
        budget_id: "replay-2026-12",
        case_id: "case-1",
        kind: "review",
        unit: "pr",
        attempt: 1,
        prompt_revision: PROMPT,
        ...o
      },
      as
    });
  assert.equal((await replay({}, s.oidc(REVIEW))).status, 403, "never from a live workflow");
  const a = await replay({});
  assert.equal(a.body.state, "allowed");
  assert.equal((await replay({})).body.reason, "already-ran");
  assert.equal((await replay({case_id: "case-2"})).body.state, "allowed");
  assert.equal((await replay({case_id: "case-3"})).body.reason, "replay-limit");
  assert.deepEqual(await liveSpend(s.db, {repo: "kinde-oss/documentation", pr: 1, at: T0}), {
    pr: 0,
    day: 0,
    month: 0
  });
  const done = await s.call("POST", "/v1/settle", {
    body: settlement(a.body.reservation_id),
    as: GIANT_TOKEN
  });
  assert.equal(done.status, 200);
  assert.equal((await runRow(s.db, a.body.reservation_id)).prompt_revision, PROMPT);
});

test("concurrent identical requests reserve once", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  const results = await Promise.all(
    Array.from({length: 20}, () =>
      s.call("POST", "/v1/reserve", {body: request(1), as: s.oidc(GRADE)})
    )
  );
  const states = results.map((r) => r.body.state ?? r.body.reason);
  assert.equal(states.filter((x) => x === "allowed").length, 1, JSON.stringify(states));
});

test("unknown operations answer 404", async () => {
  const s = service();
  assert.equal((await s.call("GET", "/v1/nothing")).status, 404);
  assert.equal((await s.call("GET", "/v1/reserve", {as: GIANT_TOKEN})).status, 404);
});

test("a malformed body or a broken configuration never allows a job", async () => {
  const s = service();
  const res = await s.worker.fetch(
    new Request("https://ledger.test/v1/reserve", {
      method: "POST",
      headers: {authorization: `Bearer ${s.oidc(GRADE)}`},
      body: "{"
    }),
    s.env
  );
  assert.equal(res.status, 400);
  const broken = await s.worker.fetch(
    new Request("https://ledger.test/v1/reserve", {
      method: "POST",
      headers: {authorization: `Bearer ${s.oidc(GRADE)}`},
      body: JSON.stringify(request(1))
    }),
    {...s.env, GITHUB_APP_PRIVATE_KEY: "nope"}
  );
  assert.equal(broken.status, 503);
  assert.deepEqual(await broken.json(), {state: "refused", reason: "ledger-unavailable"});
});
