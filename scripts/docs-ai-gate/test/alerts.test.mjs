// Spending alerts (row A7): message text, the Slack stub and the workflow file.
// The ledger side and the end-to-end runs are in worker/test/alerts.test.mjs.

import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import yaml from "js-yaml";
import {formatAlert, slackPoster} from "../alerts.mjs";
import {ACTIONS_WORKFLOWS} from "../worker/routes.mjs";

const WORKFLOW_TEXT = readFileSync(
  new URL("../../../.github/workflows/docs-ai-alerts.yml", import.meta.url),
  "utf8"
);

const month = (pct, spent) => ({
  alert_id: `month:2026-12:${pct}`,
  kind: "month",
  month: "2026-12",
  threshold_pct: pct,
  repo: null,
  pr: null,
  spent_usd_micros: spent,
  limit_usd_micros: 350_000_000,
  detected_at: "2026-12-18T12:00:00.000Z"
});

test("monthly alerts name the month, threshold and amounts; 90% points at the off switch", () => {
  assert.equal(
    formatAlert(month(50, 175_000_000)),
    "docs-ai spending: December 2026 has reached 50% of the monthly allowance, " +
      "$175.00 of $350.00 (settled charges plus running jobs' holds)."
  );
  assert.doesNotMatch(formatAlert(month(75, 262_500_000)), /DOCS_AI_PAUSED/);
  assert.match(formatAlert(month(90, 315_000_001)), /\$315\.00 of \$350\.00.*DOCS_AI_PAUSED/);
});

test("a PR alert links the PR", () => {
  const text = formatAlert({
    alert_id: "pr:kinde-oss/documentation#42",
    kind: "pr",
    month: null,
    threshold_pct: null,
    repo: "kinde-oss/documentation",
    pr: 42,
    spent_usd_micros: 19_400_000,
    limit_usd_micros: 20_000_000,
    detected_at: "2026-12-18T12:00:00.000Z"
  });
  assert.equal(
    text,
    "docs-ai spending: PR #42 has reached its $20.00 allowance with $19.40 spent. " +
      "No further Claude jobs run on it. https://github.com/kinde-oss/documentation/pull/42"
  );
});

test("the Slack poster sends one JSON message and fails on an error status", async () => {
  const calls = [];
  const stub = (status) => async (url, init) => {
    calls.push({url, init});
    return new Response("ok", {status});
  };
  const hook = "https://hooks.slack.test/services/T0/B0/stub";
  await slackPoster(hook, stub(200))("hello");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, hook);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {text: "hello"});
  await assert.rejects(slackPoster(hook, stub(500))("hello"), /Slack returned 500/);
  await assert.rejects(slackPoster("", stub(200))("hello"), /no Slack webhook/);
  assert.equal(calls.length, 2, "no request without a webhook");
});

test("docs-ai-alerts.yml: main only, hourly, least privilege, pinned, secret in one step", () => {
  const wf = yaml.load(WORKFLOW_TEXT);
  // js-yaml reads the `on` key as the string "on".
  assert.deepEqual(Object.keys(wf.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(
    Object.keys(wf.on).sort(),
    [...ACTIONS_WORKFLOWS["docs-ai-alerts.yml"]].sort(),
    "the ledger accepts exactly these events from this workflow"
  );
  assert.equal(wf.on.schedule.length, 1);
  assert.match(wf.on.schedule[0].cron, /^\d{1,2} \* \* \* \*$/, "hourly");
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.concurrency, {group: "docs-ai-alerts", "cancel-in-progress": false});

  assert.deepEqual(Object.keys(wf.jobs), ["alerts"]);
  const job = wf.jobs.alerts;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(job.permissions, {contents: "read", "id-token": "write"});
  assert.ok(job["timeout-minutes"] <= 10);
  assert.equal(job.env, undefined, "no job-wide environment");

  for (const step of job.steps.filter((s) => s.uses)) {
    assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${step.uses} is pinned`);
  }
  const checkout = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["persist-credentials"], false);

  // The webhook secret appears once, in the step that posts.
  assert.equal(WORKFLOW_TEXT.match(/secrets\./g).length, 1);
  const post = job.steps.at(-1);
  assert.equal(post.run, "node scripts/docs-ai-gate/alerts.mjs");
  assert.deepEqual(post.env, {
    DOCS_AI_LEDGER_URL: "${{ vars.DOCS_AI_LEDGER_URL }}",
    SLACK_WEBHOOK_URL: "${{ secrets.SLACK_KINDE_DOCS_PR_WEBHOOK_URL }}"
  });
  assert.doesNotMatch(WORKFLOW_TEXT, /ANTHROPIC|claude-code-action/, "no model here");
});
