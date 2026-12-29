// The daily nudge (row C8) against the real ledger: docs-nudge.yml may read
// the report and nothing else. Message details are in
// scripts/docs-gate/test/nudge.test.mjs.

import {test} from "node:test";
import assert from "node:assert/strict";
import {createLedgerClient} from "../../client.mjs";
import {runNudge} from "../../../docs-gate/nudge.mjs";
import {MIN, policy} from "./harness.mjs";
import {request, service} from "./service.mjs";

const NUDGE = "docs-nudge.yml";
const emptyGitHub = {
  graphql: async () => ({
    repository: {pullRequests: {pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}}
  })
};

test("docs-nudge.yml reads the report on schedule or by hand, from main, and nothing else", async () => {
  const s = service();
  const from = new Date(s.clock.t - 60 * MIN).toISOString();
  const to = new Date(s.clock.t).toISOString();
  const report = (as) => s.call("GET", `/v1/report?from=${from}&to=${to}`, {as});

  assert.equal((await report(s.oidc(NUDGE, "schedule"))).status, 200);
  assert.equal((await report(s.oidc(NUDGE, "workflow_dispatch"))).status, 200);
  assert.equal((await report(s.oidc(NUDGE, "push"))).status, 403);
  const branch = s.oidc(NUDGE, "schedule", {
    ref: "refs/heads/feature",
    workflow_ref: `${s.env.GITHUB_REPOSITORY}/.github/workflows/${NUDGE}@refs/heads/feature`,
    job_workflow_ref: `${s.env.GITHUB_REPOSITORY}/.github/workflows/${NUDGE}@refs/heads/feature`
  });
  assert.equal((await report(branch)).status, 403);

  const as = s.oidc(NUDGE, "schedule");
  s.pull(1, "sdk-sam");
  const reserve = await s.call("POST", "/v1/reserve", {body: request(1), as});
  assert.equal(reserve.status, 403, "the nudge cannot spend");
  const alerts = await s.call("POST", "/v1/alerts", {body: {v: 1, sent: []}, as});
  assert.equal(alerts.status, 403, "nor mark alerts posted");
});

test("on a Monday the nudge lists queued work and last week's spend from the ledger", async () => {
  const s = service(); // Friday 18 December 2026, 12:00 UTC
  for (const pr of [1, 2, 3, 4]) {
    s.pull(pr, "sdk-sam");
    await s.call("POST", "/v1/reserve", {body: request(pr), as: s.oidc("docs-grade.yml")});
  }
  s.clock.t = Date.parse("2026-12-21T00:15:00Z");
  const ledger = createLedgerClient({
    url: "https://ledger.test",
    token: async () => s.oidc(NUDGE, "schedule"),
    fetch: s.ledgerFetch
  });
  const sent = [];
  const out = await runNudge({
    github: emptyGitHub,
    repo: s.env.GITHUB_REPOSITORY,
    ledger,
    policy,
    post: async (text) => sent.push(text),
    now: s.clock.t,
    gateApp: null
  });
  assert.equal(out.ledgerError, null);
  assert.equal(sent.length, 1);
  assert.deepEqual(
    out.queue.map((q) => q.pr),
    [4],
    "the fourth grade waits for a slot"
  );
  assert.match(sent[0], /grade on <https:\/\/github\.com\/[^|]+\/pull\/4\|PR #4>: queued 2 days ago, waiting/);
  assert.equal(out.breakdown.runs, 3);
  assert.deepEqual(out.breakdown.unreconciled, []);
  assert.equal(out.breakdown.total_usd_micros, 3 * policy.jobs.grade.max_usd_micros);
  assert.match(sent[0], /docs-ai spending, 14 Dec 2026 to 20 Dec 2026/);
});
