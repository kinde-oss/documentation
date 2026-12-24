// The docs-gate reconciler (planning/docs-pr-automation/specs/11-docs-gate.md,
// row C7). Runs in .github/workflows/docs-gate.yml from main, never PR code,
// with no model, no model key and no App key.
//
//   collect    Reads the PR's live state from GitHub (head, files, CI, label
//              timeline, reviews with bodies, review threads, related PRs)
//              and the ledger's snapshot, label heads and App-read facts (team
//              membership, the author's Write role). Anything unreadable
//              becomes an unreadable input, so the evaluator holds `inputs`.
//   reconcile  Evaluates (evaluate.mjs), stores an approval snapshot for each
//              approving or dismissed review with the level at receipt and
//              any manual classification (PUT /v1/reviews), then sends the
//              Decision (POST /v1/decisions). In report mode it also records
//              the trial counterfactual for an unqualified lv1 or lv2. The
//              ledger publishes the docs-gate check through the App.
//   sweep      Reconciles every open PR, optionally only those on one head:
//              the five-minute schedule that catches missed deliveries, and
//              CI completions, whose fork PRs GitHub does not name.
//
// Event order never matters: every run rereads the current PR, head and
// review state. Reconciliation never creates a paid request.

import { readFileSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadPolicy } from "../docs-ai-gate/policy.mjs";
import { activeApproval, evaluate } from "./evaluate.mjs";
import { checkLabels } from "./labels.mjs";
import { githubClient, listAll } from "./review.mjs";

// The required CI checks and the workflow files on main that produce them.
export const CI_WORKFLOWS = Object.freeze({
  "validate-links": "validate-links.yml",
  "check-duplicates": "check-for-duplicate-page-ids.yml"
});
const LISTED = ["APPROVED", "DISMISSED"];
const MAX_FILE_PAGES = 30; // GitHub lists at most 3,000 files.

/**
 * The ledger operations the gate uses, authenticated with the job's OIDC token.
 * Reads return null on any failure: unknown is never a pass.
 * @param {{ url: string, token: () => Promise<string>, fetch?: Function }} options
 */
export function gateLedger({ url, token, fetch = globalThis.fetch }) {
  async function send(method, path, body) {
    try {
      if (!url) throw new Error("no ledger URL");
      const res = await fetch(`${url}${path}`, {
        method,
        headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: res.status, body: await res.json() };
    } catch {
      return { status: 0, body: null };
    }
  }
  const read = async (path) => {
    const res = await send("GET", path);
    return res.status === 200 ? res.body : null;
  };
  const q = (params) => new URLSearchParams(params).toString();
  return {
    snapshot: (repo, pr, sha) => read(`/v1/snapshot?${q({ repo, pr, sha })}`),
    facts: (repo, pr) => read(`/v1/gate-facts?${q({ repo, pr })}`),
    labelHeads: async (repo, pr) => (await read(`/v1/label-heads?${q({ repo, pr })}`))?.heads ?? null,
    putReview: (snapshot) => send("PUT", "/v1/reviews", snapshot),
    decide: (decision) => send("POST", "/v1/decisions", decision)
  };
}

const orNull = (promise) => promise.then((v) => v, () => null);

/**
 * Everything the evaluator needs for one open PR, read now. Returns
 * {state: "closed"} for a closed PR. Never throws for an unreadable input:
 * that input is null or marked unreadable, and the evaluator holds.
 */
export async function collect({ gh, ledger, repo, pr, policy }) {
  const pull = await gh.rest("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull?.state !== "open") return { state: "closed" };
  const sha = pull.head.sha;
  const head = { v: 1, repo, pr, sha };
  const author = { id: pull.user.id, login: pull.user.login };

  const [files, ci, snapshot, facts, timeline, heads, reviews, threads] = await Promise.all([
    orNull(listAll(gh, `/repos/${repo}/pulls/${pr}/files`, MAX_FILE_PAGES)),
    orNull(readCi(gh, repo, pr, sha)),
    orNull(ledger.snapshot(repo, pr, sha)),
    orNull(ledger.facts(repo, pr)),
    orNull(listAll(gh, `/repos/${repo}/issues/${pr}/timeline`)),
    orNull(ledger.labelHeads(repo, pr)),
    orNull(listAll(gh, `/repos/${repo}/pulls/${pr}/reviews`)),
    orNull(readThreads(gh, repo, pr))
  ]);
  const teams = facts?.teams ?? null;
  const labels = await labelState({ teams, timeline, heads, head: sha, author });
  const related = await relatedState({ gh, ledger, repo, teams, grade: snapshot?.grade });

  return {
    state: "open",
    head,
    input: {
      head,
      pr: { draft: pull.draft, fork: pull.head.repo?.full_name !== pull.base.repo.full_name, author, author_write: facts?.author_write ?? null },
      files: files ? { files, complete: files.length === pull.changed_files } : { files: [], complete: false },
      ci,
      snapshot,
      labels,
      related,
      reviews: reviews?.map(toReview) ?? null,
      threads,
      teams: teams && { giants: teams.giants.map((u) => u.id), sdk_engineers: teams.sdk_engineers.map((u) => u.id) },
      flags: { lv1: policy.gate.qualified.lv1, lv2: policy.gate.qualified.lv2 }
    }
  };
}

// The result of each required CI workflow on the PR's current merge commit.
// A run names only the head it ran for, so the merge it tested comes from its
// checkout step. A result for any other merge, or with the merge unknown, is
// missing; an unfinished run is pending: neither is green.
async function readCi(gh, repo, pr, sha) {
  const merge = await currentMerge(gh, repo, pr, sha);
  const read = async ([name, file]) => {
    if (!merge?.trusted.includes(file)) return [name, "missing"];
    const res = await gh.rest("GET", `/repos/${repo}/actions/workflows/${file}/runs?event=pull_request&head_sha=${sha}&per_page=20`);
    if (!Array.isArray(res?.workflow_runs)) throw new Error(`${file} runs are unreadable`);
    const runs = res.workflow_runs
      .filter((r) => r.repository?.full_name === repo && r.path === `.github/workflows/${file}` && r.event === "pull_request" && r.head_sha === sha)
      // A run created before this merge commit cannot have tested it, whatever
      // its log says: GitHub sets both times, out of the PR code's reach. A
      // re-run keeps its first time and merge commit.
      .filter((r) => Date.parse(r.created_at) >= Date.parse(merge.at))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    for (const run of runs) {
      if (run.status !== "completed") return [name, "pending"];
      const tested = await testedMerge(gh, repo, run.id, name);
      if (tested && tested.pr !== pr) continue; // another PR with the same head
      if (run.conclusion !== "success") return [name, run.conclusion];
      return [name, tested?.sha === merge.sha ? "success" : "missing"];
    }
    return [name, "missing"];
  };
  return Object.fromEntries(await Promise.all(Object.entries(CI_WORKFLOWS).map(read)));
}

// GitHub's test merge of this head into the tip of its base branch, with the
// CI workflow files it has unchanged from main. Null while GitHub computes it,
// on a conflict, or when GitHub still offers a merge into an older base.
async function currentMerge(gh, repo, pr, sha) {
  const [owner, name] = repo.split("/");
  const files = Object.values(CI_WORKFLOWS);
  const blobs = files.map((file, i) => `w${i}: file(path: ".github/workflows/${file}") { oid }`).join(" ");
  const query = `query($owner: String!, $name: String!, $pr: Int!) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef { target { ... on Commit { ${blobs} } } }
      pullRequest(number: $pr) {
        mergeable
        baseRef { target { oid } }
        potentialMergeCommit { oid committedDate parents(first: 3) { nodes { oid } } ${blobs} }
      }
    } }`;
  const { defaultBranchRef, pullRequest } = (await gh.graphql(query, { owner, name, pr })).repository;
  const merge = pullRequest.potentialMergeCommit;
  const base = pullRequest.baseRef?.target.oid;
  if (!merge || !base || pullRequest.mergeable !== "MERGEABLE") return null;
  if (merge.parents.nodes.map((p) => p.oid).join() !== `${base},${sha}`) return null;
  const main = defaultBranchRef.target;
  return { sha: merge.oid, at: merge.committedDate, trusted: files.filter((_, i) => main[`w${i}`] && merge[`w${i}`]?.oid === main[`w${i}`].oid) };
}

// The {pr, sha} of the merge commit a CI job checked out, or null when its log
// is gone or does not say. Only the log of its first step counts, before any of
// the PR's code runs. The workflow file is main's, so that step is
// actions/checkout (gate-workflow.test.mjs).
async function testedMerge(gh, repo, runId, jobName) {
  const res = await gh.rest("GET", `/repos/${repo}/actions/runs/${runId}/jobs`);
  const job = res.jobs.find((j) => j.name === jobName);
  const log = job && (await gh.logStart(`/repos/${repo}/actions/jobs/${job.id}/logs`));
  const step = log?.split("##[group]Run ")[1];
  if (!step?.startsWith("actions/checkout@")) return null;
  const fetched = step.match(/^\S+ \[command\]\S*git .*\bfetch .* origin \+([0-9a-f]{40}):refs\/remotes\/pull\/(\d+)\/merge\s*$/m);
  return fetched && { sha: fetched[1], pr: Number(fetched[2]) };
}

/**
 * Reads the start of a job's log, or null when GitHub no longer has it. A build
 * log runs to megabytes and the checkout step ends within its first 10 KB. The
 * log is a redirect to storage: fetch drops the token on the way there.
 */
export function logReader(env, fetch = globalThis.fetch) {
  return async (path) => {
    const res = await fetch(`${env.GITHUB_API_URL || "https://api.github.com"}${path}`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, range: "bytes=0-65535" }
    });
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    return res.text();
  };
}

// Review thread ID to open or resolved.
async function readThreads(gh, repo, pr) {
  const [owner, name] = repo.split("/");
  const query = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved } }
    } } }`;
  const states = {};
  let after = null;
  for (let page = 0; page < 20; page++) {
    const threads = (await gh.graphql(query, { owner, name, pr, after }))?.repository?.pullRequest?.reviewThreads;
    if (!Array.isArray(threads?.nodes)) throw new Error("review threads are unreadable");
    for (const t of threads.nodes) states[t.id] = t.isResolved ? "resolved" : "open";
    if (!threads.pageInfo?.hasNextPage) return states;
    after = threads.pageInfo.endCursor;
  }
  throw new Error("too many review threads");
}

// checkLabels for one head, with team membership from the ledger's App read.
async function labelState({ teams, timeline, heads, head, author }) {
  if (!teams || !timeline || !heads) {
    const missing = !teams ? "team membership" : !timeline ? "the label timeline" : "the label heads";
    return { labels: {}, remove: [], problem: `${missing} could not be read` };
  }
  const isTeamMember = async (team, login) => (teams[team] ?? []).some((m) => m.login.toLowerCase() === login.toLowerCase());
  return checkLabels({ timeline, heads, head, author, isTeamMember });
}

// Related PR -> a fresh, counted product-code-checked on its current head.
// Anything unreadable is not fresh.
async function relatedState({ gh, ledger, repo, teams, grade }) {
  const fresh = async (n) => {
    try {
      const [pull, timeline, heads] = await Promise.all([
        gh.rest("GET", `/repos/${repo}/pulls/${n}`),
        listAll(gh, `/repos/${repo}/issues/${n}/timeline`),
        ledger.labelHeads(repo, n)
      ]);
      const author = { id: pull.user.id, login: pull.user.login };
      const state = await labelState({ teams, timeline, heads, head: pull.head.sha, author });
      return [n, state.labels["product-code-checked"]?.counted === true];
    } catch {
      return [n, false];
    }
  };
  return Object.fromEntries(await Promise.all((Array.isArray(grade?.related_prs) ? grade.related_prs : []).map(fresh)));
}

function toReview(r) {
  return {
    id: r.id,
    user: { id: r.user?.id, login: r.user?.login, type: r.user?.type ?? "User" },
    state: r.state,
    commit_id: r.commit_id ?? null,
    body: r.body ?? "",
    submitted_at: r.submitted_at ?? null
  };
}

/**
 * Reconcile one PR: collect, evaluate, store approval snapshots, send the
 * decision and, in report mode, the trial counterfactual.
 * @param {{ gh, ledger, repo: string, pr: number, policy: object, now?: () => number, newId?: () => string }} options
 */
export async function reconcile({ gh, ledger, repo, pr, policy, now = Date.now, newId = randomUUID }) {
  // Taken before any read, so a decision is never newer than its inputs.
  const evaluated_at = new Date(now()).toISOString();
  const got = await collect({ gh, ledger, repo, pr, policy });
  if (got.state === "closed") return { state: "closed", pr };
  const { head, input } = got;
  const meta = { evaluated_at, policy_revision: policy.revision, mode: policy.gate.mode, trial_level: null };
  const result = evaluate({ ...input, ...meta, evaluation_id: newId() });
  const { decision } = result;

  const reviews = [];
  for (const r of input.reviews ?? []) {
    if (!LISTED.includes(r.state) || !r.commit_id || !r.submitted_at) continue;
    const snapshot = {
      v: 1,
      repo,
      pr,
      sha: r.commit_id,
      review_id: String(r.id),
      reviewer_id: String(r.user.id),
      approved_at: r.submitted_at,
      // The level at receipt, known only for an approval on the head evaluated now.
      level: r.commit_id === head.sha ? decision.level : null,
      active: activeApproval(r, input.reviews),
      manual: result.manual?.review_id === String(r.id) ? { product_claim: result.manual.product_claim, sdk_code: result.manual.sdk_code } : null
    };
    const res = await ledger.putReview(snapshot);
    reviews.push({ review_id: snapshot.review_id, status: res.status, reason: res.body?.reason ?? null });
  }

  const posted = await ledger.decide(decision);
  let trial = null;
  const level = decision.level;
  if ((level === 1 || level === 2) && !input.flags[`lv${level}`]) {
    trial = evaluate({ ...input, ...meta, mode: "report", trial_level: level, evaluation_id: newId() }).decision;
    await ledger.decide(trial);
  }
  return { state: "evaluated", pr, decision, trial, posted, reviews, advisory: result.advisory, notes: result.notes };
}

/**
 * Reconcile every open PR, or only those on head `sha`.
 * @returns {Promise<object[]>} one result per PR; a PR that failed has `error`
 */
export async function sweep({ gh, ledger, repo, policy, sha = null, now, newId }) {
  const open = await listAll(gh, `/repos/${repo}/pulls?state=open`);
  const results = [];
  for (const p of open.filter((p) => !sha || p.head?.sha === sha)) {
    try {
      results.push(await reconcile({ gh, ledger, repo, pr: p.number, policy, now, newId }));
    } catch (err) {
      results.push({ state: "error", pr: p.number, error: err.message });
    }
  }
  return results;
}

/** One summary line for the job log. */
export function describe(r) {
  if (r.state !== "evaluated") return `#${r.pr}: ${r.state}${r.error ? ` (${r.error})` : ""}`;
  const d = r.decision;
  const why = d.verdict === "hold" ? ` (${d.reasons.join(", ")})` : "";
  const level = d.level === null ? "no level" : d.level === "site" ? "site" : `lv${d.level}`;
  const sent = r.posted.status === 200 ? r.posted.body.state : `not sent (${r.posted.status})`;
  return `#${r.pr}: ${level} ${d.verdict}${why}, ${d.mode} mode, ${sent}`;
}

// CLI for .github/workflows/docs-gate.yml:
//   node scripts/docs-gate/reconcile.mjs run --pr N
//   node scripts/docs-gate/reconcile.mjs sweep [--sha SHA]
// Needs GITHUB_TOKEN, GITHUB_REPOSITORY, DOCS_AI_LEDGER_URL and the job's OIDC
// token (id-token: write). Fails when a decision could not be sent.
async function main(argv, env) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: { pr: { type: "string" }, sha: { type: "string" }, policy: { type: "string" } }, strict: true });
  const policy = loadPolicy(readFileSync(values.policy ?? ".github/docs-ai-policy.yml", "utf8"));
  const { actionsToken } = await import("../docs-ai-gate/client.mjs");
  const ledger = gateLedger({ url: env.DOCS_AI_LEDGER_URL, token: () => actionsToken(env) });
  const gh = { ...githubClient(env), logStart: logReader(env) };
  const repo = env.GITHUB_REPOSITORY;
  let results;
  if (command === "run") {
    if (!/^[1-9]\d*$/.test(values.pr ?? "")) throw new Error("run needs --pr");
    results = [await reconcile({ gh, ledger, repo, pr: Number(values.pr), policy })];
  } else if (command === "sweep") {
    results = await sweep({ gh, ledger, repo, policy, sha: values.sha || null });
  } else {
    throw new Error("usage: reconcile.mjs run --pr N | sweep [--sha SHA]");
  }
  const text = `${results.map(describe).join("\n")}\n`;
  process.stdout.write(text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  // A head that moved on is not a failure: the new head is reconciled on its own.
  const sent = (r) => r.posted.status === 200 || r.posted.body?.reason === "stale-commit";
  const failed = results.filter((r) => r.state === "error" || (r.state === "evaluated" && !sent(r)));
  return failed.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`reconcile: ${err.message}`);
      process.exitCode = 1;
    }
  );
}
