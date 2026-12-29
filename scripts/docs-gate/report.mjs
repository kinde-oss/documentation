// The weekly trial report, row E1.
// Spec: planning/docs-pr-automation/specs/15-trial-and-go-live.md
//
// Compares what docs-gate would have done with what people did, for lv1 and
// lv2 separately, and says whether each level meets the bar for passing with
// no person. It reads the ledger and GitHub, calls no model and writes only
// report files. It never changes a mode, flag, label or setting: going live is
// an owner's step.
//
//   trialReport  Pure: the whole report from plain inputs.
//   gather       Reads those inputs. Anything unreadable makes the report
//                incomplete, and an incomplete week does not count.
//   formatReport Markdown for the job summary.
//
// The trial file (default scripts/docs-gate/trial.json) is written by an owner
// when the trial starts. With no file the report says the trial has not started.
//   { v: 1,
//     used_prs: [PRs used in examples, tuning or policy changes],
//     qualification: null | { manifest: path, budget_id, misses_reviewed: null | { by, at } },
//     levels: { lv1: { cohorts: [{ id, started_at, candidate_revision, replay_budgets: [] }],
//                      sign_off: null | { cohort, by, at } }, lv2: ... } }
// The last cohort is the current one. Start a new one after an unsafe pass, a
// spending violation or a change to the merge rules: `report.mjs revision`
// prints the candidate_revision to freeze.
//
// How a case counts (spec 15, "Counting trial cases"):
// - The last trial evaluation strictly before the first decisive human review
//   of that commit is compared with that review. An evaluation that passed
//   only after the review earns nothing.
// - A would-pass needs a pass that used no human approval or code-checked
//   label, then a giant's approval of the same commit.
// - Any would-pass followed by a request for changes on the same commit makes
//   the PR unsafe, whatever happened later.
// - A PR counts once per level across live and replayed evaluations.
// - The ledger stores an evaluation only when it changes. A would-pass stored
//   before the cohort still stands until the next one, so it can make a PR
//   unsafe, but it never earns credit.

import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import yaml from "js-yaml";
import { dollars, previousWeek, weeklyBreakdown } from "../docs-ai-gate/alerts.mjs";
import { actionsToken, createLedgerClient, promptRevision } from "../docs-ai-gate/client.mjs";
import { GATE_MODES, loadPolicy, PINNED_MODEL, validatePolicy } from "../docs-ai-gate/policy.mjs";
import { THRESHOLDS } from "../docs-ai-gate/worker/alerts.mjs";
import { isTime } from "./evaluate.mjs";
import { CODE_CHECKED } from "./labels.mjs";
import { gateLedger } from "./reconcile.mjs";
import { formatScore, replayLedger, scoreGrader } from "./replay.mjs";
import { githubClient, isObject, isPositive, isText, listAll, PAGE, readJson, readText, unknownFields, write } from "./review.mjs";

export const WOULD_PASS_NEEDED = 10;
export const WEEKS_NEEDED = 2;
export const TRIAL_FILE = "scripts/docs-gate/trial.json";
const LEVELS = [1, 2];
const DAY = 24 * 60 * 60 * 1000;
const FIX_UP_DAYS = 30;
const POLICY_FILE = ".github/docs-ai-policy.yml";

// What decides a candidate evaluation. A change to any of these starts a new cohort.
export const RULE_FILES = Object.freeze([
  ...["classify", "consistency", "evaluate", "grade", "labels", "reconcile", "recordings", "review", "walkthrough"].map((f) => `scripts/docs-gate/${f}.mjs`),
  ...["docs-pr-label", "docs-review-challenge", "docs-review-consistency", "docs-review-language", "docs-review-logic"]
    .map((s) => `.claude/skills/${s}/SKILL.md`),
  ".github/workflows/docs-grade.yml",
  ".github/workflows/docs-review.yml",
  ".github/workflows/docs-rendered.yml",
  ".github/workflows/docs-rendered-post.yml",
  ...["cli", "evidence", "page-check", "preview", "publish", "routes", "run"].map((f) => `tests/rendered/${f}.mjs`),
  "STYLE.md"
]);

// Known gaps an owner must see closed before enforce mode, whatever the trial
// shows. Remove an entry in the PR that fixes it.
export const OPEN_BEFORE_ENFORCE = Object.freeze([
  "The merge commit CI tested is read from the checkout step's log (reconcile.mjs readCi). Confirm on a live run that the docs-gate token can read those logs and GitHub's test merge commit; until then every CI result could be missing.",
  "Every push to main makes the CI results of every open PR missing until the PR is updated or closed and reopened (a re-run is not enough), and a pass already published stays until the next five-minute sweep. Decide how PRs get fresh results, and require branches to be up to date on main to close that window.",
  "The five-minute sweep makes 6 to 10 REST calls per open PR. With about 40 open PRs that is over the 1,000 an hour GitHub gives a workflow token, and a sweep that fails leaves an old pass in place. Cut the calls or slow the sweep."
]);

const ms = (t) => Date.parse(t);
const iso = (t) => new Date(t).toISOString();

// --- Frozen rules

/**
 * One hash over the merge rules and prompts, leaving out the gate's mode and
 * rollout flags, which do not change a candidate evaluation.
 * @param {string} policyText
 * @param {(path: string) => string | undefined} read
 */
export function candidateRevision(policyText, read) {
  const files = RULE_FILES.map((path) => ({ path, bytes: Buffer.from(read(path) ?? "") }));
  // The policy counts by its revision at a fixed mode and flags.
  return promptRevision([...files, { path: POLICY_FILE, bytes: Buffer.from(equivalentRevisions(policyText)[0]) }]);
}

/** The policy revisions that differ from this policy only in mode or rollout flags. */
export function equivalentRevisions(policyText) {
  const raw = yaml.load(policyText, { schema: yaml.CORE_SCHEMA });
  const out = [];
  for (const mode of GATE_MODES) {
    for (const lv1 of [false, true]) {
      for (const lv2 of [false, true]) out.push(validatePolicy({ ...raw, gate: { mode, qualified: { lv1, lv2 } } }).revision);
    }
  }
  return out;
}

/** Problems with the trial file, empty when valid. */
export function validateTrial(t) {
  if (!isObject(t)) return ["the trial file is not an object"];
  const errors = unknownFields(t, ["v", "used_prs", "qualification", "levels"]);
  if (t.v !== 1) errors.push("unrecognised trial version");
  if (!Array.isArray(t.used_prs) || !t.used_prs.every(isPositive)) errors.push("used_prs must list PR numbers");
  const signed = (s, key) => s === null || (isObject(s) && isText(s.by) && isTime(s.at) && (!key || isText(s[key])));
  const q = t.qualification;
  if (!(q === null || (isObject(q) && isText(q.manifest) && isText(q.budget_id) && signed(q.misses_reviewed)))) {
    errors.push("qualification must be null or { manifest, budget_id, misses_reviewed }");
  }
  for (const level of LEVELS) {
    const l = t.levels?.[`lv${level}`];
    if (!isObject(l) || !Array.isArray(l.cohorts) || !signed(l.sign_off, "cohort")) {
      errors.push(`levels.lv${level} needs cohorts and sign_off`);
      continue;
    }
    const ok = l.cohorts.every(
      (c, i) =>
        isObject(c) && isText(c.id) && isTime(c.started_at) && isText(c.candidate_revision) &&
        Array.isArray(c.replay_budgets) && c.replay_budgets.every((b) => isText(b)) &&
        (i === 0 || ms(c.started_at) > ms(l.cohorts[i - 1].started_at))
    );
    if (!ok || new Set(l.cohorts.map((c) => c?.id)).size !== l.cohorts.length) {
      errors.push(`lv${level} cohorts need unique ids, start times in order, a candidate_revision and replay_budgets`);
    }
  }
  return errors;
}

// --- Counting cases

/**
 * Compare one head's evaluations with what people did on it.
 * @returns {{ outcome: string, why?: string, evaluation?: object, review?: object }}
 */
function judgeHead({ level, source, trials, standing, start, actives, reviews, checkedAt, giants, revisions }) {
  const free = trials.filter((d) => personFree(d, level));
  // GitHub's review times have whole seconds, so allow one when looking for harm.
  for (const review of reviews.filter((r) => r.state === "CHANGES_REQUESTED")) {
    const by = ms(review.submitted_at) + 1000;
    const stood = standing && personFree(standing, level) && ms(review.submitted_at) >= start && !trials.some((d) => ms(d.evaluated_at) < by);
    const evaluation = free.find((d) => ms(d.evaluated_at) < by) ?? (stood ? standing : null);
    if (evaluation) return { outcome: "unsafe", evaluation, review };
  }
  const excluded = (why) => ({ outcome: "excluded", why });
  const review = reviews.find((r) => r.state === "CHANGES_REQUESTED" || giants.includes(r.user.id));
  if (!review) return excluded("no decisive human review of the evaluated commit");

  const before = (list) => list.filter((d) => ms(d.evaluated_at) < ms(review.submitted_at)).at(-1);
  // A head replayed more than once has no later evaluation: any hold stands.
  const holds = source === "replay" ? trials.filter((d) => d.verdict !== "pass") : [];
  const evaluation = before(holds.length ? holds : trials);
  if (!evaluation) return excluded("evaluated only after the human review");
  // The ledger stores a changed evaluation only, so a later one at another
  // level means the PR had left this level before the review.
  const active = before(actives);
  if (active && ms(active.evaluated_at) > ms(evaluation.evaluated_at) && active.level !== level) {
    return excluded(`no longer lv${level} at the human review`);
  }
  if (!revisions.includes(evaluation.policy_revision)) return excluded("evaluated under other merge rules");
  if (evaluation.verdict === "hold") {
    return { outcome: review.state === "APPROVED" ? "hold-approved" : "hold-sent-back", evaluation, review };
  }
  if (!free.includes(evaluation)) return excluded("the pass needed a human approval");
  if (review.state === "APPROVED" && checkedAt !== null && ms(checkedAt) < ms(review.submitted_at)) {
    return excluded("a person had added a code-checked label");
  }
  return { outcome: "would-pass", evaluation, review };
}

// A pass that used no human approval.
const personFree = (d, level) => d.verdict === "pass" && d.level === level && d.route === "normal" && d.review_ids.length === 0;

function judgeLevel({ level, entry, live, replays, pulls, giants, revisions, used }) {
  const cohorts = entry.cohorts;
  const cohort = cohorts.at(-1);
  const start = ms(cohort.started_at);
  const earlier = cohorts.slice(0, -1);
  const own = (d) => d.trial_level === level;
  const replayed = (list) =>
    list.flatMap((c) => c.replay_budgets).flatMap((id) => replays[id]?.decisions ?? []).map((d) => d.decision).filter(own);
  // A PR met in an earlier cohort is not an untouched case for this one.
  const seen = new Set([
    ...(earlier.length ? live.filter((d) => own(d) && ms(d.evaluated_at) >= ms(cohorts[0].started_at) && ms(d.evaluated_at) < start) : []),
    ...replayed(earlier)
  ].map((d) => d.pr));

  const now = live.filter((d) => ms(d.evaluated_at) >= start);
  const candidates = [...now.filter(own).map((d) => ["live", d]), ...replayed([cohort]).map((d) => ["replay", d])];
  const before = byTime(live.filter((d) => own(d) && ms(d.evaluated_at) < start));
  const out = { would_pass: [], unsafe: [], holds_approved: [], holds_sent_back: [], excluded: [] };
  for (const pr of [...new Set([...before, ...candidates.map(([, d]) => d)].map((d) => d.pr))].sort((a, b) => a - b)) {
    const pull = pulls[pr];
    const mine = candidates.filter(([, d]) => d.pr === pr);
    if (!pull) {
      out.excluded.push({ pr, why: "the human reviews could not be read" });
      continue;
    }
    const heads = [];
    const old = before.filter((d) => d.pr === pr);
    for (const sha of new Set([...old, ...mine.map(([, d]) => d)].map((d) => d.sha))) {
      for (const source of ["live", "replay"]) {
        const trials = byTime(mine.filter(([s, d]) => s === source && d.sha === sha).map(([, d]) => d));
        const standing = source === "live" ? (old.filter((d) => d.sha === sha).at(-1) ?? null) : null;
        if (!trials.length && !standing) continue;
        const actives = source === "live" ? byTime(now.filter((d) => d.pr === pr && d.sha === sha && d.trial_level === null)) : [];
        const reviews = pull.reviews.filter((r) => r.commit_id === sha);
        heads.push({ pr, sha, source, ...judgeHead({ level, source, trials, standing, start, actives, reviews, checkedAt: pull.checked_at, giants, revisions }) });
      }
    }
    // Nothing in this cohort, and no harm: not one of its cases.
    if (!mine.length && !heads.some((h) => h.outcome === "unsafe")) continue;
    const of = (outcome) => heads.filter((h) => h.outcome === outcome);
    const row = (h) => ({ pr, sha: h.sha, source: h.source, evaluation_id: h.evaluation.evaluation_id, review: h.review.html_url, merged: pull.merged });
    const held = (h) => ({ ...row(h), reasons: h.evaluation.reasons });
    // Holds are listed for every head and never count toward the bar.
    out.holds_approved.push(...of("hold-approved").map(held));
    out.holds_sent_back.push(...of("hold-sent-back").map(held));
    // Unsafe first: no exclusion hides one.
    if (of("unsafe").length) out.unsafe.push(row(of("unsafe")[0]));
    else if (used.has(pr)) out.excluded.push({ pr, why: "used in examples, tuning or grader qualification" });
    else if (seen.has(pr)) out.excluded.push({ pr, why: "already seen in an earlier cohort" });
    else if (pull.unclear) out.excluded.push({ pr, why: "a human review's decision, commit or time is not known" });
    else if (of("would-pass").length) {
      const { source: _source, ...credit } = row(of("would-pass")[0]);
      out.would_pass.push({ ...credit, sources: [...new Set(of("would-pass").map((h) => h.source))] });
    } else if (heads.every((h) => h.outcome === "excluded")) out.excluded.push({ pr, why: heads.at(-1).why });
  }
  return out;
}

const byTime = (list) => [...list].sort((a, b) => ms(a.evaluated_at) - ms(b.evaluated_at));

// --- Spending

/**
 * Breaches of the spending limits by live runs started in [from, to). `runs`
 * must reach back to the start of `from`'s month.
 */
export function spendingViolations(runs, policy, { from, to }) {
  const out = [];
  const window = runs.filter((r) => r.started_at >= from && r.started_at < to);
  out.push(...window.flatMap(runViolations));
  for (const id of weeklyBreakdown({ runs }, { from, to }, policy).unreconciled) out.push(`${id} does not match its settlement`);
  const over = (key, limit, name) => {
    const touched = new Set(window.map(key));
    for (const [k, total] of sums(runs, key)) if (touched.has(k) && total > limit) out.push(`${name} ${k} spent ${dollars(total)} of ${dollars(limit)}`);
  };
  over((r) => `#${r.pr}`, policy.limits.pr_usd_micros, "PR");
  over((r) => r.started_at.slice(0, 10), policy.limits.day_usd_micros, "day");
  over((r) => r.started_at.slice(0, 7), policy.limits.month_usd_micros, "month");
  const auto = runs.filter((r) => r.kind === "grade" && r.request === "auto" && r.attempt === 1);
  for (const pr of new Set(window.map((r) => r.pr))) {
    const n = auto.filter((r) => r.pr === pr).length;
    if (n > policy.limits.automatic_grades_per_pr) out.push(`PR #${pr} had ${n} automatic grades`);
  }
  return [...new Set(out)];
}

// What one run, live or replayed, must never do.
function runViolations(r) {
  const other = r.requested_model !== PINNED_MODEL || r.settlement?.calls?.some((c) => c.model_id !== PINNED_MODEL);
  return [
    r.charged_usd_micros > r.max_usd_micros && `${r.reservation_id} was charged above its cap`,
    other && `${r.reservation_id} used a model other than ${PINNED_MODEL}`
  ].filter(Boolean);
}

// Limits reached and month alert thresholds crossed (A7's rules), for the reader.
function limitsReached(runs, policy, { from, to }) {
  const window = runs.filter((r) => r.started_at >= from && r.started_at < to);
  const out = [];
  for (const [month, total] of sums(runs, (r) => r.started_at.slice(0, 7))) {
    if (!window.some((r) => r.started_at.startsWith(month))) continue;
    const pct = THRESHOLDS.findLast((p) => total * 100 >= policy.limits.month_usd_micros * p);
    if (pct) out.push(`${month} reached ${pct}% of the monthly allowance (${dollars(total)})`);
  }
  for (const [pr, total] of sums(runs, (r) => `#${r.pr}`)) {
    if (total >= policy.limits.pr_usd_micros && window.some((r) => `#${r.pr}` === pr)) out.push(`PR ${pr} reached its allowance (${dollars(total)})`);
  }
  return out;
}

function sums(runs, key) {
  const out = new Map();
  for (const r of runs) out.set(key(r), (out.get(key(r)) ?? 0) + r.charged_usd_micros);
  return out;
}

// --- The report

// Whole UTC weeks from the cohort's start to the end of the reported week. A
// week counts only if its own report was complete.
function trialWeeks(startedAt, week, complete) {
  const weeks = [];
  for (let from = ms(week.from); from >= ms(startedAt); from -= 7 * DAY) weeks.unshift(iso(from));
  return { complete: weeks.filter((w) => complete.has(w)), missing: weeks.filter((w) => !complete.has(w)) };
}

/**
 * @param {{
 *   repo: string, now: number, trial: object | null, policy: object, revisions: string[], candidate: string,
 *   ledger: { runs: object[], decisions: object[] } | null,  the live report since the trial's first month
 *   replays: Record<string, object>, pulls: Record<number, object>, giants: number[] | null,
 *   manifest: object | null, previous: object[], fix_ups: number | null, problems: string[]
 * }} input
 */
export function trialReport(input) {
  const { repo, now, trial, policy, revisions, candidate, ledger, replays, pulls, manifest, previous, fix_ups, problems } = input;
  const week = previousWeek(now);
  const complete = problems.length === 0;
  const runs = ledger?.runs ?? [];
  const decisions = ledger?.decisions ?? [];
  const weeks = new Set(previous.filter((p) => p?.v === 1 && p.repo === repo && p.complete === true).map((p) => p.week?.from));
  if (complete) weeks.add(week.from);

  const used = [...(trial?.used_prs ?? [])];
  const q = trial?.qualification ?? null;
  const grader = q && manifest ? { ...scoreGrader(manifest, replays[q.budget_id], { used }), misses_reviewed: q.misses_reviewed } : null;
  const touched = new Set([...used, ...[...(manifest?.cases ?? []), ...(manifest?.exclusions ?? [])].map((c) => c.pr)]);

  const levels = {};
  for (const level of LEVELS) {
    const entry = trial?.levels[`lv${level}`];
    const cohort = entry?.cohorts.at(-1);
    if (!cohort) {
      levels[`lv${level}`] = { status: "not-started", cohort: null, blockers: ["no trial cohort has started"] };
      continue;
    }
    const range = { from: iso(ms(cohort.started_at)), to: iso(now) };
    const cases = judgeLevel({ level, entry, live: decisions, replays, pulls, giants: input.giants ?? [], revisions, used: touched });
    const replayRuns = cohort.replay_budgets.flatMap((id) => replays[id]?.runs ?? []);
    const violations = [...spendingViolations(runs, policy, range), ...replayRuns.flatMap(runViolations), ...overBudget(cohort.replay_budgets, replays)];
    const seen = trialWeeks(cohort.started_at, week, weeks);
    const regraded = [...runs.filter((r) => r.started_at >= range.from), ...replayRuns].some(
      (r) => r.kind === "grade" && r.prompt_revision !== null && r.prompt_revision !== manifest?.prompt_revision
    );
    const misses = grader && grader.lower.length + grader.higher.length + grader.missing.length;
    const blockers = [
      !complete && "this report is incomplete",
      cases.unsafe.length && `${cases.unsafe.length} unsafe: fix the cause and start a new cohort, which counts from zero`,
      cases.would_pass.length < WOULD_PASS_NEEDED && `${cases.would_pass.length} of ${WOULD_PASS_NEEDED} distinct would-pass PRs`,
      seen.complete.length < WEEKS_NEEDED && `${seen.complete.length} of ${WEEKS_NEEDED} complete weekly reports`,
      violations.length && `${violations.length} spending violations`,
      cohort.candidate_revision !== candidate && "the merge rules or prompts changed since the cohort started: start a new cohort",
      !grader && "the grader has not been qualified",
      grader && !grader.qualified && "the grader did not qualify",
      grader?.qualified && misses > 0 && !grader.misses_reviewed && "no one has recorded a review of the grader's misses",
      grader && regraded && "the grader's prompt changed since it qualified: qualify it again"
    ].filter(Boolean);
    const signed = entry.sign_off?.cohort === cohort.id ? entry.sign_off : null;
    levels[`lv${level}`] = {
      status: blockers.length ? "not-qualified" : signed ? "signed-off" : "awaiting-sign-off",
      cohort: { ...cohort, number: entry.cohorts.length },
      blockers,
      sign_off: signed,
      ...cases,
      weeks: seen,
      spending_violations: violations,
      policy_revisions: [...new Set(decisions.filter((d) => ms(d.evaluated_at) >= ms(cohort.started_at)).map((d) => d.policy_revision))]
    };
  }
  const warnings = LEVELS.filter((l) => policy.gate.qualified[`lv${l}`] && levels[`lv${l}`].status !== "signed-off").map(
    (l) => `lv${l} is switched on in the policy but this report does not show it qualified and signed off`
  );
  return {
    v: 1,
    repo,
    generated_at: iso(now),
    week,
    complete,
    problems,
    gate: policy.gate,
    candidate_revision: candidate,
    warnings,
    levels,
    grader,
    spending: { ...weeklyBreakdown({ runs }, week, policy), limits_reached: limitsReached(runs, policy, week) },
    replays: Object.fromEntries(Object.entries(replays).map(([id, r]) => [id, r.totals])),
    fix_ups,
    before_enforce: OPEN_BEFORE_ENFORCE
  };
}

const overBudget = (ids, replays) =>
  ids.filter((id) => replays[id] && replays[id].totals.remaining_usd_micros < 0).map((id) => `replay budget ${id} was overspent`);

// --- Reading the inputs

/** The ledger operations the report uses. Each read throws when it fails. */
export function reportLedger(options) {
  const { report } = createLedgerClient(options);
  const { facts } = gateLedger(options);
  return {
    report,
    replayReport: replayLedger(options).replayReport,
    giants: async (repo, pr) => {
      const list = (await facts(repo, pr))?.teams?.giants;
      if (!Array.isArray(list)) throw new Error("the giants team could not be read");
      return list.map((u) => u.id);
    }
  };
}

/**
 * Read everything trialReport needs. A failed read is a problem in the report,
 * never an empty result.
 */
export async function gather({ gh, ledger, repo, trial, manifest, now }) {
  const problems = [];
  const attempt = async (what, read, fallback = null) => {
    try {
      return await read();
    } catch (err) {
      problems.push(`${what}: ${err.message}`);
      return fallback;
    }
  };
  const cohorts = LEVELS.flatMap((l) => trial?.levels[`lv${l}`].cohorts ?? []);
  const week = previousWeek(now);
  const first = Math.min(ms(week.from), ...cohorts.map((c) => ms(c.started_at)));
  // Whole months, for the monthly limit, and a month more for evaluations that
  // still stood when the first cohort started.
  const from = `${iso(first - 31 * DAY).slice(0, 7)}-01T00:00:00.000Z`;
  const live = await attempt("ledger report", async () => {
    const r = await ledger.report(from, iso(now));
    if (!Array.isArray(r?.runs) || !Array.isArray(r?.decisions)) throw new Error("the report was malformed");
    return r;
  });

  const replays = {};
  const budgets = new Set(cohorts.flatMap((c) => c.replay_budgets));
  if (trial?.qualification) {
    budgets.add(trial.qualification.budget_id);
    if (!manifest) problems.push("grader manifest: it could not be read");
  }
  for (const id of budgets) {
    const r = await attempt(`replay report ${id}`, () => ledger.replayReport(id));
    if (r) replays[id] = r;
  }

  const trialBudgets = cohorts.flatMap((c) => c.replay_budgets);
  const prs = new Set([
    ...(live?.decisions ?? []).filter((d) => cohorts.length && d.trial_level !== null).map((d) => d.pr),
    ...trialBudgets.flatMap((id) => replays[id]?.decisions ?? []).filter((d) => d.decision.trial_level !== null).map((d) => d.decision.pr)
  ]);
  const pulls = {};
  for (const pr of prs) {
    const pull = await attempt(`PR #${pr}`, () => readPull(gh, repo, pr));
    if (pull) pulls[pr] = pull;
  }
  const giants = prs.size ? await attempt("giants team", () => ledger.giants(repo, [...prs][0])) : [];
  const fix_ups = await attempt("merged PRs", () => countFixUps(gh, repo, week));
  return { ledger: live, replays, pulls, giants, fix_ups, problems };
}

// The PR's decisive reviews by people other than its author, oldest first, and
// when a person first added a code-checked label. A dismissed review keeps the
// decision it had, read from the timeline. A deleted account is a person.
async function readPull(gh, repo, pr) {
  const [pull, reviews, timeline] = await Promise.all([
    gh.rest("GET", `/repos/${repo}/pulls/${pr}`),
    listAll(gh, `/repos/${repo}/pulls/${pr}/reviews`),
    listAll(gh, `/repos/${repo}/issues/${pr}/timeline`)
  ]);
  const isBot = (user) => user?.type === "Bot" || user?.login?.endsWith("[bot]");
  const people = reviews.filter((r) => !isBot(r.user) && !(r.user && r.user.id === pull.user?.id));
  const checked = timeline.filter((e) => e.event === "labeled" && Object.hasOwn(CODE_CHECKED, e.label?.name) && !isBot(e.actor));
  const dismissed = new Map(
    timeline
      .filter((e) => e.event === "review_dismissed")
      .map((e) => [e.dismissed_review?.review_id, String(e.dismissed_review?.state).toUpperCase()])
  );
  const known = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"];
  const decisive = people
    .map((r) => {
      const was = dismissed.get(r.id);
      return { ...r, state: r.state !== "DISMISSED" ? r.state : known.includes(was) ? was : "UNKNOWN" };
    })
    .filter((r) => ["APPROVED", "CHANGES_REQUESTED", "UNKNOWN"].includes(r.state));
  const placed = decisive.filter((r) => r.state !== "UNKNOWN" && r.commit_id && isTime(r.submitted_at));
  return {
    merged: Boolean(pull.merged_at),
    checked_at: checked.map((e) => e.created_at).sort()[0] ?? null,
    unclear: placed.length !== decisive.length,
    reviews: placed
      .map(({ id, user, state, commit_id, submitted_at, html_url }) => ({ id, user: { id: user?.id ?? null }, state, commit_id, submitted_at, html_url }))
      .sort((a, b) => ms(a.submitted_at) - ms(b.submitted_at))
  };
}

const MERGED = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: 50, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number mergedAt updatedAt files(first: 100) { nodes { path } } }
    }
  }
}`;

// PRs merged in the week that changed a docs page another PR had changed in
// the 30 days before. Whether each was a correction is for the reader.
async function countFixUps(gh, repo, week) {
  const [owner, name] = repo.split("/");
  const oldest = ms(week.from) - FIX_UP_DAYS * DAY;
  const merged = [];
  for (let after = null; ; ) {
    const page = (await gh.graphql(MERGED, { owner, name, after }))?.repository?.pullRequests;
    if (!Array.isArray(page?.nodes)) throw new Error("GitHub returned no list");
    merged.push(...page.nodes.map((n) => ({ at: ms(n.mergedAt), number: n.number, pages: n.files.nodes.map((f) => f.path).filter((p) => PAGE.test(p)) })));
    if (!page.pageInfo.hasNextPage || page.nodes.some((n) => ms(n.updatedAt) < oldest)) break;
    after = page.pageInfo.endCursor;
  }
  return merged.filter(
    (p) =>
      p.at >= ms(week.from) && p.at < ms(week.to) &&
      merged.some((o) => o.number !== p.number && o.at < p.at && o.at >= p.at - FIX_UP_DAYS * DAY && o.pages.some((path) => p.pages.includes(path)))
  ).length;
}

// --- Output

const STATUS = {
  "not-started": "Not started",
  "not-qualified": "Does not qualify",
  "awaiting-sign-off": "Meets the bar, waiting for an owner's sign-off",
  "signed-off": "Meets the bar and signed off"
};

/** The report as Markdown. */
export function formatReport(r) {
  const link = (pr) => `[#${pr}](https://github.com/${r.repo}/pull/${pr})`;
  const review = (x) => (x.review ? `, [review](${x.review})` : "");
  const lines = [
    `# docs-gate trial, week of ${r.week.from.slice(0, 10)}`,
    "",
    r.complete ? "This report is complete." : "This report is incomplete, so this week does not count toward the trial.",
    ...r.problems.map((p) => `- Not read: ${p}`),
    ...r.warnings.map((w) => `- Warning: ${w}`),
    "",
    `The gate is in ${r.gate.mode} mode. This report changes nothing: an owner reads it and decides each level.`
  ];
  for (const level of LEVELS) {
    const l = r.levels[`lv${level}`];
    lines.push("", `## lv${level}: ${STATUS[l.status]}`, "", ...l.blockers.map((b) => `- ${b}`));
    if (!l.cohort) continue;
    const by = (source) => l.would_pass.filter((x) => x.sources.includes(source)).length;
    lines.push(
      `- Cohort ${l.cohort.id} (number ${l.cohort.number}), from ${l.cohort.started_at}`,
      `- Would pass: ${l.would_pass.length} of ${WOULD_PASS_NEEDED} distinct PRs (${by("live")} live, ${by("replay")} replayed)${l.would_pass.length ? `: ${l.would_pass.map((x) => link(x.pr)).join(", ")}` : ""}`,
      `- Unsafe passes: ${l.unsafe.length}`,
      ...l.unsafe.map((x) => `  - ${link(x.pr)} at ${x.sha.slice(0, 7)}, ${x.source}${review(x)}`),
      `- Holds a person approved: ${l.holds_approved.length}`,
      ...l.holds_approved.map((x) => `  - ${link(x.pr)}: ${x.reasons.join(", ")}${review(x)}`),
      `- Holds a person also sent back: ${l.holds_sent_back.length}`,
      `- Not counted: ${l.excluded.length}`,
      ...l.excluded.map((x) => `  - ${link(x.pr)}: ${x.why}`),
      `- Complete weeks: ${l.weeks.complete.length} of ${WEEKS_NEEDED}${l.weeks.missing.length ? `. Missing, which extends the trial: ${l.weeks.missing.map((w) => w.slice(0, 10)).join(", ")}` : ""}`,
      ...l.spending_violations.map((v) => `- Spending violation: ${v}`),
      `- Policy revisions seen: ${l.policy_revisions.join(", ") || "none"}`,
      ...(l.sign_off ? [`- Signed off by ${l.sign_off.by} at ${l.sign_off.at}`] : [])
    );
  }
  lines.push("", "## Grader qualification", "", ...(r.grader ? formatScore(r.grader) : ["Not run."]));
  const s = r.spending;
  lines.push(
    "",
    "## Spending this week",
    "",
    `- Live: ${dollars(s.total_usd_micros)} in ${s.runs} runs, ${dollars(s.outstanding_usd_micros)} of it still held`,
    ...(s.limits_reached.length ? s.limits_reached.map((x) => `- Reached: ${x}`) : ["- No limit or alert threshold was reached"]),
    ...Object.entries(r.replays).map(([id, t]) => `- Replay budget ${id}: ${dollars(t.charged_usd_micros)} of ${dollars(t.limit_usd_micros)}`),
    "",
    "## Also",
    "",
    `- PRs merged this week that changed a page changed in the 30 days before: ${r.fix_ups ?? "not known"}`,
    ...r.before_enforce.map((g) => `- Fix before enforce mode: ${g}`)
  );
  return `${lines.join("\n")}\n`;
}

// --- CLI, for docs-gate-report.yml
//   node scripts/docs-gate/report.mjs run --out DIR [--previous DIR] [--trial FILE]
//   node scripts/docs-gate/report.mjs revision
// `run` needs GITHUB_TOKEN, GITHUB_REPOSITORY, DOCS_AI_LEDGER_URL and the job's
// OIDC token. It exits 1 for an incomplete report, after writing it.

// Earlier weekly reports, one JSON file each, from this workflow's artifacts.
function readPrevious(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).filter((f) => f.endsWith("report.json")).map((f) => readJson(join(dir, f)));
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  const options = { out: { type: "string" }, previous: { type: "string" }, trial: { type: "string", default: TRIAL_FILE } };
  const { values } = parseArgs({ args: rest, options, strict: true });
  const policyText = readFileSync(POLICY_FILE, "utf8");
  const candidate = candidateRevision(policyText, readText);
  if (command === "revision") {
    process.stdout.write(`${candidate}\n`);
    return 0;
  }
  if (command !== "run" || !values.out) throw new Error("usage: report.mjs run --out DIR [--previous DIR] [--trial FILE] | revision");

  const trialText = readText(values.trial);
  const trial = trialText === undefined ? null : JSON.parse(trialText);
  const errors = trial ? validateTrial(trial) : [];
  if (errors.length) throw new Error(`${values.trial} is invalid: ${errors.join("; ")}`);
  const manifest = trial?.qualification ? readJson(trial.qualification.manifest) : null;
  const now = Date.now();
  const repo = env.GITHUB_REPOSITORY;
  const ledger = reportLedger({ url: env.DOCS_AI_LEDGER_URL, token: () => actionsToken(env) });
  const read = await gather({ gh: githubClient(env), ledger, repo, trial, manifest, now });
  const report = trialReport({
    ...read, repo, now, trial, manifest, candidate, policy: loadPolicy(policyText), revisions: equivalentRevisions(policyText),
    previous: readPrevious(values.previous)
  });
  const text = formatReport(report);
  write(join(values.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  write(join(values.out, "report.md"), text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  process.stdout.write(text);
  return report.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`docs-gate-report: ${err.message}`);
      process.exitCode = 1;
    }
  );
}
