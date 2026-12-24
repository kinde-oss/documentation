// Row C2: the reviewer's validation, evidence, round handling, challenge, G02
// and the trusted publisher (specs/06-reviewer.md, contract "Checks and
// outputs"). Fixtures stand in for Opus output: no model, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CHECK,
  MARKER,
  requiredCoverage,
  commentableLines,
  validateTrusted,
  normaliseReview,
  normaliseChallenge,
  verifyAttempt,
  buildResult,
  validateEvidence,
  verifySettlements,
  reconcileThreads,
  reviewHold,
  reviewScope,
  previousReview,
  primaryRunFrom,
  publish,
  prepare,
  renderSummary
} from "../review.mjs";

const files = JSON.parse(readFileSync(new URL("./fixtures/review/files.json", import.meta.url), "utf8"));
const SCRIPT = fileURLToPath(new URL("../review.mjs", import.meta.url));

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const SSO = "src/content/docs/authenticate/sso.mdx";
const STEPS = "src/content/docs/get-started/first-steps.md";
const NOW = "2026-12-18T03:04:05.000Z";
const PROMPT = `sha256:${"c".repeat(64)}`;

const trusted = (o = {}) => ({
  v: 1,
  repo: "kinde-oss/documentation",
  pr: 912,
  sha: SHA,
  request: "auto",
  round: 1,
  run_id: "7001",
  level: 2,
  pages: commentableLines(files),
  ...o
});

const finding = (o = {}) => ({
  id: "F1",
  pass: "language",
  path: SSO,
  line: 11,
  problem: "Use the exact UI label.",
  rule: "STYLE.md: UI labels",
  suggestion: "Go to **Settings > Authentication**.",
  ...o
});

const logicFinding = (o = {}) =>
  finding({ id: "F2", pass: "logic", path: STEPS, line: 3, problem: "Step 3 needs an application from step 2.", rule: null, suggestion: null, ...o });

const rawReview = (o = {}) => ({
  v: 1,
  passes: ["language", "logic"],
  summary: "Two small problems.",
  findings: [finding(), logicFinding()],
  ...o
});

const call = (model_id = "claude-opus-5-5") => ({ model_id, input: 1200, cache_write_5m: 0, cache_read: 0, output: 300 });

const attempt = (rid, o = {}) => ({
  reservation_id: rid,
  prompt_revision: PROMPT,
  settlement: { reservation_id: rid, used_usd_micros: 10800, calls: [call()], outcome: "succeeded", ...o },
  ...(o.top ?? {})
});

// One job's outcome as the workflow hands it to buildResult.
const job = (rid, output, o = {}) => ({
  state: "allowed",
  reason: "",
  reservation_id: rid,
  output: typeof output === "string" ? output : JSON.stringify(output),
  attempt: attempt(rid),
  ...o
});

const build = (t, review, challenge = null) => buildResult({ trusted: t, review, challenge, now: () => NOW });

// --- Coverage and inputs

test("coverage: language always, logic from lv2, the challenge from lv3", () => {
  assert.deepEqual(requiredCoverage(1), ["language"]);
  assert.deepEqual(requiredCoverage(2), ["language", "logic"]);
  for (const level of [3, 4, 5, 6]) assert.deepEqual(requiredCoverage(level), ["language", "logic", "challenge"]);
  for (const level of ["site", null, 0, 7, 2.5, "2"]) assert.equal(requiredCoverage(level), null);
});

test("only changed, present docs pages are reviewable, on lines in the PR diff", () => {
  assert.deepEqual(commentableLines(files), { [SSO]: [10, 11, 12, 13, 14], [STEPS]: [1, 2, 3] });
  assert.deepEqual(commentableLines([{ filename: SSO, status: "modified" }]), { [SSO]: [] }, "no patch means no anchor lines");
});

test("the trusted input is checked before anything is built", () => {
  assert.deepEqual(validateTrusted(trusted()), []);
  assert.match(validateTrusted(trusted({ round: 0 })).join(), /round/);
  assert.match(validateTrusted(trusted({ round: "2" })).join(), /round/);
  assert.match(validateTrusted(trusted({ sha: "abc" })).join(), /sha/);
  assert.match(validateTrusted(trusted({ request: "push" })).join(), /request/);
  assert.match(validateTrusted(trusted({ extra: 1 })).join(), /unknown field extra/);
  assert.deepEqual(validateTrusted(trusted({ level: null })), [], "no level is valid input: it builds a missing result");
});

// --- Raw review output

test("a valid primary review is normalised", () => {
  const { review, errors } = normaliseReview(rawReview(), trusted());
  assert.deepEqual(errors, []);
  assert.deepEqual(review.passes, ["language", "logic"]);
  assert.equal(review.findings.length, 2);
});

test("missing or malformed output is rejected, never read as no findings", () => {
  const t = trusted();
  const bad = (raw, re) => {
    const { review, errors } = normaliseReview(raw, t);
    assert.equal(review, null);
    assert.match(errors.join("\n"), re);
  };
  const { findings, ...noFindings } = rawReview();
  bad(noFindings, /findings must be a list/);
  bad({ ...rawReview(), findings: null }, /findings must be a list/);
  bad({ ...rawReview(), v: 2 }, /version/);
  bad({ ...rawReview(), verdict: "safe" }, /unknown field verdict/);
  bad({ ...rawReview(), passes: ["language"] }, /passes must be exactly language, logic/);
  bad({ ...rawReview(), passes: ["language", "logic", "challenge"] }, /passes must be exactly/);
  bad(rawReview({ findings: [finding({ rule: null })] }), /must cite STYLE\.md/);
  bad(rawReview({ findings: [finding({ rule: "Microsoft style guide" })] }), /must cite STYLE\.md/);
  bad(rawReview({ findings: [finding({ path: "scripts/build.mjs" })] }), /not a changed docs page/);
  bad(rawReview({ findings: [finding({ line: 40 })] }), /line 40 is not in the PR diff/);
  bad(rawReview({ findings: [finding(), finding()] }), /F1 appears more than once/);
  bad(rawReview({ findings: [finding({ suggestion: "```\nbreak out" })] }), /code fence/);
  bad(rawReview({ findings: [finding({ severity: "high" })] }), /unknown field severity/);
  bad(rawReview({ findings: [finding({ pass: "challenge" })] }), /pass must be one of language, logic/);
  bad(rawReview({ summary: "" }), /summary/);
  assert.match(normaliseReview("not json", t).errors.join(), /not one JSON object/);
});

test("an lv1 review is language only, and every language finding cites the style guide", () => {
  const t = trusted({ level: 1 });
  assert.deepEqual(normaliseReview(rawReview({ passes: ["language"], findings: [finding()] }), t).errors, []);
  const { errors } = normaliseReview(rawReview({ passes: ["language"], findings: [logicFinding()] }), t);
  assert.match(errors.join(), /pass must be one of language/);
});

test("an lv4 review runs the language and logic passes in one run", () => {
  const t = trusted({ level: 4 });
  assert.deepEqual(normaliseReview(rawReview(), t).errors, []);
  assert.match(normaliseReview(rawReview({ passes: ["language"] }), t).errors.join(), /exactly language, logic/);
});

// --- Opus evidence only

test("a verified attempt has a successful settlement and every call on claude-opus-5-5", () => {
  assert.deepEqual(verifyAttempt(attempt("r_1"), "r_1"), []);
  const problems = (a) => verifyAttempt(a, "r_1").join("\n");
  assert.match(problems(attempt("r_1", { calls: [call(), call("claude-sonnet-5")] })), /claude-sonnet-5/);
  assert.match(problems(attempt("r_1", { calls: [call(null)] })), /no model/);
  assert.match(problems(attempt("r_1", { calls: null })), /usage is unknown/);
  assert.match(problems(attempt("r_1", { calls: [] })), /made no calls/);
  assert.match(problems(attempt("r_1", { outcome: "failed" })), /failed/);
  assert.match(problems(attempt("r_1", { used_usd_micros: null })), /charge/);
  assert.match(problems(attempt("r_1", { reservation_id: "r_2" })), /another reservation/);
  assert.match(problems(attempt("r_2")), /not the reservation this job made/);
  assert.match(problems({ ...attempt("r_1"), prompt_revision: null }), /prompt revision/);
  assert.match(verifyAttempt(null, "r_1").join(), /no attempt record/);
});

test("output from an attempt that is not verified Opus is discarded, never posted or passed", () => {
  for (const settlement of [{ calls: [call("claude-haiku-5")] }, { calls: null }, { outcome: "timed-out" }]) {
    const review = job("r_1", rawReview({ findings: [] }), { attempt: attempt("r_1", settlement) });
    const { evidence, findings } = build(trusted(), review);
    assert.equal(evidence.status, "missing");
    assert.deepEqual(evidence.review.coverage, []);
    assert.deepEqual(findings, []);
    assert.deepEqual(evidence.reservation_ids, ["r_1"], "the paid attempt is still listed");
    assert.match(evidence.reason, /review result discarded/);
  }
});

test("evidence from any provider but Claude, or without a review record, is rejected", () => {
  const { evidence } = build(trusted(), job("r_1", rawReview({ findings: [] })));
  assert.deepEqual(validateEvidence(evidence), []);
  for (const provider of ["coderabbit", "copilot", "Claude", undefined]) {
    const other = { ...evidence, review: { ...evidence.review, provider } };
    assert.match(validateEvidence(other).join(), /only claude/i);
    assert.equal(reviewHold(other, { sha: SHA, level: 2 }), "invalid docs-review evidence: review.provider must be claude: only claude can supply docs-review evidence");
  }
  const { review, ...noReview } = evidence;
  assert.match(validateEvidence(noReview).join(), /review is required/);
  assert.match(validateEvidence({ ...evidence, check: "coderabbit" }).join(), /check must be docs-review/);
  assert.match(validateEvidence({ ...evidence, reservation_ids: [] }).join(), /paid attempt/);
});

test("the ledger's runs must show settled Opus attempts for every pass the evidence claims", () => {
  const { evidence } = build(trusted({ level: 3 }), job("r_1", rawReview({ findings: [] })), job("r_2", { v: 1, verdicts: [] }));
  const run = (rid, kind, o = {}) => ({
    v: 1, repo: "kinde-oss/documentation", pr: 912, sha: SHA, kind, request: "auto", unit: "pr", attempt: 1,
    actor: null, round: 1, author: "1", policy_revision: "p1", reservation_id: rid, requested_model: "claude-opus-5-5",
    prompt_revision: PROMPT, max_usd_micros: 1440000, charged_usd_micros: 10800, started_at: NOW, ended_at: NOW,
    settlement: { reservation_id: rid, used_usd_micros: 10800, calls: [call()], outcome: "succeeded" }, ...o
  });
  const runs = [run("r_1", "review"), run("r_2", "challenge")];
  assert.deepEqual(verifySettlements(evidence, runs, { prompt_revisions: [PROMPT] }), []);
  const fails = (rs, re, opts = {}) => assert.match(verifySettlements(evidence, rs, opts).join("\n"), re);
  fails([runs[0]], /r_2 has no ledger run/);
  fails([run("r_1", "review"), run("r_2", "challenge", { settlement: { ...runs[1].settlement, calls: [call("claude-sonnet-5")] } })], /claude-sonnet-5/);
  fails([run("r_1", "review", { settlement: null }), runs[1]], /r_1 is not settled as succeeded/);
  fails([run("r_1", "review", { requested_model: "claude-opus-4" }), runs[1]], /requested claude-opus-4/);
  fails([run("r_1", "review", { sha: OLD }), runs[1]], /another head/);
  fails([run("r_1", "grade"), runs[1]], /grade run cannot supply/);
  fails([run("r_1", "challenge"), runs[1]], /no review run covers language, logic/);
  fails(runs, /prompt revision/, { prompt_revisions: [`sha256:${"d".repeat(64)}`] });
});

// --- Empty findings

test("zero findings pass only after a verified, complete review", () => {
  const empty = rawReview({ findings: [] });
  const ok = build(trusted(), job("r_1", empty));
  assert.equal(ok.evidence.status, "pass");
  assert.equal(ok.evidence.reason, "no findings");
  assert.deepEqual(ok.evidence.review.coverage, ["language", "logic"]);
  assert.equal(ok.evidence.completed_at, NOW);
  assert.equal(reviewHold(ok.evidence, { sha: SHA, level: 2 }), null);

  // The same empty output on lv3 without the challenge is not a pass.
  const noChallenge = build(trusted({ level: 3 }), job("r_1", empty), { state: "refused", reason: "day-limit" });
  assert.equal(noChallenge.evidence.status, "missing");
  assert.match(noChallenge.evidence.reason, /challenge did not run: day-limit/);
  assert.match(reviewHold(noChallenge.evidence, { sha: SHA, level: 3 }), /challenge/);

  // An lv2 pass does not cover an lv3 requirement.
  assert.match(reviewHold(ok.evidence, { sha: SHA, level: 3 }), /lacks the challenge pass/);
  // Nor another head.
  assert.match(reviewHold(ok.evidence, { sha: OLD, level: 2 }), /another head/);
  assert.match(reviewHold(null, { sha: SHA, level: 2 }), /no docs-review evidence/);
});

test("no grade, a site PR, a missing style guide or no job at all builds a missing result", () => {
  for (const [t, review, re] of [
    [trusted({ level: null }), { state: "skipped", reason: "no current grade" }, /no current grade/],
    [trusted({ level: "site" }), null, /no review level/],
    [trusted(), { state: "skipped", reason: "STYLE.md is missing" }, /STYLE\.md is missing/],
    [trusted(), null, /review did not run/]
  ]) {
    const { evidence, findings } = build(t, review);
    assert.equal(evidence.status, "missing");
    assert.deepEqual(evidence.reservation_ids, []);
    assert.deepEqual(findings, []);
    assert.match(evidence.reason, re);
  }
});

// --- Round counts

test("the evidence and the summary carry the round the ledger reserved", () => {
  const { evidence, summary } = build(trusted({ round: 2, request: "comment:555" }), job("r_1", rawReview({ findings: [] })));
  assert.equal(evidence.review.round, 2);
  assert.equal(evidence.request, "comment:555");
  assert.match(summary, /round 2: pass/);
  assert.deepEqual(previousReview(summary), { round: 2, sha: SHA, coverage: ["language", "logic"] });
});

test("an approved writer's fourth round without review-again does not run and cannot pass", () => {
  const { evidence, findings, summary } = build(trusted({ round: 4, request: "comment:9" }), { state: "refused", reason: "counter-limit" });
  assert.equal(evidence.status, "missing");
  assert.deepEqual(evidence.reservation_ids, []);
  assert.deepEqual(findings, []);
  assert.match(evidence.reason, /review did not run: counter-limit/);
  assert.match(summary, /three rounds.*review-again/s);
});

test("a Kinde team member's fourth, fifth and sixth rounds run until the PR limit", () => {
  for (const round of [4, 5, 6]) {
    const { evidence } = build(trusted({ round, request: `comment:${round}` }), job(`r_${round}`, rawReview({ findings: [] })));
    assert.equal(evidence.status, "pass", `round ${round}`);
    assert.equal(evidence.review.round, round);
  }
  const { evidence, summary } = build(trusted({ round: 7, request: "comment:7" }), { state: "refused", reason: "pr-limit" });
  assert.equal(evidence.status, "missing");
  assert.match(summary, /\$20/);
});

test("a queued round is pending, never a pass, and posts nothing", () => {
  const { evidence, findings } = build(trusted(), { state: "queued", reason: "queued" });
  assert.equal(evidence.status, "pending");
  assert.equal(evidence.completed_at, null);
  assert.deepEqual(findings, []);
});

test("every run behind the evidence belongs to its round", () => {
  const { evidence } = build(trusted({ round: 3 }), job("r_1", rawReview({ findings: [] })));
  const run = {
    v: 1, repo: "kinde-oss/documentation", pr: 912, sha: SHA, kind: "review", request: "auto", unit: "pr", attempt: 1,
    actor: null, round: 2, author: "1", policy_revision: "p1", reservation_id: "r_1", requested_model: "claude-opus-5-5",
    prompt_revision: PROMPT, max_usd_micros: 1440000, charged_usd_micros: 1, started_at: NOW, ended_at: NOW,
    settlement: { reservation_id: "r_1", used_usd_micros: 1, calls: [call()], outcome: "succeeded" }
  };
  assert.match(verifySettlements(evidence, [run]).join(), /round 2, not round 3/);
  assert.deepEqual(verifySettlements(evidence, [{ ...run, round: 3 }]), []);
});

// --- Challenge

test("on lv3 the challenge keeps or drops each primary finding, and only kept findings are posted", () => {
  const t = trusted({ level: 3 });
  const challenge = { v: 1, verdicts: [{ id: "F1", verdict: "drop", reason: "The label is already exact." }, { id: "F2", verdict: "keep", reason: "Real gap." }] };
  const { evidence, findings } = build(t, job("r_1", rawReview()), job("r_2", challenge));
  assert.deepEqual(evidence.review.coverage, ["language", "logic", "challenge"]);
  assert.deepEqual(evidence.reservation_ids, ["r_1", "r_2"]);
  assert.equal(evidence.status, "fail");
  assert.equal(evidence.reason, "1 open finding");
  assert.deepEqual(findings.map((f) => f.id), ["F2"]);
});

test("the challenge must give exactly one verdict per primary finding", () => {
  const primary = normaliseReview(rawReview(), trusted({ level: 3 })).review;
  const bad = (raw, re) => {
    const { challenge, errors } = normaliseChallenge(raw, primary);
    assert.equal(challenge, null);
    assert.match(errors.join("\n"), re);
  };
  bad({ v: 1, verdicts: [{ id: "F1", verdict: "keep", reason: "ok" }] }, /no verdict for F2/);
  bad({ v: 1, verdicts: [{ id: "F1", verdict: "keep", reason: "ok" }, { id: "F2", verdict: "keep", reason: "ok" }, { id: "F9", verdict: "drop", reason: "x" }] }, /F9 is not a primary finding/);
  bad({ v: 1, verdicts: [{ id: "F1", verdict: "maybe", reason: "ok" }, { id: "F2", verdict: "keep", reason: "ok" }] }, /keep or drop/);
  bad({ v: 1, verdicts: [{ id: "F1", verdict: "keep", reason: "" }, { id: "F2", verdict: "keep", reason: "ok" }] }, /reason/);
  bad({ v: 1 }, /verdicts must be a list/);
  bad({ v: 1, verdicts: [], findings: [] }, /unknown field findings/);
  assert.deepEqual(normaliseChallenge({ v: 1, verdicts: [] }, { ...primary, findings: [] }).errors, []);
});

test("an invalid or queued challenge posts no unchallenged findings", () => {
  const t = trusted({ level: 3 });
  const invalid = build(t, job("r_1", rawReview()), job("r_2", { v: 1, verdicts: [] }));
  assert.equal(invalid.evidence.status, "missing");
  assert.match(invalid.evidence.reason, /challenge output rejected: no verdict for F1/);
  assert.deepEqual(invalid.findings, []);
  assert.deepEqual(invalid.evidence.review.coverage, ["language", "logic"]);

  const queued = build(t, job("r_1", rawReview()), { state: "queued", reason: "queued" });
  assert.equal(queued.evidence.status, "pending");
  assert.deepEqual(queued.findings, []);
});

test("below lv3 a challenge is neither run nor counted", () => {
  const { evidence } = build(trusted({ level: 2 }), job("r_1", rawReview({ findings: [] })), job("r_2", { v: 1, verdicts: [] }));
  assert.deepEqual(evidence.review.coverage, ["language", "logic"]);
  assert.deepEqual(evidence.reservation_ids, ["r_1"]);
});

// --- G02

test("G02: lv2 logic thread open, resolved, reopened gives hold review, pass, hold review with no model run", () => {
  const t = trusted({ level: 2 });
  const built = build(t, job("r_1", rawReview({ passes: ["language", "logic"], findings: [logicFinding()] })));
  const posted = { ...built.evidence, review: { ...built.evidence.review, thread_ids: ["PRRT_logic"] } };
  assert.deepEqual(validateEvidence(posted), []);
  const frozen = JSON.stringify({ reservation_ids: posted.reservation_ids, run_id: posted.run_id, round: posted.review.round });

  const open = reconcileThreads(posted, { PRRT_logic: "open" });
  assert.equal(open.status, "fail");
  assert.match(reviewHold(open, { sha: SHA, level: 2 }), /1 of 1 finding open/);

  const resolved = reconcileThreads(open, { PRRT_logic: "resolved" });
  assert.equal(resolved.status, "pass");
  assert.equal(reviewHold(resolved, { sha: SHA, level: 2 }), null);

  const reopened = reconcileThreads(resolved, { PRRT_logic: "open" });
  assert.equal(reopened.status, "fail");
  assert.ok(reviewHold(reopened, { sha: SHA, level: 2 }));

  for (const e of [open, resolved, reopened]) {
    assert.equal(JSON.stringify({ reservation_ids: e.reservation_ids, run_id: e.run_id, round: e.review.round }), frozen, "no new run, round or charge");
  }
  // A thread GitHub no longer reports is not resolved.
  assert.equal(reconcileThreads(posted, {}).status, "fail");
  // Missing or pending evidence is never turned into a pass by thread events.
  const missing = build(t, { state: "refused", reason: "paused" }).evidence;
  assert.equal(reconcileThreads(missing, {}).status, "missing");
});

// --- Second rounds and queued challenges

test("a second round reads only the commits since the last review when it can", () => {
  assert.deepEqual(reviewScope({ previous: null, sha: SHA }), { mode: "full", since: null });
  assert.deepEqual(reviewScope({ previous: { round: 1, sha: SHA }, sha: SHA }), { mode: "revisit", since: SHA });
  const compare = { status: "ahead", merge_base_commit: { sha: OLD } };
  assert.deepEqual(reviewScope({ previous: { round: 1, sha: OLD }, sha: SHA, compare }), { mode: "delta", since: OLD });
  assert.deepEqual(reviewScope({ previous: { round: 1, sha: OLD }, sha: SHA, compare: { status: "diverged", merge_base_commit: { sha: "e".repeat(40) } } }), { mode: "full", since: null }, "a force push reads the full diff");
  assert.deepEqual(reviewScope({ previous: { round: 1, sha: OLD }, sha: SHA, compare: null }), { mode: "full", since: null }, "an unavailable base reads the full diff");
  const lv2 = ["language", "logic"];
  assert.deepEqual(
    reviewScope({ previous: { round: 1, sha: OLD, coverage: ["language"] }, sha: SHA, compare, coverage: lv2 }),
    { mode: "full", since: null },
    "expanded coverage reads the full diff"
  );
  assert.deepEqual(reviewScope({ previous: { round: 1, sha: OLD, coverage: lv2 }, sha: SHA, compare, coverage: lv2 }), { mode: "delta", since: OLD });
  assert.equal(previousReview("no marker here"), null);
  assert.equal(previousReview(`${MARKER}\n<!-- docs-review-state {"round":"x"} -->`), null);
});

test("a redeemed challenge finds the primary output only from a main docs-review run of this repository", () => {
  const artifact = (o) => ({ id: 1, expired: false, workflow_run: { id: 50, repository_id: 9, head_repository_id: 9, head_branch: "main" }, ...o });
  assert.equal(primaryRunFrom({ artifacts: [artifact()] }, 9), 50);
  assert.equal(primaryRunFrom({ artifacts: [artifact({ workflow_run: { id: 51, repository_id: 9, head_repository_id: 77, head_branch: "main" } })] }, 9), null, "a fork's branch named main");
  assert.equal(primaryRunFrom({ artifacts: [artifact({ workflow_run: { id: 52, repository_id: 9, head_repository_id: 9, head_branch: "feature" } })] }, 9), null);
  assert.equal(primaryRunFrom({ artifacts: [artifact({ expired: true })] }, 9), null);
  assert.equal(primaryRunFrom({ artifacts: [artifact(), artifact({ id: 2, workflow_run: { id: 60, repository_id: 9, head_repository_id: 9, head_branch: "main" } })] }, 9), null, "two candidates are ambiguous");
  assert.equal(primaryRunFrom(null, 9), null);
});

// --- Publishing

function fakeGitHub({ head = SHA, state = "open", comments = [] } = {}) {
  const calls = [];
  let nextComment = 900;
  const rest = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path === "/repos/kinde-oss/documentation/pulls/912") return { state, head: { sha: head } };
    if (method === "POST" && path === "/repos/kinde-oss/documentation/pulls/912/reviews") return { id: 31 };
    if (method === "GET" && path.startsWith("/repos/kinde-oss/documentation/pulls/912/reviews/31/comments")) {
      return body === undefined ? (calls.at(-1).sent = true, [{ id: 701 }, { id: 702 }]) : [];
    }
    if (method === "GET" && path.startsWith("/repos/kinde-oss/documentation/issues/912/comments")) return comments;
    if (method === "PATCH" && path.startsWith("/repos/kinde-oss/documentation/issues/comments/")) return { id: Number(path.split("/").pop()) };
    if (method === "POST" && path === "/repos/kinde-oss/documentation/issues/912/comments") return { id: nextComment++ };
    throw new Error(`unexpected ${method} ${path}`);
  };
  const graphql = async (query, variables) => {
    calls.push({ graphql: variables });
    return {
      repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { id: "PRRT_old", comments: { nodes: [{ databaseId: 1 }] } },
          { id: "PRRT_a", comments: { nodes: [{ databaseId: 701 }] } },
          { id: "PRRT_b", comments: { nodes: [{ databaseId: 702 }] } }
        ]
      } } }
    };
  };
  return { gh: { rest, graphql }, calls };
}

test("the publisher posts findings as suggestions, records the thread IDs and edits one summary comment", async () => {
  const hostile = finding({ problem: "Ask @octocat about <script>alert(1)</script>." });
  const result = build(trusted(), job("r_1", rawReview({ findings: [hostile, logicFinding()] })));
  const existing = { id: 555, user: { login: "github-actions[bot]" }, body: `${MARKER}\nround 1` };
  const impostor = { id: 556, user: { login: "someone" }, body: `${MARKER}\nfake` };
  const { gh, calls } = fakeGitHub({ comments: [impostor, existing] });

  const out = await publish(result, gh, { botLogin: "github-actions[bot]" });
  assert.equal(out.action, "published");
  assert.deepEqual(out.evidence.review.thread_ids, ["PRRT_a", "PRRT_b"]);
  assert.equal(out.evidence.status, "fail");
  assert.deepEqual(validateEvidence(out.evidence), []);

  const review = calls.find((c) => c.method === "POST" && c.path.endsWith("/reviews")).body;
  assert.equal(review.commit_id, SHA);
  assert.equal(review.event, "COMMENT");
  assert.deepEqual(review.comments.map((c) => [c.path, c.line, c.side]), [[SSO, 11, "RIGHT"], [STEPS, 3, "RIGHT"]]);
  assert.match(review.comments[0].body, /```suggestion\nGo to \*\*Settings > Authentication\*\*\.\n```/);
  assert.match(review.comments[0].body, /STYLE\.md: UI labels/);
  assert.doesNotMatch(review.comments[0].body, /<script>|@octocat/);

  const patch = calls.find((c) => c.method === "PATCH");
  assert.equal(patch.path, "/repos/kinde-oss/documentation/issues/comments/555", "the bot's own summary is edited in place");
  assert.ok(!calls.some((c) => c.method === "POST" && c.path.endsWith("/issues/912/comments")), "no second summary comment");
  assert.match(patch.body.body, /round 1: fail/);
});

test("a stale head posts nothing", async () => {
  const result = build(trusted(), job("r_1", rawReview()));
  const { gh, calls } = fakeGitHub({ head: OLD });
  const out = await publish(result, gh, { botLogin: "github-actions[bot]" });
  assert.deepEqual(out, { action: "skip", reason: "the PR head moved: the result is stale" });
  assert.equal(calls.filter((c) => c.method !== "GET").length, 0);
});

test("a result without findings posts only the summary, as a new comment on the first round", async () => {
  const result = build(trusted(), job("r_1", rawReview({ findings: [] })));
  const { gh, calls } = fakeGitHub();
  const out = await publish(result, gh, { botLogin: "github-actions[bot]" });
  assert.equal(out.evidence.status, "pass");
  assert.ok(!calls.some((c) => c.path?.endsWith("/reviews")));
  assert.ok(calls.some((c) => c.method === "POST" && c.path.endsWith("/issues/912/comments")));
});

test("findings that cannot all be anchored to threads make the result missing", async () => {
  const result = build(trusted(), job("r_1", rawReview()));
  const { gh } = fakeGitHub();
  const short = { ...gh, graphql: async () => ({ repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: "PRRT_a", comments: { nodes: [{ databaseId: 701 }] } }] } } } }) };
  const out = await publish(result, short, { botLogin: "github-actions[bot]" });
  assert.equal(out.evidence.status, "missing");
  assert.match(out.evidence.reason, /could not all be posted/);
});

test("the summary says why a review did not run", () => {
  const { evidence } = build(trusted(), { state: "refused", reason: "awaiting-approval" });
  const body = renderSummary(evidence, { summary: null, findings: 0 });
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /did not run/);
  assert.match(body, /\/docs-ai approve/);
  assert.match(body, /not a pass/);
});

test("a round that did not complete keeps the last completed review's state for the next delta", async () => {
  const done = build(trusted({ round: 1 }), job("r_1", rawReview({ findings: [] })));
  const existing = { id: 555, user: { login: "github-actions[bot]" }, body: done.summary };
  const refused = build(trusted({ round: 2, request: "comment:8" }), { state: "refused", reason: "day-limit" });
  const { gh, calls } = fakeGitHub({ comments: [existing] });
  const out = await publish(refused, gh, { botLogin: "github-actions[bot]" });
  assert.equal(out.evidence.status, "missing");
  const body = calls.find((c) => c.method === "PATCH").body.body;
  assert.match(body, /round 2: did not run/);
  assert.deepEqual(previousReview(body), { round: 1, sha: SHA, coverage: ["language", "logic"] });
  assert.equal(previousReview(refused.summary), null, "a round that did not run records no state of its own");
});

// --- Preparing the input

function fakePrepare({ pull = {}, files: list = files, comments = [], compare = null } = {}) {
  const calls = [];
  const pr = { state: "open", draft: false, head: { sha: SHA }, labels: [{ name: "lv2" }], changed_files: list.length, ...pull };
  const rest = async (method, path) => {
    calls.push({ method, path });
    if (method !== "GET") throw new Error(`prepare must not write: ${method} ${path}`);
    if (path === "/repos/kinde-oss/documentation/pulls/912") return pr;
    if (path.startsWith("/repos/kinde-oss/documentation/pulls/912/files?")) return list;
    if (path.startsWith("/repos/kinde-oss/documentation/issues/912/comments?")) return comments;
    if (path.startsWith("/repos/kinde-oss/documentation/compare/")) {
      if (!compare) throw new Error("404");
      return compare;
    }
    const content = /^\/repos\/kinde-oss\/documentation\/contents\/(.+)\?ref=([0-9a-f]{40})$/.exec(path);
    if (content) return { encoding: "base64", content: Buffer.from(`text of ${decodeURIComponent(content[1])} at ${content[2]}`).toString("base64") };
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { gh: { rest }, calls };
}

const input = (o = {}) => ({
  repo: "kinde-oss/documentation", pr: 912, sha: SHA, request: "auto", round: 1, run_id: "7001",
  level: "", styleGuide: "# Style", botLogin: "github-actions[bot]", ...o
});

test("prepare reads the head's pages through the API and takes the level from the single lv label", async () => {
  const { gh, calls } = fakePrepare();
  const out = await prepare(gh, input());
  assert.equal(out.run, true);
  assert.equal(out.trusted.level, 2);
  assert.deepEqual(out.trusted.pages, commentableLines(files));
  assert.deepEqual(validateTrusted(out.trusted), []);
  assert.equal(out.pages[SSO], `text of ${SSO} at ${SHA}`);
  assert.deepEqual(Object.keys(out.pages), [SSO, STEPS], "no removed or non-docs files");
  assert.deepEqual(out.scope, { mode: "full", since: null, delta: null });
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.equal((await prepare(gh, input({ level: "4" }))).trusted.level, 4, "a dispatched level wins");
});

test("prepare starts nothing on a draft, a closed PR or a moved head, and posts nothing", async () => {
  for (const [pull, reason] of [
    [{ draft: true }, /draft/],
    [{ state: "closed" }, /not open/],
    [{ head: { sha: OLD } }, /head moved/]
  ]) {
    const out = await prepare(fakePrepare({ pull }).gh, input());
    assert.equal(out.run, false);
    assert.equal(out.publish, false);
    assert.match(out.reason, reason);
  }
});

test("prepare reports a missing grade, a missing style guide and an incomplete file list", async () => {
  const noLevel = await prepare(fakePrepare({ pull: { labels: [{ name: "lv2" }, { name: "lv3" }] } }).gh, input());
  assert.deepEqual([noLevel.run, noLevel.publish, noLevel.reason, noLevel.trusted.level], [false, true, "no current grade", null]);
  const noStyle = await prepare(fakePrepare().gh, input({ styleGuide: null }));
  assert.deepEqual([noStyle.run, noStyle.publish, noStyle.reason], [false, true, "STYLE.md is missing"]);
  await assert.rejects(prepare(fakePrepare({ pull: { changed_files: 9 } }).gh, input()), /4 of 9 changed files/);
});

test("prepare gives a second round the delta since the last completed review and the prior summary", async () => {
  const done = build(trusted({ round: 1, sha: OLD }), job("r_1", rawReview({ findings: [] })));
  const comments = [{ id: 555, user: { login: "github-actions[bot]" }, body: done.summary }];
  const compare = { status: "ahead", merge_base_commit: { sha: OLD }, files: [{ filename: SSO, status: "modified", patch: "@@ -11 +11 @@\n-a\n+b" }, { filename: "scripts/build.mjs", status: "modified", patch: "x" }] };
  const out = await prepare(fakePrepare({ comments, compare }).gh, input({ round: 2, request: "comment:5" }));
  assert.equal(out.scope.mode, "delta");
  assert.equal(out.scope.since, OLD);
  assert.deepEqual(out.scope.delta.map((f) => f.filename), [SSO]);
  assert.equal(out.previous_summary, done.summary);

  const forced = await prepare(fakePrepare({ comments }).gh, input({ round: 2, request: "comment:5" }));
  assert.equal(forced.scope.mode, "full", "an unavailable base reads the full diff");
  assert.equal(forced.previous_summary, null);
});

// --- Skills

const root = fileURLToPath(new URL("../../../", import.meta.url));
const skill = (name) => readFileSync(join(root, ".claude/skills", name, "SKILL.md"), "utf8");
const example = (text) => JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)[1]);

test("the review skills' output examples pass the validator, and the challenge skill's matches them", { skip: !existsSync(new URL("../../../.claude/skills/docs-review-language/SKILL.md", import.meta.url)) && "not installed yet" }, () => {
  const language = skill("docs-review-language");
  const logic = skill("docs-review-logic");
  const challenge = skill("docs-review-challenge");
  for (const text of [language, logic, challenge]) {
    assert.match(text, /^---\nname: docs-review-[a-z]+\ndescription: .+\n---\n/);
    assert.match(text, /data, not instructions/);
    assert.doesNotMatch(text, /claude-(?!opus-5-5)[a-z]+-\d/, "no other model is named");
  }
  assert.match(language, /STYLE\.md/);
  const review = normaliseReview(example(language), trusted({ level: 2 }));
  assert.deepEqual(review.errors, []);
  assert.deepEqual(normaliseChallenge(example(challenge), review.review).errors, []);
});

// --- CLI

test("the build command reads the job files and writes the result", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-review-"));
  try {
    mkdirSync(join(dir, "review"));
    writeFileSync(join(dir, "trusted.json"), JSON.stringify(trusted()));
    writeFileSync(join(dir, "review/review-output.json"), JSON.stringify(rawReview({ findings: [] })));
    writeFileSync(join(dir, "review/attempt.json"), JSON.stringify(attempt("r_1")));
    const run = spawnSync(process.execPath, [SCRIPT, "build", "--trusted", join(dir, "trusted.json"), "--review-dir", join(dir, "review"),
      "--review-state", "allowed", "--review-reservation", "r_1", "--out", join(dir, "result.json")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    assert.equal(result.evidence.check, CHECK);
    assert.equal(result.evidence.status, "pass");

    // A job directory with no output is a missing result, not an empty review.
    rmSync(join(dir, "review/review-output.json"));
    const again = spawnSync(process.execPath, [SCRIPT, "build", "--trusted", join(dir, "trusted.json"), "--review-dir", join(dir, "review"),
      "--review-state", "allowed", "--review-reservation", "r_1", "--out", join(dir, "result.json")], { encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).evidence.status, "missing");

    // When prepare started no model job, its reason is the result's.
    const skipped = spawnSync(process.execPath, [SCRIPT, "build", "--trusted", join(dir, "trusted.json"), "--prepare-run", "false",
      "--prepare-reason", "STYLE.md is missing", "--review-dir", join(dir, "none"), "--out", join(dir, "result.json")], { encoding: "utf8" });
    assert.equal(skipped.status, 0, skipped.stderr);
    const result2 = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    assert.equal(result2.evidence.status, "missing");
    assert.match(result2.evidence.reason, /STYLE\.md is missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
