// Comment commands: the parser, the event screen and the reply text, the
// action's `command` operation against a fake ledger, and static checks on
// docs-ai-commands.yml (written, never run here). No network.
// The Worker side (POST /v1/commands) is replayed in worker/test/commands.test.mjs.

import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import yaml from "js-yaml";
import {COMMANDS, parseCommand, replyFor, screenEvent} from "../commands.mjs";
import {runAction} from "../client.mjs";

const root = new URL("../../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("only a comment that is exactly one command line is a command", () => {
  assert.deepEqual(Object.values(COMMANDS).sort(), ["approve", "regrade", "review", "walkthrough"]);
  assert.equal(parseCommand("/docs-ai approve"), "approve");
  assert.equal(parseCommand("  /docs-ai regrade \r\n"), "regrade");
  assert.equal(parseCommand("\n\n/docs-ai walkthrough\n"), "walkthrough");
  assert.equal(parseCommand("@claude review"), "review");
  for (const text of [
    "",
    "looks good",
    "/docs-ai approve please",
    "please /docs-ai approve",
    "/docs-ai Approve",
    "/docs-ai  approve",
    "/docs-ai approve\n/docs-ai regrade",
    "/docs-ai approve\nthanks",
    "> /docs-ai approve",
    "`/docs-ai approve`",
    "@claude review this",
    "@Claude review",
    "/docs-ai",
    "/docs-ai help",
    "/docs-ai toString",
    "constructor",
    null,
    undefined,
    42
  ]) {
    assert.equal(parseCommand(text), null, JSON.stringify(text));
  }
});

// An issue_comment webhook payload.
function event(o = {}) {
  return {
    action: "created",
    issue: {number: 7, pull_request: {url: "https://api.github.com/repos/x/y/pulls/7"}},
    comment: {id: 901, body: "/docs-ai approve", user: {login: "maintainer-mo", type: "User"}},
    ...o
  };
}

test("the screen ignores edits, ordinary issues, bots and ordinary comments", () => {
  assert.deepEqual(screenEvent(event()), {
    outcome: "forward",
    command: "approve",
    pr: 7,
    comment_id: "901"
  });
  const ignored = (e) => screenEvent(e).reason;
  assert.equal(ignored(event({action: "edited"})), "not-created");
  assert.equal(ignored(event({action: "deleted"})), "not-created");
  assert.equal(ignored(event({issue: {number: 7}})), "not-a-pull-request");
  const bot = (user) => event({comment: {id: 901, body: "/docs-ai approve", user}});
  assert.equal(ignored(bot({login: "docs-gate[bot]", type: "Bot"})), "bot");
  assert.equal(ignored(bot({login: "renovate[bot]", type: "User"})), "bot");
  assert.equal(
    ignored(event({comment: {id: 901, body: "thanks!", user: {login: "a", type: "User"}}})),
    "not-a-command"
  );
  assert.equal(ignored({}), "not-created");
  assert.equal(ignored(null), "not-created");
  assert.equal(
    ignored(event({comment: {id: -1, body: "@claude review", user: {login: "a", type: "User"}}})),
    "invalid-event"
  );
});

test("replies are one line of fixed text, and none for ignored or repeated events", () => {
  const base = {v: 1, repo: "kinde-oss/documentation", pr: 7, request: "comment:901"};
  const sha = "a".repeat(40);
  assert.equal(replyFor({outcome: "ignored", reason: "bot"}), null);
  assert.equal(
    replyFor({...base, command: "approve", outcome: "approved", sha, repeated: true}),
    null
  );
  const approved = replyFor({...base, command: "approve", outcome: "approved", sha});
  assert.match(approved, new RegExp(`commit ${sha} only`));
  assert.match(approved, /not a merge approval/);
  assert.match(
    replyFor({...base, command: "regrade", outcome: "intent", sha}),
    /fresh grade .* comment:901/
  );
  assert.match(
    replyFor({...base, command: "review", outcome: "coalesced", sha}),
    /joins the review round/
  );
  for (const [command, reason, pattern] of [
    ["approve", "not-trusted", /Write role or above/],
    ["regrade", "not-trusted", /giants team/],
    ["walkthrough", "not-trusted", /same-repository/],
    ["review", "not-trusted", /PR's author/],
    ["walkthrough", "level", /lv5 and lv6/],
    ["review", "draft", /draft/],
    ["review", "counter-limit", /review-again/],
    ["approve", "stale-commit", /closed/],
    ["approve", "ledger-unavailable", /Nothing started/]
  ]) {
    const text = replyFor({...base, command, outcome: "rejected", reason, sha});
    assert.match(text, pattern, `${command} ${reason}`);
    assert.doesNotMatch(text, /\n/);
  }
});

// --- The action's `command` operation

function actionIo(payload, {fetch}) {
  const out = {output: {}, summary: ""};
  const env = {
    GITHUB_REPOSITORY: "kinde-oss/documentation",
    GITHUB_EVENT_PATH: "/runner/event.json",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
    DOCS_AI_LEDGER_URL: "https://ledger.test",
    INPUT_OPERATION: "command"
  };
  const io = {
    env,
    fetch,
    readFile: (path) => {
      if (path !== env.GITHUB_EVENT_PATH) throw new Error(`no file ${path}`);
      return JSON.stringify(payload);
    },
    write: {
      output: (k, v) => (out.output[k] = v),
      env: () => assert.fail("the command operation exports nothing"),
      summary: (t) => (out.summary += t)
    }
  };
  return {io, out};
}

function ledger(answer) {
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://oidc.test/")) {
      return Response.json({value: "eyJoidc.token.sig"});
    }
    sent.push({url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body)});
    if (answer instanceof Error) throw answer;
    return typeof answer === "number"
      ? new Response("{}", {status: answer})
      : Response.json(answer(sent.at(-1).body));
  };
  return {fetch, sent};
}

test("action command: an ignored event never reaches the ledger", async () => {
  for (const payload of [
    event({action: "edited"}),
    event({issue: {number: 7}}),
    event({comment: {id: 901, body: "/docs-ai approve", user: {login: "x[bot]", type: "Bot"}}}),
    event({comment: {id: 901, body: "nice", user: {login: "x", type: "User"}}})
  ]) {
    const l = ledger(() => assert.fail("reached the ledger"));
    const {io, out} = actionIo(payload, {fetch: l.fetch});
    assert.equal(await runAction("command", io), 0);
    assert.equal(out.output.outcome, "ignored");
    assert.equal(out.output.reply, "");
    assert.equal(l.sent.length, 0);
  }
});

test("action command: sends only the PR and comment ID, with the job's OIDC token", async () => {
  const sha = "b".repeat(40);
  const l = ledger((body) => ({
    ...body,
    request: `comment:${body.comment_id}`,
    command: "regrade",
    sha,
    actor: "3001",
    outcome: "intent",
    reason: null
  }));
  const {io, out} = actionIo(
    event({comment: {id: 902, body: "/docs-ai regrade", user: {login: "g", type: "User"}}}),
    {
      fetch: l.fetch
    }
  );
  assert.equal(await runAction("command", io), 0);
  assert.deepEqual(l.sent, [
    {
      url: "https://ledger.test/v1/commands",
      auth: "Bearer eyJoidc.token.sig",
      body: {v: 1, repo: "kinde-oss/documentation", pr: 7, comment_id: "902"}
    }
  ]);
  assert.equal(out.output.outcome, "intent");
  assert.equal(out.output.command, "regrade");
  assert.match(out.output.reply, /comment:902/);
});

test("action command: an unreachable or odd ledger starts nothing and says so", async () => {
  for (const answer of [503, new Error("down"), () => ({outcome: "allowed"}), () => [1]]) {
    const {io, out} = actionIo(event(), {fetch: ledger(answer).fetch});
    assert.equal(await runAction("command", io), 0);
    assert.equal(out.output.outcome, "rejected");
    assert.equal(out.output.reason, "ledger-unavailable");
    assert.match(out.output.reply, /Nothing started/);
  }
  const noUrl = actionIo(event(), {fetch: ledger(503).fetch});
  delete noUrl.io.env.DOCS_AI_LEDGER_URL;
  await runAction("command", noUrl.io);
  assert.equal(noUrl.out.output.reason, "ledger-unavailable");
});

// --- docs-ai-commands.yml

const text = read(".github/workflows/docs-ai-commands.yml");
const wf = yaml.load(text);

test("runs on new comments only, from main, with no PR code and no model", () => {
  assert.deepEqual(wf.on, {issue_comment: {types: ["created"]}});
  assert.equal(wf.concurrency, undefined, "a concurrency group would cancel pending commands");
  assert.deepEqual(Object.keys(wf.jobs), ["command", "reply"]);
  assert.match(wf.jobs.command.if, /github\.event\.issue\.pull_request/);
  assert.match(wf.jobs.command.if, /user\.type != 'Bot'/);
  const checkouts = wf.jobs.command.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkouts.length, 1);
  assert.equal(checkouts[0].with.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(checkouts[0].with["persist-credentials"], false);
  assert.doesNotMatch(text, /pull_request\.head|github\.head_ref|refs\/pull/);
  assert.doesNotMatch(text, /claude-code-action|anthropic|ANTHROPIC/i);
  assert.doesNotMatch(text, /\$\{\{[^}]*secrets\./);
});

test("the ledger call uses the gate action with OIDC, and only the reply job writes", () => {
  assert.deepEqual(wf.permissions, {});
  const {command, reply} = wf.jobs;
  assert.deepEqual(command.permissions, {contents: "read", "id-token": "write"});
  const gate = command.steps.find((s) => s.uses === "./.github/actions/docs-ai-gate");
  assert.deepEqual(gate.with, {operation: "command"});
  assert.equal(command.env.DOCS_AI_LEDGER_URL, "${{ vars.DOCS_AI_LEDGER_URL }}");

  assert.deepEqual(reply.needs, "command");
  assert.deepEqual(reply.permissions, {"pull-requests": "write"});
  assert.match(reply.if, /needs\.command\.outputs\.reply != ''/);
  for (const step of reply.steps) {
    assert.equal(step.uses, undefined, "the reply job runs no actions");
    // Untrusted values reach the shell only through env, never interpolated.
    assert.doesNotMatch(step.run, /\$\{\{/);
  }
});

test("every action is local or pinned to a full commit SHA", () => {
  for (const job of Object.values(wf.jobs)) {
    for (const ref of job.steps.map((s) => s.uses).filter(Boolean)) {
      assert.match(ref, /^(\.\/|[\w.-]+\/[\w.-]+@[0-9a-f]{40}$)/, ref);
    }
  }
});
