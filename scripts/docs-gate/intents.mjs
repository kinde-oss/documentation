// Grade and review intents and the grader's display: specs 01 and 06 and the
// contract's "Event flow" and "Checks and outputs". Pure: no GitHub calls, no
// ledger, no model, no clock. Three users:
//
// - The ledger service (worker/results.mjs) stores one grade intent per
//   request and head: `auto` when a push or open is recorded, `comment:<id>`
//   for a giant's /docs-ai regrade (recorded by commands.mjs). On every tick
//   and after each result it calls planGrade for each open intent and
//   dispatches docs-grade.yml when the plan says so. Reserve still checks every
//   spending rule when the job starts: this only decides when to ask.
// - worker/reviews.mjs does the same for review intents with planReview.
// - docs-grade.yml runs the CLI below on main's checkout for the head facts,
//   the trusted approval bases and the label and note plan.
//
// Walkthrough requests have their own plan (walkthrough.mjs).

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { classify } from "./classify.mjs";
import { effectiveLevel } from "./evaluate.mjs";
import { checkLabels, notes } from "./labels.mjs";

export const GRADE_STATES = Object.freeze(["not-required", "pending", "current", "unavailable", "exhausted"]);
// Proposed: a dispatch the ledger never heard from is sent again after this...
export const DISPATCH_LEASE_MINUTES = 10;
// ...at most this many times in all. Then the grade is unavailable.
export const MAX_DISPATCHES = 3;
// Proposed: a refusal that clears by itself is tried again after this.
export const RETRY_WAIT_MINUTES = 15;
// Proposed: a grade job that succeeded has this long to publish before the grade counts as unavailable.
export const PUBLISH_GRACE_MINUTES = 10;
// Refusals that can clear without a new request. Every other refusal ends the intent.
export const TEMPORARY = Object.freeze(["paused", "day-limit", "month-limit", "ledger-unavailable", "budget-unverified", "awaiting-approval"]);
export const NOTE_AUTHOR = "github-actions[bot]";

const MIN = 60 * 1000;
const RETRYABLE = ["failed", "timed-out", "lost"];
// `no-grade` marks a note that holds no grade, only why one did not run.
const MARKER = /^<!-- docs-grade level=([1-6]|none) sha=([0-9a-f]{40})( no-grade)? -->/;
// Starts the line about a later grade that failed, under the grade that stands.
const LATER = "<!-- docs-grade later -->";
const LEVEL_LABEL = /^lv([1-6])$/;

/**
 * The next step for one grade intent.
 * @param {{ request: string, sha: string, state: "waiting" | "dispatched", ready_at: number,
 *   dispatched_at: number | null, dispatches: number, attempt: 1 | 2 }} intent
 * @param {{ now: number, paused: boolean,
 *   pr: { open: boolean, head_sha: string, outside: boolean, approved: boolean },
 *   head: { grade_required: boolean } | null, graded: boolean,
 *   auto_grades: number, grade_limit: number, retries: number,
 *   job: { run: { ended: boolean, expired: boolean, outcome: string | null, mismatch: boolean } | null,
 *     queued: boolean, refused: string | null } }} facts
 *   `graded`: a grade is stored for this head. `job`: this intent's own attempt in the ledger.
 * @returns {{ action: "wait" | "dispatch" | "done" | "drop", reason: string, attempt?: 1 | 2,
 *   ready_at?: number, requeue?: true }}
 */
export function planGrade(intent, facts) {
  const { pr } = facts;
  if (!pr.open) return step("drop", "closed");
  if (intent.sha !== pr.head_sha) return step("drop", "stale");
  return intent.state === "dispatched" ? watch(intent, facts) : ready(intent, facts);
}

function ready(intent, facts) {
  const { pr, head, now } = facts;
  if (now < intent.ready_at) return step("wait", "quiet");
  if (head && !head.grade_required) return step("drop", "not-required");
  const auto = intent.request === "auto";
  // A head reuses its grade. A giant's regrade asks for a fresh one.
  if (auto && facts.graded) return step("drop", "already-graded");
  if (auto && facts.auto_grades >= facts.grade_limit) return step("drop", "exhausted");
  if (pr.outside && !pr.approved) return step("wait", "awaiting-approval");
  if (facts.paused) return step("wait", "paused");
  return dispatch(1, "ready");
}

function watch(intent, facts) {
  const { job } = facts;
  const run = job.run;
  if (run) {
    if (!run.ended && !run.expired) return step("wait", "running");
    if (run.outcome === "succeeded") return step("done", "succeeded");
    if (run.mismatch) return step("done", "model");
    // A lost runner, or a reserve reply that never arrived, is transient too.
    const outcome = run.ended ? run.outcome : "lost";
    const retry = intent.attempt === 1 && facts.retries >= 1 && RETRYABLE.includes(outcome);
    return retry ? dispatch(2, "retry") : step("done", outcome);
  }
  if (job.queued) return step("wait", "queued");
  if (job.refused === "counter-limit" && intent.request === "auto") return step("drop", "exhausted");
  return unstarted(intent, facts) ?? dispatch(intent.attempt, "redispatch");
}

// A dispatched job with no run and no queue entry: refused, still on its way or
// lost. Null when it is time to dispatch it again.
function unstarted(intent, { now, job }) {
  if (TEMPORARY.includes(job.refused)) {
    const wait = job.refused === "awaiting-approval" ? 0 : RETRY_WAIT_MINUTES * MIN;
    return requeue(job.refused, now + wait);
  }
  if (job.refused) return step("done", job.refused);
  if (now - intent.dispatched_at < DISPATCH_LEASE_MINUTES * MIN) return step("wait", "dispatched");
  if (intent.dispatches >= MAX_DISPATCHES) return step("done", "not-started");
  return null;
}

/**
 * The next step for one review intent on a graded head (spec 06): `auto` for
 * the PR's one initial review, `comment:<id>` for `@claude review` and
 * `label:<id>` for a giant's review-again.
 * @param {{ request: string, sha: string, state: "waiting" | "dispatched", ready_at: number,
 *   dispatched_at: number | null, dispatches: number }} intent
 * @param {{ now: number, paused: boolean,
 *   pr: { open: boolean, draft: boolean, head_sha: string, outside: boolean, approved: boolean },
 *   started: boolean, own_round: boolean, busy: boolean,
 *   job: { ran: boolean, running: boolean, queued: boolean, ended_at: number | null,
 *     published: boolean, refused: string | null } }} facts
 *   `started`: the PR has had a round. `own_round`: this request opened one on
 *   this head. `busy`: another request's round is on its way or running. `job`:
 *   this request's review job (`ran`, `refused`), its round's jobs (`running`,
 *   `queued`, `ended_at` of the last) and whether its result is `published`.
 * @returns {{ action: "wait" | "dispatch" | "done" | "drop" | "move", reason: string,
 *   ready_at?: number, requeue?: true }} `move`: follow the PR to its new head.
 */
export function planReview(intent, facts) {
  const { now, pr, job } = facts;
  const auto = intent.request === "auto";
  if (!pr.open) return step("drop", "closed");
  // Only the initial review follows a push, and only until a round has started.
  if (intent.sha !== pr.head_sha) return auto && !facts.started ? step("move", "push") : step("drop", "stale");
  if (auto && facts.started && !facts.own_round) return step("done", "already-started");
  const sent = intent.state === "dispatched";
  if (job.ran) return round(facts);
  if (job.queued) return step("wait", "queued");
  if (pr.draft) return sent ? requeue("draft", now) : step("wait", "draft");
  const waiting = sent ? unstarted(intent, facts) : null;
  if (waiting) return waiting;
  if (now < intent.ready_at) return step("wait", "quiet");
  if (pr.outside && !pr.approved) return step("wait", "awaiting-approval");
  if (facts.paused) return step("wait", "paused");
  if (facts.busy) return step("wait", "round-open");
  return step("dispatch", sent ? "redispatch" : "ready");
}

// The review job has run. Its round is over once every job in it has ended and
// the result is out: the challenge reserves only after the review ends.
function round({ now, job }) {
  if (job.running || job.queued) return step("wait", "running");
  if (job.published) return step("done", "finished");
  return now - job.ended_at < PUBLISH_GRACE_MINUTES * MIN ? step("wait", "publishing") : step("done", "unpublished");
}

/**
 * The grade state of one head (contract `Snapshot.grade_state`). Never
 * inferred from an outage: the caller fails when the ledger cannot be read.
 * @param {{ graded: boolean, head: { grade_required: boolean } | null, now: number,
 *   intents: { state: string, reason: string | null, created_at: number, ended_at?: number | null }[] }} input
 *   `intents` are this head's grade intents; `ended_at` is when a succeeded job settled.
 */
export function gradeState({ graded, head, intents, now }) {
  if (graded) return "current";
  if (head && !head.grade_required) return "not-required";
  if (intents.some((i) => i.state === "waiting" || i.state === "dispatched")) return "pending";
  const publishing = (i) => i.reason === "succeeded" && i.ended_at != null && now - i.ended_at < PUBLISH_GRACE_MINUTES * MIN;
  if (intents.some(publishing)) return "pending";
  // The newest request decides: a regrade after exhaustion is pending or failed on its own.
  const ended = intents.filter((i) => !["stale", "closed", "already-graded"].includes(i.reason));
  const latest = ended.sort((a, b) => a.created_at - b.created_at).at(-1);
  if (!latest) return "pending"; // nothing recorded for this head yet
  if (latest.reason === "exhausted") return "exhausted";
  if (latest.reason === "not-required") return "not-required";
  return "unavailable";
}

/**
 * What the intent job tells the ledger about a head, from main's classifier.
 * A head whose files cannot be read is graded: unknown never skips spending checks.
 */
export function headFacts({ files, complete }) {
  const c = classify({ files, complete });
  return { grade_required: c.grade !== false, sdk_floor: c.floor === 4, outcome: c.outcome };
}

/**
 * Approvals on earlier heads the grader must grade the delta for: each
 * reviewer's latest non-dismissed decisive review, when it approved an
 * earlier commit. Approvals on the head need no delta.
 * @param {{ reviews: object[], head: string }} input GitHub's pulls/{n}/reviews list
 * @returns {{ review_id: string, sha: string }[]}
 */
export function approvalBases({ reviews, head }) {
  if (!Array.isArray(reviews)) throw new Error("the review list is unreadable");
  const latest = new Map();
  for (const r of reviews) {
    if (!["APPROVED", "CHANGES_REQUESTED"].includes(r?.state)) continue;
    if (!Number.isSafeInteger(r.user?.id) || !/^[0-9a-f]{40}$/.test(r.commit_id ?? "")) {
      throw new Error(`review ${r?.id} is malformed`);
    }
    const before = latest.get(r.user.id);
    if (!before || Date.parse(r.submitted_at) >= Date.parse(before.submitted_at)) latest.set(r.user.id, r);
  }
  return [...latest.values()]
    .filter((r) => r.state === "APPROVED" && r.commit_id !== head)
    .sort((a, b) => a.id - b.id)
    .map((r) => ({ review_id: String(r.id), sha: r.commit_id }));
}

/**
 * The trusted wrapper input for grade.mjs. A delta is known only when the
 * workflow read the whole cumulative diff since that approval.
 */
export function trustedInput({ pr, bases, deltas, reservation_id }) {
  return {
    repo: pr.base.repo.full_name,
    pr: pr.number,
    sha: pr.head.sha,
    base_sha: pr.base.sha,
    reservation_id,
    approvals: bases.map((b) => ({ ...b, delta: deltas?.[b.sha] === "known" ? "known" : "unknown" }))
  };
}

/**
 * The display label and note for a published grade (spec 01, label rules).
 * - One level label is shown. The level is never below one a person set, and
 *   labels under it are removed. A level a person set keeps counting after a
 *   bot removes its label. Only a person taking the label off ends it here.
 *   The gate is stricter: there only a giant can (humanFloor in results.mjs).
 * - Above the level, only the label the grader itself set last (`previous`,
 *   from its note) is removed, and only while a bot's addition is still the
 *   active one. A walkthrough's or another bot's higher label stays.
 * - Code-checked labels count only with a recorded head (row C7 records them),
 *   so until then none lowers the level. Ones a bot or the author added are
 *   removed with a note; team membership is checked by the gate, not here.
 * @returns {Promise<{ level: number | null, add: string[], remove: { label: string, why: string }[],
 *   note: string | null, problem: string | null }>}
 */
export async function labelPlan({ grade, floor, labels, timeline, author, previous }) {
  const none = (problem) => ({ level: null, add: [], remove: [], note: null, problem });
  const checks = await checkLabels({
    timeline,
    heads: {},
    head: grade.sha,
    author,
    isTeamMember: async () => {
      throw new Error("team membership is read by the ledger");
    }
  });
  if (checks.problem) return none(checks.problem);

  const latest = new Map();
  const raised = new Set();
  for (const e of timeline) {
    const name = e?.label?.name;
    if (typeof name !== "string") continue;
    if (e.event === "labeled") {
      latest.set(name, e);
      if (!isBot(e.actor)) raised.add(name);
    } else if (e.event === "unlabeled" && !isBot(e.actor)) {
      raised.delete(name);
    }
  }
  const byBot = (name) => isBot(latest.get(name)?.actor);
  const levelOf = (name) => Number(LEVEL_LABEL.exec(name)?.[1] ?? 0);
  // A level label with no bot addition on record counts as a person's.
  const human = [...raised, ...labels.filter((l) => !byBot(l))].map(levelOf).filter(Boolean);
  const eff = effectiveLevel({
    grade,
    floor,
    labels: checks.labels,
    human_floor: human.length ? Math.max(...human) : null
  });
  if (eff.problem) return none(eff.problem);

  const target = `lv${eff.level}`;
  const add = labels.includes(target) ? [] : [target];
  const remove = checks.remove.map((label) => ({ label, why: "it does not count" }));
  const old = previous ? `lv${previous}` : null;
  if (old && old !== target && labels.includes(old) && byBot(old)) {
    remove.push({ label: old, why: "the grader set it for an earlier diff" });
  }
  for (const label of labels) {
    if (levelOf(label) && levelOf(label) < eff.level && !remove.some((r) => r.label === label)) {
      remove.push({ label, why: `the level is now ${target}` });
    }
  }
  return { level: eff.level, add, remove, note: gradeNote({ grade, eff, remove, checks }), problem: null };
}

function gradeNote({ grade, eff, remove, checks }) {
  const lines = [
    `<!-- docs-grade level=${eff.level} sha=${grade.sha} -->`,
    `**docs-grade: lv${eff.level}** for commit \`${grade.sha.slice(0, 7)}\`. Advisory: it does not control merging.`,
    ""
  ];
  if (eff.level !== grade.raw_level) {
    const why = [];
    if (eff.base > grade.raw_level) why.push("the SDK path floor");
    if (eff.floors.risk !== null && eff.floors.risk >= eff.level) why.push("a risk floor");
    if (eff.floors.human !== null && eff.floors.human >= eff.level) why.push("a level label a person set");
    lines.push(`The grader's own level is lv${grade.raw_level}. ${why.length ? `The displayed level comes from ${why.join(" and ")}.` : ""}`.trim(), "");
  }
  lines.push("Reasons:", ...grade.reasons.map((r) => `- ${plain(r)}`));
  const labelNotes = notes(checks);
  if (labelNotes) lines.push("", labelNotes);
  for (const r of remove.filter((r) => LEVEL_LABEL.test(r.label))) lines.push("", `Removed \`${r.label}\`: ${r.why}.`);
  return lines.join("\n");
}

/**
 * The note when no grade was published. The label stays as it was. A grade
 * already published for this commit still stands, so its note keeps its reasons
 * and gains one line. `prior` is from previousNote.
 */
export function failureNote({ sha, prior, why }) {
  if (prior.grade && prior.sha === sha) {
    return `${prior.grade}\n\n${LATER}\nA later grade of this commit did not finish: ${plain(why)}. The grade above still stands.`;
  }
  return [
    `<!-- docs-grade level=${prior.level ?? "none"} sha=${sha} no-grade -->`,
    `**docs-grade** did not run for commit \`${sha.slice(0, 7)}\`: ${plain(why)}. The level label is unchanged.`
  ].join("\n");
}

/**
 * The grader's own note on the PR: the comment to edit, the level it last set,
 * the commit it is about and, if it holds that commit's grade, the grade's text.
 */
export function previousNote(comments) {
  const mine = (Array.isArray(comments) ? comments : []).filter((c) => c?.user?.login === NOTE_AUTHOR && MARKER.test(c.body ?? ""));
  const last = mine.at(-1);
  if (!last) return { comment_id: null, level: null, sha: null, grade: null };
  const [, level, sha, noGrade] = MARKER.exec(last.body);
  return {
    comment_id: last.id,
    level: level === "none" ? null : Number(level),
    sha,
    grade: noGrade ? null : last.body.split(LATER)[0].trimEnd()
  };
}

function isBot(actor) {
  return actor?.type === "Bot" || (typeof actor?.login === "string" && actor.login.endsWith("[bot]"));
}

// Model text in a PR note: no HTML and no mentions.
function plain(text) {
  return String(text).replace(/</g, "&lt;").replace(/@(?=[\w-])/g, "@​");
}

function step(action, reason) {
  return { action, reason };
}

// Back to waiting, with a fresh set of dispatches.
function requeue(reason, readyAt) {
  return { action: "wait", reason, ready_at: readyAt, requeue: true };
}

function dispatch(attempt, reason) {
  return { action: "dispatch", reason, attempt };
}

// --- CLI for docs-grade.yml, on main's checkout. JSON files from the GitHub API.
//   head    --files files.json --pr pr.json
//   bases   --pr pr.json --reviews reviews.json
//   trusted --pr pr.json --bases bases.json --deltas deltas.json --reservation <id>
//   label   --grade grade.json --pr pr.json --files files.json --timeline t.json --comments c.json
//   note    --pr pr.json --comments c.json --why <text>
const COMMANDS = {
  head: ["files", "pr"],
  bases: ["pr", "reviews"],
  trusted: ["pr", "bases", "deltas", "reservation"],
  label: ["grade", "pr", "files", "timeline", "comments"],
  note: ["pr", "comments", "why"]
};

async function main(argv) {
  const [command, ...rest] = argv;
  const required = COMMANDS[command];
  if (!required) throw new Error(`unknown command ${command}`);
  const options = Object.fromEntries(required.map((k) => [k, { type: "string" }]));
  const { values: a } = parseArgs({ args: rest, options, strict: true });
  const missing = required.filter((k) => !a[k]);
  if (missing.length) throw new Error(`missing --${missing.join(", --")}`);
  const read = (k) => JSON.parse(readFileSync(a[k], "utf8"));
  const pr = read("pr");
  const files = () => {
    const list = read("files");
    return { files: list, complete: Array.isArray(list) && Number.isSafeInteger(pr.changed_files) && list.length === pr.changed_files };
  };
  let out;
  if (command === "head") out = headFacts(files());
  if (command === "bases") out = approvalBases({ reviews: read("reviews"), head: pr.head.sha });
  if (command === "trusted") out = trustedInput({ pr, bases: read("bases"), deltas: read("deltas"), reservation_id: a.reservation });
  if (command === "label") {
    const prior = previousNote(read("comments"));
    const plan = await labelPlan({
      grade: read("grade"),
      floor: classify(files()).floor,
      labels: pr.labels.map((l) => l.name),
      timeline: read("timeline"),
      author: { login: pr.user.login, id: pr.user.id },
      previous: prior.level
    });
    out = { ...plan, comment_id: prior.comment_id };
  }
  if (command === "note") {
    const prior = previousNote(read("comments"));
    out = { note: failureNote({ sha: pr.head.sha, prior, why: a.why }), comment_id: prior.comment_id };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`intents: ${err.message}`);
    process.exit(1);
  });
}
