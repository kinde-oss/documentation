// Grade intents, grade state, trusted approval bases and the display label
// (scripts/docs-gate/intents.mjs, spec 01). Pure functions with a fixed clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DISPATCH_LEASE_MINUTES,
  MAX_DISPATCHES,
  PUBLISH_GRACE_MINUTES,
  RETRY_WAIT_MINUTES,
  approvalBases,
  failureNote,
  gradeState,
  headFacts,
  labelPlan,
  planGrade,
  planReview,
  previousNote,
  trustedInput
} from "../intents.mjs";

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 18, 12);
const sha = (n) => n.toString(16).padStart(40, "0");
const HEAD = sha(1);
const CLI = fileURLToPath(new URL("../intents.mjs", import.meta.url));

function intent(o = {}) {
  return { request: "auto", sha: HEAD, state: "waiting", ready_at: T0, dispatched_at: null, dispatches: 0, attempt: 1, ...o };
}
function facts(o = {}) {
  return {
    now: T0,
    paused: false,
    pr: { open: true, head_sha: HEAD, outside: false, approved: false, ...o.pr },
    head: { grade_required: true, sdk_floor: false },
    graded: false,
    auto_grades: 0,
    grade_limit: 5,
    retries: 1,
    job: { run: null, queued: false, refused: null, ...o.job },
    ...Object.fromEntries(Object.entries(o).filter(([k]) => !["pr", "job"].includes(k)))
  };
}
const run = (o = {}) => ({ ended: true, expired: false, outcome: "succeeded", mismatch: false, ...o });

test("an automatic grade waits for the quiet period, then dispatches once", () => {
  const i = intent({ ready_at: T0 + 10 * MIN });
  assert.deepEqual(planGrade(i, facts()), { action: "wait", reason: "quiet" });
  assert.deepEqual(planGrade(i, facts({ now: T0 + 10 * MIN })), { action: "dispatch", reason: "ready", attempt: 1 });
});

test("a burst of pushes leaves only the newest head's intent", () => {
  // Twelve pushes, one minute apart: each older head's intent is stale before its quiet period ends.
  const plans = Array.from({ length: 12 }, (_, n) =>
    planGrade(intent({ sha: sha(n + 1), ready_at: T0 + (n + 10) * MIN }), facts({ now: T0 + 21 * MIN, pr: { head_sha: sha(12) } }))
  );
  assert.equal(plans.filter((p) => p.action === "dispatch").length, 1);
  assert.equal(plans.filter((p) => p.reason === "stale").length, 11);
});

test("a closed PR, a dependency-only head and an already graded head spend nothing", () => {
  assert.deepEqual(planGrade(intent(), facts({ pr: { open: false } })), { action: "drop", reason: "closed" });
  assert.deepEqual(planGrade(intent(), facts({ head: { grade_required: false, sdk_floor: false } })), { action: "drop", reason: "not-required" });
  assert.deepEqual(planGrade(intent(), facts({ graded: true })), { action: "drop", reason: "already-graded" });
  // A giant's regrade on a graded head asks for a fresh grade.
  assert.equal(planGrade(intent({ request: "comment:77" }), facts({ graded: true })).action, "dispatch");
  // Unknown classification never skips: the head is graded.
  assert.equal(planGrade(intent(), facts({ head: null })).action, "dispatch");
});

test("an outside author's grade waits for a maintainer's approval of the head", () => {
  assert.deepEqual(planGrade(intent(), facts({ pr: { outside: true } })), { action: "wait", reason: "awaiting-approval" });
  assert.equal(planGrade(intent(), facts({ pr: { outside: true, approved: true } })).action, "dispatch");
});

test("five automatic grades, then only a regrade runs", () => {
  assert.deepEqual(planGrade(intent(), facts({ auto_grades: 5 })), { action: "drop", reason: "exhausted" });
  assert.equal(planGrade(intent({ request: "comment:9" }), facts({ auto_grades: 5 })).action, "dispatch");
});

test("nothing is dispatched while paused", () => {
  assert.deepEqual(planGrade(intent(), facts({ paused: true })), { action: "wait", reason: "paused" });
});

test("a dispatched grade is watched until it settles", () => {
  const d = intent({ state: "dispatched", dispatched_at: T0, dispatches: 1 });
  assert.deepEqual(planGrade(d, facts()), { action: "wait", reason: "dispatched" });
  assert.deepEqual(planGrade(d, facts({ job: { queued: true } })), { action: "wait", reason: "queued" });
  assert.deepEqual(planGrade(d, facts({ job: { run: run({ ended: false }) } })), { action: "wait", reason: "running" });
  assert.deepEqual(planGrade(d, facts({ job: { run: run({ ended: false, expired: true, outcome: null }) } })), { action: "dispatch", reason: "retry", attempt: 2 });
  assert.deepEqual(planGrade({ ...d, attempt: 2 }, facts({ job: { run: run({ ended: false, expired: true, outcome: null }) } })), { action: "done", reason: "lost" });
  assert.deepEqual(planGrade(d, facts({ job: { run: run() } })), { action: "done", reason: "succeeded" });
});

test("one retry after a transient failure, never after a model mismatch", () => {
  const d = intent({ state: "dispatched", dispatched_at: T0, dispatches: 1 });
  for (const outcome of ["failed", "timed-out"]) {
    assert.deepEqual(planGrade(d, facts({ job: { run: run({ outcome }) } })), { action: "dispatch", reason: "retry", attempt: 2 });
  }
  assert.deepEqual(planGrade(d, facts({ job: { run: run({ outcome: "failed", mismatch: true }) } })), { action: "done", reason: "model" });
  assert.deepEqual(planGrade(d, facts({ job: { run: run({ outcome: "cancelled" }) } })), { action: "done", reason: "cancelled" });
  const second = { ...d, attempt: 2 };
  assert.deepEqual(planGrade(second, facts({ job: { run: run({ outcome: "failed" }) } })), { action: "done", reason: "failed" });
  assert.deepEqual(planGrade(d, facts({ retries: 0, job: { run: run({ outcome: "failed" }) } })), { action: "done", reason: "failed" });
});

test("refusals: temporary ones wait and try again, the rest end the intent", () => {
  const d = intent({ state: "dispatched", dispatched_at: T0, dispatches: 1 });
  assert.deepEqual(planGrade(d, facts({ job: { refused: "day-limit" } })), {
    action: "wait",
    reason: "day-limit",
    ready_at: T0 + RETRY_WAIT_MINUTES * MIN,
    requeue: true
  });
  assert.deepEqual(planGrade(d, facts({ job: { refused: "pr-limit" } })), { action: "done", reason: "pr-limit" });
  // The ledger's own limit check is the automatic grade limit.
  assert.deepEqual(planGrade(d, facts({ job: { refused: "counter-limit" } })), { action: "drop", reason: "exhausted" });
});

test("a dispatch the ledger never heard from is sent again, a few times at most", () => {
  const d = intent({ state: "dispatched", dispatched_at: T0, dispatches: 1 });
  const later = T0 + DISPATCH_LEASE_MINUTES * MIN;
  assert.deepEqual(planGrade(d, facts({ now: later - 1 })), { action: "wait", reason: "dispatched" });
  assert.deepEqual(planGrade(d, facts({ now: later })), { action: "dispatch", reason: "redispatch", attempt: 1 });
  assert.deepEqual(planGrade({ ...d, dispatches: MAX_DISPATCHES }, facts({ now: later })), { action: "done", reason: "not-started" });
});

test("grade state: current, not required, pending, exhausted or unavailable, never from silence", () => {
  const head = { grade_required: true };
  const s = (o) => gradeState({ graded: false, head, intents: [], now: T0, ...o });
  assert.equal(s({ graded: true }), "current");
  assert.equal(s({ head: { grade_required: false } }), "not-required");
  assert.equal(s({}), "pending", "nothing recorded yet: the intent has not arrived");
  assert.equal(s({ intents: [{ state: "waiting", reason: "quiet", created_at: T0 }] }), "pending");
  assert.equal(s({ intents: [{ state: "waiting", reason: "day-limit", created_at: T0 }] }), "pending");
  assert.equal(s({ intents: [{ state: "dropped", reason: "exhausted", created_at: T0 }] }), "exhausted");
  for (const reason of ["failed", "model", "lost", "pr-limit", "not-started", "not-trusted"]) {
    assert.equal(s({ intents: [{ state: "done", reason, created_at: T0 }] }), "unavailable", reason);
  }
  // A grade that succeeded may still be publishing.
  const ok = { state: "done", reason: "succeeded", created_at: T0, ended_at: T0 };
  assert.equal(s({ intents: [ok], now: T0 + PUBLISH_GRACE_MINUTES * MIN - 1 }), "pending");
  assert.equal(s({ intents: [ok], now: T0 + PUBLISH_GRACE_MINUTES * MIN }), "unavailable");
  // Exhausted, then a giant's regrade: the latest request decides.
  const ex = { state: "dropped", reason: "exhausted", created_at: T0 };
  assert.equal(s({ intents: [ex, { state: "waiting", reason: null, created_at: T0 + 1 }] }), "pending");
  assert.equal(s({ intents: [ex, { state: "done", reason: "failed", created_at: T0 + 1 }] }), "unavailable");
});

test("head facts come from main's classifier; an unreadable list is graded", () => {
  const page = { filename: "src/content/docs/developer-tools/sdks/backend/node.mdx", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" };
  assert.deepEqual(headFacts({ files: [page], complete: true }), { grade_required: true, sdk_floor: true, outcome: "evaluate" });
  const lock = { filename: "package-lock.json", status: "modified", patch: '@@ -1 +1 @@\n-    "version": "1.0.0",\n+    "version": "1.0.1",' };
  assert.equal(headFacts({ files: [lock], complete: true }).grade_required, false);
  assert.deepEqual(headFacts({ files: [page], complete: false }), { grade_required: true, sdk_floor: false, outcome: "hold" });
});

test("approval bases: each reviewer's latest non-dismissed decisive review, approved on an earlier head", () => {
  const ids = { ana: 10, bo: 20, cy: 30, di: 40, ed: 50 };
  const review = (id, login, state, commit, at) => ({ id, user: { id: ids[login], login }, state, commit_id: commit, submitted_at: at });
  const reviews = [
    review(1, "ana", "APPROVED", sha(7), "2026-12-01T00:00:00Z"),
    review(2, "ana", "COMMENTED", sha(8), "2026-12-02T00:00:00Z"),
    review(3, "bo", "APPROVED", sha(7), "2026-12-01T00:00:00Z"),
    review(4, "bo", "CHANGES_REQUESTED", sha(8), "2026-12-03T00:00:00Z"),
    review(5, "cy", "APPROVED", HEAD, "2026-12-04T00:00:00Z"),
    review(6, "di", "DISMISSED", sha(9), "2026-12-04T00:00:00Z"),
    review(7, "ed", "APPROVED", sha(9), "2026-12-05T00:00:00Z")
  ];
  assert.deepEqual(approvalBases({ reviews, head: HEAD }), [
    { review_id: "1", sha: sha(7) },
    { review_id: "7", sha: sha(9) }
  ]);
  assert.throws(() => approvalBases({ reviews: "nope", head: HEAD }));
});

test("the trusted input marks a delta unknown unless its diff was read", () => {
  const pr = { number: 5, head: { sha: HEAD }, base: { sha: sha(2), repo: { full_name: "kinde-oss/documentation" } } };
  const bases = [{ review_id: "1", sha: sha(7) }, { review_id: "7", sha: sha(9) }];
  assert.deepEqual(trustedInput({ pr, bases, deltas: { [sha(7)]: "known" }, reservation_id: "rsv_x" }), {
    repo: "kinde-oss/documentation",
    pr: 5,
    sha: HEAD,
    base_sha: sha(2),
    reservation_id: "rsv_x",
    approvals: [
      { review_id: "1", sha: sha(7), delta: "known" },
      { review_id: "7", sha: sha(9), delta: "unknown" }
    ]
  });
});

// --- Display label and note

const AUTHOR = { login: "writer-wren", id: 3005 };
const BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot" };
const GINA = { login: "giant-gina", id: 3001, type: "User" };
let nextEvent = 100;
const labeled = (name, actor) => ({ id: nextEvent++, event: "labeled", label: { name }, actor });
function grade(o = {}) {
  return {
    v: 1, repo: "kinde-oss/documentation", pr: 5, sha: HEAD, base_sha: sha(2), reservation_id: "rsv_x",
    raw_level: 3, non_sdk_level: 3, sdk_code: false, risks: [], product_claim: false, related_prs: [],
    reasons: ["Changes steps on one page: lv3."], approvals: [], ...o
  };
}
const plan = ({ grade: g, ...o }) => labelPlan({ grade: grade(g), floor: null, labels: [], timeline: [], author: AUTHOR, previous: null, ...o });

test("a level label a person set stays when the grader returns lower", async () => {
  const p = await plan({ labels: ["lv6"], timeline: [labeled("lv6", GINA)] });
  assert.equal(p.level, 6);
  assert.deepEqual(p.add, []);
  assert.deepEqual(p.remove, []);
});

const unlabeled = (name, actor) => ({ ...labeled(name, actor), event: "unlabeled" });
const names = (p) => [p.level, p.add, p.remove.map((r) => r.label)];

test("a PR ends with one level label", async () => {
  // A person's lv3 holds over a grade of 2.
  assert.deepEqual(names(await plan({ grade: { raw_level: 2, non_sdk_level: 2 }, labels: ["lv3"], timeline: [labeled("lv3", GINA)] })), [3, [], []]);
  // A person's lv2 gives way to a grade of 4.
  assert.deepEqual(names(await plan({ grade: { raw_level: 4, non_sdk_level: 4 }, labels: ["lv2"], timeline: [labeled("lv2", GINA)] })), [4, ["lv4"], ["lv2"]]);
  // The labeler's lv4 gives way to a grade of 5.
  assert.deepEqual(names(await plan({ grade: { raw_level: 5, non_sdk_level: 5, risks: ["lockout"] }, floor: 4, labels: ["lv4"], timeline: [labeled("lv4", BOT)] })), [5, ["lv5"], ["lv4"]]);
});

test("a person's raise outlives the grader removing its label, until a person removes it", async () => {
  const raised = [labeled("lv3", GINA), labeled("lv4", BOT), unlabeled("lv3", BOT)];
  const low = { grade: { raw_level: 2, non_sdk_level: 2 }, labels: ["lv4"], previous: 4 };
  assert.deepEqual(names(await plan({ ...low, timeline: raised })), [3, ["lv3"], ["lv4"]]);
  assert.deepEqual(names(await plan({ ...low, timeline: [...raised, labeled("lv3", GINA), unlabeled("lv3", GINA)] })), [2, ["lv2"], ["lv4"]]);
});

test("a level label the grader set moves down when a later diff is smaller", async () => {
  const p = await plan({ grade: { raw_level: 2, non_sdk_level: 2 }, labels: ["lv4"], timeline: [labeled("lv4", BOT)], previous: 4 });
  assert.equal(p.level, 2);
  assert.deepEqual(p.add, ["lv2"]);
  assert.deepEqual(p.remove.map((r) => r.label), ["lv4"]);
});

test("an lv6 label another workflow set is not lowered by a new grade", async () => {
  const p = await plan({ grade: { raw_level: 5, non_sdk_level: 5, risks: ["lockout"] }, labels: ["lv5", "lv6"], timeline: [labeled("lv5", BOT), labeled("lv6", BOT)], previous: 5 });
  assert.equal(p.level, 5);
  assert.deepEqual(p.add, []);
  assert.deepEqual(p.remove, [], "above the level, only the grader's own previous label is removed");
});

test("the SDK path floor holds the displayed level, and no code-checked label lowers it yet", async () => {
  const timeline = [labeled("sdk-code-checked", { login: "sdk-sam", id: 3002, type: "User" })];
  const p = await plan({ grade: { raw_level: 2, non_sdk_level: 1, sdk_code: true }, floor: 4, labels: ["lv4", "sdk-code-checked"], timeline });
  assert.equal(p.level, 4);
  assert.deepEqual(p.add, []);
  assert.match(p.note, /sdk-code-checked/);
});

test("a code-checked label from a bot or the author lowers nothing and is removed with a note", async () => {
  const timeline = [labeled("product-code-checked", AUTHOR), labeled("sdk-code-checked", BOT)];
  const p = await plan({ grade: { raw_level: 2, non_sdk_level: 2, product_claim: true }, labels: ["product-code-checked", "sdk-code-checked"], timeline });
  assert.equal(p.level, 2);
  assert.deepEqual(p.remove.map((r) => r.label).sort(), ["product-code-checked", "sdk-code-checked"]);
  assert.match(p.note, /cannot sign off their own PR/);
  assert.match(p.note, /a bot added it/);
});

test("the note carries a marker, the level and the reasons as plain text", async () => {
  const p = await plan({ grade: { reasons: ["Ask @giant-gina <b>now</b>: lv3."] } });
  assert.match(p.note, new RegExp(`^<!-- docs-grade level=3 sha=${HEAD} -->`));
  assert.match(p.note, /lv3/);
  assert.doesNotMatch(p.note, /@giant-gina/);
  assert.doesNotMatch(p.note, /<b>/);
});

test("an unreadable timeline changes no label", async () => {
  const p = await plan({ timeline: "nope", labels: ["lv2"] });
  assert.equal(p.problem, "the PR timeline is unreadable");
  assert.deepEqual([p.add, p.remove], [[], []]);
});

const noteOf = (body) => ({ id: 9, user: { login: "github-actions[bot]" }, body });

test("the grader's previous note is found by its marker, from the bot only", () => {
  const body = (level) => `<!-- docs-grade level=${level} sha=${HEAD} -->\nnote`;
  const comments = [
    { id: 1, user: { login: "writer-wren" }, body: body(1) },
    { id: 2, user: { login: "github-actions[bot]" }, body: body(4) }
  ];
  assert.deepEqual(previousNote(comments), { comment_id: 2, level: 4, sha: HEAD, grade: body(4) });
  assert.deepEqual(previousNote([comments[0]]), { comment_id: null, level: null, sha: null, grade: null });
  assert.deepEqual(previousNote([{ id: 3, user: { login: "github-actions[bot]" }, body: `<!-- docs-grade level=none sha=${HEAD} no-grade -->` }]), { comment_id: 3, level: null, sha: HEAD, grade: null });
});

test("a failed grade keeps the previous label and says why", () => {
  const prior = previousNote([noteOf(`<!-- docs-grade level=4 sha=${sha(9)} -->\nReasons for an older commit`)]);
  const note = failureNote({ sha: HEAD, prior, why: "the grader's output did not parse" });
  assert.match(note, new RegExp(`^<!-- docs-grade level=4 sha=${HEAD} no-grade -->`));
  assert.doesNotMatch(note, /older commit/);
  assert.match(note, /did not run/);
  assert.match(note, /did not parse/);
  assert.match(failureNote({ sha: HEAD, prior: previousNote([]), why: "refused (paused)" }), /level=none/);
});

test("a failure after this commit's grade keeps the grade's note and adds one line", async () => {
  const { note: graded } = await plan({ grade: { reasons: ["Adds a new page."] } });
  const failed = (body, why) => failureNote({ sha: HEAD, prior: previousNote([noteOf(body)]), why });
  const once = failed(graded, "the grade job did not finish");
  assert.ok(once.startsWith(graded), "the marker, level and reasons are untouched");
  assert.match(once, /did not finish: the grade job did not finish\. The grade above still stands\.$/);

  // A second failure replaces the line, and the level it reports is still the grade's.
  const twice = failed(once, "the pull request could not be read from GitHub");
  assert.equal(twice.match(/still stands/g).length, 1);
  assert.match(twice, /could not be read/);
  assert.equal(previousNote([noteOf(twice)]).level, 3);

  // A failure note for this commit is no grade: the next failure replaces it.
  const none = failureNote({ sha: HEAD, prior: previousNote([]), why: "first" });
  assert.doesNotMatch(failed(none, "second"), /first|still stands/);
});

test("CLI: head, bases, trusted and label", () => {
  const dir = mkdtempSync(join(tmpdir(), "intents-"));
  const file = (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const page = { filename: "src/content/docs/a.mdx", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" };
  const pr = file("pr.json", { number: 5, changed_files: 1, head: { sha: HEAD }, base: { sha: sha(2), repo: { full_name: "kinde-oss/documentation" } }, user: AUTHOR, labels: [] });
  assert.deepEqual(cli("head", "--files", file("files.json", [page]), "--pr", pr), { grade_required: true, sdk_floor: false, outcome: "evaluate" });
  const reviews = file("reviews.json", [{ id: 1, user: { id: 10, login: "ana" }, state: "APPROVED", commit_id: sha(7), submitted_at: "2026-12-01T00:00:00Z" }]);
  const bases = cli("bases", "--pr", pr, "--reviews", reviews);
  assert.deepEqual(bases, [{ review_id: "1", sha: sha(7) }]);
  const trusted = cli("trusted", "--pr", pr, "--bases", file("bases.json", bases), "--deltas", file("deltas.json", {}), "--reservation", "rsv_x");
  assert.equal(trusted.approvals[0].delta, "unknown");
  const out = cli("label", "--grade", file("grade.json", grade()), "--pr", pr, "--files", file("files.json", [page]), "--timeline", file("t.json", []), "--comments", file("c.json", []));
  assert.deepEqual([out.level, out.add, out.comment_id], [3, ["lv3"], null]);
  assert.equal(spawnSync(process.execPath, [CLI, "nope"]).status, 1);
});

// --- Review intents (row X1, spec 06 and the contract's "Event flow")

function reviewFacts(o = {}) {
  return {
    now: T0,
    paused: false,
    pr: { open: true, draft: false, head_sha: HEAD, outside: false, approved: false, ...o.pr },
    started: false,
    own_round: false,
    busy: false,
    job: { ran: false, running: false, queued: false, ended_at: null, published: false, refused: null, ...o.job },
    ...Object.fromEntries(Object.entries(o).filter(([k]) => !["pr", "job"].includes(k)))
  };
}
const sent = (o = {}) => intent({ state: "dispatched", dispatched_at: T0, dispatches: 1, ...o });
const planned = (i, f) => {
  const { action, reason } = planReview(i, reviewFacts(f));
  return `${action} ${reason}`;
};

test("a review waits for the quiet period, the off switch, a finished draft and an outsider's approval", () => {
  assert.equal(planned(intent({ ready_at: T0 + 1 })), "wait quiet");
  assert.equal(planned(intent(), { paused: true }), "wait paused");
  assert.equal(planned(intent(), { pr: { draft: true } }), "wait draft");
  assert.equal(planned(intent(), { pr: { outside: true } }), "wait awaiting-approval");
  assert.equal(planned(intent(), { busy: true }), "wait round-open");
  assert.equal(planned(intent(), { pr: { outside: true, approved: true } }), "dispatch ready");
  assert.equal(planned(intent()), "dispatch ready");
});

test("a push moves the initial review only before the first round, and drops every other request", () => {
  const moved = { pr: { head_sha: sha(2) } };
  assert.equal(planned(intent(), moved), "move push");
  assert.equal(planned(sent(), moved), "move push");
  assert.equal(planned(intent(), { ...moved, started: true }), "drop stale");
  assert.equal(planned(intent({ request: "comment:7" }), moved), "drop stale");
  assert.equal(planned(intent({ request: "label:7" }), moved), "drop stale");
  assert.equal(planned(intent(), { pr: { open: false } }), "drop closed");
  // Another request opened the PR's first round: the initial review is spent.
  assert.equal(planned(intent(), { started: true }), "done already-started");
});

test("a dispatched review is watched until its result is published, and never sent twice while it lives", () => {
  assert.equal(planned(sent(), { now: T0 + (DISPATCH_LEASE_MINUTES - 1) * MIN }), "wait dispatched");
  assert.equal(planned(sent(), { job: { queued: true }, now: T0 + 600 * MIN }), "wait queued");
  const own = { started: true, own_round: true };
  assert.equal(planned(sent(), { ...own, job: { ran: true, running: true, ended_at: T0 } }), "wait running");
  // The challenge is still to come: the round is not over when the review ends.
  assert.equal(planned(sent(), { ...own, job: { ran: true, ended_at: T0 }, now: T0 + MIN }), "wait publishing");
  assert.equal(planned(sent(), { ...own, job: { ran: true, ended_at: T0, published: true }, now: T0 + MIN }), "done finished");
  assert.equal(planned(sent(), { ...own, job: { ran: true, ended_at: T0 }, now: T0 + PUBLISH_GRACE_MINUTES * MIN }), "done unpublished");
});

test("a lost dispatch is sent again under the same rules, at most three times", () => {
  const late = { now: T0 + DISPATCH_LEASE_MINUTES * MIN };
  assert.equal(planned(sent(), late), "dispatch redispatch");
  assert.equal(planned(sent(), { ...late, paused: true }), "wait paused");
  assert.equal(planned(sent({ dispatches: MAX_DISPATCHES }), late), "done not-started");
});

test("a refusal that clears by itself is asked again later; any other ends the request", () => {
  for (const refused of ["day-limit", "month-limit"]) {
    assert.deepEqual(planReview(sent(), reviewFacts({ job: { refused } })), {
      action: "wait",
      reason: refused,
      ready_at: T0 + RETRY_WAIT_MINUTES * MIN,
      requeue: true
    });
  }
  for (const refused of ["pr-limit", "counter-limit", "already-ran"]) assert.equal(planned(sent(), { job: { refused } }), `done ${refused}`);
  // Back to draft before the job started: suspended, with fresh dispatches when it is ready again.
  assert.deepEqual(planReview(sent(), reviewFacts({ pr: { draft: true } })), { action: "wait", reason: "draft", ready_at: T0, requeue: true });
});
