// Comment commands replayed against the whole ledger service: POST /v1/commands
// from docs-ai-commands.yml's OIDC identity, with valid, invalid, repeated and
// stale events for every command. Only eligible requests create intents.
// Fake GitHub, local D1, fake clock. No network.

import {test} from "node:test";
import assert from "node:assert/strict";
import {runAction} from "../../client.mjs";
import {replyFor} from "../../commands.mjs";
import {MIN, sha} from "./harness.mjs";
import {ID, REPO, request, service, settlement} from "./service.mjs";

const COMMANDS = "docs-ai-commands.yml";
const GRADE = "docs-grade.yml";
const REVIEW = "docs-review.yml";

function setup() {
  const s = service();
  s.gh.state.users["docs-gate[bot]"] = {id: 4001, permission: "write", role_name: "write"};
  let next = 900;
  // A new comment on `pr` by `author`. Returns its ID.
  s.comment = (pr, author, body) => {
    const id = ++next;
    s.gh.state.comments[id] = {author, pr, body};
    return id;
  };
  s.command = (pr, id, as = s.oidc(COMMANDS, "issue_comment")) =>
    s.call("POST", "/v1/commands", {body: {v: 1, repo: REPO, pr, comment_id: String(id)}, as});
  s.intents = async () =>
    (await s.db.prepare("SELECT * FROM command_intents ORDER BY created_at, request").all())
      .results;
  s.created = async () => (await s.intents()).filter((i) => i.outcome === "intent");
  return s;
}

const outcome = async (res) => {
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

test("only the commands workflow on issue_comment may send a command", async () => {
  const s = setup();
  s.pull(1, "sdk-sam");
  const id = s.comment(1, "giant-gina", "/docs-ai regrade");
  assert.equal((await s.command(1, id, s.oidc(GRADE))).status, 403);
  assert.equal((await s.command(1, id, s.oidc(COMMANDS, "workflow_dispatch"))).status, 403);
  assert.equal((await s.command(1, id, null)).status, 401);
  const send = (body) =>
    s.call("POST", "/v1/commands", {body, as: s.oidc(COMMANDS, "issue_comment")});
  for (const body of [
    {v: 1, repo: REPO, pr: 1},
    {v: 1, repo: REPO, pr: 1, comment_id: id},
    {v: 1, repo: REPO, pr: "1", comment_id: String(id)},
    {v: 1, repo: "kinde-oss/other", pr: 1, comment_id: String(id)},
    {v: 2, repo: REPO, pr: 1, comment_id: String(id)},
    {v: 1, repo: REPO, pr: 1, comment_id: String(id), sha: sha(1)}
  ]) {
    assert.deepEqual((await send(body)).body, {state: "refused", reason: "invalid-request"});
  }
  assert.deepEqual(await s.intents(), []);
});

test("/docs-ai approve: Write or above, not the author, for the current head only", async () => {
  const s = setup();
  s.pull(1, "outside-olly");
  const reserve = (head = sha(1)) =>
    s.call("POST", "/v1/reserve", {body: request(1, {sha: head}), as: s.oidc(GRADE)});
  assert.equal((await reserve()).body.reason, "awaiting-approval");

  // Invalid: the author, no Write role, not exactly the command, a bot.
  const rejected = async (author, reason) =>
    assert.deepEqual(
      [(await outcome(await s.command(1, s.comment(1, author, "/docs-ai approve")))).reason],
      [reason]
    );
  await rejected("outside-olly", "not-trusted");
  await rejected("triage-tia", "not-trusted");
  await rejected("staff-sid", "not-trusted");
  const chatty = await outcome(
    await s.command(1, s.comment(1, "maintainer-mo", "/docs-ai approve\nlooks fine"))
  );
  assert.deepEqual([chatty.outcome, chatty.reason], ["ignored", "not-a-command"]);
  const bot = await outcome(await s.command(1, s.comment(1, "docs-gate[bot]", "/docs-ai approve")));
  assert.deepEqual([bot.outcome, bot.reason], ["ignored", "bot"]);
  assert.equal((await reserve()).body.reason, "awaiting-approval", "nothing approved yet");

  // Valid.
  const id = s.comment(1, "maintainer-mo", "/docs-ai approve");
  const ok = await outcome(await s.command(1, id));
  assert.deepEqual(ok, {
    v: 1,
    repo: REPO,
    pr: 1,
    request: `comment:${id}`,
    command: "approve",
    sha: sha(1),
    actor: ID["maintainer-mo"],
    outcome: "approved",
    reason: null
  });
  assert.equal((await reserve()).body.state, "allowed");

  // Repeated: the redelivery answers the same, records nothing new.
  assert.deepEqual(await outcome(await s.command(1, id)), {...ok, repeated: true});

  // Stale: after a push, a redelivery stays bound to the head it approved.
  s.pull(1, "outside-olly", {head_sha: sha(77)});
  assert.deepEqual(await outcome(await s.command(1, id)), {...ok, repeated: true});
  assert.equal((await reserve(sha(77))).body.reason, "awaiting-approval");
  const fresh = await outcome(await s.command(1, s.comment(1, "giant-gina", "/docs-ai approve")));
  assert.deepEqual([fresh.outcome, fresh.sha], ["approved", sha(77)]);
  assert.equal((await reserve(sha(77))).body.state, "allowed");

  // Approval is spending permission, never an intent.
  assert.deepEqual(await s.created(), []);
  const approvals = await s.db.prepare("SELECT sha, actor FROM approvals ORDER BY sha").all();
  assert.deepEqual(approvals.results, [
    {sha: sha(1), actor: ID["maintainer-mo"]},
    {sha: sha(77), actor: ID["giant-gina"]}
  ]);
});

test("/docs-ai approve covers only a head that was there when the comment was made", async () => {
  const s = setup();
  const at = (minutes) => new Date(s.clock.t + minutes * MIN).toISOString();
  const run = async (pr, o) => {
    s.pull(pr, "outside-olly", {fork: true, ...o});
    const id = s.comment(pr, "maintainer-mo", "/docs-ai approve");
    s.gh.state.comments[id].at = at(-2);
    return outcome(await s.command(pr, id));
  };
  const approved = async (pr) =>
    (await s.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE pr = ?1").bind(pr).first()).n;

  assert.equal((await run(20, {pushed_at: at(-3)})).outcome, "approved");
  // A push between the comment and its processing, and one in the same second.
  for (const [pr, pushed_at] of [[21, at(-1)], [22, at(-2)]]) {
    const res = await run(pr, {pushed_at});
    assert.deepEqual([res.outcome, res.reason], ["rejected", "head-moved"]);
    assert.match(replyFor(res), /pushed around the time of the comment/);
    assert.equal(await approved(pr), 0, "nothing approved");
  }

  // The fork is gone, so GitHub no longer says when it was pushed to. Only a
  // head the ledger had recorded before the comment can be approved.
  assert.equal((await run(23, {pushed_at: null})).reason, "head-moved");
  const seen = (pr, when) =>
    s.db
      .prepare("INSERT INTO head_facts (repo, pr, sha, grade_required, sdk_floor, recorded_at) VALUES (?1, ?2, ?3, 1, 0, ?4)")
      .bind(REPO, pr, sha(pr), when)
      .run();
  await seen(24, at(-1));
  assert.equal((await run(24, {pushed_at: null})).reason, "head-moved");
  await seen(25, at(-5));
  assert.equal((await run(25, {pushed_at: null})).outcome, "approved");
});

test("stale events: deleted, edited, moved, closed and ordinary issues", async () => {
  const s = setup();
  s.pull(1, "outside-olly");
  s.pull(2, "outside-olly");

  // Deleted before the workflow ran.
  const gone = await outcome(await s.command(1, 999999));
  assert.deepEqual([gone.outcome, gone.reason], ["ignored", "stale"]);
  // Edited away from the command before the workflow ran.
  const edited = s.comment(1, "maintainer-mo", "/docs-ai approve");
  s.gh.state.comments[edited].body = "/docs-ai approve (oops, wrong PR)";
  assert.equal((await outcome(await s.command(1, edited))).reason, "not-a-command");
  // A comment on another PR sent as this one.
  const elsewhere = s.comment(2, "maintainer-mo", "/docs-ai approve");
  assert.equal((await outcome(await s.command(1, elsewhere))).reason, "stale");
  // Closed.
  s.pull(1, "outside-olly", {state: "closed"});
  const closed = await outcome(
    await s.command(1, s.comment(1, "maintainer-mo", "/docs-ai approve"))
  );
  assert.deepEqual([closed.outcome, closed.reason], ["rejected", "stale-commit"]);
  // An ordinary issue, not a pull request.
  const issue = await outcome(await s.command(50, s.comment(50, "giant-gina", "/docs-ai regrade")));
  assert.deepEqual([issue.outcome, issue.reason], ["ignored", "not-a-pull-request"]);

  assert.deepEqual(await s.intents(), []);
  assert.equal((await s.db.prepare("SELECT COUNT(*) AS n FROM approvals").first()).n, 0);
});

test("/docs-ai regrade: a giant only, one intent per comment, reused on redelivery", async () => {
  const s = setup();
  s.pull(2, "sdk-sam");
  for (const author of ["maintainer-mo", "pending-pat", "writer-wren", "sdk-sam"]) {
    const res = await outcome(await s.command(2, s.comment(2, author, "/docs-ai regrade")));
    assert.deepEqual([res.outcome, res.reason], ["rejected", "not-trusted"], author);
  }
  const id = s.comment(2, "giant-gina", "/docs-ai regrade");
  const ok = await outcome(await s.command(2, id));
  assert.deepEqual(ok, {
    v: 1,
    repo: REPO,
    pr: 2,
    request: `comment:${id}`,
    command: "regrade",
    sha: sha(2),
    actor: ID["giant-gina"],
    outcome: "intent",
    reason: null
  });
  assert.deepEqual(await outcome(await s.command(2, id)), {...ok, repeated: true});
  const intents = await s.created();
  assert.equal(intents.length, 1);
  assert.deepEqual(
    {kind: intents[0].kind, sha: intents[0].sha, request: intents[0].request},
    {kind: "grade", sha: sha(2), request: `comment:${id}`}
  );

  // The intent is what the grade job later reserves with: the ledger agrees.
  const reserved = await s.call("POST", "/v1/reserve", {
    body: request(2, {request: `comment:${id}`, actor: ID["giant-gina"]}),
    as: s.oidc(GRADE)
  });
  assert.equal(reserved.body.state, "allowed");

  // A distinct later comment is a distinct request.
  const again = await outcome(await s.command(2, s.comment(2, "giant-gina", "/docs-ai regrade")));
  assert.equal(again.outcome, "intent");
  assert.equal((await s.created()).length, 2);
});

test("/docs-ai walkthrough: a giant, lv5 or lv6, same-repository trusted authors", async () => {
  const s = setup();
  s.pull(3, "sdk-sam", {labels: ["lv5", "sdk"]});
  s.pull(4, "writer-wren", {labels: ["lv6"]});
  s.pull(5, "sdk-sam", {labels: ["lv4"]});
  s.pull(6, "sdk-sam");
  s.pull(7, "outside-olly", {labels: ["lv5"]});
  s.pull(8, "writer-wren", {labels: ["lv5"], fork: true});
  const ask = async (pr, author = "giant-gina") =>
    outcome(await s.command(pr, s.comment(pr, author, "/docs-ai walkthrough")));

  assert.equal((await ask(3, "maintainer-mo")).reason, "not-trusted");
  assert.equal((await ask(5)).reason, "level");
  assert.equal((await ask(6)).reason, "level", "no level label yet");
  assert.equal((await ask(7)).reason, "not-trusted", "outside author");
  assert.equal((await ask(8)).reason, "not-trusted", "fork");
  assert.deepEqual(await s.created(), []);

  const a = await ask(3);
  const b = await ask(4);
  assert.deepEqual([a.outcome, b.outcome], ["intent", "intent"]);
  assert.deepEqual(
    (await s.created()).map((i) => [i.pr, i.kind, i.sha]),
    [
      [3, "walkthrough", sha(3)],
      [4, "walkthrough", sha(4)]
    ]
  );
});

test("@claude review: the trusted author on a ready PR", async () => {
  const s = setup();
  s.pull(9, "writer-wren");
  s.pull(10, "outside-olly");
  s.pull(11, "sdk-sam", {draft: true});
  const ask = async (pr, author) =>
    outcome(await s.command(pr, s.comment(pr, author, "@claude review")));

  assert.equal((await ask(9, "giant-gina")).reason, "not-trusted", "not the author");
  assert.equal((await ask(10, "outside-olly")).reason, "not-trusted", "outside author");
  assert.equal((await ask(11, "sdk-sam")).reason, "draft");
  assert.deepEqual(await s.created(), []);

  const ok = await ask(9, "writer-wren");
  assert.deepEqual([ok.outcome, ok.command, ok.sha], ["intent", "review", sha(9)]);
  const [intent] = await s.created();
  assert.deepEqual([intent.kind, intent.actor], ["review", ID["writer-wren"]]);
});

// Run one review round for `requestId` as round `round`, then settle it.
async function runRound(s, pr, requestId, actor, round) {
  // Reserve needs a dispatched review. Take the drained one out of the way so the
  // call stands in for the dispatch, then put it back.
  const {results: drained} = await s.db.prepare("SELECT * FROM review_intents WHERE request = ?1").bind(requestId).all();
  await s.db.prepare("DELETE FROM review_intents WHERE request = ?1").bind(requestId).run();
  const res = await s.call("POST", "/v1/reserve", {
    body: request(pr, {kind: "review", request: requestId, actor, round}),
    as: s.oidc(REVIEW)
  });
  assert.equal(res.body.state, "allowed", JSON.stringify(res.body));
  for (const row of drained) {
    const cols = Object.keys(row);
    await s.db.prepare(`INSERT INTO review_intents (${cols}) VALUES (${cols.map((_, i) => `?${i + 1}`)})`).bind(...Object.values(row)).run();
  }
  return () =>
    s.call("POST", "/v1/settle", {body: settlement(res.body.reservation_id), as: s.oidc(REVIEW)});
}

test("@claude review: overlapping requests coalesce, a finished round lets a new one start", async () => {
  const s = setup();
  s.pull(9, "sdk-sam");
  const writer = ID["sdk-sam"];
  const ask = async () => {
    const id = s.comment(9, "sdk-sam", "@claude review");
    return {id, res: await outcome(await s.command(9, id))};
  };

  const first = await ask();
  assert.equal(first.res.outcome, "intent");
  // Pending: a second comment joins it, and so does its redelivery.
  const second = await ask();
  assert.equal(second.res.outcome, "coalesced");
  assert.deepEqual(await outcome(await s.command(9, second.id)), {...second.res, repeated: true});

  // Running: still one round.
  const settleFirst = await runRound(s, 9, `comment:${first.id}`, writer, 1);
  assert.equal((await ask()).res.outcome, "coalesced");
  assert.equal((await s.created()).length, 1);

  // Finished: a new authorised comment opens a new round on the same head.
  assert.equal((await settleFirst()).status, 200);
  const third = await ask();
  assert.equal(third.res.outcome, "intent");
  assert.equal((await s.created()).length, 2);
  const settleThird = await runRound(s, 9, `comment:${third.id}`, writer, 2);
  await settleThird();

  // A redelivered old comment after the round finished is not a new request.
  assert.deepEqual(await outcome(await s.command(9, second.id)), {...second.res, repeated: true});
  assert.equal((await s.created()).length, 2);

  // A lost runner frees the round once its slot expires.
  const fourth = await ask();
  assert.equal(fourth.res.outcome, "intent");
  await runRound(s, 9, `comment:${fourth.id}`, writer, 3);
  assert.equal((await ask()).res.outcome, "coalesced");
  s.clock.t += 60 * MIN;
  assert.equal((await ask()).res.outcome, "intent");
});

test("@claude review: a refused or superseded intent does not block the next request", async () => {
  const s = setup();
  s.pull(9, "sdk-sam");
  const ask = async () => {
    const id = s.comment(9, "sdk-sam", "@claude review");
    return {id, res: await outcome(await s.command(9, id))};
  };
  const first = await ask();
  assert.equal(first.res.outcome, "intent");
  // Fixture for the drain (row B4): the ledger refused this request.
  await s.db
    .prepare(
      `INSERT INTO reserve_decisions (decision_id, scope, request_key, decided_at, outcome)
       VALUES ('dec_fixture', 'live', ?1, ?2, 'pr-limit')`
    )
    .bind(
      JSON.stringify({
        repo: REPO,
        pr: 9,
        sha: sha(9),
        kind: "review",
        request: `comment:${first.id}`
      }),
      new Date(s.clock.t).toISOString()
    )
    .run();
  assert.equal((await ask()).res.outcome, "intent");

  // A push: the pending intent on the old head does not swallow a request on the new one.
  s.pull(9, "sdk-sam", {head_sha: sha(90)});
  const moved = await ask();
  assert.deepEqual([moved.res.outcome, moved.res.sha], ["intent", sha(90)]);
});

test("@claude review: approved writers get three rounds, the Kinde team is unlimited", async () => {
  const s = setup();
  s.pull(12, "writer-wren");
  s.pull(13, "sdk-sam");
  const rounds = async (pr, login, n) => {
    for (let r = 1; r <= n; r++) {
      const id = s.comment(pr, login, "@claude review");
      const res = await outcome(await s.command(pr, id));
      assert.equal(res.outcome, "intent", `round ${r}`);
      await (
        await runRound(s, pr, `comment:${id}`, ID[login], r)
      )();
    }
  };
  await rounds(12, "writer-wren", 3);
  const fourth = await outcome(await s.command(12, s.comment(12, "writer-wren", "@claude review")));
  assert.deepEqual([fourth.outcome, fourth.reason], ["rejected", "counter-limit"]);

  await rounds(13, "sdk-sam", 5);
  assert.equal(
    (await outcome(await s.command(13, s.comment(13, "sdk-sam", "@claude review")))).outcome,
    "intent"
  );
});

test("a GitHub failure refuses as ledger-unavailable and records nothing", async () => {
  const s = service({
    override: (call) => (call.path.includes("/memberships/") ? {status: 502, body: {}} : undefined)
  });
  s.pull(2, "sdk-sam");
  s.gh.state.comments[950] = {author: "giant-gina", pr: 2, body: "/docs-ai regrade"};
  const res = await s.call("POST", "/v1/commands", {
    body: {v: 1, repo: REPO, pr: 2, comment_id: "950"},
    as: s.oidc(COMMANDS, "issue_comment")
  });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, {state: "refused", reason: "ledger-unavailable"});
  const n = await s.db.prepare("SELECT COUNT(*) AS n FROM command_intents").first();
  assert.equal(n.n, 0);
});

// --- The workflow's action end to end: webhook payload in, ledger, reply out.

function actionRun(s, payload) {
  const out = {output: {}, summary: ""};
  const env = {
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_PATH: "/runner/event.json",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
    DOCS_AI_LEDGER_URL: "https://ledger.test",
    INPUT_OPERATION: "command"
  };
  const fetch = async (url, init) =>
    String(url).startsWith("https://oidc.test/")
      ? Response.json({value: s.oidc(COMMANDS, "issue_comment")})
      : s.ledgerFetch(url, init);
  const io = {
    env,
    fetch,
    readFile: () => JSON.stringify(payload),
    write: {
      output: (k, v) => (out.output[k] = v),
      env: () => {},
      summary: (t) => (out.summary += t)
    }
  };
  return runAction("command", io).then((code) => ({code, ...out.output}));
}

function payload(pr, id, s, o = {}) {
  const c = s.gh.state.comments[id];
  return {
    action: "created",
    issue: {number: pr, pull_request: {}},
    comment: {id, body: c.body, user: {login: c.author, type: "User"}},
    ...o
  };
}

test("the action replays each command's webhook and replies once", async () => {
  const s = setup();
  s.pull(1, "outside-olly", {labels: ["lv5"]});
  s.pull(2, "writer-wren", {labels: ["lv5"]});

  const approve = s.comment(1, "maintainer-mo", "/docs-ai approve");
  const first = await actionRun(s, payload(1, approve, s));
  assert.deepEqual([first.code, first.outcome, first.command], [0, "approved", "approve"]);
  assert.match(first.reply, new RegExp(`commit ${sha(1)} only`));
  const redelivered = await actionRun(s, payload(1, approve, s));
  assert.deepEqual([redelivered.outcome, redelivered.reply], ["approved", ""]);
  const edited = await actionRun(s, payload(1, approve, s, {action: "edited"}));
  assert.deepEqual([edited.outcome, edited.reason], ["ignored", "not-created"]);

  const self = s.comment(1, "outside-olly", "/docs-ai approve");
  const refused = await actionRun(s, payload(1, self, s));
  assert.deepEqual([refused.outcome, refused.reason], ["rejected", "not-trusted"]);
  assert.match(refused.reply, /Write role or above/);

  const walk = s.comment(1, "giant-gina", "/docs-ai walkthrough");
  assert.equal((await actionRun(s, payload(1, walk, s))).reason, "not-trusted");
  const walk2 = s.comment(2, "giant-gina", "/docs-ai walkthrough");
  assert.equal((await actionRun(s, payload(2, walk2, s))).outcome, "intent");
  const review = s.comment(2, "writer-wren", "@claude review");
  assert.equal((await actionRun(s, payload(2, review, s))).outcome, "intent");
  const regrade = s.comment(2, "writer-wren", "/docs-ai regrade");
  assert.equal((await actionRun(s, payload(2, regrade, s))).reason, "not-trusted");

  const bot = s.comment(2, "docs-gate[bot]", "@claude review");
  const botRun = await actionRun(
    s,
    payload(2, bot, s, {
      comment: {id: bot, body: "@claude review", user: {login: "docs-gate[bot]", type: "Bot"}}
    })
  );
  assert.deepEqual([botRun.outcome, botRun.reply], ["ignored", ""]);

  assert.deepEqual(
    (await s.created()).map((i) => [i.pr, i.command]),
    [
      [2, "walkthrough"],
      [2, "review"]
    ]
  );
});

test("@claude review: an intent with a queued job stays open despite another refusal", async () => {
  const s = setup();
  s.pull(9, "sdk-sam");
  const id = s.comment(9, "sdk-sam", "@claude review");
  assert.equal((await outcome(await s.command(9, id))).outcome, "intent");
  // Fixture for the drain (row B4): one unit queued, a duplicate dispatch refused.
  const key = JSON.stringify({repo: REPO, pr: 9, request: `comment:${id}`});
  for (const [n, decided] of [
    [1, "queued"],
    [2, "already-ran"]
  ]) {
    await s.db
      .prepare(
        `INSERT INTO reserve_decisions (decision_id, scope, request_key, decided_at, outcome)
         VALUES (?1, 'live', ?2, ?3, ?4)`
      )
      .bind(`dec_fixture${n}`, key, new Date(s.clock.t).toISOString(), decided)
      .run();
  }
  const next = s.comment(9, "sdk-sam", "@claude review");
  assert.equal((await outcome(await s.command(9, next))).outcome, "coalesced");
});

test("the store refuses a kind that does not match its command", async () => {
  const s = setup();
  const insert = (command, kind) =>
    s.db
      .prepare(
        `INSERT INTO command_intents (repo, pr, request, command, kind, sha, actor, outcome, created_at)
         VALUES ('r/x', 1, 'comment:1', ?1, ?2, ?3, '1', 'intent', 't')`
      )
      .bind(command, kind, sha(1))
      .run();
  await assert.rejects(insert("regrade", "review"), /CHECK/);
  await assert.rejects(insert("approve", "grade"), /CHECK/);
  await assert.rejects(insert("review", null), /CHECK/);
  await insert("regrade", "grade");
});
