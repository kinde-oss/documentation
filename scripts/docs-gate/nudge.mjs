// The daily nudge in the review channel. Row C8.
// Spec: planning/docs-pr-automation/specs/12-daily-nudge.md
//
// `node scripts/docs-gate/nudge.mjs` runs once a day in .github/workflows/docs-nudge.yml
// and posts one Slack message listing what is stuck and why:
//   - approved, or docs-gate passed, and not merged
//   - no reviewer yet
//   - bot review threads with no human reply
//   - changes requested and idle: no push or human reply for 24 hours
//   - Claude jobs queued or deferred for more than an hour (the ledger's report)
// On Mondays it adds last week's spending by job, PR and author (A7's
// weeklyBreakdown). Draft PRs are left out. No model, no credit.
//
// A failed GitHub read or Slack post fails the run visibly, once. An unreadable
// ledger is a warning in the message, never an empty queue.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatBreakdown, previousWeek, slackPoster, weeklyBreakdown } from "../docs-ai-gate/alerts.mjs";
import { actionsToken, createLedgerClient } from "../docs-ai-gate/client.mjs";
import { loadPolicy } from "../docs-ai-gate/policy.mjs";
import { githubClient } from "./review.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GATE_CHECK = "docs-gate";

// Every open PR with what the categories need. Nested lists are capped: the
// newest 50 reviews and comments, the first 50 threads and 20 comments each.
const QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 25, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url isDraft createdAt
        author { login __typename }
        reviewRequests(first: 1) { totalCount }
        latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { state submittedAt } }
        reviews(last: 50) { nodes { author { login __typename } submittedAt } }
        comments(last: 50) { nodes { author { login __typename } createdAt } }
        reviewThreads(first: 50) {
          nodes { isResolved comments(first: 20) { nodes { author { login __typename } createdAt } } }
        }
        commits(last: 1) {
          nodes { commit { committedDate checkSuites(first: 20) {
            nodes { app { slug } checkRuns(first: 10, filterBy: {checkName: "${GATE_CHECK}"}) { nodes { conclusion completedAt } } }
          } } }
        }
      }
    }
  }
}`;

// Open PRs as plain records. gateApp: the slug of the App that publishes
// docs-gate; a check of that name from any other app is ignored. null: none.
export async function fetchOpenPulls(github, repo, gateApp) {
  const [owner, name] = repo.split("/");
  const pulls = [];
  let after = null;
  do {
    const data = await github.graphql(QUERY, { owner, name, after });
    const page = data?.repository?.pullRequests;
    if (!Array.isArray(page?.nodes)) throw new Error("GitHub returned no pull request list");
    pulls.push(...page.nodes.map((n) => pullFrom(n, gateApp)));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return pulls;
}

function pullFrom(n, gateApp) {
  const opinions = n.latestOpinionatedReviews.nodes;
  const changesRequested = opinions.some((r) => r.state === "CHANGES_REQUESTED");
  const approvals = changesRequested ? [] : opinions.filter((r) => r.state === "APPROVED");
  const threadComments = n.reviewThreads.nodes.flatMap((t) => t.comments.nodes);
  const human = (items, at) => items.filter((i) => !isBot(i.author)).map((i) => ms(i[at]));
  const lastHuman = Math.max(
    -Infinity,
    ...human(n.reviews.nodes, "submittedAt"),
    ...human(n.comments.nodes, "createdAt"),
    ...human(threadComments, "createdAt")
  );
  const commit = n.commits.nodes[0]?.commit;
  return {
    number: n.number,
    title: n.title,
    url: n.url,
    draft: n.isDraft,
    createdAt: ms(n.createdAt),
    approvedAt: approvals.length ? Math.max(...approvals.map((r) => ms(r.submittedAt))) : null,
    changesRequested,
    reviewRequests: n.reviewRequests.totalCount,
    humanReviews: n.reviews.nodes.filter((r) => !isBot(r.author) && r.author?.login !== n.author?.login).length,
    // Threads a bot started that no human has replied to.
    botThreads: n.reviewThreads.nodes.filter(
      (t) => !t.isResolved && isBot(t.comments.nodes[0]?.author) && t.comments.nodes.every((c) => isBot(c.author))
    ).length,
    lastActivity: Math.max(lastHuman, commit ? ms(commit.committedDate) : -Infinity),
    gatePassedAt: gatePassedAt(commit, gateApp)
  };
}

// When the latest docs-gate run from the gate's App on the head commit passed, or null.
function gatePassedAt(commit, gateApp) {
  if (!gateApp || !commit) return null;
  const runs = commit.checkSuites.nodes
    .filter((s) => s.app?.slug === gateApp)
    .flatMap((s) => s.checkRuns.nodes)
    .filter((r) => r.completedAt)
    .sort((a, b) => ms(a.completedAt) - ms(b.completedAt));
  const latest = runs.at(-1);
  return latest?.conclusion === "SUCCESS" ? ms(latest.completedAt) : null;
}

function isBot(author) {
  return author?.__typename === "Bot" || /\[bot\]$/.test(author?.login ?? "");
}

// The four PR lists, each in PR number order. Drafts are not waiting on anyone.
export function categorise(pulls, now) {
  const open = pulls.filter((p) => !p.draft).sort((a, b) => a.number - b.number);
  return {
    ready: open.filter((p) => !p.changesRequested && (p.approvedAt !== null || p.gatePassedAt !== null)),
    noReviewer: open.filter((p) => p.reviewRequests === 0 && p.humanReviews === 0 && p.approvedAt === null),
    botThreads: open.filter((p) => p.botThreads > 0),
    idle: open.filter((p) => p.changesRequested && now - p.lastActivity >= DAY)
  };
}

// Post one message. ledger: {report(from, to)} or null when not configured.
export async function runNudge({ github, repo, ledger, policy, post, now, gateApp }) {
  const categories = categorise(await fetchOpenPulls(github, repo, gateApp), now);
  const week = new Date(now).getUTCDay() === 1 ? previousWeek(now) : null;
  const { report, ledgerError } = await readReport(ledger, week?.from ?? iso(now - DAY), iso(now));
  const queue = report && report.queue.filter((q) => now - ms(q.queued_at) >= HOUR).sort((a, b) => ms(a.queued_at) - ms(b.queued_at));
  const breakdown = report && week ? weeklyBreakdown(report, week, policy) : null;
  const text = formatNudge({ now, repo, categories, queue, ledgerError, breakdown, weekly: week !== null });
  await post(text);
  return { text, categories, queue, breakdown, ledgerError };
}

// The ledger's report, or why it could not be read.
async function readReport(ledger, from, to) {
  if (!ledger) return { report: null, ledgerError: "DOCS_AI_LEDGER_URL is not set" };
  try {
    const report = await ledger.report(from, to);
    if (Array.isArray(report?.queue) && Array.isArray(report?.runs)) return { report, ledgerError: null };
    return { report: null, ledgerError: "the report was malformed" };
  } catch (err) {
    return { report: null, ledgerError: err.message };
  }
}

function formatNudge({ now, repo, categories: c, queue, ledgerError, breakdown, weekly }) {
  const link = (p) => `<${p.url}|#${p.number} ${slackEscape(p.title)}>`;
  const section = (title, items, line) =>
    `*${title} (${items.length})*\n` + (items.length ? items.map((i) => `• ${line(i)}`).join("\n") : "None");
  const parts = [
    `*Docs PRs waiting, ${day(now)}*`,
    section("Approved or docs-gate passed, not merged", c.ready, (p) => {
      const why = [];
      if (p.approvedAt !== null) why.push(`approved ${ago(now - p.approvedAt)}`);
      if (p.gatePassedAt !== null) why.push(`docs-gate passed ${ago(now - p.gatePassedAt)}`);
      return `${link(p)}: ${why.join(", ")}`;
    }),
    section("No reviewer yet", c.noReviewer, (p) => `${link(p)}: opened ${ago(now - p.createdAt)}`),
    section("Bot comments unanswered", c.botThreads, (p) =>
      `${link(p)}: ${p.botThreads} unresolved ${p.botThreads === 1 ? "thread" : "threads"} with no reply`
    ),
    section("Changes requested, idle 24 hours or more", c.idle, (p) =>
      `${link(p)}: no push or reply for ${span(now - p.lastActivity)}`
    )
  ];
  const queueTitle = "Claude jobs queued or deferred over an hour";
  if (queue) {
    parts.push(
      section(queueTitle, queue, (q) => {
        const state = q.lease_until && ms(q.lease_until) > now ? "dispatched" : "waiting";
        const pr = `<https://github.com/${q.repo}/pull/${q.pr}|PR #${q.pr}>`;
        return `${slackEscape(q.kind)} on ${pr}: queued ${ago(now - ms(q.queued_at))}, ${state}`;
      })
    );
  } else {
    const left = weekly ? "the queue and last week's spending breakdown" : "the queue";
    parts.push(`*${queueTitle}*\nNot known: the ledger could not be read (${slackEscape(ledgerError)}). This message leaves out ${left}.`);
  }
  if (breakdown) parts.push(formatBreakdown(breakdown));
  return parts.join("\n\n");
}

// Slack treats <, > and & as control characters: a PR title could otherwise
// ping the channel or forge a link.
function slackEscape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function span(d) {
  if (d < HOUR) return "under an hour";
  const [n, unit] = d < DAY ? [Math.floor(d / HOUR), "hour"] : [Math.floor(d / DAY), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

const ago = (d) => `${span(d)} ago`;
const ms = (t) => Date.parse(t);
const iso = (t) => new Date(t).toISOString();
const day = (t) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// --- GitHub Actions entry

async function main(env) {
  const ledger = env.DOCS_AI_LEDGER_URL
    ? createLedgerClient({ url: env.DOCS_AI_LEDGER_URL, token: () => actionsToken(env) })
    : null;
  const out = await runNudge({
    github: githubClient(env),
    repo: env.GITHUB_REPOSITORY,
    ledger,
    policy: loadPolicy(readFileSync(".github/docs-ai-policy.yml", "utf8")),
    post: slackPoster(env.SLACK_WEBHOOK_URL),
    now: Date.now(),
    gateApp: env.DOCS_GATE_APP_SLUG || null
  });
  const c = out.categories;
  process.stdout.write(
    `docs-nudge: posted ${c.ready.length} ready, ${c.noReviewer.length} without a reviewer, ` +
      `${c.botThreads.length} with bot comments, ${c.idle.length} idle; ` +
      (out.queue ? `${out.queue.length} queued jobs` : `ledger unread: ${out.ledgerError}`) +
      (out.breakdown ? "; weekly breakdown" : "") +
      "\n"
  );
}

if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.env).catch((err) => {
    process.stderr.write(`docs-nudge: ${err.message}\n`);
    process.exitCode = 1;
  });
}
