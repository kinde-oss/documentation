// The daily nudge (row C8, spec 12): a fixed clock, a fake GitHub, a fake
// ledger and a fake Slack. The ledger end to end is in
// scripts/docs-ai-gate/worker/test/nudge.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import yaml from "js-yaml";
import { categorise, fetchOpenPulls, runNudge } from "../nudge.mjs";
import { formatBreakdown, previousWeek, weeklyBreakdown } from "../../docs-ai-gate/alerts.mjs";
import { loadPolicy } from "../../docs-ai-gate/policy.mjs";
import { ACTIONS_WORKFLOWS, NUDGE_WORKFLOW, REPORT_WORKFLOWS } from "../../docs-ai-gate/worker/routes.mjs";

const root = new URL("../../../", import.meta.url);
const fixture = (name) => readFileSync(new URL(`fixtures/nudge/${name}`, import.meta.url), "utf8");
const GITHUB = JSON.parse(fixture("github.json"));
const DAILY = fixture("daily.txt").trimEnd();
const POLICY = loadPolicy(readFileSync(new URL(".github/docs-ai-policy.yml", root), "utf8"));
const REPO = "kinde-oss/documentation";
const GATE_APP = "kinde-docs-gate";
const FRIDAY = Date.parse("2026-12-18T00:15:00Z");
const MONDAY = Date.parse("2026-12-21T00:15:00Z");
const HOUR = 3600e3;

// The report as the ledger returns it, its runs under the current policy.
function report() {
  const r = JSON.parse(fixture("report.json"));
  for (const run of r.runs) run.policy_revision = POLICY.revision;
  return r;
}

// GitHub's GraphQL API, serving the fixture's open PRs `perPage` at a time.
function fakeGitHub(nodes = GITHUB.repository.pullRequests.nodes, perPage = 25) {
  const calls = [];
  return {
    calls,
    async graphql(query, variables) {
      calls.push({ query, variables });
      const start = Number(variables.after ?? 0);
      const end = start + perPage;
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: end < nodes.length, endCursor: end < nodes.length ? String(end) : null },
            nodes: nodes.slice(start, end)
          }
        }
      };
    }
  };
}

function fakeLedger(body = report()) {
  const calls = [];
  return {
    calls,
    async report(from, to) {
      calls.push({ from, to });
      if (body instanceof Error) throw body;
      return body;
    }
  };
}

function fakeSlack({ fail = false } = {}) {
  const sent = [];
  return {
    sent,
    post: async (text) => {
      sent.push(text);
      if (fail) throw new Error("Slack returned 500");
    }
  };
}

const nudge = (o = {}) => {
  const slack = o.slack ?? fakeSlack();
  return runNudge({
    github: o.github ?? fakeGitHub(),
    repo: REPO,
    ledger: o.ledger === undefined ? fakeLedger() : o.ledger,
    policy: POLICY,
    post: slack.post,
    now: o.now ?? FRIDAY,
    gateApp: o.gateApp === undefined ? GATE_APP : o.gateApp
  }).then((out) => ({ ...out, slack }));
};

test("one message a day, matching the fixed GitHub snapshot and ledger queue", async () => {
  const ledger = fakeLedger();
  const { slack } = await nudge({ ledger });
  assert.equal(slack.sent.length, 1, "one Slack message");
  assert.equal(slack.sent[0], DAILY);
  assert.deepEqual(ledger.calls, [{ from: "2026-12-17T00:15:00.000Z", to: "2026-12-18T00:15:00.000Z" }]);
  assert.doesNotMatch(slack.sent[0], /docs-ai spending/, "no breakdown on a Friday");
});

test("the four PR categories, one by one", async () => {
  const pulls = await fetchOpenPulls(fakeGitHub(), REPO, GATE_APP);
  const c = categorise(pulls, FRIDAY);
  const numbers = (list) => list.map((p) => p.number);
  // 105 is a draft; 106 had changes requested 14 hours ago and its docs-gate
  // pass came from another app; 109's only approval was dismissed.
  assert.deepEqual(numbers(c.ready), [101, 102, 107]);
  assert.deepEqual(numbers(c.noReviewer), [103, 108]);
  assert.deepEqual(numbers(c.botThreads), [103]);
  assert.deepEqual(numbers(c.idle), [104]);
  const everywhere = new Set([...c.ready, ...c.noReviewer, ...c.botThreads, ...c.idle].map((p) => p.number));
  for (const n of [105, 106, 109]) assert.ok(!everywhere.has(n), `#${n} is not stuck`);
});

test("a PR approved and unmerged for more than a day is listed as approved and unmerged", async () => {
  const { slack } = await nudge();
  const section = slack.sent[0].split("\n\n").find((s) => s.startsWith("*Approved"));
  assert.match(section, /#101 Add SAML guide>: approved 1 day ago/);
});

test("changes requested goes idle after 24 hours without a push or a human reply; bot comments do not count", async () => {
  const pulls = await fetchOpenPulls(fakeGitHub(), REPO, GATE_APP);
  const pr104 = pulls.find((p) => p.number === 104);
  // Erin's reply at 09:00 on the 16th, not the bot comment on the 17th.
  assert.equal(pr104.lastActivity, Date.parse("2026-12-16T09:00:00Z"));
  const justBefore = pr104.lastActivity + 24 * HOUR - 1;
  assert.deepEqual(categorise(pulls, justBefore).idle, []);
  assert.deepEqual(categorise(pulls, justBefore + 1).idle.map((p) => p.number), [104]);
});

test("docs-gate counts only from the configured app, and only its latest run", async () => {
  const unset = categorise(await fetchOpenPulls(fakeGitHub(), REPO, null), FRIDAY);
  assert.deepEqual(unset.ready.map((p) => p.number), [101, 107], "no gate app, approvals only");
  const node = structuredClone(GITHUB.repository.pullRequests.nodes.find((n) => n.number === 102));
  const [earlier, later] = node.commits.nodes[0].commit.checkSuites.nodes[0].checkRuns.nodes;
  [earlier.conclusion, later.conclusion] = ["SUCCESS", "FAILURE"];
  const [failedLast] = await fetchOpenPulls(fakeGitHub([node]), REPO, GATE_APP);
  assert.equal(failedLast.gatePassedAt, null, "a later failure replaces an earlier pass");
});

test("reads every page of open PRs", async () => {
  const github = fakeGitHub(undefined, 2);
  const pulls = await fetchOpenPulls(github, REPO, GATE_APP);
  assert.equal(pulls.length, 9);
  assert.equal(github.calls.length, 5);
  assert.deepEqual(github.calls[0].variables, { owner: "kinde-oss", name: "documentation", after: null });
  assert.match(github.calls[0].query, /pullRequests\(states: OPEN/);
  assert.match(github.calls[0].query, /latestOpinionatedReviews\(first: \d+, writersOnly: true\)/);
});

test("Mondays add last week's spending breakdown from A7's weeklyBreakdown", async () => {
  const ledger = fakeLedger();
  const { slack, breakdown } = await nudge({ ledger, now: MONDAY });
  const week = previousWeek(MONDAY);
  assert.deepEqual(week, { from: "2026-12-14T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z" });
  assert.deepEqual(ledger.calls, [{ from: week.from, to: "2026-12-21T00:15:00.000Z" }]);
  const expected = weeklyBreakdown(report(), week, POLICY);
  assert.deepEqual(breakdown, expected);
  assert.equal(expected.runs, 2, "the run from the week before is left out");
  assert.deepEqual(expected.unreconciled, []);
  assert.equal(slack.sent.length, 1, "still one message");
  assert.ok(slack.sent[0].startsWith("*Docs PRs waiting, 21 Dec 2026*\n\n"));
  assert.ok(slack.sent[0].endsWith(`\n\n${formatBreakdown(expected)}`));
  assert.match(slack.sent[0], /14 Dec 2026 to 20 Dec 2026: \$2\.60 in 2 runs/);
});

test("the weekly breakdown appears once a week", async () => {
  let posted = 0;
  for (let day = 0; day < 7; day++) {
    const { slack } = await nudge({ now: FRIDAY + day * 24 * HOUR });
    if (/docs-ai spending/.test(slack.sent[0])) posted++;
  }
  assert.equal(posted, 1);
});

test("a missing ledger is a warning, never an empty queue", async () => {
  const PR_PART = DAILY.split("\n\n*Claude jobs")[0];
  for (const ledger of [null, fakeLedger(new Error("report returned 503")), fakeLedger({ runs: [] })]) {
    const { slack } = await nudge({ ledger });
    assert.equal(slack.sent.length, 1, "the message still posts");
    const text = slack.sent[0];
    assert.ok(text.startsWith(PR_PART), "the PR lists are unaffected");
    assert.doesNotMatch(text, /\(0\)|queued or deferred over an hour \(/);
    assert.match(text, /\*Claude jobs queued or deferred over an hour\*\nNot known: the ledger could not be read \(.+\)\. This message leaves out the queue\.$/);
  }
  const { slack } = await nudge({ ledger: null });
  assert.match(slack.sent[0], /\(DOCS_AI_LEDGER_URL is not set\)/);
  const monday = await nudge({ ledger: fakeLedger(new Error("fetch failed")), now: MONDAY });
  assert.match(monday.slack.sent[0], /\(fetch failed\)\. This message leaves out the queue and last week's spending breakdown\.$/);
  assert.doesNotMatch(monday.slack.sent[0], /docs-ai spending/);
});

test("an empty list says none, and an empty queue is only claimed when the ledger answered", async () => {
  const { slack } = await nudge({ github: fakeGitHub([]), ledger: fakeLedger({ runs: [], queue: [], decisions: [] }) });
  assert.equal(
    slack.sent[0],
    [
      "*Docs PRs waiting, 18 Dec 2026*",
      "*Approved or docs-gate passed, not merged (0)*\nNone",
      "*No reviewer yet (0)*\nNone",
      "*Bot comments unanswered (0)*\nNone",
      "*Changes requested, idle 24 hours or more (0)*\nNone",
      "*Claude jobs queued or deferred over an hour (0)*\nNone"
    ].join("\n\n")
  );
});

test("a failed Slack post fails the run once, with no retry", async () => {
  const slack = fakeSlack({ fail: true });
  await assert.rejects(nudge({ slack }), /Slack returned 500/);
  assert.equal(slack.sent.length, 1);
});

test("a failed GitHub read fails the run and posts nothing", async () => {
  const slack = fakeSlack();
  const github = { graphql: async () => { throw new Error("GraphQL: rate limited"); } };
  await assert.rejects(nudge({ github, slack }), /rate limited/);
  assert.deepEqual(slack.sent, []);
});

test("PR titles cannot ping the channel or break a link", async () => {
  const { slack } = await nudge();
  assert.doesNotMatch(slack.sent[0], /<!channel>/);
  assert.match(slack.sent[0], /#108 &lt;!channel&gt; &amp; friends>/);
});

test("docs-nudge.yml: daily and manual, main only, least privilege, pinned, no model", { skip: !existsSync(new URL("../../../.github/workflows/docs-nudge.yml", import.meta.url)) && "not installed yet" }, () => {
  const text = readFileSync(new URL(`.github/workflows/${NUDGE_WORKFLOW}`, root), "utf8");
  const wf = yaml.load(text);
  assert.deepEqual(Object.keys(wf.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(Object.keys(wf.on).sort(), [...ACTIONS_WORKFLOWS[NUDGE_WORKFLOW]].sort(), "the ledger accepts exactly these events");
  assert.ok(REPORT_WORKFLOWS.includes(NUDGE_WORKFLOW), "the ledger lets the nudge read the report");
  assert.deepEqual(wf.on.schedule, [{ cron: "15 0 * * *" }]);
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.concurrency, { group: "docs-nudge", "cancel-in-progress": false });

  assert.deepEqual(Object.keys(wf.jobs), ["nudge"]);
  const job = wf.jobs.nudge;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(job.permissions, { contents: "read", "pull-requests": "read", checks: "read", "id-token": "write" });
  assert.ok(job["timeout-minutes"] <= 10);
  assert.equal(job.env, undefined, "no job-wide environment");
  for (const step of job.steps.filter((s) => s.uses)) {
    assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${step.uses} is pinned`);
  }
  assert.equal(job.steps.find((s) => s.uses?.startsWith("actions/checkout@")).with["persist-credentials"], false);

  // The webhook secret appears once, in the step that posts.
  assert.equal(text.match(/secrets\./g).length, 1);
  const post = job.steps.at(-1);
  assert.equal(post.run, "node scripts/docs-gate/nudge.mjs");
  assert.deepEqual(post.env, {
    GITHUB_TOKEN: "${{ github.token }}",
    DOCS_AI_LEDGER_URL: "${{ vars.DOCS_AI_LEDGER_URL }}",
    DOCS_GATE_APP_SLUG: "${{ vars.DOCS_GATE_APP_SLUG }}",
    SLACK_WEBHOOK_URL: "${{ secrets.SLACK_KINDE_DOCS_PR_WEBHOOK_URL }}"
  });
  assert.doesNotMatch(text, /ANTHROPIC|claude-code-action|DOCS_AI_UPSTREAM_KEY/, "no model here");
});
