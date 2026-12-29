#!/usr/bin/env node
// docs-ai-gate client: the same code in GitHub Actions and on a giant's machine.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#proof-required-before-activation
// Contract: planning/docs-pr-automation/contract.md#ledger-service
//
// Three parts:
// - createLedgerClient: reserve, settle, claim, report and comment commands
//   against the ledger service, failing closed on anything unexpected.
// - createCallGuard: a local endpoint Claude Code sends every inference request
//   to (ANTHROPIC_BASE_URL). Before forwarding a call it checks the model, the
//   price mode, the remaining turns and time, bounds all input, limits the
//   response to the remaining output and dollars, and holds that worst case
//   against the attempt. Afterwards it reconciles the hold against the reported
//   usage and rejects a response from any other model. Given `apiKey`, the
//   guard sends its own key upstream, so the Claude step holds only a
//   placeholder and cannot call the API around it.
// - runAttempt and the CLI: reserve, start nothing unless allowed, run the job
//   through the guard, then settle. The composite action
//   .github/actions/docs-ai-gate calls the CLI, which also forwards a comment
//   command from docs-ai-commands.yml (commands.mjs), and for docs-grade.yml
//   records a grade intent and publishes a Grade (worker/results.mjs).
//
// The guard and ledger never call a model themselves.

import {createHash} from "node:crypto";
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {spawn} from "node:child_process";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {replyFor, screenEvent} from "./commands.mjs";
import {JOB_KINDS, PINNED_MODEL, checkClaudeArgs, checkModel, loadPolicy} from "./policy.mjs";
import {RESERVATION_ID, meteredMicros} from "./worker/settle.mjs";

export const UPSTREAM = "https://api.anthropic.com";
// Where a refused or queued job's Claude step is pointed: nothing listens there.
export const NO_MODEL_URL = "http://127.0.0.1:9";
const REFUSALS = [
  "paused",
  "not-trusted",
  "awaiting-approval",
  "stale-commit",
  "model",
  "budget-unverified",
  "replay-limit",
  "already-ran",
  "counter-limit",
  "pr-limit",
  "day-limit",
  "month-limit",
  "ambient-limit",
  "ledger-unavailable",
  "invalid-request"
];
const OUTCOMES = ["succeeded", "failed", "timed-out", "cancelled", "limit"];
const COMMAND_OUTCOMES = ["ignored", "rejected", "approved", "intent", "coalesced"];
const QUEUE_ID = /^q_[0-9a-f-]{36}$/;
const MTOK = 1_000_000n;

// --- Prompt revision

// sha256 over the reviewed prompt files, sorted by path, with lengths so no two
// bundles hash alike. Recorded with the reservation as `prompt_revision`.
export function promptRevision(files) {
  const hash = createHash("sha256");
  for (const {path, bytes} of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    hash.update(`${path}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

// --- Ledger client

// token: async () => bearer token (GitHub OIDC in Actions, the operator's App
// token locally). Every failure becomes a refusal, never an allowed job.
export function createLedgerClient({url, token, fetch = globalThis.fetch}) {
  async function send(method, path, body) {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await token()}`,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return {status: res.status, body: await res.json()};
  }

  async function post(path, body, method = "POST") {
    try {
      if (!url) throw new Error("no ledger URL");
      return await send(method, path, body);
    } catch {
      return {status: 0, body: null};
    }
  }

  async function reserveAt(path, request) {
    try {
      if (!url) throw new Error("no ledger URL");
      const {body} = await send("POST", path, request);
      return validReserve(body) ? body : refused("ledger-unavailable");
    } catch {
      return refused("ledger-unavailable");
    }
  }

  return {
    reserve: (request) => reserveAt("/v1/reserve", request),
    reserveReplay: (request) => reserveAt("/v1/replays/reserve", request),
    async settle(settlement) {
      const res = await send("POST", "/v1/settle", settlement);
      if (res.status !== 200) {
        throw new Error(`settle returned ${res.status}: ${JSON.stringify(res.body)}`);
      }
      return res.body;
    },
    async claim(queueId) {
      try {
        const {body} = await send("POST", "/v1/claim", {queue_id: queueId});
        const ok =
          (body?.state === "leased" && body.queued?.queue_id === queueId) ||
          (body?.state === "queued" && body.queue_id === queueId) ||
          (body?.state === "refused" && REFUSALS.includes(body.reason));
        return ok ? body : refused("ledger-unavailable");
      } catch {
        return refused("ledger-unavailable");
      }
    },
    // A comment command, {v, repo, pr, comment_id}. Anything but a well-formed
    // answer is a rejection: nothing was recorded, so nothing starts.
    async command(body) {
      try {
        if (!url) throw new Error("no ledger URL");
        const res = await send("POST", "/v1/commands", body);
        const ok =
          res.status === 200 &&
          isObject(res.body) &&
          COMMAND_OUTCOMES.includes(res.body.outcome) &&
          res.body.pr === body.pr &&
          res.body.request === `comment:${body.comment_id}`;
        if (ok) return res.body;
      } catch {
        // Fall through.
      }
      return {outcome: "rejected", reason: "ledger-unavailable"};
    },
    // POST /v1/intents and POST /v1/results. {status, body}; status 0 when unreachable.
    intent: (body) => post("/v1/intents", body),
    results: (body) => post("/v1/results", body),
    // Row C7: ask for the gate after a write of the caller's own, and read the
    // head each label event was added on. {status, body}; status 0 when unreachable.
    reconcile: (body) => post("/v1/reconcile", body),
    labelHeads: (repo, pr) =>
      post(`/v1/label-heads?${new URLSearchParams({repo, pr: String(pr)})}`, undefined, "GET"),
    async report(from, to) {
      const q = new URLSearchParams({from, to});
      const res = await send("GET", `/v1/report?${q}`);
      if (res.status !== 200) throw new Error(`report returned ${res.status}`);
      return res.body;
    }
  };
}

// Exactly the contract's Reserve shape, or it is not trusted.
export function validReserve(r) {
  if (!isObject(r)) return false;
  const keys = Object.keys(r).sort().join(",");
  if (r.state === "allowed") {
    return (
      keys === "max_usd_micros,reservation_id,state" &&
      RESERVATION_ID.test(r.reservation_id) &&
      Number.isSafeInteger(r.max_usd_micros) &&
      r.max_usd_micros > 0
    );
  }
  if (r.state === "queued") return keys === "queue_id,state" && QUEUE_ID.test(r.queue_id);
  if (r.state === "refused") return keys === "reason,state" && REFUSALS.includes(r.reason);
  return false;
}

// --- Call guard

// Bounds the input of one Messages request in tokens, without a model call. A
// token is at least one byte of the serialised request, plus fixed framing per
// request and per content block. Returns null when no bound is known (images,
// documents or other blocks), and the call is refused.
const REQUEST_OVERHEAD = 2000;
const BLOCK_OVERHEAD = 16;
const TEXT_BLOCKS = new Set([
  "text",
  "tool_use",
  "tool_result",
  "thinking",
  "redacted_thinking",
  "server_tool_use"
]);
export function inputBound(body) {
  let blocks = 0;
  const ok = (content) => {
    if (typeof content === "string") return true;
    if (!Array.isArray(content)) return false;
    return content.every((b) => {
      blocks++;
      if (!isObject(b) || !TEXT_BLOCKS.has(b.type)) return false;
      return b.type !== "tool_result" || b.content === undefined || ok(b.content);
    });
  };
  if (!Array.isArray(body.messages) || !body.messages.every((m) => isObject(m) && ok(m.content))) {
    return null;
  }
  if (body.system !== undefined && !ok(body.system)) return null;
  const {max_tokens: _, ...input} = body;
  const bytes = Buffer.byteLength(JSON.stringify(input), "utf8");
  return bytes + REQUEST_OVERHEAD + blocks * BLOCK_OVERHEAD;
}

// The parts of a request that become input tokens, without the cache markers
// Claude Code moves between calls. Used only to compare two requests.
const bare = (value) =>
  JSON.stringify(value ?? null, (key, v) => (key === "cache_control" ? undefined : v));
const promptOf = (body) => ({
  system: bare(body.system),
  tools: bare(body.tools),
  messages: body.messages.map((m) => bare(m))
});

// A tighter bound for a request that continues `prev`, an answered call whose
// input the API measured as `prev.tokens`. The shared messages cost at most
// that much, so only the rest is bounded by its bytes. A system prompt or tool
// list that changed is counted again in full.
export function continuedBound(body, prev) {
  const next = promptOf(body);
  let shared = 0;
  while (shared < prev.prompt.messages.length && next.messages[shared] === prev.prompt.messages[shared]) {
    shared++;
  }
  if (shared === 0) return null;
  const rest = {
    messages: body.messages.slice(shared),
    ...(next.system === prev.prompt.system ? {} : {system: body.system}),
    ...(next.tools === prev.prompt.tools ? {} : {tools: body.tools})
  };
  const bound = inputBound(rest);
  return bound === null ? null : prev.tokens + bound;
}

// Checks every inference request of one attempt. `reservation` is the ledger's
// allowed reply. `journal(state)` is called synchronously after every change,
// before any call is sent, so a crash leaves the hold on record.
export function createCallGuard({
  policy,
  kind,
  reservation,
  upstream = globalThis.fetch,
  upstreamUrl = UPSTREAM,
  now = Date.now,
  journal = () => {},
  apiKey = null
}) {
  const job = policy.jobs[kind];
  const pricing = policy.pricing;
  const started = now();
  const deadline = started + job.minutes * 60_000;
  // Each call: {state: held|done|unknown|error, bound, max_tokens, hold, usage}
  const calls = [];
  const prompts = new WeakMap(); // call -> its prompt, kept out of the journal
  let stop = null; // {outcome, reason} once the attempt may make no further call

  function totals() {
    const t = {newInput: 0, read: 0, output: 0, micros: 0};
    for (const c of calls) {
      if (c.state === "done") {
        t.newInput += c.usage.input + c.usage.cache_write_5m;
        t.read += c.usage.cache_read;
        t.output += c.usage.output;
        t.micros += meteredMicros(pricing, [c.usage]);
      } else if (c.state === "held" || c.state === "unknown") {
        // Unconfirmed: the whole input as new input, the whole response limit.
        t.newInput += c.bound;
        t.output += c.max_tokens;
        t.micros += c.hold;
      }
    }
    return t;
  }

  function state() {
    return {
      reservation_id: reservation.reservation_id,
      kind,
      started_at: new Date(started).toISOString(),
      stop,
      calls: calls.map((c) => ({...c}))
    };
  }

  function block(status, message) {
    journal(state());
    return Response.json(
      {type: "error", error: {type: "permission_error", message: `docs-ai-gate: ${message}`}},
      {status}
    );
  }

  // Everything before the hold is synchronous, so concurrent calls cannot both
  // be checked against the same remaining balance.
  function admit(path, body, headers) {
    if (stop) return {refuse: `the attempt is stopped: ${stop.reason}`};
    if (path !== "/v1/messages") return {refuse: `${path} is not an allowed endpoint`};
    if (!isObject(body)) return {refuse: "the request is not JSON"};
    const model = checkModel(policy, body.model);
    if (!model.ok) return {refuse: model.message};
    const mode = priceMode(body, headers);
    if (mode) return {refuse: mode};
    if (now() >= deadline) return {stop: "timed-out", refuse: "the job's time is used"};
    if (calls.length >= job.turns) return {stop: "limit", refuse: "the job's turns are used"};

    const whole = inputBound(body);
    if (whole === null) return {refuse: "the input has no known bound"};
    const measured = calls
      .filter((c) => c.state === "done" && prompts.has(c))
      .map((c) => {
        const u = c.usage;
        const tokens = u.input + u.cache_write_5m + u.cache_read;
        return continuedBound(body, {prompt: prompts.get(c), tokens});
      })
      .filter((n) => n !== null);
    const bound = Math.min(whole, ...measured);
    if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1) {
      return {refuse: "max_tokens is required"};
    }
    const used = totals();
    if (used.newInput + bound > job.input_tokens) {
      return {stop: "limit", refuse: `input of up to ${bound} tokens exceeds the job's input cap`};
    }
    const p = pricing.reserve_micros_per_mtok;
    const leftMicros = BigInt(reservation.max_usd_micros - used.micros);
    const byDollars = (leftMicros * MTOK - BigInt(bound) * BigInt(p.input)) / BigInt(p.output);
    const maxTokens = Math.min(
      body.max_tokens,
      job.output_tokens - used.output,
      Number(byDollars > 0n ? byDollars : 0n)
    );
    if (maxTokens < 1) return {stop: "limit", refuse: "no output or dollars left for a response"};
    if (body.thinking?.type === "enabled" && !(body.thinking.budget_tokens < maxTokens)) {
      return {refuse: "the thinking budget exceeds the remaining response limit"};
    }
    // Round fractional microdollars up.
    const hold = Number(
      (BigInt(bound) * BigInt(p.input) + BigInt(maxTokens) * BigInt(p.output) + MTOK - 1n) / MTOK
    );
    const call = {state: "held", bound, max_tokens: maxTokens, hold, usage: null};
    calls.push(call);
    prompts.set(call, promptOf(body));
    journal(state());
    return {call, body: {...body, max_tokens: maxTokens}};
  }

  async function handle(request) {
    const path = new URL(request.url).pathname;
    let body;
    try {
      body = JSON.parse(await request.text());
    } catch {
      body = null;
    }
    const verdict = admit(path, body, request.headers);
    if (verdict.refuse) {
      // A cap reached while other calls are still held may clear when they
      // reconcile, so only a cap reached with nothing in flight ends the attempt.
      const inFlight = calls.some((c) => c.state === "held");
      if (verdict.stop && !stop && !inFlight)
        stop = {outcome: verdict.stop, reason: verdict.refuse};
      return block(403, verdict.refuse);
    }
    const {call} = verdict;

    let res;
    let text;
    try {
      res = await upstream(`${upstreamUrl}/v1/messages`, {
        method: "POST",
        headers: forwardHeaders(request.headers, apiKey),
        body: JSON.stringify(verdict.body),
        signal: AbortSignal.timeout(Math.max(1, deadline - now()))
      });
      text = await res.text();
    } catch (err) {
      // It may have been billed: keep the full hold and stop.
      call.state = "unknown";
      stop ??= {outcome: "failed", reason: `the call failed: ${err.message}`};
      return block(502, stop.reason);
    }
    if (res.status !== 200) {
      // An API error is not billed. The hold is released and the turn is used.
      call.state = "error";
      call.status = res.status;
      journal(state());
      return new Response(text, {status: res.status, headers: passHeaders(res.headers)});
    }

    const reply = parseReply(text, res.headers.get("content-type"));
    if (!reply.usage) {
      call.state = "unknown";
      stop ??= {outcome: "failed", reason: "the response reported no usable usage"};
      return block(502, stop.reason);
    }
    call.state = "done";
    call.usage = {model_id: reply.model, ...reply.usage};
    if (reply.model !== PINNED_MODEL) {
      // G31: charge it, never pass it on, and pause the job.
      stop = {
        outcome: "failed",
        reason: `the response came from ${reply.model ?? "no model"}`,
        mismatch: true
      };
      return block(502, stop.reason);
    }
    journal(state());
    return new Response(text, {status: 200, headers: passHeaders(res.headers)});
  }

  return {handle, state, attempt: () => attemptOf(policy, state())};
}

// The Settlement fields for an attempt from the guard's journal. Any held or
// unknown call makes usage unknown, which the ledger charges in full.
export function attemptOf(policy, journal) {
  const billed = journal.calls.filter((c) => c.state !== "error");
  const known = billed.every((c) => c.state === "done");
  const calls = known ? billed.map((c) => c.usage) : null;
  return {
    calls,
    used_usd_micros: calls === null ? null : meteredMicros(policy.pricing, calls),
    stop: journal.stop,
    mismatch: journal.stop?.mismatch === true
  };
}

// Only standard pricing with five-minute cache writes is priced.
function priceMode(body, headers) {
  if (body.service_tier !== undefined && body.service_tier !== "standard_only") {
    return `service_tier ${body.service_tier} is not priced`;
  }
  // Fast mode costs twice as much.
  if (body.speed !== undefined && body.speed !== "standard") {
    return `speed ${body.speed} is not priced`;
  }
  const betas = headers.get("anthropic-beta") ?? "";
  if (/context-1m/.test(betas)) return "long-context pricing is not priced";
  let bad = null;
  const visit = (x) => {
    if (bad || x === null || typeof x !== "object") return;
    if (isObject(x.cache_control) && ![undefined, "5m"].includes(x.cache_control.ttl)) {
      bad = `cache_control ttl ${x.cache_control.ttl} is not priced`;
    }
    for (const v of Object.values(x)) visit(v);
  };
  visit(body);
  return bad;
}

// The reported model and non-overlapping usage of a JSON or streamed reply.
// Usage the policy cannot price (one-hour cache writes, another tier or speed) is unknown.
export function parseReply(text, contentType) {
  let message = null;
  let delta = null;
  try {
    if (/text\/event-stream/.test(contentType ?? "")) {
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5));
        if (event.type === "message_start") message = event.message;
        if (event.type === "message_delta" && event.usage) delta = {...delta, ...event.usage};
      }
    } else {
      message = JSON.parse(text);
    }
  } catch {
    return {model: null, usage: null};
  }
  const model = typeof message?.model === "string" ? message.model : null;
  const u = {...message?.usage, ...delta};
  const count = (x) => (x === undefined || x === null ? 0 : x);
  const usage = {
    input: u.input_tokens,
    cache_write_5m: count(u.cache_creation_input_tokens),
    cache_read: count(u.cache_read_input_tokens),
    output: u.output_tokens
  };
  const priced =
    Object.values(usage).every((n) => Number.isSafeInteger(n) && n >= 0) &&
    !(u.cache_creation?.ephemeral_1h_input_tokens > 0) &&
    [undefined, null, "standard"].includes(u.speed) &&
    [undefined, null, "standard"].includes(u.service_tier);
  return {model, usage: priced ? usage : null};
}

// The caller's API headers, or with a held key only the guard's own key.
function forwardHeaders(headers, apiKey) {
  const out = {"content-type": "application/json"};
  const names = apiKey
    ? ["anthropic-version", "anthropic-beta"]
    : ["x-api-key", "authorization", "anthropic-version", "anthropic-beta"];
  for (const name of names) {
    const v = headers.get(name);
    if (v) out[name] = v;
  }
  if (apiKey) out["x-api-key"] = apiKey;
  return out;
}

function passHeaders(headers) {
  const type = headers.get("content-type");
  return type ? {"content-type": type} : {};
}

// Serve a guard on 127.0.0.1. Returns {url, close}.
export function serveGuard(guard, {port = 0} = {}) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const out = await guard.handle(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks)
      })
    );
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

// --- One attempt

// Claude Code arguments for an allowed job: the exact model and the job's caps.
// --max-budget-usd is a secondary stop only; the guard enforces the bounds.
export function claudeArgs(policy, kind, reservation) {
  const args = [
    "--model",
    PINNED_MODEL,
    "--max-turns",
    String(policy.jobs[kind].turns),
    "--max-budget-usd",
    (reservation.max_usd_micros / 1e6).toFixed(6)
  ];
  const check = checkClaudeArgs(policy, args);
  if (!check.ok) throw new Error(check.message);
  return args;
}

// Environment for the Claude step: every call goes to the guard, and every
// model setting Claude Code reads names the pinned model.
export function claudeEnv(baseUrl) {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_MODEL: PINNED_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: PINNED_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: PINNED_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: PINNED_MODEL,
    ANTHROPIC_SMALL_FAST_MODEL: PINNED_MODEL,
    CLAUDE_CODE_SUBAGENT_MODEL: PINNED_MODEL,
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
  };
}

// Reserve, and only if allowed run the job through a guard, then settle.
// runModel({baseUrl, args, env}) => {succeeded: boolean}. It is never called for
// a refused or queued job. Returns {reserve, settlement?}.
export async function runAttempt({
  ledger,
  policy,
  request,
  replay = false,
  runModel,
  upstream,
  upstreamUrl,
  now = Date.now
}) {
  const reserve = await (replay ? ledger.reserveReplay(request) : ledger.reserve(request));
  if (reserve.state !== "allowed") return {reserve};
  const {kind} = request;
  const rid = reserve.reservation_id;

  // The ledger's maximum must match the reviewed policy this client enforces.
  if (reserve.max_usd_micros !== policy.jobs[kind]?.max_usd_micros) {
    const settlement = await ledger.settle({
      reservation_id: rid,
      used_usd_micros: 0,
      calls: [],
      outcome: "cancelled"
    });
    return {reserve: refused("budget-unverified"), settlement};
  }
  const guard = createCallGuard({policy, kind, reservation: reserve, upstream, upstreamUrl, now});
  const server = await serveGuard(guard);
  let succeeded = false;
  try {
    const out = await runModel({
      baseUrl: server.url,
      args: claudeArgs(policy, kind, reserve),
      env: claudeEnv(server.url)
    });
    succeeded = out?.succeeded === true;
  } catch {
    succeeded = false;
  } finally {
    await server.close();
  }
  const settlement = await ledger.settle(settlementFor(rid, guard.attempt(), succeeded));
  return {reserve, settlement, attempt: guard.attempt()};
}

// The Settlement for an attempt. Success needs the job's own success plus known
// usage, with some output, on the pinned model for every call.
export function settlementFor(reservationId, attempt, succeeded) {
  let outcome = attempt.stop?.outcome ?? (succeeded ? "succeeded" : "failed");
  const answered = attempt.calls?.some((c) => c.output > 0) === true;
  if (outcome === "succeeded" && !answered) outcome = "failed";
  if (!OUTCOMES.includes(outcome)) outcome = "failed";
  return {
    reservation_id: reservationId,
    used_usd_micros: attempt.used_usd_micros,
    calls: attempt.calls,
    outcome
  };
}

// --- GitHub Actions CLI, used by .github/actions/docs-ai-gate

// The job's OIDC token for the ledger audience. Needs `id-token: write`.
export async function actionsToken(env, fetch = globalThis.fetch) {
  const {ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer} = env;
  if (!url || !bearer) throw new Error("no OIDC token: the job needs id-token: write");
  const audience = env.DOCS_AI_LEDGER_AUDIENCE || "docs-ai-ledger";
  const res = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, {
    headers: {authorization: `bearer ${bearer}`}
  });
  const body = await res.json();
  if (typeof body?.value !== "string") throw new Error("the OIDC token request failed");
  return body.value;
}

// Run one action operation. io: {env, fetch, now, startGuard, stopGuard,
// readFile, write: {output, env, summary}}. Returns an exit code.
export async function runAction(operation, io) {
  const {env} = io;
  const input = (name) => (env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`] ?? "").trim();
  if (operation === "reserve") return actionReserve(input, io);
  if (operation === "settle") return actionSettle(input, io);
  if (operation === "command") return actionCommand(input, io);
  if (operation === "intent") return actionIntent(input, io);
  if (operation === "results") return actionResults(input, io);
  if (operation === "label-heads") return actionLabelHeads(input, io);
  if (operation === "reconcile") return actionReconcile(input, io);
  io.write.summary(`docs-ai-gate: unknown operation ${JSON.stringify(operation)}\n`);
  return 1;
}

async function actionReserve(input, io) {
  const {env, write} = io;
  // Until a reservation is allowed, the Claude step can reach no model.
  write.env("ANTHROPIC_BASE_URL", NO_MODEL_URL);
  const stopWith = (reason, extra = {}) => {
    write.output("state", extra.state ?? "refused");
    write.output("reason", reason);
    write.output("model", "");
    write.output("max-turns", "");
    write.output("reservation-id", "");
    if (extra.queue_id) write.output("queue-id", extra.queue_id);
    write.summary(
      `docs-ai-gate did not start the Claude job: ${extra.state ?? "refused"} (${reason}).\n`
    );
    return 0;
  };

  let policy;
  try {
    policy = loadPolicy(io.readFile(input("policy-file") || ".github/docs-ai-policy.yml", "utf8"));
  } catch {
    return stopWith("budget-unverified");
  }
  const kind = input("kind");
  const pr = Number(input("pr"));
  const request = {
    v: 1,
    repo: env.GITHUB_REPOSITORY,
    pr,
    sha: input("sha"),
    kind,
    request: input("request") || "auto",
    unit: input("unit") || "pr",
    attempt: Number(input("attempt") || "1"),
    actor: input("actor") || null,
    round: input("round") ? Number(input("round")) : null
  };
  if (input("queue-id")) request.queue_id = input("queue-id");
  const files = input("prompt-files").split(/\s+/).filter(Boolean);
  if (!JOB_KINDS.includes(kind) || kind === "product-check" || files.length === 0) {
    return stopWith("invalid-request");
  }
  try {
    request.prompt_revision = promptRevision(
      files.map((path) => ({path, bytes: io.readFile(path)}))
    );
  } catch {
    return stopWith("invalid-request");
  }

  const ledger = ledgerFor(input, io);
  const res = await ledger.reserve(request);
  if (res.state === "queued") return stopWith("queued", {state: "queued", queue_id: res.queue_id});
  if (res.state !== "allowed") return stopWith(res.reason);
  if (res.max_usd_micros !== policy.jobs[kind].max_usd_micros) {
    await ledger
      .settle({
        reservation_id: res.reservation_id,
        used_usd_micros: 0,
        calls: [],
        outcome: "cancelled"
      })
      .catch(() => {});
    return stopWith("budget-unverified");
  }

  const baseUrl = await io.startGuard({
    policyFile: input("policy-file") || ".github/docs-ai-policy.yml",
    kind,
    reservation: res,
    prompt_revision: request.prompt_revision
  });
  for (const [k, v] of Object.entries(claudeEnv(baseUrl))) write.env(k, v);
  write.output("state", "allowed");
  write.output("reason", "");
  write.output("model", PINNED_MODEL);
  write.output("max-turns", String(policy.jobs[kind].turns));
  write.output("reservation-id", res.reservation_id);
  write.output("base-url", baseUrl);
  write.output("claude-args", claudeArgs(policy, kind, res).join(" "));
  write.output("prompt-revision", request.prompt_revision);
  return 0;
}

async function actionSettle(input, io) {
  const {write} = io;
  const rid = input("reservation-id");
  if (!RESERVATION_ID.test(rid)) {
    write.summary("docs-ai-gate: no reservation to settle.\n");
    return 1;
  }
  const policy = loadPolicy(
    io.readFile(input("policy-file") || ".github/docs-ai-policy.yml", "utf8")
  );
  // The guard's journal. A missing or unreadable one means unknown usage.
  const journal = io.stopGuard(rid);
  const attempt = journal
    ? attemptOf(policy, journal)
    : {calls: null, used_usd_micros: null, stop: null, mismatch: false};
  const settlement = settlementFor(rid, attempt, executionSucceeded(input("execution-file"), io));

  const ledger = ledgerFor(input, io);
  let stored = null;
  for (let i = 0; i < 3 && !stored; i++) {
    stored = await ledger.settle(settlement).catch(() => null);
  }
  if (input("attempt-file")) {
    io.writeFile(
      input("attempt-file"),
      JSON.stringify(
        {
          reservation_id: rid,
          prompt_revision: journal?.prompt_revision ?? null,
          settlement: stored ?? settlement
        },
        null,
        2
      )
    );
  }
  write.output("outcome", settlement.outcome);
  if (attempt.mismatch) {
    write.summary(
      `docs-ai-gate: ${attempt.stop.reason}. The output was discarded, the usage ` +
        "charged and this job paused pending investigation.\n"
    );
  }
  if (!stored) {
    write.summary(
      "docs-ai-gate: the ledger did not accept the settlement. The reservation " +
        "expires and counts at its full amount.\n"
    );
    return 1;
  }
  return 0;
}

// docs-ai-commands.yml: screen the issue_comment payload, forward a command
// to the ledger and output a one-line reply for the reply job. Never fails the
// job: a ledger it cannot reach is a rejection with a reply.
async function actionCommand(input, io) {
  const {env, write} = io;
  const finish = (r) => {
    write.output("outcome", r.outcome);
    write.output("reason", r.reason ?? "");
    write.output("command", r.command ?? "");
    write.output("reply", replyFor(r) ?? "");
    const why = r.reason ? ` (${r.reason})` : "";
    write.summary(`docs-ai-gate: comment command ${r.outcome}${why}.\n`);
    return 0;
  };
  let event;
  try {
    event = JSON.parse(io.readFile(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return finish({outcome: "ignored", reason: "no-event"});
  }
  const screened = screenEvent(event);
  if (screened.outcome !== "forward") return finish(screened);
  const ledger = ledgerFor(input, io);
  const body = {
    v: 1,
    repo: env.GITHUB_REPOSITORY,
    pr: screened.pr,
    comment_id: screened.comment_id
  };
  return finish({command: screened.command, ...(await ledger.command(body))});
}

// docs-grade.yml on a PR event: send main's classification of the head to the
// ledger, which records the grade intent. Fails the job when nothing was recorded.
async function actionIntent(input, io) {
  const {env, write} = io;
  let head;
  try {
    head = JSON.parse(io.readFile(input("head-file"), "utf8"));
  } catch {
    head = null;
  }
  const pr = Number(input("pr"));
  if (typeof head?.grade_required !== "boolean" || typeof head.sdk_floor !== "boolean") {
    write.summary("docs-ai-gate: the head facts are unreadable. No grade intent recorded.\n");
    return 1;
  }
  const body = {
    v: 1,
    repo: env.GITHUB_REPOSITORY,
    pr,
    sha: input("sha"),
    grade_required: head.grade_required,
    sdk_floor: head.sdk_floor
  };
  const res = await ledgerFor(input, io).intent(body);
  const state = res.body?.state ?? "";
  write.output("state", state);
  write.output("reason", res.body?.reason ?? "");
  write.summary(`docs-ai-gate: grade intent ${state || `not recorded (${res.status})`}.\n`);
  return res.status === 200 ? 0 : 1;
}

// docs-grade.yml after the grade job: publish the validated Grade. A walkthrough
// page is `recorded`: the ledger publishes its aggregate. A head that
// moved on is not a failure (state refused, reason stale-commit); anything else
// that was not published fails the job.
async function actionResults(input, io) {
  const {write} = io;
  let result;
  try {
    result = JSON.parse(io.readFile(input("result-file"), "utf8"));
  } catch {
    write.summary("docs-ai-gate: no result file to publish.\n");
    return 1;
  }
  // Results are write-once, so a post the ledger could not take is safe to repeat.
  const ledger = ledgerFor(input, io);
  let res = {status: 0};
  for (let i = 0; i < 3 && [0, 503].includes(res.status); i++) res = await ledger.results(result);
  const state = res.body?.state ?? "";
  const reason = res.body?.reason ?? "";
  write.output("state", state);
  write.output("reason", reason);
  write.summary(
    `docs-ai-gate: result ${state || "not published"}${reason ? ` (${reason})` : ""}.\n`
  );
  if (res.status === 200 && ["published", "recorded"].includes(state)) return 0;
  return state === "refused" && reason === "stale-commit" ? 0 : 1;
}

// docs-code-checked-refresh.yml: write the recorded head of each label event
// to result-file as {event_id: sha}. Fails the job when the ledger cannot
// answer, so no label is removed on a guess.
async function actionLabelHeads(input, io) {
  const {env, write} = io;
  const pr = Number(input("pr"));
  const res = await ledgerFor(input, io).labelHeads(env.GITHUB_REPOSITORY, pr);
  const heads = res.body?.heads;
  const ok =
    res.status === 200 &&
    res.body?.pr === pr &&
    isObject(heads) &&
    Object.entries(heads).every(([id, sha]) => /^\d+$/.test(id) && /^[0-9a-f]{40}$/.test(sha));
  if (!ok || !input("result-file")) {
    write.summary(`docs-ai-gate: the label heads could not be read (${res.status}).\n`);
    return 1;
  }
  io.writeFile(input("result-file"), JSON.stringify(heads));
  write.summary(`docs-ai-gate: read ${Object.keys(heads).length} recorded label heads.\n`);
  return 0;
}

// After a workflow's own write (such as a label removal), ask the ledger to
// reconcile the gate: a bot's write never starts another workflow.
async function actionReconcile(input, io) {
  const {env, write} = io;
  const body = {v: 1, repo: env.GITHUB_REPOSITORY, pr: Number(input("pr"))};
  const res = await ledgerFor(input, io).reconcile(body);
  const state = res.body?.state ?? "";
  write.output("state", state);
  write.summary(`docs-ai-gate: gate reconciliation ${state || `not requested (${res.status})`}.\n`);
  return res.status === 200 && state === "requested" ? 0 : 1;
}

function ledgerFor(input, io) {
  return createLedgerClient({
    url: input("ledger-url") || io.env.DOCS_AI_LEDGER_URL,
    token: () => actionsToken(io.env, io.fetch),
    fetch: io.fetch
  });
}

// claude-code-action's execution file: a JSON list whose last `result` entry
// says whether the run succeeded.
function executionSucceeded(file, io) {
  if (!file) return false;
  try {
    const log = JSON.parse(io.readFile(file, "utf8"));
    const result = [...log].reverse().find((m) => m?.type === "result");
    return result?.subtype === "success" && result.is_error !== true;
  } catch {
    return false;
  }
}

// --- Process wiring for the composite action

function guardStateFile(env, rid) {
  return join(env.RUNNER_TEMP || "/tmp", "docs-ai-gate", `${rid}.json`);
}

// Start the guard as a detached process that lives until the job ends, and
// wait for it to report its URL.
function startGuardProcess(env) {
  return async ({policyFile, kind, reservation, prompt_revision}) => {
    const file = guardStateFile(env, reservation.reservation_id);
    mkdirSync(dirname(file), {recursive: true});
    const config = {policyFile, kind, reservation, prompt_revision, journal: file};
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "guard"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: {...env, DOCS_AI_GUARD: JSON.stringify(config)}
    });
    const url = await new Promise((resolve, reject) => {
      child.stdout.once("data", (d) => resolve(String(d).trim()));
      child.once("exit", () => reject(new Error("the guard did not start")));
    });
    child.stdout.destroy();
    child.unref();
    writeFileSync(`${file}.pid`, String(child.pid));
    return url;
  };
}

function stopGuardProcess(env) {
  return (rid) => {
    const file = guardStateFile(env, rid);
    try {
      process.kill(Number(readFileSync(`${file}.pid`, "utf8")));
    } catch {
      // Already gone.
    }
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
}

async function runGuardProcess(env) {
  const config = JSON.parse(env.DOCS_AI_GUARD);
  const policy = loadPolicy(readFileSync(config.policyFile, "utf8"));
  // The real key, from the reserve step's environment only. The Claude step
  // gets a placeholder; the guard replaces it on every call.
  const apiKey = env.DOCS_AI_UPSTREAM_KEY || null;
  const guard = createCallGuard({
    policy,
    kind: config.kind,
    reservation: config.reservation,
    apiKey,
    journal: (state) =>
      writeFileSync(
        config.journal,
        JSON.stringify({...state, prompt_revision: config.prompt_revision})
      )
  });
  writeFileSync(
    config.journal,
    JSON.stringify({...guard.state(), prompt_revision: config.prompt_revision})
  );
  const server = await serveGuard(guard);
  process.stdout.write(`${server.url}\n`);
}

async function main(argv, env) {
  const [command] = argv;
  if (command === "guard") return runGuardProcess(env);
  if (command !== "action") throw new Error("usage: client.mjs action|guard");
  const operation = (env.INPUT_OPERATION ?? "").trim();
  const append = (file, text) => file && appendFileSync(file, text);
  const code = await runAction(operation, {
    env,
    fetch: globalThis.fetch,
    readFile: (path, enc) => readFileSync(path, enc),
    writeFile: (path, text) => writeFileSync(path, text),
    startGuard: startGuardProcess(env),
    stopGuard: stopGuardProcess(env),
    write: {
      output: (k, v) => append(env.GITHUB_OUTPUT, `${k}=${v}\n`),
      env: (k, v) => append(env.GITHUB_ENV, `${k}=${v}\n`),
      summary: (text) => {
        append(env.GITHUB_STEP_SUMMARY, text);
        process.stderr.write(text);
      }
    }
  });
  process.exitCode = code;
}

function refused(reason) {
  return {state: "refused", reason};
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  fileURLToPath(import.meta.url) === process.argv[1]
) {
  main(process.argv.slice(2), process.env).catch((err) => {
    process.stderr.write(`docs-ai-gate: ${err.message}\n`);
    process.exitCode = 1;
  });
}
