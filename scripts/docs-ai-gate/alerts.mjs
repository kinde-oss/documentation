// Spending alerts and the weekly breakdown. Row A7.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#alerts-and-the-off-switch
//
// `node scripts/docs-ai-gate/alerts.mjs` runs in .github/workflows/docs-ai-alerts.yml
// every hour. It asks the ledger (POST /v1/alerts, with the job's OIDC token)
// for alerts that are due and not yet posted, posts each to Slack, then tells
// the ledger which were posted. The ledger decides what is due and remembers
// what was sent (worker/alerts.mjs), so each threshold alerts once: 50%, 75%
// and 90% of the month's allowance, and once per PR that reaches its own. A
// failed Slack post stops the run, fails it visibly and is retried next hour.
//
// weeklyBreakdown turns GET /v1/report into spend by job, PR and author for one
// UTC week, and checks every run's charge against its settlement. The daily
// nudge (row C8) posts it on Mondays.

import {existsSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {actionsToken} from "./client.mjs";
import {meteredMicros} from "./worker/settle.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

// --- Threshold alerts

// The ledger's alerts endpoint. token: async () => bearer token.
export function createAlertsLedger({url, token, fetch = globalThis.fetch}) {
  return {
    // Report `sent` alert IDs as posted and get the alerts still to post.
    async sync(sent) {
      if (!url) throw new Error("no ledger URL: set DOCS_AI_LEDGER_URL");
      const res = await fetch(`${url}/v1/alerts`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token()}`,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({v: 1, sent})
      });
      const body = await res.json().catch(() => null);
      if (res.status !== 200 || body?.v !== 1 || !Array.isArray(body.pending)) {
        throw new Error(`the ledger's alerts endpoint returned ${res.status}`);
      }
      return body.pending;
    }
  };
}

// Post every pending alert, one Slack message each, then acknowledge the ones
// posted. Stops at the first failed post: the rest stay pending for next run.
export async function runAlerts({ledger, post}) {
  const pending = await ledger.sync([]);
  const sent = [];
  let failure = null;
  for (const alert of pending) {
    try {
      await post(formatAlert(alert));
      sent.push(alert.alert_id);
    } catch (err) {
      failure = err;
      break;
    }
  }
  // If this acknowledgement is lost, the next run posts these again: a
  // repeated alert is better than a missing one.
  if (sent.length > 0) await ledger.sync(sent);
  if (failure) throw failure;
  return {sent};
}

export function formatAlert(a) {
  if (a.kind === "month") {
    const month = new Date(`${a.month}-01T00:00:00.000Z`).toLocaleString("en-GB", {
      month: "long",
      year: "numeric",
      timeZone: "UTC"
    });
    const pause =
      a.threshold_pct >= 90
        ? " Set the DOCS_AI_PAUSED repository variable to stop new Claude jobs."
        : "";
    return (
      `docs-ai spending: ${month} has reached ${a.threshold_pct}% of the monthly allowance, ` +
      `${dollars(a.spent_usd_micros)} of ${dollars(a.limit_usd_micros)} ` +
      `(settled charges plus running jobs' holds).${pause}`
    );
  }
  return (
    `docs-ai spending: PR #${a.pr} has reached its ${dollars(a.limit_usd_micros)} allowance ` +
    `with ${dollars(a.spent_usd_micros)} spent. No further Claude jobs run on it. ` +
    `https://github.com/${a.repo}/pull/${a.pr}`
  );
}

// A Slack incoming webhook. The URL is a secret: only main() reads it.
export function slackPoster(webhookUrl, fetch = globalThis.fetch) {
  return async (text) => {
    if (!webhookUrl) throw new Error("no Slack webhook: set SLACK_WEBHOOK_URL");
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({text})
    });
    if (!res.ok) throw new Error(`Slack returned ${res.status}`);
  };
}

// --- Weekly breakdown

// The last whole UTC calendar week before `now`, Monday 00:00 to Monday 00:00.
export function previousWeek(nowMs) {
  const d = new Date(nowMs);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const monday = today - ((d.getUTCDay() + 6) % 7) * DAY_MS;
  return {from: iso(monday - 7 * DAY_MS), to: iso(monday)};
}

// Live spend for runs started in [from, to), the ledger's attribution rule, by
// job, PR and author. `report` is GET /v1/report for the same range, which also
// holds runs started earlier and settled inside it; those belong to their own
// week. Every settled run's charge is checked against its settlement as
// settle.mjs charges it, and every open run must hold its full cap. Mismatches
// are listed, never absorbed. Runs reserved under another policy revision are
// counted but not checked: their meter prices may differ.
export function weeklyBreakdown(report, {from, to}, policy) {
  const runs = report.runs.filter((r) => r.started_at >= from && r.started_at < to);
  const sheet = {
    from,
    to,
    runs: runs.length,
    total_usd_micros: 0,
    settled_usd_micros: 0,
    outstanding_usd_micros: 0,
    unreconciled: [],
    unchecked: 0
  };
  const groups = {by_kind: new Map(), by_pr: new Map(), by_author: new Map()};
  for (const r of runs) {
    const charged = r.charged_usd_micros;
    sheet.total_usd_micros += charged;
    if (r.settlement === null) sheet.outstanding_usd_micros += charged;
    else sheet.settled_usd_micros += charged;
    if (r.policy_revision !== policy.revision) sheet.unchecked++;
    else if (charged !== expectedCharge(policy, r)) sheet.unreconciled.push(r.reservation_id);
    add(groups.by_kind, r.kind, charged);
    add(groups.by_pr, `${r.repo}#${r.pr}`, charged);
    add(groups.by_author, r.author ?? "unknown", charged);
  }
  for (const [name, map] of Object.entries(groups)) {
    sheet[name] = [...map.values()].sort(
      (a, b) => b.usd_micros - a.usd_micros || (a.key < b.key ? -1 : 1)
    );
  }
  return sheet;
}

// What settle.mjs charges for a run: an open run holds its cap; known usage is
// the larger of the reported and metered cost; unknown usage is the full cap,
// or more if more was reported. Kept in step with settle() by the
// reconciliation test, which settles through the real ledger.
function expectedCharge(policy, run) {
  const s = run.settlement;
  if (s === null) return run.max_usd_micros;
  if (s.used_usd_micros !== null && s.calls !== null) {
    return Math.max(s.used_usd_micros, meteredMicros(policy.pricing, s.calls));
  }
  return Math.max(run.max_usd_micros, s.used_usd_micros ?? 0);
}

function add(map, key, usd) {
  const g = map.get(key) ?? {key, runs: 0, usd_micros: 0};
  g.runs++;
  g.usd_micros += usd;
  map.set(key, g);
}

// Plain text for the daily Slack post.
export function formatBreakdown(s) {
  const day = (ms) =>
    new Date(ms).toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC"
    });
  const list = (groups, label) =>
    groups.map((g) => `${label(g.key)} ${dollars(g.usd_micros)} (${g.runs})`).join(", ") || "none";
  const lines = [
    `docs-ai spending, ${day(Date.parse(s.from))} to ${day(Date.parse(s.to) - DAY_MS)}: ` +
      `${dollars(s.total_usd_micros)} in ${s.runs} runs ` +
      `(${dollars(s.settled_usd_micros)} settled, ${dollars(s.outstanding_usd_micros)} still held).`,
    `By job: ${list(s.by_kind, (k) => k)}`,
    `By PR: ${list(s.by_pr, (k) => `PR #${k.split("#")[1]}`)}`,
    `By author: ${list(s.by_author, (k) => (k === "unknown" ? k : `account ${k}`))}`
  ];
  const n = s.unreconciled.length;
  if (n > 0) {
    lines.push(
      `Warning: ${n} ${n === 1 ? "run does not match its settlement" : "runs do not match their settlements"}: ` +
        s.unreconciled.join(", ")
    );
  }
  return lines.join("\n");
}

export function dollars(micros) {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- GitHub Actions entry

async function main(env) {
  const ledger = createAlertsLedger({
    url: env.DOCS_AI_LEDGER_URL,
    token: () => actionsToken(env)
  });
  const {sent} = await runAlerts({ledger, post: slackPoster(env.SLACK_WEBHOOK_URL)});
  process.stdout.write(`docs-ai-alerts: posted ${sent.length} alert(s) ${sent.join(" ")}\n`);
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  fileURLToPath(import.meta.url) === process.argv[1]
) {
  main(process.env).catch((err) => {
    process.stderr.write(`docs-ai-alerts: ${err.message}\n`);
    process.exitCode = 1;
  });
}
