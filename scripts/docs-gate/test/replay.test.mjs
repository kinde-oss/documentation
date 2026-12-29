// Replays and the grader's qualification (spec 15, row E1), including G34. The
// runner is tested against the real ledger Worker on a local D1 with a fake
// model and a fake clock. No network and no spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createReplayBudget, liveSpend } from "../../docs-ai-gate/worker/reserve.mjs";
import { MIN, T0, policy, sha } from "../../docs-ai-gate/worker/test/harness.mjs";
import { GIANT_TOKEN, ID, PROMPT, REPO, request, service } from "../../docs-ai-gate/worker/test/service.mjs";
import { formatScore, promptFacts, replayLedger, runReplay, scoreGrader, validateManifest } from "../replay.mjs";

const BASE = "c".repeat(40);
const PAGE = "src/content/docs/build/tokens/about-tokens.mdx";
const iso = (t) => new Date(t).toISOString();
const MODEL = "claude-opus-5-5";

// The hand-labelled mix: 11 lv1, 6 lv2, 8 lv3, 9 lv4, 5 lv5, 7 lv6.
const MIX = [11, 6, 8, 9, 5, 7].flatMap((n, i) => Array(n).fill(i + 1));

function manifest(o = {}) {
  return {
    v: 1,
    manifest_id: "grader-1",
    frozen_at: iso(T0 - MIN),
    model: MODEL,
    prompt_revision: PROMPT,
    cases: MIX.map((human_level, i) => ({ case_id: `c${i + 1}`, repo: REPO, pr: i + 1, sha: sha(i + 1), base_sha: BASE, human_level })),
    exclusions: [],
    ...o
  };
}

// A replay report in which `grade(case, index)` gives each case's level, or null for no result.
function report(m, grade) {
  const graded = m.cases.map((c, i) => [c, grade(c, i)]).filter(([, level]) => level !== null);
  return {
    v: 1,
    budget_id: "qual-1",
    runs: graded.map(([c]) => ({
      case_id: c.case_id, kind: "grade", requested_model: MODEL, prompt_revision: PROMPT, started_at: iso(T0),
      settlement: { outcome: "succeeded", calls: [{ model_id: MODEL }] }
    })),
    decisions: graded.map(([c, level]) => ({ case_id: c.case_id, decision: { repo: c.repo, pr: c.pr, sha: c.sha, level, trial_level: null } }))
  };
}

const exactExcept = (n, off) => (c, i) => (i < n ? off(c) : c.human_level);
const up = (c) => c.human_level + 1;
const qualifies = (grade, m = manifest()) => scoreGrader(m, report(m, grade));

test("G34: a grader that always answers lv6 fails with no undergrades", () => {
  const s = qualifies(() => 6);
  assert.equal(s.lower.length, 0);
  assert.equal(s.exact, 7);
  assert.equal(s.higher.length, 39);
  assert.equal(s.qualified, false);
  // A set with too few lower levels could not show this, so it is not accepted.
  const flat = manifest();
  flat.cases = flat.cases.map((c, i) => ({ ...c, human_level: i < 6 ? 1 : 6 }));
  assert.match(validateManifest(flat).join(), /at least 7 cases below lv6/);
  assert.equal(scoreGrader(flat, report(flat, () => 6)).qualified, false);
});

test("G34: 40 of 46 exact with no undergrades qualifies, 39 does not", () => {
  const forty = qualifies(exactExcept(6, up));
  assert.deepEqual([forty.qualified, forty.exact, forty.higher.length, forty.lower.length], [true, 40, 6, 0]);
  const thirtyNine = qualifies(exactExcept(7, up));
  assert.deepEqual([thirtyNine.qualified, thirtyNine.exact], [false, 39]);
});

test("G34: one undergrade fails at 45 exact", () => {
  const s = qualifies((c) => (c.pr === 46 ? 5 : c.human_level));
  assert.deepEqual([s.qualified, s.exact, s.lower.length], [false, 45, 1]);
  assert.deepEqual(s.lower[0], { case_id: "c46", pr: 46, human_level: 6, level: 5 });
});

test("G34: a contaminated set waits until each case is replaced at the same level", () => {
  const perfect = (c) => c.human_level;
  // Known contamination, still in the set: from the tuning list or the log.
  const m = manifest();
  assert.equal(scoreGrader(m, report(m, perfect), { used: [3] }).qualified, false);
  const log = (o) => ({ pr: 3, human_level: 1, reason: "used as a skill example", replaced_by: 103, ...o });
  assert.match(validateManifest(manifest({ exclusions: [log()] })).join(), /#3 is contaminated and still in the set/);

  // Taken out, no replacement: 45 cases never qualify, however well they score.
  const removed = manifest({ exclusions: [log({ replaced_by: null })] });
  removed.cases = removed.cases.filter((c) => c.pr !== 3);
  const short = scoreGrader(removed, report(removed, perfect));
  assert.deepEqual([short.qualified, short.exact], [false, 45]);
  assert.match(short.problems.join(), /45 cases, not 46/);
  assert.match(short.problems.join(), /not replaced/);

  const replaced = (level, o) => {
    const x = manifest({ exclusions: [log(o)] });
    x.cases = x.cases.map((c) => (c.pr === 3 ? { ...c, case_id: "r3", pr: 103, sha: sha(103), human_level: level } : c));
    return x;
  };
  assert.match(validateManifest(replaced(2)).join(), /at another level/);
  const good = replaced(1);
  assert.deepEqual(validateManifest(good, { used: [3] }), []);
  assert.equal(scoreGrader(good, report(good, perfect), { used: [3] }).qualified, true);
  // The replacement needs its own result: the old case's score is not reused.
  const stale = report(manifest(), perfect);
  assert.deepEqual(scoreGrader(good, stale).missing.map((x) => x.case_id), ["r3"]);
});

test("a missing or unverifiable result stays in the denominator", () => {
  const m = manifest();
  const perfect = () => report(m, (c) => c.human_level);
  const gone = scoreGrader(m, report(m, (c) => (c.pr === 9 ? null : c.human_level)));
  assert.deepEqual([gone.qualified, gone.cases, gone.exact, gone.missing.length], [false, 46, 45, 1]);
  const spoil = (change) => {
    const r = perfect();
    change(r);
    const s = scoreGrader(m, r);
    assert.equal(s.qualified, false);
    return s.missing[0].reason;
  };
  assert.match(spoil((r) => (r.runs[0].prompt_revision = `sha256:${"0".repeat(64)}`)), /another prompt revision/);
  assert.match(spoil((r) => (r.runs[0].settlement.calls = [{ model_id: "claude-sonnet-5" }])), /another model/);
  assert.match(spoil((r) => (r.runs[0].settlement.outcome = "failed")), /no settled grade run/);
  assert.match(spoil((r) => (r.runs[0].started_at = iso(T0 - 60 * MIN))), /before the set was frozen/);
  assert.match(spoil((r) => (r.decisions[0].decision.sha = sha(999))), /another head/);
  assert.match(spoil((r) => (r.decisions[0].decision.level = null)), /no level/);
  assert.match(spoil((r) => r.decisions.push(r.decisions[0])), /no replay result/);
  assert.match(validateManifest(manifest({ cases: [...m.cases.slice(1), m.cases[1]] })).join(), /each pr may appear once/);
});

test("the score lists agreement by level and every miss", () => {
  const text = formatScore(qualifies((c) => (c.pr === 1 ? 4 : c.pr === 46 ? 5 : c.human_level))).join("\n");
  assert.match(text, /^Not qualified: 44 of 46 exact/);
  assert.match(text, /\| lv1 \| 11 \| 10 \| 0 \| 1 \| 0 \|/);
  assert.match(text, /Unnecessary escalation: #1 \(c1\), lv4 against lv1/);
  assert.match(text, /Too low: #46 \(c46\), lv5 against lv6/);
});

// --- The runner

const GIANT = { id: Number(ID["giant-gina"]), login: "giant-gina", type: "User" };

function item(n, o = {}) {
  return {
    case_id: `c${n}`,
    repo: REPO,
    pr: n,
    sha: sha(n),
    base_sha: BASE,
    as_of: "2026-10-01T10:00:00Z",
    title: "Fix a typo",
    body: "Small fix",
    files: [{ filename: PAGE, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }],
    complete: true,
    // Reference data and later history. None of it may reach a prompt.
    human_level: 1,
    labels: { labels: {}, problem: null },
    reviews: [{ id: 5, user: GIANT, state: "CHANGES_REQUESTED", commit_id: sha(n), body: "SECRET-OUTCOME", submitted_at: "2026-10-01T11:00:00Z" }],
    pr_state: { draft: false, fork: false, author: { id: 100, login: "writer" }, author_write: true },
    ci: { "validate-links": "success", "check-duplicates": "success" },
    teams: { giants: [GIANT.id], sdk_engineers: [] },
    evidence: [{
      v: 1, repo: REPO, pr: n, sha: sha(n), check: "docs-rendered", request: "auto", unit: "pr", run_id: "7", reservation_ids: [],
      status: "pass", reason: "", completed_at: "2026-10-01T09:00:00Z"
    }],
    ...o
  };
}

const gradeOutput = (raw_level, o = {}) => ({
  v: 1, raw_level, non_sdk_level: raw_level, sdk_code: false, risks: [], product_claim: false, related_prs: [], reasons: ["fixture"], approvals: [], ...o
});
const reviewOutput = (level) => ({ v: 1, passes: level === 1 ? ["language"] : ["language", "logic"], summary: "Fine.", findings: [] });

async function setup({ limit = 20_000_000, level = 1, output } = {}) {
  const s = service();
  await createReplayBudget(
    s.db,
    { budget_id: "b1", approved_by: ID["giant-gina"], limit_usd_micros: limit, expires_at: iso(T0 + 24 * 60 * MIN), policy_revision: policy.revision },
    { now: () => T0 }
  );
  s.jobs = [];
  const upstream = async () =>
    Response.json({
      type: "message", model: MODEL, content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 3000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 400 }
    });
  const runJob = async ({ kind, facts, baseUrl, ...rest }) => {
    s.jobs.push({ kind, facts, level: rest.level });
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "k" },
      body: JSON.stringify({ model: MODEL, max_tokens: 2000, messages: [{ role: "user", content: JSON.stringify(facts) }] })
    });
    const answer = output?.(kind, s.jobs.length) ?? (kind === "grade" ? gradeOutput(level) : reviewOutput(rest.level));
    return { succeeded: res.status === 200, output: JSON.stringify(answer) };
  };
  s.ledger = replayLedger({ url: "https://ledger.test", token: async () => GIANT_TOKEN, fetch: s.ledgerFetch });
  let n = 0;
  s.replay = (cases, o = {}) =>
    runReplay({
      ledger: s.ledger, policy, budget_id: "b1", cases, purpose: "trial", prompts: { grade: PROMPT, review: PROMPT }, runJob, upstream,
      now: () => s.clock.t, newId: () => `replay-${++n}`, wait: async () => {}, maxWaits: 3, ...o
    });
  s.count = (table) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n");
  return s;
}

test("a trial replay records a would-pass under its budget and nothing live", async () => {
  const s = await setup();
  const { results, stopped } = await s.replay([item(1)]);
  assert.equal(stopped, null);
  const d = results[0].decision;
  assert.deepEqual([d.verdict, d.level, d.trial_level, d.mode, d.review_ids], ["pass", 1, 1, "report", []]);
  assert.equal(d.evaluated_at, "2026-10-01T10:00:00.000Z", "dated by its inputs, before the human review");
  assert.deepEqual(s.jobs.map((j) => j.kind), ["grade", "review"]);

  const report = await s.ledger.replayReport("b1");
  assert.deepEqual(report.decisions.map((x) => x.decision), [d]);
  assert.equal(report.totals.charged_usd_micros, 2 * (3000 * 4 + 400 * 20));
  assert.deepEqual(await liveSpend(s.db, { repo: REPO, pr: 1, at: T0 }), { pr: 0, day: 0, month: 0 });
  for (const table of ["decisions", "gate_checks", "evidence", "grades", "rounds"]) assert.equal(await s.count(table), 0, table);
  assert.equal(s.gh.checkRuns.length, 0);
  assert.equal(s.gh.dispatches.length, 0);
});

test("prompts carry the frozen diff only: no level, label, review or outcome", async () => {
  const s = await setup();
  await s.replay([item(1, { expected: "SECRET-OUTCOME", commits: ["SECRET-OUTCOME"] })]);
  for (const { facts } of s.jobs) {
    assert.deepEqual(Object.keys(facts), ["title", "body", "files"]);
    assert.doesNotMatch(JSON.stringify(facts), /SECRET-OUTCOME|human_level|CHANGES_REQUESTED|giant-gina/);
  }
  assert.deepEqual(Object.keys(promptFacts(item(2)).files[0]), ["filename", "status", "previous_filename", "patch"]);
});

test("qualification records the initial classification with floors, before labels and raises", async () => {
  const sdk = "src/content/docs/developer-tools/sdks/backend/node-sdk.mdx";
  const s = await setup({ level: 2 });
  const files = [{ filename: sdk, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }];
  const labels = { labels: { "product-code-checked": { counted: true }, "sdk-code-checked": { counted: true } }, problem: null };
  const { results } = await s.replay([item(1, { labels, human_floor: 6 }), item(2, { files })], { purpose: "qualification" });
  assert.deepEqual(results.map((r) => [r.decision.level, r.decision.trial_level]), [[2, null], [4, null]]);
  assert.deepEqual(s.jobs.map((j) => j.kind), ["grade", "grade"], "no review is bought to score a grade");
});

test("a replay above lv2 stores its level and buys no review", async () => {
  const s = await setup({ level: 3 });
  const { results } = await s.replay([item(1)]);
  assert.deepEqual([results[0].decision.level, results[0].decision.trial_level, results[0].decision.verdict], [3, null, "hold"]);
  assert.deepEqual(s.jobs.map((j) => j.kind), ["grade"]);
});

test("invalid output is charged, retried once, then leaves the case missing", async () => {
  const s = await setup({ output: () => ({ nonsense: true }) });
  const { results, stopped } = await s.replay([item(1)]);
  assert.equal(stopped, null);
  assert.equal(results[0].state, "failed");
  assert.equal(s.jobs.length, 2);
  const report = await s.ledger.replayReport("b1");
  assert.deepEqual(report.runs.map((r) => [r.attempt, r.settlement.outcome]), [[1, "failed"], [2, "failed"]]);
  assert.equal(report.decisions.length, 0);

  const retry = await setup({ output: (kind, n) => (n === 1 ? { nonsense: true } : undefined) });
  assert.equal((await retry.replay([item(1)])).results[0].state, "decided");
});

test("an exhausted budget stops the replay with no further model call and no live debit", async () => {
  const cap = policy.jobs.grade.max_usd_micros;
  const s = await setup({ limit: cap, level: 3 });
  const { results, stopped } = await s.replay([item(1), item(2), item(3)]);
  assert.equal(stopped, "replay-limit");
  assert.deepEqual(results.map((r) => r.state), ["decided", "refused"]);
  assert.equal(s.jobs.length, 1);
  assert.deepEqual(await liveSpend(s.db, { repo: REPO, pr: 1, at: T0 }), { pr: 0, day: 0, month: 0 });
  // The off switch stops replays too.
  const off = await setup();
  off.gh.state.variables.DOCS_AI_PAUSED = "yes";
  assert.equal((await off.replay([item(1)])).stopped, "paused");
  assert.equal(off.jobs.length, 0);
});

test("a full set of slots queues the replay; it redeems its own lease and never pays twice", async () => {
  const s = await setup();
  const held = [];
  for (const pr of [11, 12, 13]) {
    s.pull(pr, "sdk-sam");
    const { body } = await s.call("POST", "/v1/reserve", { body: request(pr), as: s.oidc("docs-grade.yml") });
    assert.equal(body.state, "allowed");
    held.push(body.reservation_id);
  }
  const done = {};
  const first = await s.replay([item(1)], { done });
  assert.equal(first.stopped, "queued");
  assert.equal(s.jobs.length, 0);
  assert.equal(s.gh.dispatches.length, 0, "never dispatched to a live workflow");

  // A slot frees while the runner waits: the same key and queue ID run once.
  const free = async () =>
    s.call("POST", "/v1/settle", {
      body: { reservation_id: held.pop(), used_usd_micros: 0, calls: [], outcome: "cancelled" },
      as: s.oidc("docs-grade.yml")
    });
  const second = await s.replay([item(1)], { done, wait: free });
  assert.equal(second.results[0].state, "decided", JSON.stringify(second));
  assert.equal(await s.count("queue"), 0);

  // Resumed with its saved work: the same decision is sent again, with no new
  // run, and the next case goes on.
  const jobs = s.jobs.length;
  const resumed = await s.replay([item(1), item(2)], { done });
  assert.deepEqual(resumed.results.map((r) => r.state), ["decided", "decided"]);
  assert.deepEqual(resumed.results[0].decision, second.results[0].decision);
  assert.deepEqual(s.jobs.slice(jobs).map((j) => j.kind), ["grade", "review"], "only the second case ran");
});

test("cases that could smuggle in paid evidence or lack frozen inputs are rejected before any spend", async () => {
  const s = await setup();
  const bad = [
    item(1, { evidence: [{ check: "docs-review", status: "pass" }] }),
    item(1, { as_of: undefined }),
    item(1, { sha: "abc" }),
    item(1, { files: undefined })
  ];
  for (const c of bad) await assert.rejects(s.replay([c]), /invalid replay cases/);
  assert.equal(s.jobs.length, 0);
  assert.equal(await s.count("runs"), 0);
});
