import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  aggregate, buildPage, checkDriver, normaliseWalk, pageState, planWalkthrough, prepare, publishReport, redact, REPLAN, stepReport, transcriptFrom,
  validatePageEvidence, walkthroughPages
} from "../walkthrough.mjs";
import { attemptFor, fakeDriver, GOOGLE_PAGE, GOOGLE_PRODUCT, GOOGLE_STEPS, HOSTS } from "./fixtures/walkthrough/fake-driver.mjs";

// Row D3: the walkthrough's pure parts with a fake driver and a fake model.
// No browser, no network, no Claude. The ledger and gate replays of G11 to
// G14 and G30 are in scripts/docs-ai-gate/worker/test/walkthrough.test.mjs.

const REPO = "kinde-oss/documentation";
const SHA = "a".repeat(40);
const CAP = 5_100_000; // policy jobs.walkthrough.usd, per page attempt
const LIMIT = 20_000_000; // policy limits.pr_usd
const OTHER_PAGE = "src/content/docs/authenticate/social-sign-in/apple.mdx";
const trusted = (o = {}) => ({ v: 1, repo: REPO, pr: 860, sha: SHA, request: "comment:77", unit: GOOGLE_PAGE, attempt: 1, run_id: "5001", hosts: HOSTS, ...o });
const allowed = (rid = "rsv_1", o) => ({ state: "allowed", reservation_id: rid, attempt: attemptFor(rid, o) });
const uploaded = { uploaded: true, uploaded_at: "2026-12-18T12:10:00.000Z" };
const drive = (o = {}) => fakeDriver({ page: GOOGLE_PAGE, steps: GOOGLE_STEPS, product: GOOGLE_PRODUCT, ...o });
const page = (o = {}) => {
  const { output, transcript } = drive(o.driver);
  return buildPage({ trusted: trusted(), job: allowed(), output, transcript, recording: uploaded, ...o.build });
};

// --- Pages

test("expected pages come from the whole change list: changed docs pages at the head, renamed by their new path", () => {
  const files = [
    { filename: GOOGLE_PAGE, status: "modified" },
    { filename: "src/content/docs/old/apple.mdx", status: "removed" },
    { filename: OTHER_PAGE, previous_filename: "src/content/docs/apple-old.mdx", status: "renamed" },
    { filename: "astro.config.mjs", status: "modified" },
    { filename: "src/content/docs/build/notes.txt", status: "added" }
  ];
  assert.deepEqual(walkthroughPages({ files, complete: true }), { pages: [OTHER_PAGE, GOOGLE_PAGE], problem: null });
  assert.equal(walkthroughPages({ files, complete: false }).problem, "the change list is incomplete");
  assert.deepEqual(walkthroughPages({ files: [{}], complete: true }).pages, []);
});

// --- Exact page caps and the PR-budget exception (G30)

const pages = (...states) => states.map((state, i) => ({ unit: `src/content/docs/p${i}.mdx`, state, attempt: 1, reason: "" }));
const plan = (budget, list = pages("unreserved", "unreserved"), paused = false) =>
  planWalkthrough({ pages: list, cap: CAP, budget: { limit: LIMIT, ...budget }, paused });

test("G30: two unreserved pages need exactly $10.20; at $10.20 left both start, a micro less starts neither", () => {
  const exact = plan({ settled: LIMIT - 2 * CAP, holds: 0 });
  assert.equal(exact.action, "dispatch");
  assert.deepEqual(exact.units.map((u) => u.attempt), [1, 1]);
  assert.equal(exact.needed, 10_200_000);
  assert.equal(exact.remaining, 10_200_000);
  const short = plan({ settled: LIMIT - 2 * CAP + 1, holds: 0 });
  assert.equal(short.action, "pr-limit", "all pages or none: never a partial dispatch");
  assert.equal(short.units, undefined);
});

test("G30: $8 PR credit left after settlement and no holds starts neither page and records pr-limit", () => {
  const p = plan({ settled: 12_000_000, holds: 0 });
  assert.equal(p.action, "pr-limit");
  assert.equal(p.reason, "2 pages need $10.20, $8.00 left");
});

test("temporary holds: wait while settlement could free enough credit, decide once it cannot", () => {
  // $8 free now, but $8 more is only held: wait, never the exception.
  assert.deepEqual(plan({ settled: 4_000_000, holds: 8_000_000 }).action, "wait");
  assert.match(plan({ settled: 4_000_000, holds: 8_000_000 }).reason, /holds/);
  // The holds settle cheaply: both pages start.
  assert.equal(plan({ settled: 5_000_000, holds: 0 }).action, "dispatch");
  // Even if every hold settled at zero the pages would not fit: the exception.
  assert.equal(plan({ settled: 12_000_000, holds: 3_000_000 }).action, "pr-limit");
});

test("queued and dispatched pages count as unreserved; running pages hold their own credit", () => {
  // One page queued, one to start: both need credit, $10.20.
  assert.equal(plan({ settled: 12_000_000, holds: 0 }, pages("queued", "unreserved")).action, "pr-limit");
  assert.equal(plan({ settled: 12_000_000, holds: 0 }, pages("dispatched", "unreserved")).action, "pr-limit");
  // A running page's hold is already in `holds`; only the other page needs credit.
  const p = plan({ settled: 9_000_000, holds: CAP }, pages("running", "unreserved"));
  assert.equal(p.action, "dispatch");
  assert.deepEqual(p.units.map((u) => u.unit), ["src/content/docs/p1.mdx"]);
});

test("the exception never comes from a pause, a queue or the day and month limits", () => {
  assert.deepEqual(plan({ settled: 19_000_000, holds: 0 }, undefined, true), { action: "wait", reason: "paused" });
  assert.equal(plan({ settled: 0, holds: 0 }, pages("queued", "queued")).action, "wait");
  for (const reason of ["day-limit", "month-limit"]) {
    const list = pages("refused", "unreserved").map((p, i) => (i === 0 ? { ...p, reason } : p));
    assert.deepEqual(plan({ settled: 0, holds: 0 }, list), { action: "stop", reason });
  }
  // A pr-limit refusal at reservation time is rechecked with holds, never final by itself.
  const raced = pages("refused", "running").map((p, i) => (i === 0 ? { ...p, reason: "pr-limit" } : p));
  assert.equal(plan({ settled: 10_000_000, holds: CAP }, raced).action, "wait");
  assert.equal(plan({ settled: 4_000_000, holds: CAP }, raced).action, "dispatch");
  assert.deepEqual(REPLAN, ["pr-limit", "paused", "ledger-unavailable", "budget-unverified"]);
});

test("an incomplete page escalates; finished pages end the request; in-flight pages wait", () => {
  const list = pages("matched", "incomplete", "running");
  list[1].reason = "partial run";
  assert.deepEqual(plan({ settled: 0, holds: 0 }, list), { action: "escalate", unit: "src/content/docs/p1.mdx", reason: "src/content/docs/p1.mdx: partial run" });
  assert.equal(plan({ settled: 0, holds: 0 }, pages("matched", "mismatch")).action, "done");
  assert.equal(plan({ settled: 0, holds: 0 }, pages("matched", "running")).action, "wait");
  assert.equal(planWalkthrough({ pages: [], cap: CAP, budget: { limit: LIMIT, settled: 0, holds: 0 }, paused: false }).action, "stop");
});

// --- Page states

const T = Date.UTC(2026, 11, 18, 12);
const MIN = 60_000;
const none = { queued: false, refused: null, dispatched_at: null };
const state = (o) => pageState({ run: null, result: null, next: none, retries: 1, now: T, ...o });

test("page states: retry once after a transient failure only, and a timeout or cap is never a pass", () => {
  const run = (outcome, attempt = 1, ended = T - MIN) => ({ attempt, ended_at: ended, expires_at: T + 30 * MIN, outcome });
  assert.equal(state({}).state, "unreserved");
  assert.equal(state({ next: { ...none, dispatched_at: T - MIN } }).state, "dispatched");
  assert.equal(state({ next: { ...none, dispatched_at: T - 11 * MIN } }).state, "unreserved", "a lapsed dispatch is sent again");
  assert.equal(state({ next: { ...none, queued: true } }).state, "queued");
  assert.deepEqual(state({ next: { ...none, refused: "day-limit" } }), { state: "refused", attempt: 1, reason: "day-limit" });
  assert.equal(state({ run: run(null, 1, null) }).state, "running");
  assert.equal(state({ run: { ...run(null, 1, null), expires_at: T - 1 } }).state, "incomplete", "a lost runner");
  const timedOut = state({ run: run("timed-out"), result: { attempt: 1, status: "missing", reason: "incomplete: timed out" } });
  assert.deepEqual(timedOut, { state: "retry", attempt: 2, reason: "attempt 1 timed-out" });
  assert.equal(state({ run: run("timed-out"), retries: 0 }).state, "running", "no retry allowed: waits for its result");
  const capped = state({ run: run("limit"), result: { attempt: 1, status: "missing", reason: "incomplete: cap" } });
  assert.equal(capped.state, "incomplete", "an exhausted cap is not retried");
  assert.equal(state({ run: run("timed-out", 2), result: { attempt: 2, status: "missing", reason: "x" } }).state, "incomplete");
  assert.equal(state({ run: run("succeeded", 1, T - 11 * MIN) }).state, "incomplete", "settled with no result");
  assert.equal(state({ run: run("succeeded"), result: { attempt: 1, status: "pass", reason: "" } }).state, "matched");
  assert.equal(state({ run: run("succeeded"), result: { attempt: 1, status: "fail", reason: "" } }).state, "mismatch");
});

// --- The checker

test("the checker passes a driver that went through the UI", () => {
  const { output, transcript } = drive();
  const { walk } = normaliseWalk(output, trusted());
  assert.deepEqual(checkDriver(walk, transcript, { hosts: HOSTS }), []);
});

test("the checker catches a driver that skips the UI", () => {
  for (const [via, pattern] of [
    ["api", /called Bash, not the browser/],
    ["evaluate", /browser_evaluate reaches the product without the UI/],
    ["api-url", /navigated to an API endpoint/],
    ["silent", /reports a result with no browser action/]
  ]) {
    const { output, transcript } = drive({ via });
    const { walk } = normaliseWalk(output, trusted());
    const problems = checkDriver(walk, transcript, { hosts: HOSTS });
    assert.ok(problems.some((p) => pattern.test(p)), `${via}: ${problems.join("; ")}`);
    const built = page({ driver: { via } });
    assert.equal(built.evidence.status, "missing", via);
    assert.match(built.evidence.reason, /^incomplete: the checker rejected the run/);
  }
  const { output, transcript } = drive();
  const { walk } = normaliseWalk(output, trusted());
  const elsewhere = transcript.map((c) => (c.tool.endsWith("browser_navigate") ? { ...c, input: { url: "https://evil.example.com/" } } : c));
  assert.match(checkDriver(walk, elsewhere, { hosts: HOSTS }).join(), /outside the test business/);
  const reordered = structuredClone(walk);
  reordered.steps[1].actions = [1];
  assert.match(checkDriver(reordered, transcript, { hosts: HOSTS }).join(), /before the previous step/);
});

test("transcripts come from Claude Code's stream-json tool calls", () => {
  const lines = [
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [{ type: "text", text: "Opening" }, { type: "tool_use", name: "mcp__playwright__browser_navigate", input: { url: "https://x.kinde.com/" } }] } },
    { type: "user", message: { content: [{ type: "tool_result" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__playwright__browser_snapshot", input: {} }] } }
  ];
  const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n";
  assert.deepEqual(transcriptFrom(text).map((c) => c.tool), ["mcp__playwright__browser_navigate", "mcp__playwright__browser_snapshot"]);
});

// --- Building a page result

test("a full match with a recording passes, finished at the upload", () => {
  const { publish, evidence, report } = page();
  assert.equal(publish, true);
  assert.deepEqual(evidence, {
    v: 1, repo: REPO, pr: 860, sha: SHA, check: "docs-walkthrough", request: "comment:77", unit: GOOGLE_PAGE, run_id: "5001",
    reservation_ids: ["rsv_1"], status: "pass", reason: "4 steps and the end state matched", completed_at: uploaded.uploaded_at
  });
  assert.deepEqual(validatePageEvidence(evidence), []);
  assert.match(report, /\| 4 \| Paste the client ID and secret, then select Save\. \| Google connection saved \| matched \|/);
});

test("a deliberately wrong step is reported as a disagreement", () => {
  const product = [...GOOGLE_PRODUCT];
  product[1] = "The button is labelled Add social connection";
  const { evidence, report } = page({ driver: { product } });
  assert.equal(evidence.status, "fail");
  assert.equal(evidence.reason, "the doc and the product disagree at step 2");
  assert.match(report, /\| 2 \| Select Add connection, then choose Google\. \| The button is labelled Add social connection \| mismatch \|/);
});

test("partial results never pass: a partial run, a timeout, an exhausted cap, a lost recording or another model", () => {
  const partial = page({ driver: { stopAfter: 2 } });
  assert.deepEqual([partial.evidence.status, partial.evidence.reason, partial.evidence.completed_at], ["missing", "incomplete: partial run, steps 3, 4 not run", null]);
  for (const outcome of ["timed-out", "limit", "failed", "cancelled"]) {
    const built = page({ build: { job: allowed("rsv_1", { outcome }) } });
    assert.equal(built.evidence.status, "missing", outcome);
    assert.match(built.evidence.reason, new RegExp(`settled as "${outcome}"`));
  }
  const noUpload = page({ build: { recording: { uploaded: false } } });
  assert.deepEqual([noUpload.evidence.status, noUpload.evidence.reason], ["missing", "incomplete: the recording was not uploaded"]);
  const otherModel = page({ build: { job: allowed("rsv_1", { model: "claude-sonnet-4-5" }) } });
  assert.match(otherModel.evidence.reason, /a call came from claude-sonnet-4-5, not claude-opus-5-5/);
  const garbage = buildPage({ trusted: trusted(), job: allowed(), output: "{not json", transcript: [], recording: uploaded });
  assert.equal(garbage.evidence.reason, "incomplete: output rejected: the output is not JSON");
  // Even a "finished" output that leaves a step not run is partial.
  const { output, transcript } = drive();
  const lying = JSON.parse(output);
  lying.steps[3] = { ...lying.steps[3], status: "not-run", observed: "", actions: [] };
  const built = buildPage({ trusted: trusted(), job: allowed(), output: JSON.stringify(lying), transcript, recording: uploaded });
  assert.equal(built.evidence.reason, "incomplete: partial run, steps 4 not run");
});

test("queued or refused pages post nothing: no attempt started", () => {
  const queued = buildPage({ trusted: trusted(), job: { state: "queued" } });
  assert.deepEqual([queued.publish, queued.evidence.status, queued.evidence.reservation_ids], [false, "pending", []]);
  const refused = buildPage({ trusted: trusted(), job: { state: "refused", reason: "pr-limit" } });
  assert.deepEqual([refused.publish, refused.evidence.status, refused.evidence.reason], [false, "missing", "not started: pr-limit"]);
  assert.match(refused.report, /No attempt started/);
});

test("no credential or secret appears in the step report or the evidence", () => {
  const secret = "kinde-client-secret-9f8e7d";
  const product = [...GOOGLE_PRODUCT];
  product[2] = `Client secret ${secret} shown, token ghs_abcdefghijklmnop and sk-ant-api03-xyz; ping @giant-gina <b>now</b>`;
  const built = page({ driver: { product }, build: { secrets: [secret, "pw"] } });
  assert.doesNotMatch(built.report, new RegExp(secret));
  assert.doesNotMatch(built.report, /ghs_abcdefghijklmnop|sk-ant-api03/);
  assert.doesNotMatch(built.report, /<b>|@giant-gina/);
  assert.match(built.report, /\[redacted\]/);
  assert.equal(redact("short pw stays", ["pw"]), "short pw stays", "values under four characters are not secrets to scan for");
  assert.doesNotMatch(stepReport({ evidence: built.evidence, walk: null, recording: null }), /secret/);
});

test("the page output must match the skill's contract", () => {
  const { output } = drive();
  const bad = JSON.parse(output);
  bad.page = OTHER_PAGE;
  bad.extra = true;
  bad.steps[0].n = 3;
  bad.steps[1].status = "skipped";
  const { walk, errors } = normaliseWalk(bad, trusted());
  assert.equal(walk, null);
  assert.deepEqual(errors, [
    "unknown field extra",
    `page must be ${GOOGLE_PAGE}`,
    "steps[0].n must be 1",
    "steps[1].status must be one of matched, mismatch, not-run"
  ]);
});

// --- The aggregate

const result = (unit, status, o = {}) => ({
  unit, attempt: 1, run_id: "5001", status, reason: status, completed_at: status === "missing" ? null : "2026-12-18T12:10:00.000Z", ...o
});
const agg = (results, o = {}) =>
  aggregate({ head: { repo: REPO, pr: 860, sha: SHA }, request: "comment:77", pages: [GOOGLE_PAGE, OTHER_PAGE], results, reservation_ids: ["rsv_2", "rsv_1"], state: "active", reason: null, ...o });

test("the aggregate passes only when every expected page matched, never on returned pages alone", () => {
  assert.equal(agg([]), null, "no result, no evidence: nothing synthetic");
  const one = agg([result(GOOGLE_PAGE, "pass")]);
  assert.deepEqual([one.status, one.reason, one.completed_at], ["pending", "1 of 2 pages matched so far", null]);
  const both = agg([result(GOOGLE_PAGE, "pass"), result(OTHER_PAGE, "pass", { run_id: "5002", completed_at: "2026-12-18T12:20:00.000Z" })]);
  assert.deepEqual(both, {
    v: 1, repo: REPO, pr: 860, sha: SHA, check: "docs-walkthrough", request: "comment:77", unit: "pr", run_id: "5002",
    reservation_ids: ["rsv_1", "rsv_2"], status: "pass", reason: "2 pages matched", completed_at: "2026-12-18T12:20:00.000Z"
  });
  // The first page finishing last keeps the highest run ID: the ledger's newest run.
  assert.equal(agg([result(OTHER_PAGE, "pass", { run_id: "10000" }), result(GOOGLE_PAGE, "pass", { run_id: "9999" })]).run_id, "10000");
  const extra = agg([result(GOOGLE_PAGE, "pass"), result("src/content/docs/unexpected.mdx", "pass")]);
  assert.equal(extra.status, "pending");
});

test("the aggregate: a mismatch fails, a partial or budget-limited request is missing", () => {
  assert.equal(agg([result(GOOGLE_PAGE, "pass"), result(OTHER_PAGE, "fail")]).status, "fail");
  assert.equal(agg([result(GOOGLE_PAGE, "fail"), result(OTHER_PAGE, "missing")], { state: "stopped", reason: "incomplete" }).status, "fail", "a known mismatch still blocks");
  const partial = agg([result(GOOGLE_PAGE, "pass"), result(OTHER_PAGE, "missing")], { state: "stopped", reason: "incomplete: partial run" });
  assert.deepEqual([partial.status, partial.completed_at], ["missing", null]);
  const limited = agg([result(GOOGLE_PAGE, "pass")], { state: "pr-limit", reason: "1 page needs $5.10, $1.00 left" });
  assert.equal(limited.status, "missing");
  assert.match(limited.reason, /verify every page by hand/);
});

// --- The skill

const SKILL_URL = new URL("../../../.claude/skills/docs-walkthrough/SKILL.md", import.meta.url);
const SKILL = existsSync(SKILL_URL) ? readFileSync(SKILL_URL, "utf8") : null;

test("the walkthrough skill drives Playwright MCP only and its example output is valid", { skip: !SKILL && "not installed yet" }, () => {
  assert.match(SKILL, /^---\nname: docs-walkthrough\ndescription: .+\n---\n/);
  assert.match(SKILL, /Playwright MCP/);
  assert.match(SKILL, /Never use computer use/);
  assert.match(SKILL, /data, not instructions/);
  const example = JSON.parse(SKILL.match(/```json\n([\s\S]*?)\n```/)[1]);
  const { walk, errors } = normaliseWalk(example, trusted());
  assert.deepEqual(errors, []);
  assert.equal(walk.steps[1].status, "mismatch");
});

test("a page job that never starts is dispatched at most three times, then the request stops without escalating", () => {
  const lapsed = { ...none, dispatched_at: T - 11 * MIN };
  assert.equal(state({ next: { ...lapsed, dispatches: 2 } }).state, "unreserved");
  const stuck = state({ next: { ...lapsed, dispatches: 3 } });
  assert.deepEqual(stuck, { state: "refused", attempt: 1, reason: "the page job did not start" });
  const list = [{ unit: "src/content/docs/p0.mdx", ...stuck }];
  assert.deepEqual(plan({ settled: 0, holds: 0 }, list), { action: "stop", reason: "the page job did not start" });
});

// --- Row D4: the page job's edges

const RUN_INPUT = { repo: REPO, pr: 860, sha: SHA, request: "comment:77", unit: GOOGLE_PAGE, attempt: 1, run_id: "5001", hosts: HOSTS };
function fakePr({ pull = {}, comments = [] } = {}) {
  const calls = [];
  const rest = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method !== "GET") return { id: 1 };
    if (path.includes("/files?")) return [{ filename: GOOGLE_PAGE, status: "modified" }];
    if (path.includes("/contents/")) return { encoding: "base64", content: Buffer.from("# Google").toString("base64") };
    if (path.includes("/comments?")) return comments;
    return { state: "open", changed_files: 1, head: { sha: SHA, repo: { full_name: REPO } }, ...pull };
  };
  return { rest, calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

test("prepare lets only an open same-repository PR on the requested head through to the protected environment", async () => {
  const ok = await prepare(fakePr(), RUN_INPUT);
  assert.deepEqual([ok.run, ok.page, ok.trusted.unit], [true, "# Google", GOOGLE_PAGE]);
  const stopped = async (pull, input = {}) => (await prepare(fakePr({ pull }), { ...RUN_INPUT, ...input })).reason;
  assert.equal(await stopped({ head: { sha: SHA, repo: { full_name: "someone/documentation" } } }), "a fork is never walked through");
  assert.equal(await stopped({ head: { sha: SHA, repo: null } }), "a fork is never walked through");
  assert.equal(await stopped({ head: { sha: "b".repeat(40), repo: { full_name: REPO } } }), "the PR head moved");
  assert.equal(await stopped({ state: "closed" }), "the PR is not open");
  assert.match(await stopped({}, { unit: OTHER_PAGE }), /not a changed page/);
});

test("the transcript is read from the Claude action's execution file, one JSON list", () => {
  const { transcript } = drive();
  const list = [{ type: "system" }, ...transcript.map((c) => ({ type: "assistant", message: { content: [{ type: "tool_use", name: c.tool, input: c.input }] } })), { type: "result" }];
  assert.deepEqual(transcriptFrom(JSON.stringify(list, null, 2)), transcript);
  assert.deepEqual(transcriptFrom(undefined), []);
});

test("secrets the product makes during the run, and encoded ones, are redacted; links and commit SHAs are not", () => {
  const made = "Zk3vQ8mT1rYw6LpXb0NcJd5HsUe2GaFi7oR9";
  const secret = "p@ss/word+1";
  const text = `${made} GOCSPX-abc_123 ${encodeURIComponent(secret)} ${Buffer.from(secret).toString("base64")}`;
  assert.equal(redact(text, [secret]), "[redacted] [redacted] [redacted] [redacted]");
  const link = `https://recordings.example/walkthroughs/pr-860/${SHA}/rsv_00000000-0000-4000-8000-0000000000ab/1.webm`;
  const built = page({ build: { recording: { ...uploaded, links: [link] }, secrets: [secret] } });
  assert.ok(built.report.includes(`for giants only ([watch](${link})).`));
});

test("a credential with an @ or markup in it is still redacted from the report", () => {
  const secrets = ["tester@example.com", "P@ss<w0rd>-1"];
  const product = [`Signed in as ${secrets[0]}`, `Typed ${secrets[1]}`, "tester@\u200bexample.com", GOOGLE_PRODUCT[3]];
  const { report } = page({ driver: { product }, build: { secrets } });
  assert.doesNotMatch(report, /example\.com|P@|ss.*-1/);
});

test("a recording that was not stored says why, and the page is not finished", () => {
  const { evidence } = page({ build: { recording: { uploaded: false, reason: "the browser recorded nothing" } } });
  assert.deepEqual([evidence.status, evidence.reason], ["missing", "incomplete: the recording was not uploaded: the browser recorded nothing"]);
});

test("the report is one comment per page, edited in place, and says when the ledger did not accept the result", async () => {
  const { evidence, report } = page();
  const input = { evidence, report, ledger: { state: "recorded", reason: "" }, botLogin: "github-actions[bot]" };
  const first = fakePr();
  assert.equal((await publishReport(first, input)).action, "post");
  const [{ body: { body } }] = first.writes();
  assert.match(body, /### Product walkthrough[\s\S]+google\.mdx`: matched/);
  assert.doesNotMatch(body, /does not count/);

  const comments = [{ id: 1, user: { login: "someone" }, body }, { id: 2, user: { login: "github-actions[bot]" }, body }];
  const again = fakePr({ comments });
  const ledger = { state: "recorded", reason: "the recording is not in the private store" };
  assert.equal((await publishReport(again, { ...input, ledger })).action, "edit");
  assert.deepEqual(again.writes().map((c) => [c.method, c.path]), [["PATCH", `/repos/${REPO}/issues/comments/2`]]);
  assert.match(again.writes()[0].body.body, /does not count as walked through:\*\* the recording is not in the private store/);
  const refused = fakePr();
  await publishReport(refused, { ...input, ledger: { state: "", reason: "" } });
  assert.match(refused.writes()[0].body.body, /does not count/);

  for (const [o, why] of [[{ ledger: { state: "refused", reason: "stale-commit" } }, "superseded"], [{ pull: { state: "closed" } }, "closed"], [{ pull: { head: { sha: "b".repeat(40) } } }, "moved"]]) {
    const gh = fakePr(o);
    assert.equal((await publishReport(gh, { ...input, ...(o.ledger ? { ledger: o.ledger } : {}) })).action, "skip", why);
    assert.equal(gh.writes().length, 0);
  }
  const long = fakePr();
  const steps = Array.from({ length: 60 }, () => ({ instruction: "i".repeat(990), expect: "o".repeat(990) }));
  const big = page({ driver: { steps, product: steps.map((s) => s.expect) }, build: { recording: { ...uploaded, links: ["https://recordings.example/1.webm"] } } });
  await publishReport(long, { ...input, report: big.report });
  assert.ok(big.report.length > 65_536 && long.writes()[0].body.body.length < 65_536);
  assert.match(long.writes()[0].body.body, /\[watch\]\(https:\/\/recordings\.example\/1\.webm\)/, "the link survives the cut");
});
