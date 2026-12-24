import {test} from "node:test";
import assert from "node:assert/strict";
import {existsSync, readFileSync} from "node:fs";
import yaml from "js-yaml";
import {checkClaudeArgs, loadPolicy} from "../policy.mjs";
import {meteredMicros} from "../worker/settle.mjs";
import {
  NO_MODEL_URL,
  attemptOf,
  claudeArgs,
  createCallGuard,
  createLedgerClient,
  inputBound,
  parseReply,
  promptRevision,
  runAction,
  runAttempt,
  settlementFor,
  validReserve
} from "../client.mjs";

const root = new URL("../../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const policy = loadPolicy(read(".github/docs-ai-policy.yml"));
const GRADE = policy.jobs.grade; // 168k new, 300k read, 5k out, 8 turns, 5 minutes, $1.00
const RID = "rsv_00000000-0000-4000-8000-000000000001";
const QID = "q_00000000-0000-4000-8000-000000000002";
const reservation = (max = GRADE.max_usd_micros) => ({
  state: "allowed",
  reservation_id: RID,
  max_usd_micros: max
});
const T0 = Date.UTC(2026, 11, 18, 12);

// A fake Messages API. Counts every call that reaches it. `reply(body, n)` may
// return {model, usage, status, stream, text} to change the answer.
function fakeModel(reply = () => ({})) {
  const seen = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({url, body, headers: init.headers});
    const r = {
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 200
      },
      ...(await reply(body, seen.length))
    };
    if (r.status && r.status !== 200) {
      return new Response(JSON.stringify({type: "error", error: {type: "overloaded_error"}}), {
        status: r.status,
        headers: {"content-type": "application/json"}
      });
    }
    if (r.stream) {
      const events = [
        {type: "message_start", message: {model: r.model, usage: {...r.usage, output_tokens: 1}}},
        {type: "content_block_delta", delta: {type: "text_delta", text: "SECRET"}},
        {type: "message_delta", usage: {output_tokens: r.usage.output_tokens}},
        {type: "message_stop"}
      ];
      return new Response(
        events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        {headers: {"content-type": "text/event-stream"}}
      );
    }
    const message = {type: "message", content: [{type: "text", text: "SECRET"}]};
    if (r.model !== undefined) message.model = r.model;
    if (r.usage !== undefined) message.usage = r.usage;
    return new Response(r.text ?? JSON.stringify(message), {
      headers: {"content-type": "application/json"}
    });
  };
  return {fetch, seen};
}

function setup({max, reply, kind = "grade"} = {}) {
  const clock = {t: T0};
  const model = fakeModel(reply);
  const journals = [];
  const guard = createCallGuard({
    policy,
    kind,
    reservation: reservation(max),
    upstream: model.fetch,
    now: () => clock.t,
    journal: (s) => journals.push(s)
  });
  return {guard, model, clock, journals};
}

function messages(o = {}, headers = {}, path = "/v1/messages") {
  return new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: {"x-api-key": "test-key", "anthropic-version": "2023-06-01", ...headers},
    body: JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 1000,
      messages: [{role: "user", content: "Grade this PR."}],
      ...o
    })
  });
}

test("an allowed call is held before it is sent, then reconciled to its usage", async () => {
  const {guard, model, journals} = setup({
    reply: () => {
      const last = journals.at(-1);
      assert.equal(last.calls.at(-1).state, "held", "the hold is on record before sending");
      return {};
    }
  });
  const res = await guard.handle(messages());
  assert.equal(res.status, 200);
  assert.match(await res.text(), /SECRET/);
  assert.equal(model.seen.length, 1);
  assert.equal(model.seen[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(model.seen[0].headers["x-api-key"], "test-key");
  const attempt = guard.attempt();
  assert.deepEqual(attempt.calls, [
    {model_id: "claude-opus-5-5", input: 1000, cache_write_5m: 0, cache_read: 0, output: 200}
  ]);
  assert.equal(attempt.used_usd_micros, 1000 * 4 + 200 * 20);
  assert.equal(settlementFor(RID, attempt, true).outcome, "succeeded");
});

test("G31: a missing, aliased or different requested model makes no call", async () => {
  const {guard, model} = setup();
  for (const m of [
    undefined,
    "",
    "claude-opus-latest",
    "claude-opus-5-5-latest",
    "claude-haiku-5",
    ["claude-opus-5-5"]
  ]) {
    const res = await guard.handle(messages({model: m}));
    assert.equal(res.status, 403, String(m));
    assert.match((await res.json()).error.message, /docs-ai-gate/);
  }
  assert.equal(model.seen.length, 0);
  // A refused helper does not stop the attempt: the job's own calls still run.
  assert.equal((await guard.handle(messages())).status, 200);
  // Claude Code arguments carry the exact model once, with no fallback.
  const args = claudeArgs(policy, "grade", reservation());
  assert.ok(checkClaudeArgs(policy, args).ok);
  assert.deepEqual(args.slice(0, 4), ["--model", "claude-opus-5-5", "--max-turns", "8"]);
  assert.ok(!checkClaudeArgs(policy, [...args, "--fallback-model", "claude-sonnet-5"]).ok);
});

test("unpriced modes and other endpoints make no call", async () => {
  const {guard, model} = setup();
  const cases = [
    messages({service_tier: "priority"}),
    messages({service_tier: "auto"}),
    messages({speed: "fast"}),
    messages({system: [{type: "text", text: "x", cache_control: {type: "ephemeral", ttl: "1h"}}]}),
    messages({}, {"anthropic-beta": "context-1m-2025-08-07"}),
    messages({}, {}, "/v1/messages/count_tokens"),
    messages({}, {}, "/v1/messages/batches"),
    new Request("http://127.0.0.1/v1/messages", {method: "POST", body: "not json"})
  ];
  for (const req of cases) assert.equal((await guard.handle(req)).status, 403);
  assert.equal(model.seen.length, 0);
  // Five-minute cache writes are priced.
  const ok = messages({system: [{type: "text", text: "x", cache_control: {type: "ephemeral"}}]});
  assert.equal((await guard.handle(ok)).status, 200);
});

test("the turn and time caps stop the attempt before a call is sent", async () => {
  const turns = setup();
  for (let i = 0; i < GRADE.turns; i++)
    assert.equal((await turns.guard.handle(messages())).status, 200);
  assert.equal((await turns.guard.handle(messages())).status, 403);
  assert.equal(turns.model.seen.length, GRADE.turns);
  assert.equal(settlementFor(RID, turns.guard.attempt(), true).outcome, "limit");

  const time = setup();
  time.clock.t += GRADE.minutes * 60_000;
  assert.equal((await time.guard.handle(messages())).status, 403);
  assert.equal(time.model.seen.length, 0);
  assert.equal(settlementFor(RID, time.guard.attempt(), true).outcome, "timed-out");
});

test("all input is bounded; an oversized tool result or unbounded block makes no call", async () => {
  const {guard, model} = setup();
  const big = "x".repeat(GRADE.input_tokens);
  const oversized = messages({
    messages: [
      {role: "user", content: "Grade this PR."},
      {role: "assistant", content: [{type: "tool_use", id: "t1", name: "Read", input: {}}]},
      {role: "user", content: [{type: "tool_result", tool_use_id: "t1", content: big}]}
    ]
  });
  assert.equal((await guard.handle(oversized)).status, 403);
  const image = messages({
    messages: [{role: "user", content: [{type: "image", source: {type: "base64", data: "AA"}}]}]
  });
  assert.equal(inputBound(JSON.parse(await image.clone().text())), null);
  assert.equal(model.seen.length, 0);
  // The bound covers the whole request, system text included, at one token per byte.
  const body = {
    model: "claude-opus-5-5",
    max_tokens: 10,
    system: "s".repeat(500),
    messages: [{role: "user", content: "hi"}]
  };
  assert.ok(inputBound(body) >= Buffer.byteLength(JSON.stringify(body)));
});

test("a call that continues an answered one is bounded by its measured input plus the new text", async () => {
  const usage = {input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 50};
  const {guard, journals} = setup({reply: () => ({usage})});
  const first = {role: "user", content: [{type: "text", text: "a".repeat(40_000), cache_control: {type: "ephemeral"}}]};
  const next = [{role: "assistant", content: [{type: "text", text: "ok"}]}, {role: "user", content: "b".repeat(500)}];
  const bare = {...first, content: [{type: "text", text: "a".repeat(40_000)}]};
  const last = () => journals.at(-1).calls.at(-1).bound;
  await guard.handle(messages({messages: [first]}));
  assert.ok(last() > 40_000, "nothing is measured yet, so every byte counts");
  // The cache marker moved, as Claude Code moves it. The text is the same.
  await guard.handle(messages({messages: [bare, ...next]}));
  assert.ok(last() >= 2000 + 500 && last() < 6000, `${last()}`);
  // A changed system prompt is counted again in full.
  await guard.handle(messages({messages: [bare, ...next], system: "s".repeat(9000)}));
  assert.ok(last() >= 2000 + 9000, `${last()}`);
  // A changed first message shares nothing, so every byte counts again.
  await guard.handle(messages({messages: [{...bare, content: "c".repeat(40_000)}, ...next]}));
  assert.ok(last() > 40_000);
  // The prompt itself never reaches the journal.
  assert.ok(!JSON.stringify(journals).includes("aaaa"));
});

test("a call still in flight gives no measured bound", async () => {
  let release;
  const {guard, journals} = setup({reply: (_, n) => (n === 1 ? new Promise((r) => (release = r)) : {})});
  const text = {role: "user", content: "a".repeat(20_000)};
  const held = guard.handle(messages({messages: [text]}));
  await new Promise((r) => setTimeout(r, 10));
  await guard.handle(messages({messages: [text, {role: "user", content: "more"}]}));
  assert.ok(journals.at(-1).calls[1].bound > 20_000);
  release({});
  await held;
});

test("the response is limited to the remaining output and dollars", async () => {
  const out = setup();
  await out.guard.handle(messages({max_tokens: 64000}));
  assert.equal(out.model.seen[0].body.max_tokens, GRADE.output_tokens);

  const max = 100_000; // $0.10 left
  const dollars = setup({max});
  const req = messages({max_tokens: 64000});
  const bound = inputBound(JSON.parse(await req.clone().text()));
  await dollars.guard.handle(req);
  const allowed = Math.floor((max * 1e6 - bound * 5e6) / 20e6);
  assert.equal(dollars.model.seen[0].body.max_tokens, allowed);
  assert.ok(allowed < GRADE.output_tokens);

  // A call whose input alone exceeds the remaining amount never starts.
  const broke = setup({max: 5000});
  assert.equal((await broke.guard.handle(messages())).status, 403);
  assert.equal(broke.model.seen.length, 0);

  // A thinking budget that no longer fits is refused rather than overspent.
  const thinking = setup({max});
  const r = messages({max_tokens: 64000, thinking: {type: "enabled", budget_tokens: 5000}});
  assert.equal((await thinking.guard.handle(r)).status, 403);
});

test("concurrent calls near the cap cannot spend the same balance", async () => {
  const body = {
    model: "claude-opus-5-5",
    max_tokens: 3500,
    messages: [{role: "user", content: "Grade this PR."}]
  };
  const hold = Math.ceil((inputBound(body) * 5e6 + 3500 * 20e6) / 1e6);
  // Room for one full hold and less than the input of a second call.
  for (const max of [hold + 1000, 120_000]) {
    let release;
    const gate = new Promise((r) => (release = r));
    let inFlight = null;
    const {guard, model} = setup({
      max,
      reply: async () => {
        await gate;
        inFlight ??= guard.state().calls.filter((c) => c.state === "held");
        return {usage: {input_tokens: 500, output_tokens: 100}};
      }
    });
    const both = [guard.handle(messages(body)), guard.handle(messages(body))];
    await new Promise((r) => setImmediate(r));
    release();
    const statuses = (await Promise.all(both)).map((r) => r.status).sort();
    const holds = guard.state().calls.reduce((n, c) => n + c.hold, 0);
    assert.ok(holds <= max, `holds ${holds} within ${max}`);
    if (max < 120_000) {
      assert.deepEqual(statuses, [200, 403]);
      assert.equal(model.seen.length, 1);
    } else {
      // Both fit only because the second response is cut to what is left.
      assert.deepEqual(statuses, [200, 200]);
      assert.ok(model.seen[1].body.max_tokens < 3500);
    }
    // Once reconciled to the small actual usage, the balance allows another call.
    assert.equal((await guard.handle(messages(body))).status, 200);
  }
});

test("a cold cache is charged at cache-write prices and counts as new input", async () => {
  const {guard} = setup({
    reply: (_, n) => ({
      usage:
        n === 1
          ? {
              input_tokens: 10,
              cache_creation_input_tokens: 158_000,
              cache_read_input_tokens: 0,
              output_tokens: 100
            }
          : {
              input_tokens: 10,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 158_000,
              output_tokens: 100
            }
    })
  });
  assert.equal((await guard.handle(messages())).status, 200);
  // 158k new tokens are used; a further call bounded at over 10k new tokens is refused.
  const long = messages({messages: [{role: "user", content: "y".repeat(12_000)}]});
  assert.equal((await guard.handle(long)).status, 403);
  const attempt = guard.attempt();
  assert.equal(attempt.used_usd_micros, meteredMicros(policy.pricing, attempt.calls));
  assert.equal(attempt.used_usd_micros, Math.ceil(10 * 4 + 158_000 * 5 + 100 * 20));
});

test("a missing usage report keeps the full hold and stops the attempt", async () => {
  const {guard, model} = setup({reply: () => ({usage: undefined})});
  const res = await guard.handle(messages());
  assert.equal(res.status, 502);
  assert.doesNotMatch(await res.text(), /SECRET/);
  assert.equal((await guard.handle(messages())).status, 403);
  assert.equal(model.seen.length, 1);
  const attempt = guard.attempt();
  assert.equal(attempt.calls, null);
  assert.equal(attempt.used_usd_micros, null);
  assert.deepEqual(settlementFor(RID, attempt, true), {
    reservation_id: RID,
    used_usd_micros: null,
    calls: null,
    outcome: "failed"
  });
  // One-hour cache writes or another service tier are unpriced usage too.
  assert.equal(
    parseReply(
      JSON.stringify({
        model: "claude-opus-5-5",
        usage: {input_tokens: 1, output_tokens: 1, cache_creation: {ephemeral_1h_input_tokens: 5}}
      })
    ).usage,
    null
  );
  assert.equal(
    parseReply(
      JSON.stringify({
        model: "claude-opus-5-5",
        usage: {input_tokens: 1, output_tokens: 1, service_tier: "priority"}
      })
    ).usage,
    null
  );
  const speed = (value) =>
    parseReply(JSON.stringify({model: "claude-opus-5-5", usage: {input_tokens: 1, output_tokens: 1, speed: value}})).usage;
  assert.equal(speed("fast"), null);
  assert.notEqual(speed("standard"), null);
});

test("G31: a response from another model is charged, discarded and pauses the job", async () => {
  for (const reported of ["claude-sonnet-5", null]) {
    const {guard, model} = setup({
      reply: (_, n) => (n === 2 ? {model: reported ?? undefined} : {})
    });
    assert.equal((await guard.handle(messages())).status, 200);
    const res = await guard.handle(messages());
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /SECRET/, "the output never reaches Claude Code");
    assert.equal((await guard.handle(messages())).status, 403, "paused: no further calls");
    assert.equal(model.seen.length, 2);

    const attempt = guard.attempt();
    assert.ok(attempt.mismatch);
    assert.deepEqual(
      attempt.calls.map((c) => c.model_id),
      ["claude-opus-5-5", reported]
    );
    const s = settlementFor(RID, attempt, true);
    assert.equal(s.outcome, "failed");
    assert.equal(s.used_usd_micros, 2 * (1000 * 4 + 200 * 20), "both calls are charged");
  }
});

test("streamed replies are checked from their events", async () => {
  const {guard} = setup({reply: () => ({stream: true})});
  const res = await guard.handle(messages({stream: true}));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(guard.attempt().calls[0].output, 200);

  const wrong = setup({reply: () => ({stream: true, model: "claude-sonnet-5"})});
  const bad = await wrong.guard.handle(messages({stream: true}));
  assert.equal(bad.status, 502);
  assert.doesNotMatch(await bad.text(), /SECRET/);
});

test("API errors are passed back unbilled; a lost call keeps its hold", async () => {
  const overloaded = setup({reply: (_, n) => (n === 1 ? {status: 529} : {})});
  assert.equal((await overloaded.guard.handle(messages())).status, 529);
  assert.equal((await overloaded.guard.handle(messages())).status, 200, "Claude Code's retry");
  assert.equal(overloaded.guard.attempt().calls.length, 1);
  assert.equal(overloaded.guard.state().calls.length, 2, "the retry used a turn");

  const lost = setup({
    reply: () => {
      throw new Error("socket hang up");
    }
  });
  assert.equal((await lost.guard.handle(messages())).status, 502);
  assert.equal(lost.guard.attempt().calls, null);
});

test("the ledger client accepts only the contract's Reserve shapes", async () => {
  assert.ok(validReserve(reservation()));
  assert.ok(validReserve({state: "queued", queue_id: QID}));
  assert.ok(validReserve({state: "refused", reason: "day-limit"}));
  assert.ok(!validReserve({...reservation(), model: "claude-opus-5-5"}));
  assert.ok(!validReserve({state: "refused", reason: "maybe"}));
  assert.ok(!validReserve({state: "allowed", reservation_id: RID, max_usd_micros: -1}));

  const reply =
    (body, status = 200) =>
    async () =>
      new Response(JSON.stringify(body), {status});
  const client = (fetch, url = "https://ledger.test") =>
    createLedgerClient({url, token: async () => "t", fetch});
  const unavailable = {state: "refused", reason: "ledger-unavailable"};
  assert.deepEqual(await client(reply({state: "allowed"})).reserve({}), unavailable);
  assert.deepEqual(
    await client(async () => {
      throw new Error("down");
    }).reserve({}),
    unavailable
  );
  assert.deepEqual(await client(reply(reservation()), "").reserve({}), unavailable);
  assert.deepEqual(await client(reply(reservation())).reserve({}), reservation());
});

// A ledger that answers reserve with `answer` and records settlements.
function fakeLedger(answer) {
  const settled = [];
  return {
    settled,
    reserve: async () => answer,
    reserveReplay: async () => answer,
    settle: async (s) => {
      settled.push(s);
      return s;
    }
  };
}

test("refused, queued or unreachable jobs never start the model", async () => {
  const request = {kind: "grade"};
  for (const answer of [
    {state: "refused", reason: "pr-limit"},
    {state: "refused", reason: "ledger-unavailable"},
    {state: "queued", queue_id: QID}
  ]) {
    let started = 0;
    const ledger = fakeLedger(answer);
    const out = await runAttempt({ledger, policy, request, runModel: async () => started++});
    assert.equal(started, 0, answer.state);
    assert.deepEqual(out, {reserve: answer});
    assert.equal(ledger.settled.length, 0);
  }
  // A ledger maximum that differs from the reviewed policy cancels the reservation.
  const ledger = fakeLedger(reservation(GRADE.max_usd_micros + 1));
  let started = 0;
  const out = await runAttempt({ledger, policy, request, runModel: async () => started++});
  assert.equal(started, 0);
  assert.deepEqual(out.reserve, {state: "refused", reason: "budget-unverified"});
  assert.equal(ledger.settled[0].outcome, "cancelled");
});

test("an allowed job runs through the guard over HTTP and settles its usage", async () => {
  const model = fakeModel();
  const ledger = fakeLedger(reservation());
  const out = await runAttempt({
    ledger,
    policy,
    request: {kind: "grade"},
    upstream: model.fetch,
    runModel: async ({baseUrl, args, env}) => {
      assert.equal(env.ANTHROPIC_BASE_URL, baseUrl);
      assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-opus-5-5");
      assert.ok(checkClaudeArgs(policy, args).ok);
      // What Claude Code does: post to the base URL.
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {"x-api-key": "k", "content-type": "application/json"},
        body: JSON.stringify({
          model: "claude-opus-5-5",
          max_tokens: 100,
          messages: [{role: "user", content: "hi"}]
        })
      });
      assert.equal(res.status, 200);
      const helper = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        body: JSON.stringify({model: "claude-haiku-5", max_tokens: 10, messages: []})
      });
      assert.equal(helper.status, 403);
      return {succeeded: true};
    }
  });
  assert.equal(model.seen.length, 1, "the helper call never left the runner");
  assert.equal(out.settlement.outcome, "succeeded");
  assert.deepEqual(
    ledger.settled[0].calls.map((c) => c.model_id),
    ["claude-opus-5-5"]
  );
});

test("prompt revisions are a stable hash of the prompt files", () => {
  const a = {path: "a.md", bytes: Buffer.from("one")};
  const b = {path: "b.md", bytes: Buffer.from("two")};
  const rev = promptRevision([a, b]);
  assert.match(rev, /^sha256:[0-9a-f]{64}$/);
  assert.equal(promptRevision([b, a]), rev);
  assert.notEqual(promptRevision([a, {...b, bytes: Buffer.from("twO")}]), rev);
  assert.notEqual(promptRevision([{path: "a.mdt", bytes: Buffer.from("wo")}, a]), rev);
});

// --- The composite action's CLI

function actionIo(inputs, {fetch, files = {}, journal = null} = {}) {
  const out = {output: {}, env: {}, summary: "", written: {}, guards: [], stopped: []};
  const env = {
    GITHUB_REPOSITORY: "kinde-oss/documentation",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
    DOCS_AI_LEDGER_URL: "https://ledger.test"
  };
  for (const [k, v] of Object.entries(inputs)) {
    env[`INPUT_${k.toUpperCase().replace(/-/g, "_")}`] = v;
  }
  const io = {
    env,
    fetch,
    readFile: (path, enc) => {
      if (path === ".github/docs-ai-policy.yml") return read(path);
      if (files[path] === undefined) throw new Error(`no file ${path}`);
      return enc ? files[path] : Buffer.from(files[path]);
    },
    writeFile: (path, text) => (out.written[path] = text),
    startGuard: async (config) => {
      out.guards.push(config);
      return "http://127.0.0.1:41234";
    },
    stopGuard: (rid) => {
      out.stopped.push(rid);
      return journal;
    },
    write: {
      output: (k, v) => (out.output[k] = v),
      env: (k, v) => (out.env[k] = v),
      summary: (t) => (out.summary += t)
    }
  };
  return {io, out, env};
}

// OIDC and ledger endpoints; records what reached the ledger.
function ledgerFetch(answer) {
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://oidc.test/")) {
      assert.match(String(url), /audience=docs-ai-ledger/);
      return Response.json({value: "eyJoidc.token.sig"});
    }
    sent.push({url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body)});
    return Response.json(typeof answer === "function" ? answer(sent.at(-1)) : answer);
  };
  return {fetch, sent};
}

const reserveInputs = {
  operation: "reserve",
  kind: "sdk-method-check",
  pr: "12",
  sha: "a".repeat(40),
  request: "auto",
  unit: "pr",
  "prompt-files": "scripts/extract-snippets/method-check.md"
};
const promptFiles = {"scripts/extract-snippets/method-check.md": "Check the methods."};

test("action reserve: refused or queued points Claude at no model and starts nothing", async () => {
  for (const answer of [
    {state: "refused", reason: "awaiting-approval"},
    {state: "queued", queue_id: QID}
  ]) {
    const ledger = ledgerFetch(answer);
    const {io, out} = actionIo(reserveInputs, {fetch: ledger.fetch, files: promptFiles});
    assert.equal(await runAction("reserve", io), 0);
    assert.equal(out.output.state, answer.state);
    assert.equal(out.output.model, "");
    assert.equal(out.output["max-turns"], "");
    assert.equal(out.env.ANTHROPIC_BASE_URL, NO_MODEL_URL);
    assert.equal(out.guards.length, 0);
    assert.match(out.summary, /did not start/);
    assert.equal(ledger.sent[0].auth, "Bearer eyJoidc.token.sig", "OIDC, no stored token");
    assert.equal(
      ledger.sent[0].body.prompt_revision,
      promptRevision([
        {path: reserveInputs["prompt-files"], bytes: Buffer.from("Check the methods.")}
      ])
    );
  }
});

test("action reserve: allowed exports the guard and the exact model and caps", async () => {
  const max = policy.jobs["sdk-method-check"].max_usd_micros;
  const ledger = ledgerFetch(reservation(max));
  const {io, out} = actionIo(
    {...reserveInputs, "queue-id": QID, actor: ""},
    {
      fetch: ledger.fetch,
      files: promptFiles
    }
  );
  assert.equal(await runAction("reserve", io), 0);
  assert.deepEqual(ledger.sent[0].body, {
    v: 1,
    repo: "kinde-oss/documentation",
    pr: 12,
    sha: "a".repeat(40),
    kind: "sdk-method-check",
    request: "auto",
    unit: "pr",
    attempt: 1,
    actor: null,
    round: null,
    queue_id: QID,
    prompt_revision: ledger.sent[0].body.prompt_revision
  });
  assert.equal(out.output.state, "allowed");
  assert.equal(out.output.model, "claude-opus-5-5");
  assert.equal(out.output["max-turns"], "6");
  assert.equal(out.output["reservation-id"], RID);
  assert.ok(checkClaudeArgs(policy, out.output["claude-args"]).ok);
  assert.equal(out.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:41234");
  assert.equal(out.env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-opus-5-5");
  assert.equal(out.guards[0].reservation.reservation_id, RID);
});

test("action reserve fails closed without OIDC, prompt files, a valid kind or a ledger", async () => {
  const cases = [
    [{}, (env) => delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, "ledger-unavailable"],
    [{"prompt-files": ""}, null, "invalid-request"],
    [{"prompt-files": "missing.md"}, null, "invalid-request"],
    [{kind: "product-check"}, null, "invalid-request"],
    [{kind: "shepherd"}, null, "invalid-request"],
    [{}, (env) => delete env.DOCS_AI_LEDGER_URL, "ledger-unavailable"]
  ];
  for (const [inputs, change, reason] of cases) {
    const ledger = ledgerFetch(reservation());
    const {io, out, env} = actionIo(
      {...reserveInputs, ...inputs},
      {
        fetch: ledger.fetch,
        files: promptFiles
      }
    );
    change?.(env);
    assert.equal(await runAction("reserve", io), 0);
    assert.deepEqual(
      [out.output.state, out.output.reason],
      ["refused", reason],
      JSON.stringify(inputs)
    );
    assert.equal(out.env.ANTHROPIC_BASE_URL, NO_MODEL_URL);
    assert.equal(out.guards.length, 0);
  }
});

test("action settle reads the guard's journal and writes the attempt file", async () => {
  const usage = {
    model_id: "claude-opus-5-5",
    input: 100,
    cache_write_5m: 0,
    cache_read: 0,
    output: 10
  };
  const journal = {
    reservation_id: RID,
    prompt_revision: `sha256:${"c".repeat(64)}`,
    stop: null,
    calls: [{state: "done", bound: 3000, max_tokens: 100, hold: 1, usage}]
  };
  const execution = JSON.stringify([
    {type: "system"},
    {type: "result", subtype: "success", is_error: false}
  ]);
  const ledger = ledgerFetch((sent) => sent.body);
  const {io, out} = actionIo(
    {
      operation: "settle",
      "reservation-id": RID,
      "execution-file": "exec.json",
      "attempt-file": "attempt.json"
    },
    {fetch: ledger.fetch, files: {"exec.json": execution}, journal}
  );
  assert.equal(await runAction("settle", io), 0);
  const settlement = {
    reservation_id: RID,
    used_usd_micros: 600,
    calls: [usage],
    outcome: "succeeded"
  };
  assert.deepEqual(ledger.sent[0].body, settlement);
  assert.deepEqual(JSON.parse(out.written["attempt.json"]), {
    reservation_id: RID,
    prompt_revision: journal.prompt_revision,
    settlement
  });
  assert.deepEqual(out.stopped, [RID]);

  // G31 through the action: the job is reported failed and paused.
  const mismatch = {
    ...journal,
    stop: {
      outcome: "failed",
      reason: "the response came from " + "claude-sonnet-5",
      mismatch: true
    },
    calls: [{...journal.calls[0], usage: {...usage, model_id: "claude-sonnet-5"}}]
  };
  const g = actionIo(
    {
      operation: "settle",
      "reservation-id": RID,
      "execution-file": "exec.json",
      "attempt-file": "attempt.json"
    },
    {fetch: ledgerFetch((s) => s.body).fetch, files: {"exec.json": execution}, journal: mismatch}
  );
  assert.equal(await runAction("settle", g.io), 0);
  assert.equal(JSON.parse(g.out.written["attempt.json"]).settlement.outcome, "failed");
  assert.match(g.out.summary, /paused/);

  // No journal: unknown usage, charged in full by the ledger.
  const lost = actionIo(
    {operation: "settle", "reservation-id": RID},
    {fetch: ledgerFetch((s) => s.body).fetch, journal: null}
  );
  await runAction("settle", lost.io);
  assert.equal(lost.out.output.outcome, "failed");

  const results = actionIo({operation: "results"}, {});
  assert.equal(await runAction("results", results.io), 1);
  assert.match(results.out.summary, /no result file/);
});

// A ledger that answers each path with {status, body}.
function routedLedger(routes) {
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://oidc.test/"))
      return Response.json({value: "eyJoidc.token.sig"});
    const path = new URL(url).pathname;
    sent.push({path, body: JSON.parse(init.body)});
    const r = routes[path];
    if (!r) throw new Error("unreachable");
    return Response.json(r.body, {status: r.status ?? 200});
  };
  return {fetch, sent};
}

test("action intent sends main's head facts to the ledger", async () => {
  const head = JSON.stringify({grade_required: true, sdk_floor: false, outcome: "evaluate"});
  const inputs = {operation: "intent", pr: "12", sha: "a".repeat(40), "head-file": "head.json"};
  const ledger = routedLedger({
    "/v1/intents": {body: {state: "recorded", ready_at: "2026-12-18T12:10:00.000Z"}}
  });
  const {io, out} = actionIo(inputs, {fetch: ledger.fetch, files: {"head.json": head}});
  assert.equal(await runAction("intent", io), 0);
  assert.deepEqual(ledger.sent, [
    {
      path: "/v1/intents",
      body: {
        v: 1,
        repo: "kinde-oss/documentation",
        pr: 12,
        sha: "a".repeat(40),
        grade_required: true,
        sdk_floor: false
      }
    }
  ]);
  assert.equal(out.output.state, "recorded");

  const bad = actionIo(inputs, {fetch: ledger.fetch, files: {"head.json": "{}"}});
  assert.equal(await runAction("intent", bad.io), 1);
  assert.equal(ledger.sent.length, 1, "nothing sent for unreadable facts");
  const down = actionIo(inputs, {fetch: routedLedger({}).fetch, files: {"head.json": head}});
  assert.equal(await runAction("intent", down.io), 1);
});

test("action results publishes a grade; a moved head is not a failure", async () => {
  const grade = JSON.stringify({v: 1, pr: 12, raw_level: 3});
  const run = async (answer) => {
    const ledger = routedLedger({"/v1/results": answer});
    const {io, out} = actionIo(
      {operation: "results", "result-file": "grade.json"},
      {fetch: ledger.fetch, files: {"grade.json": grade}}
    );
    const code = await runAction("results", io);
    return {code, out, sent: ledger.sent};
  };
  const ok = await run({
    body: {state: "published", reservation_id: RID, check_run_id: 9001, repeated: false}
  });
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.sent[0].body, JSON.parse(grade));
  assert.deepEqual([ok.out.output.state, ok.out.output.reason], ["published", ""]);
  const stale = await run({status: 409, body: {state: "refused", reason: "stale-commit"}});
  assert.deepEqual(
    [stale.code, stale.out.output.state, stale.out.output.reason],
    [0, "refused", "stale-commit"]
  );
  const model = await run({status: 409, body: {state: "refused", reason: "model"}});
  assert.deepEqual([model.code, model.out.output.reason], [1, "model"]);
  // One walkthrough page (row D4). The reason says the ledger recorded less than claimed.
  const page = await run({body: {state: "recorded", reason: "the recording is not in the private store"}});
  assert.deepEqual(
    [page.code, page.out.output.state, page.out.output.reason],
    [0, "recorded", "the recording is not in the private store"]
  );
  const down = await run({status: 503, body: {state: "refused", reason: "ledger-unavailable"}});
  assert.deepEqual([down.code, down.sent.length], [1, 3], "repeated, then a failure");
  const evidence = await run({status: 501, body: {error: "not-implemented"}});
  assert.equal(evidence.code, 1);
});

test("the guard can hold the API key itself, so the Claude step never has it", async () => {
  const model = fakeModel();
  const guard = createCallGuard({
    policy,
    kind: "grade",
    reservation: reservation(),
    upstream: model.fetch,
    now: () => T0,
    apiKey: "sk-real"
  });
  const res = await guard.handle(messages({}, {authorization: "Bearer placeholder"}));
  assert.equal(res.status, 200);
  assert.equal(model.seen[0].headers["x-api-key"], "sk-real");
  assert.equal(model.seen[0].headers.authorization, undefined);
  // Without a held key the caller's own header is forwarded, as before.
  const plain = setup();
  await plain.guard.handle(messages());
  assert.equal(plain.model.seen[0].headers["x-api-key"], "test-key");
});

test("attemptOf treats any held call as unknown usage", () => {
  const journal = {
    stop: null,
    calls: [{state: "held", bound: 10, max_tokens: 10, hold: 1, usage: null}]
  };
  assert.deepEqual(attemptOf(policy, journal), {
    calls: null,
    used_usd_micros: null,
    stop: null,
    mismatch: false
  });
});

test("the action provides the interface the D2 and C4 workflows use", () => {
  const action = yaml.load(read(".github/actions/docs-ai-gate/action.yml"));
  assert.equal(action.runs.using, "composite");
  const inputs = Object.keys(action.inputs);
  const outputs = Object.keys(action.outputs);
  assert.deepEqual(
    ["state", "model", "max-turns", "reservation-id"].filter((o) => !outputs.includes(o)),
    []
  );
  assert.ok(
    !/LEDGER_TOKEN|secrets\./.test(read(".github/actions/docs-ai-gate/action.yml")),
    "no stored ledger token"
  );
  for (const uses of action.runs.steps.map((s) => s.uses).filter(Boolean)) {
    assert.match(uses, /@[0-9a-f]{40}$/, "pinned to a commit");
  }

  const files = ["docs-sdk-snippets.yml", "docs-rendered-post.yml", "docs-grade.yml"]
    .map((name) => `.github/workflows/${name}`)
    .filter((path) => existsSync(new URL(path, root))); // the later checks are not installed yet
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = read(file);
    const wf = yaml.load(text);
    for (const job of Object.values(wf.jobs)) {
      const gates = job.steps.filter((s) => s.uses === "./.github/actions/docs-ai-gate");
      if (gates.length) assert.equal(job.permissions["id-token"], "write", file);
      for (const step of gates) {
        assert.ok(["reserve", "settle", "results", "intent"].includes(step.with.operation));
        for (const key of Object.keys(step.with))
          assert.ok(inputs.includes(key), `${file}: ${key}`);
        if (!step.id) continue;
        const used = [
          ...text.matchAll(new RegExp(`steps\\.${step.id}\\.outputs\\.([\\w-]+)`, "g"))
        ];
        for (const [, name] of used) assert.ok(outputs.includes(name), `${file}: ${name}`);
      }
    }
  }
});
