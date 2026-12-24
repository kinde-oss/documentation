// The gate client against the real Worker entry: reserve, run through the call
// guard with a fake model, settle, and read the report. No network.

import {test} from "node:test";
import assert from "node:assert/strict";
import {createLedgerClient, runAttempt} from "../../client.mjs";
import {createReplayBudget} from "../reserve.mjs";
import {T0, policy} from "./harness.mjs";
import {GIANT_TOKEN, ID, PROMPT, request, service} from "./service.mjs";

// A fake Messages API that answers with `model` and counts calls.
function fakeModel(model = "claude-opus-5-5") {
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    return Response.json({
      type: "message",
      model,
      content: [{type: "text", text: "graded"}],
      usage: {
        input_tokens: 3000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 400
      }
    });
  };
  return {fetch, seen};
}

// What Claude Code does with the base URL: one Messages call per turn.
const claudeCode =
  (turns = 1) =>
  async ({baseUrl}) => {
    for (let i = 0; i < turns; i++) {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {"content-type": "application/json", "x-api-key": "k"},
        body: JSON.stringify({
          model: "claude-opus-5-5",
          max_tokens: 2000,
          messages: [{role: "user", content: "Grade this PR."}]
        })
      });
      if (res.status !== 200) return {succeeded: false};
    }
    return {succeeded: true};
  };

function clients(s) {
  const actions = (workflow) =>
    createLedgerClient({
      url: "https://ledger.test",
      token: async () => s.oidc(workflow),
      fetch: s.ledgerFetch
    });
  const operator = createLedgerClient({
    url: "https://ledger.test",
    token: async () => GIANT_TOKEN,
    fetch: s.ledgerFetch
  });
  return {actions, operator};
}

test("a live job reserves, calls the model through the guard and settles", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  const model = fakeModel();
  const out = await runAttempt({
    ledger: clients(s).actions("docs-grade.yml"),
    policy,
    request: request(1),
    upstream: model.fetch,
    runModel: claudeCode(2)
  });
  assert.equal(out.reserve.state, "allowed");
  assert.equal(model.seen.length, 2);
  assert.equal(out.settlement.outcome, "succeeded");

  const {body} = await s.call(
    "GET",
    `/v1/report?from=${new Date(T0).toISOString()}` + `&to=${new Date(T0 + 3600e3).toISOString()}`,
    {as: GIANT_TOKEN}
  );
  const [run] = body.runs;
  assert.equal(run.prompt_revision, PROMPT);
  assert.equal(run.requested_model, "claude-opus-5-5");
  assert.deepEqual(
    run.settlement.calls.map((c) => c.model_id),
    ["claude-opus-5-5", "claude-opus-5-5"]
  );
  assert.equal(run.charged_usd_micros, 2 * (3000 * 4 + 400 * 20));
});

test("refused and queued jobs make zero model calls", async () => {
  const s = service();
  const model = fakeModel();
  let started = 0;
  const attempt = (pr, workflow = "docs-grade.yml") =>
    runAttempt({
      ledger: clients(s).actions(workflow),
      policy,
      request: request(pr),
      upstream: model.fetch,
      runModel: async () => {
        started++;
        return {succeeded: true};
      }
    });
  s.pull(1, "outside-olly");
  assert.equal((await attempt(1)).reserve.reason, "awaiting-approval");
  s.pull(2, "sdk-sam");
  s.gh.state.variables.DOCS_AI_PAUSED = "yes";
  assert.equal((await attempt(2)).reserve.reason, "paused");
  s.gh.state.variables.DOCS_AI_PAUSED = "";
  assert.equal((await attempt(2, "docs-review.yml")).reserve.reason, "not-trusted");
  assert.equal(started, 0);

  // Three run; they never settle within this test, so the fourth is queued.
  let release;
  const hold = new Promise((r) => (release = r));
  const running = [];
  for (const pr of [3, 4, 5]) {
    s.pull(pr, "sdk-sam");
    running.push(
      runAttempt({
        ledger: clients(s).actions("docs-grade.yml"),
        policy,
        request: request(pr),
        upstream: model.fetch,
        runModel: () => hold
      })
    );
  }
  await new Promise((r) => setTimeout(r, 50));
  s.pull(6, "sdk-sam");
  assert.equal((await attempt(6)).reserve.state, "queued");
  assert.equal(started, 0);
  assert.equal(model.seen.length, 0);
  release({succeeded: false});
  await Promise.all(running);
});

test("G31 end to end: a response from another model is charged, rejected and pauses the job", async () => {
  const s = service();
  s.pull(1, "sdk-sam");
  const wrong = fakeModel("claude-sonnet-5");
  const out = await runAttempt({
    ledger: clients(s).actions("docs-grade.yml"),
    policy,
    request: request(1),
    upstream: wrong.fetch,
    runModel: claudeCode(3)
  });
  assert.equal(wrong.seen.length, 1, "no call after the mismatch");
  assert.equal(out.settlement.outcome, "failed");
  assert.deepEqual(
    out.settlement.calls.map((c) => c.model_id),
    ["claude-sonnet-5"]
  );
  const row = await s.db
    .prepare("SELECT charged_usd_micros, outcome FROM runs WHERE reservation_id = ?1")
    .bind(out.reserve.reservation_id)
    .first();
  assert.deepEqual(row, {charged_usd_micros: 3000 * 4 + 400 * 20, outcome: "failed"});

  // The job stays paused: its retry and a fresh request are refused before any call.
  const again = fakeModel();
  for (const r of [request(1, {attempt: 2}), request(1, {sha: "c".repeat(40)})]) {
    if (r.sha !== request(1).sha) s.pull(1, "sdk-sam", {head_sha: r.sha});
    const res = await runAttempt({
      ledger: clients(s).actions("docs-grade.yml"),
      policy,
      request: r,
      upstream: again.fetch,
      runModel: claudeCode()
    });
    assert.deepEqual(res.reserve, {state: "refused", reason: "model"});
  }
  assert.equal(again.seen.length, 0);
});

test("a giant's local product check and a replay run through the same client", async () => {
  const s = service();
  s.pull(7, "sdk-sam");
  const model = fakeModel();
  const local = await runAttempt({
    ledger: clients(s).operator,
    policy,
    request: request(7, {kind: "product-check"}),
    upstream: model.fetch,
    runModel: claudeCode()
  });
  assert.equal(local.settlement.outcome, "succeeded");

  await createReplayBudget(
    s.db,
    {
      budget_id: "b1",
      approved_by: ID["giant-gina"],
      limit_usd_micros: policy.jobs.review.max_usd_micros,
      expires_at: new Date(T0 + 3600e3).toISOString(),
      policy_revision: policy.revision
    },
    {now: () => T0}
  );
  const replay = (caseId) =>
    runAttempt({
      ledger: clients(s).operator,
      policy,
      replay: true,
      request: {
        budget_id: "b1",
        case_id: caseId,
        kind: "review",
        unit: "pr",
        attempt: 1,
        prompt_revision: PROMPT
      },
      upstream: model.fetch,
      runModel: claudeCode()
    });
  assert.equal((await replay("c1")).settlement.outcome, "succeeded");
  // The budget is spent: the next case is refused before any call.
  const calls = model.seen.length;
  assert.deepEqual((await replay("c2")).reserve, {state: "refused", reason: "replay-limit"});
  assert.equal(model.seen.length, calls);
});
