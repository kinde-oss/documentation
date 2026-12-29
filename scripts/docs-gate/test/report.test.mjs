// The weekly trial report (spec 15, row E1): counting cases, cohorts, missing
// weeks, spending and the workflow. Fixtures and a fixed clock, then one pass
// against the real ledger Worker. No model and no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import yaml from "js-yaml";
import { ACTIONS_WORKFLOWS } from "../../docs-ai-gate/worker/routes.mjs";
import { createReplayBudget } from "../../docs-ai-gate/worker/reserve.mjs";
import { policy, sha } from "../../docs-ai-gate/worker/test/harness.mjs";
import { ID, POLICY_TEXT, REPO, service } from "../../docs-ai-gate/worker/test/service.mjs";
import {
  candidateRevision, equivalentRevisions, formatReport, gather, OPEN_BEFORE_ENFORCE, reportLedger, RULE_FILES, spendingViolations,
  trialReport, validateTrial
} from "../report.mjs";

const iso = (t) => new Date(t).toISOString();
const DAY = 24 * 60 * 60 * 1000;
// Cohorts start on Monday 4 January 2027. The report runs on Monday 18 January.
const START = "2027-01-04T00:00:00.000Z";
const NOW = Date.parse("2027-01-18T01:30:00.000Z");
const at = (day, hour = 0) => iso(Date.parse(START) + day * DAY + hour * 60 * 60 * 1000);
const GIANT = 4004;
const CANDIDATE = "sha256:candidate";
const PROMPT = `sha256:${"ab".repeat(32)}`;
const MODEL = "claude-opus-5-5";

let ids = 0;
const evaluation = (pr, o = {}) => ({
  v: 1, repo: REPO, pr, sha: sha(pr), evaluation_id: `e${++ids}`, evaluated_at: at(1), policy_revision: policy.revision, mode: "report",
  level: 1, trial_level: 1, verdict: "pass", reasons: [], route: "normal", review_ids: [], evidence_ids: [], ...o
});
const hold = (pr, o = {}) => evaluation(pr, { verdict: "hold", reasons: ["review"], ...o });
const review = (pr, state = "APPROVED", o = {}) => ({
  id: ++ids, user: { id: GIANT }, state, commit_id: sha(pr), submitted_at: at(1, 5), html_url: `https://github.com/${REPO}/pull/${pr}#r`, ...o
});
const pull = (...reviews) => ({ merged: true, unclear: false, checked_at: null, reviews });
const cohort = (o = {}) => ({ id: "a", started_at: START, candidate_revision: CANDIDATE, replay_budgets: [], ...o });
const totals = (o = {}) => ({ runs: 0, limit_usd_micros: 1e7, charged_usd_micros: 0, outstanding_usd_micros: 0, remaining_usd_micros: 1e7, ...o });
const weekOf = (from, o = {}) => ({ v: 1, repo: REPO, complete: true, week: { from, to: iso(Date.parse(from) + 7 * DAY) }, ...o });

// 46 cases on PRs no trial case uses, all graded exactly.
const MIX = [11, 6, 8, 9, 5, 7].flatMap((n, i) => Array(n).fill(i + 1));
const manifest = {
  v: 1, manifest_id: "m", frozen_at: at(-20), model: MODEL, prompt_revision: PROMPT, exclusions: [],
  cases: MIX.map((human_level, i) => ({ case_id: `c${i}`, repo: REPO, pr: 5000 + i, sha: sha(5000 + i), base_sha: sha(1), human_level }))
};
const qualified = (level = (c) => c.human_level) => ({
  v: 1, budget_id: "qual", totals: totals(),
  runs: manifest.cases.map((c) => ({
    case_id: c.case_id, kind: "grade", requested_model: MODEL, prompt_revision: PROMPT, started_at: at(-19),
    settlement: { outcome: "succeeded", calls: [{ model_id: MODEL }] }
  })),
  decisions: manifest.cases.map((c) => ({ case_id: c.case_id, decision: { repo: REPO, pr: c.pr, sha: c.sha, level: level(c), trial_level: null } }))
});
const replayOf = (id, decisions) => ({ v: 1, budget_id: id, totals: totals(), runs: [], decisions: decisions.map((d, i) => ({ case_id: `${i}`, decision: d })) });

function trialFile({ lv1 = [cohort()], lv2 = [cohort()], sign1 = null, sign2 = null, ...o } = {}) {
  return {
    v: 1, used_prs: [], qualification: { manifest: "m.json", budget_id: "qual", misses_reviewed: null },
    levels: { lv1: { cohorts: lv1, sign_off: sign1 }, lv2: { cohorts: lv2, sign_off: sign2 } }, ...o
  };
}

// `cases`: [decisions, pull] pairs, one per PR.
function run(cases, o = {}) {
  const decisions = cases.flatMap(([d]) => d);
  const pulls = Object.fromEntries(cases.map(([d, p]) => [d[0].pr, p]));
  return trialReport({
    repo: REPO, now: NOW, trial: trialFile(), policy, revisions: equivalentRevisions(POLICY_TEXT), candidate: CANDIDATE,
    giants: [GIANT], manifest, previous: [weekOf(START)], fix_ups: 0, problems: [],
    ...o,
    ledger: { runs: o.runs ?? [], decisions },
    pulls: { ...pulls, ...o.pulls },
    replays: { qual: qualified(), ...o.replays }
  });
}
const passes = (n, from = 1, o = {}) => Array.from({ length: n }, (_, i) => [[evaluation(from + i, o)], pull(review(from + i))]);
const lv1 = (...a) => run(...a).levels.lv1;

test("ten distinct would-passes meet the bar at that level only; nine plus holds do not", () => {
  const r = run(passes(10));
  assert.equal(r.levels.lv1.status, "awaiting-sign-off", JSON.stringify(r.levels.lv1.blockers));
  assert.deepEqual(r.levels.lv1.blockers, []);
  assert.equal(r.levels.lv2.status, "not-qualified");
  assert.match(r.levels.lv2.blockers.join(), /0 of 10 distinct/);

  const held = Array.from({ length: 20 }, (_, i) => [[hold(100 + i)], pull(review(100 + i))]);
  const nine = lv1([...passes(9), ...held]);
  assert.equal(nine.status, "not-qualified");
  assert.deepEqual([nine.would_pass.length, nine.holds_approved.length, nine.excluded.length], [9, 20, 0]);

  // Each level needs its own ten, and lv2 can qualify without lv1.
  const two = run([...passes(9), ...passes(10, 50, { level: 2, trial_level: 2 })]);
  assert.deepEqual([two.levels.lv1.status, two.levels.lv2.status], ["not-qualified", "awaiting-sign-off"]);
});

test("a PR counts once across heads, live and replay", () => {
  const live = [evaluation(1), evaluation(1, { sha: sha(901), evaluated_at: at(2) })];
  const both = [live, pull(review(1), review(1, "APPROVED", { commit_id: sha(901), submitted_at: at(2, 5) }))];
  const o = {
    trial: trialFile({ lv1: [cohort({ replay_budgets: ["t1"] })] }),
    replays: { t1: replayOf("t1", [evaluation(1, { evaluated_at: at(1, 1) }), evaluation(60, { evaluated_at: "2026-09-01T00:00:00.000Z" })]) },
    pulls: { 60: pull(review(60, "APPROVED", { submitted_at: "2026-09-02T00:00:00Z" })) }
  };
  const l = lv1([both], o);
  assert.deepEqual(l.would_pass.map((x) => [x.pr, x.sources]), [[1, ["live", "replay"]], [60, ["replay"]]]);
  // Replayed again under another budget: a hold is not replaced by a pass.
  const old = { evaluated_at: "2026-09-01T00:00:00.000Z" };
  const twice = lv1([both], {
    ...o,
    trial: trialFile({ lv1: [cohort({ replay_budgets: ["t0", "t1"] })] }),
    replays: { ...o.replays, t0: replayOf("t0", [hold(60, old)]) }
  });
  assert.deepEqual([twice.would_pass.map((x) => x.pr), twice.holds_approved.map((x) => x.pr)], [[1], [60]]);
  // Unsafe in either source is unsafe.
  const bad = lv1([both], { ...o, pulls: { 60: pull(review(60, "CHANGES_REQUESTED", { submitted_at: "2026-09-02T00:00:00Z" })) } });
  assert.deepEqual([bad.would_pass.map((x) => x.pr), bad.unsafe.map((x) => x.pr)], [[1], [60]]);
});

test("one would-pass sent back is unsafe, even after a corrected head merges", () => {
  const corrected = [
    [evaluation(1), evaluation(1, { sha: sha(901), evaluated_at: at(3) })],
    pull(review(1, "CHANGES_REQUESTED"), review(1, "APPROVED", { commit_id: sha(901), submitted_at: at(3, 5) }))
  ];
  const l = lv1([corrected, ...passes(12, 20)]);
  assert.equal(l.status, "not-qualified");
  assert.deepEqual([l.unsafe.map((x) => x.pr), l.would_pass.length], [[1], 12]);
  assert.match(l.blockers.join(), /1 unsafe/);
  const unsafe = (d, ...reviews) => lv1([[d, pull(...reviews)]]).unsafe.length;
  // Also when: approved first, a later evaluation held it, or the sender is not a giant.
  assert.equal(unsafe([evaluation(1)], review(1), review(1, "CHANGES_REQUESTED", { submitted_at: at(2) })), 1);
  assert.equal(unsafe([evaluation(1), hold(1, { evaluated_at: at(1, 2) })], review(1, "CHANGES_REQUESTED")), 1);
  assert.equal(unsafe([evaluation(1)], review(1, "CHANGES_REQUESTED", { user: { id: 9 } })), 1);
  // Not when the request came first, or was on a head the gate held.
  assert.equal(unsafe([evaluation(1, { evaluated_at: at(1, 6) })], review(1, "CHANGES_REQUESTED")), 0);
  assert.equal(unsafe([hold(1)], review(1, "CHANGES_REQUESTED")), 0);
  // No exclusion hides one: tuning PRs, other rules, an unclear review or a label.
  assert.equal(lv1([[[evaluation(1)], pull(review(1, "CHANGES_REQUESTED"))]], { trial: trialFile({ used_prs: [1] }) }).unsafe.length, 1);
  assert.equal(unsafe([evaluation(1, { policy_revision: "sha256:old" })], review(1, "CHANGES_REQUESTED")), 1);
  assert.equal(lv1([[[evaluation(1)], { ...pull(review(1, "CHANGES_REQUESTED")), unclear: true }]]).unsafe.length, 1);
  assert.equal(lv1([[[evaluation(1)], { ...pull(review(1, "CHANGES_REQUESTED")), checked_at: at(0) }]]).unsafe.length, 1);
});

test("only the last evaluation before the first decisive review earns credit", () => {
  const why = (d, p, o) => {
    const l = lv1([[d, p]], o);
    assert.equal(l.would_pass.length, 0);
    return l.excluded[0]?.why ?? (l.holds_approved.length ? "hold" : null);
  };
  assert.match(why([evaluation(1, { evaluated_at: at(1, 6) })], pull(review(1))), /only after the human review/);
  assert.equal(why([hold(1), evaluation(1, { evaluated_at: at(1, 6) })], pull(review(1))), "hold", "passed only after the approval");
  assert.equal(why([evaluation(1), hold(1, { evaluated_at: at(1, 4) })], pull(review(1))), "hold", "the last one held");
  assert.match(why([evaluation(1)], pull()), /no decisive human review/);
  assert.match(why([evaluation(1)], pull(review(1, "APPROVED", { user: { id: 9 } }))), /no decisive human review/);
  assert.match(why([evaluation(1)], pull(review(1, "APPROVED", { commit_id: sha(901) }))), /no decisive human review/);
  assert.match(why([evaluation(1)], { ...pull(review(1)), checked_at: at(1, 4) }), /code-checked label/);
  assert.equal(lv1([[[evaluation(1)], { ...pull(review(1)), checked_at: at(1, 6) }]]).would_pass.length, 1, "labelled only afterwards");
  assert.match(why([evaluation(1, { review_ids: ["5"] })], pull(review(1))), /needed a human approval/);
  assert.match(why([evaluation(1, { policy_revision: "sha256:old" })], pull(review(1))), /other merge rules/);
  assert.match(why([evaluation(1), evaluation(1, { trial_level: null, level: 3, verdict: "hold", reasons: ["giant"], evaluated_at: at(1, 3) })], pull(review(1))), /no longer lv1/);
  assert.match(why([evaluation(1)], { ...pull(review(1)), unclear: true }), /not known/);
  assert.match(why([evaluation(1)], undefined), /could not be read/);
  assert.match(why([evaluation(1)], pull(review(1)), { trial: trialFile({ used_prs: [1] }) }), /used in examples/);
  assert.match(why([evaluation(5000)], pull(review(5000))), /grader qualification/);
  const logged = { ...manifest, exclusions: [{ pr: 812, human_level: 1, reason: "tuning", replaced_by: 5000 }] };
  assert.match(why([evaluation(812)], pull(review(812)), { manifest: logged }), /grader qualification/);
  assert.match(why([evaluation(1)], pull(review(1)), { giants: null }), /no decisive human review/);
});

test("a reset cohort counts from zero and does not reuse PRs from the earlier one", () => {
  const second = cohort({ id: "b", started_at: at(7) });
  const o = { trial: trialFile({ lv1: [cohort(), second] }) };
  const unsafe = [[evaluation(1)], pull(review(1, "CHANGES_REQUESTED"))];
  const old = passes(10, 10);
  assert.equal(lv1([unsafe, ...old]).unsafe.length, 1);

  const fresh = lv1([unsafe, ...old], o);
  assert.deepEqual([fresh.unsafe.length, fresh.would_pass.length, fresh.cohort.id, fresh.cohort.number], [0, 0, "b", 2]);
  // PR 10 comes back on a new head after the reset: not an untouched case.
  const again = [
    [evaluation(10), evaluation(10, { sha: sha(910), evaluated_at: at(8) })],
    pull(review(10), review(10, "APPROVED", { commit_id: sha(910), submitted_at: at(8, 5) }))
  ];
  const next = passes(10, 40).map(([, p], i) => [[evaluation(40 + i, { evaluated_at: at(8) })], { ...p, reviews: [review(40 + i, "APPROVED", { submitted_at: at(8, 5) })] }]);
  const l = lv1([again, ...next], o);
  assert.equal(l.would_pass.length, 10);
  assert.deepEqual(l.excluded, [{ pr: 10, why: "already seen in an earlier cohort" }]);
  // Weeks start again too, and an old sign-off does not carry over.
  assert.match(l.blockers.join(), /1 of 2 complete weekly reports/);
  const sign1 = { cohort: "a", by: "owner", at: at(6) };
  assert.equal(lv1([again, ...next], { trial: trialFile({ lv1: [cohort(), second], sign1 }) }).sign_off, null);
});

test("a would-pass that still stood when the cohort started can be unsafe but earns nothing", () => {
  const stood = evaluation(1, { evaluated_at: at(-2) });
  assert.equal(lv1([[[stood], pull(review(1, "CHANGES_REQUESTED"))]]).unsafe.length, 1);
  // The hold the request caused does not hide it.
  assert.equal(lv1([[[stood, hold(1, { reasons: ["changes"], evaluated_at: at(1, 6) })], pull(review(1, "CHANGES_REQUESTED"))]]).unsafe.length, 1);
  const approved = lv1([[[stood], pull(review(1))]]);
  assert.deepEqual([approved.would_pass.length, approved.unsafe.length, approved.excluded.length], [0, 0, 0]);
  // Replaced by a hold before the request, or sent back before the cohort: not this cohort's.
  assert.equal(lv1([[[stood, hold(1)], pull(review(1, "CHANGES_REQUESTED"))]]).unsafe.length, 0);
  assert.equal(lv1([[[stood], pull(review(1, "CHANGES_REQUESTED", { submitted_at: at(-1) }))]]).unsafe.length, 0);
});

test("a changed rule or prompt needs a new cohort; a mode or flag change does not", { skip: !existsSync(new URL("../../../.github/workflows/docs-review.yml", import.meta.url)) && "not installed yet" }, () => {
  assert.match(lv1(passes(10), { candidate: "sha256:changed" }).blockers.join(), /merge rules or prompts changed/);
  const read = (path) => (path === "STYLE.md" ? undefined : `text of ${path}`);
  const base = candidateRevision(POLICY_TEXT, read);
  const swap = (from, to) => {
    assert.ok(POLICY_TEXT.includes(from));
    return POLICY_TEXT.replace(from, to);
  };
  const live = swap("mode: report", "mode: enforce").replace("lv1: false", "lv1: true");
  assert.equal(candidateRevision(live, read), base);
  assert.notEqual(candidateRevision(swap("month_usd: 350", "month_usd: 400"), read), base);
  for (const file of RULE_FILES) assert.notEqual(candidateRevision(POLICY_TEXT, (p) => (p === file ? "edited" : read(p))), base, file);
  assert.equal(equivalentRevisions(POLICY_TEXT).length, 8);
  assert.ok(equivalentRevisions(live).includes(policy.revision));
  // Every rule file exists except the style guide, which row C1 adds.
  for (const file of RULE_FILES.filter((f) => f !== "STYLE.md")) readFileSync(new URL(`../../../${file}`, import.meta.url));
  // Every prompt the grader and reviewer workflows load is frozen too.
  for (const name of ["docs-grade.yml", "docs-review.yml"]) {
    const text = readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");
    const prompts = [...text.matchAll(/prompt-files: (.+)/g)].flatMap((m) => m[1].trim().split(/\s+/));
    assert.ok(prompts.length > 0);
    for (const file of prompts) assert.ok(RULE_FILES.includes(file), file);
  }
});

test("a missing or incomplete week extends the trial", () => {
  const weeks = (previous, o) => lv1(passes(10), { previous, ...o });
  assert.equal(weeks([weekOf(START)]).status, "awaiting-sign-off");
  const gone = weeks([]);
  assert.equal(gone.status, "not-qualified");
  assert.deepEqual(gone.weeks, { complete: [at(7)], missing: [START] });
  assert.equal(weeks([weekOf(START, { complete: false })]).status, "not-qualified");
  assert.equal(weeks([weekOf(START, { repo: "someone/else" }), null, {}]).status, "not-qualified");
  assert.equal(weeks([weekOf(at(-7))]).status, "not-qualified", "a week before the cohort");
  // One more week makes up for the missing one.
  assert.equal(weeks([weekOf(at(7))], { now: NOW + 7 * DAY }).status, "awaiting-sign-off");
  // An incomplete report neither counts nor qualifies anything.
  const bad = weeks([weekOf(START)], { problems: ["ledger report: down"] });
  assert.equal(bad.status, "not-qualified");
  assert.match(bad.blockers.join(), /incomplete/);
});

test("no level qualifies without a qualified grader on its current prompt", () => {
  const status = (o) => lv1(passes(10), o);
  assert.match(status({ trial: trialFile({ qualification: null }), manifest: null }).blockers.join(), /has not been qualified/);
  assert.match(status({ replays: { qual: qualified(() => 6) } }).blockers.join(), /did not qualify/);
  const miss = { qual: qualified((c) => (c.pr === 5000 ? 2 : c.human_level)) };
  assert.match(status({ replays: miss }).blockers.join(), /review of the grader's misses/);
  const reviewed = trialFile({ qualification: { manifest: "m.json", budget_id: "qual", misses_reviewed: { by: "owner", at: at(1) } } });
  assert.equal(status({ replays: miss, trial: reviewed }).status, "awaiting-sign-off");
  assert.match(status({ trial: trialFile({ used_prs: [5000] }) }).blockers.join(), /did not qualify/, "contaminated by tuning");
  assert.match(status({ runs: [liveRun({ kind: "grade", request: "auto", prompt_revision: "sha256:new" })] }).blockers.join(), /prompt changed/);
});

// --- Spending

let rid = 0;
const usage = (o = {}) => ({ model_id: MODEL, input: 1000, cache_write_5m: 0, cache_read: 0, output: 100, ...o });
function liveRun(o = {}) {
  const reservation_id = `rsv_${++rid}`;
  return {
    v: 1, repo: REPO, pr: 1, kind: "review", request: "auto", attempt: 1, author: "1", policy_revision: policy.revision, reservation_id,
    requested_model: MODEL, prompt_revision: PROMPT, max_usd_micros: 1_440_000, charged_usd_micros: 6000, started_at: at(8),
    settlement: { reservation_id, used_usd_micros: 6000, calls: [usage()], outcome: "succeeded" }, ...o
  };
}

test("any spending violation in the cohort blocks both levels", () => {
  const range = { from: START, to: iso(NOW) };
  const found = (runs) => spendingViolations(runs, policy, range).join("; ");
  assert.equal(found([liveRun()]), "");
  const big = (usd, o) => {
    const micros = usd * 1e6;
    const r = liveRun({ charged_usd_micros: micros, max_usd_micros: micros, ...o });
    r.settlement.used_usd_micros = micros;
    return r;
  };
  assert.match(found([big(12), big(9)]), /PR #1 spent \$21\.00 of \$20\.00/);
  assert.match(found([big(16), big(15, { pr: 2 })]), /day 2027-01-12 spent \$31\.00 of \$30\.00/);
  const month = Array.from({ length: 18 }, (_, i) => big(19.9, { pr: i + 1, started_at: at(i < 9 ? i : i + 2) }));
  assert.match(spendingViolations(month, policy, { from: START, to: at(30) }).join(), /month 2027-01 spent \$358\.20 of \$350\.00/);
  assert.match(found([liveRun({ max_usd_micros: 5000 })]), /above its cap/);
  assert.match(found([liveRun({ settlement: { used_usd_micros: 6000, calls: [usage({ model_id: "claude-sonnet-5" })], outcome: "failed" } })]), /other than claude-opus-5-5/);
  assert.match(found([liveRun({ charged_usd_micros: 1 })]), /does not match its settlement/);
  assert.match(found(Array.from({ length: 6 }, () => liveRun({ kind: "grade" }))), /6 automatic grades/);
  assert.equal(found([big(21, { started_at: at(-3) })]), "", "before the cohort");

  const r = run(passes(10), { runs: [big(12), big(9)] });
  assert.match(r.levels.lv1.blockers.join(), /1 spending violations/);
  assert.match(r.levels.lv2.blockers.join(), /1 spending violations/);
  assert.match(r.spending.limits_reached.join(), /PR #1 reached its allowance/);
  // Replays are reported apart and never count as live spend.
  const o = { trial: trialFile({ lv1: [cohort({ replay_budgets: ["t1"] })] }), replays: { t1: { ...replayOf("t1", []), totals: totals({ charged_usd_micros: 1.1e7, remaining_usd_micros: -1e6 }) } } };
  const over = run(passes(10), o);
  assert.match(over.levels.lv1.spending_violations.join(), /replay budget t1 was overspent/);
  assert.equal(over.spending.total_usd_micros, 0);
  // A replay run is held to the same model, cap and grader prompt.
  const ran = (run) => run_(run).levels.lv1.blockers.join();
  const run_ = (r) => run(passes(10), { ...o, replays: { t1: { ...replayOf("t1", []), runs: [r] } } });
  assert.equal(ran(liveRun({ kind: "grade" })), "");
  assert.match(ran(liveRun({ max_usd_micros: 5000 })), /1 spending violations/);
  assert.match(ran(liveRun({ requested_model: "claude-sonnet-5" })), /1 spending violations/);
  assert.match(ran(liveRun({ kind: "grade", prompt_revision: "sha256:old" })), /prompt changed/);
});

// --- Sign-off, output and the trial file

test("sign-off is recorded per level, and the report never changes the gate", () => {
  const sign1 = { cohort: "a", by: "owner", at: at(13) };
  const r = run([...passes(10), ...passes(10, 50, { level: 2, trial_level: 2 })], { trial: trialFile({ sign1 }) });
  assert.deepEqual([r.levels.lv1.status, r.levels.lv2.status], ["signed-off", "awaiting-sign-off"]);
  assert.deepEqual(r.gate, { mode: "report", qualified: { lv1: false, lv2: false } });
  // A sign-off never outweighs the evidence.
  assert.equal(lv1(passes(9), { trial: trialFile({ sign1 }) }).status, "not-qualified");
  const flagged = { ...policy, gate: { mode: "enforce", qualified: { lv1: true, lv2: false } } };
  assert.match(run(passes(9), { policy: flagged }).warnings.join(), /lv1 is switched on/);
});

test("the Markdown links each unsafe pass and overridden hold and lists what is open", () => {
  const text = formatReport(run([...passes(2), [[evaluation(7)], pull(review(7, "CHANGES_REQUESTED"))], [[hold(8)], pull(review(8))]], { previous: [], fix_ups: 3 }));
  assert.match(text, /## lv1: Does not qualify/);
  assert.match(text, /Would pass: 2 of 10 distinct PRs \(2 live, 0 replayed\)/);
  assert.match(text, /Unsafe passes: 1\n {2}- \[#7\]\(https:\/\/github\.com\/kinde-oss\/documentation\/pull\/7\) at 0000000, live, \[review\]\(/);
  assert.match(text, /Holds a person approved: 1\n {2}- \[#8\]\([^)]*\): review, \[review\]\(/);
  assert.match(text, /Missing, which extends the trial: 2027-01-04/);
  assert.match(text, /30 days before: 3/);
  assert.match(text, /Fix before enforce mode: The merge commit CI tested is read from the checkout step's log/);
  assert.match(text, /Fix before enforce mode: Every push to main makes/);
  assert.match(text, /Fix before enforce mode: The five-minute sweep/);
  assert.equal(OPEN_BEFORE_ENFORCE.length, 3);
  // Before the trial starts, both levels say so.
  const idle = run([], { trial: null, manifest: null });
  assert.deepEqual([idle.levels.lv1.status, idle.levels.lv2.status, idle.complete], ["not-started", "not-started", true]);
  assert.match(formatReport(idle), /## lv2: Not started/);
});

test("the trial file is validated", () => {
  assert.deepEqual(validateTrial(trialFile()), []);
  const bad = (o) => assert.notDeepEqual(validateTrial({ ...trialFile(), ...o }), [], JSON.stringify(o));
  bad({ v: 2 });
  bad({ used_prs: ["1"] });
  bad({ extra: 1 });
  bad({ qualification: {} });
  bad({ levels: { lv1: { cohorts: [], sign_off: null } } });
  const cohorts = (...lv1) => validateTrial(trialFile({ lv1 }));
  assert.notDeepEqual(cohorts(cohort(), cohort({ started_at: at(1) })), [], "duplicate id");
  assert.notDeepEqual(cohorts(cohort(), cohort({ id: "b", started_at: at(-1) })), [], "out of order");
  assert.notDeepEqual(cohorts(cohort({ replay_budgets: undefined })), []);
  assert.notDeepEqual(validateTrial(trialFile({ sign1: { by: "x", at: START } })), [], "a sign-off names its cohort");
});

// --- Reading the inputs

test("gather reads the real ledger and GitHub, recovers dismissed reviews and ignores bots and the author", async () => {
  const s = service();
  s.clock.t = Date.parse(at(1));
  s.pull(1, "sdk-sam");
  s.pull(2, "sdk-sam");
  for (const pr of [3, 4, 5]) s.pull(pr, "sdk-sam");
  for (const pr of [1, 2, 3, 4, 5]) {
    const res = await s.call("POST", "/v1/decisions", { body: evaluation(pr), as: s.oidc("docs-gate.yml") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  const giant = { id: Number(ID["giant-gina"]), login: "giant-gina", type: "User" };
  const raw = (id, pr, user, state, hour) => ({ id, user, state, commit_id: sha(pr), submitted_at: at(1, hour), html_url: `https://x/${id}` });
  const author = { id: Number(ID["sdk-sam"]), login: "sdk-sam", type: "User" };
  const reviews = {
    1: [raw(1, 1, { id: 77, login: "helper[bot]", type: "Bot" }, "CHANGES_REQUESTED", 1), raw(2, 1, author, "CHANGES_REQUESTED", 1), raw(3, 1, giant, "COMMENTED", 2), raw(4, 1, giant, "APPROVED", 3)],
    2: [raw(5, 2, giant, "DISMISSED", 2), raw(6, 2, giant, "APPROVED", 4)],
    // A deleted account's request, a dismissal nobody can explain, and a giant's label.
    3: [raw(7, 3, null, "CHANGES_REQUESTED", 2), raw(8, 3, giant, "APPROVED", 4)],
    4: [raw(9, 4, giant, "DISMISSED", 2), raw(10, 4, giant, "APPROVED", 4)],
    5: [raw(11, 5, giant, "APPROVED", 4)]
  };
  const timelines = {
    1: [{ event: "labeled", label: { name: "lv1" }, actor: giant, created_at: at(1, 1) }],
    2: [{ event: "review_dismissed", dismissed_review: { review_id: 5, state: "changes_requested" } }],
    5: [{ event: "labeled", label: { name: "product-code-checked" }, actor: giant, created_at: at(1, 1) }]
  };
  const merged = [
    { number: 1, mergedAt: at(8), updatedAt: at(8), files: { nodes: [{ path: "src/content/docs/a.mdx" }] } },
    { number: 2, mergedAt: at(2), updatedAt: at(2), files: { nodes: [{ path: "src/content/docs/a.mdx" }] } },
    { number: 3, mergedAt: at(9), updatedAt: at(9), files: { nodes: [{ path: "src/content/docs/b.mdx" }] } }
  ];
  const gh = {
    rest: async (method, path) => {
      assert.equal(method, "GET", "the report only reads");
      const [, pr, list] = /\/(?:pulls|issues)\/(\d+)(?:\/(\w+))?/.exec(path);
      if (list === "reviews") return reviews[pr];
      if (list === "timeline") return timelines[pr] ?? [];
      return { user: author, merged_at: at(8) };
    },
    graphql: async (query) => {
      assert.match(query, /^query/);
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: merged } } };
    }
  };
  await createReplayBudget(s.db, { budget_id: "t1", approved_by: ID["giant-gina"], limit_usd_micros: 5e6, expires_at: at(60), policy_revision: policy.revision }, { now: () => s.clock.t });
  s.clock.t = NOW;
  const trial = trialFile({ lv1: [cohort({ replay_budgets: ["t1"] })], qualification: null });
  const as = { token: async () => s.oidc("docs-gate-report.yml", "schedule"), fetch: s.ledgerFetch };
  const ledger = reportLedger({ url: "https://ledger.test", ...as });
  const read = await gather({ gh, ledger, repo: REPO, trial, manifest: null, now: NOW });
  assert.deepEqual(read.problems, []);
  assert.equal(read.replays.t1.totals.limit_usd_micros, 5e6);
  assert.equal(read.fix_ups, 1, "#1 changed a page #2 had just changed");
  assert.deepEqual(read.pulls[1].reviews.map((r) => r.id), [4]);
  assert.deepEqual(read.pulls[2].reviews.map((r) => r.state), ["CHANGES_REQUESTED", "APPROVED"]);

  const report = trialReport({ ...read, repo: REPO, now: NOW, trial, manifest: null, candidate: CANDIDATE, policy, revisions: equivalentRevisions(POLICY_TEXT), previous: [] });
  assert.deepEqual(report.levels.lv1.would_pass.map((x) => x.pr), [1]);
  assert.deepEqual(report.levels.lv1.unsafe.map((x) => x.pr), [2, 3], "dismissing the request does not hide the unsafe pass");

  assert.deepEqual(report.levels.lv1.excluded.map((x) => x.pr), [4, 5]);

  // Anything unreadable is named, and the report is incomplete rather than empty.
  const down = reportLedger({ url: "https://ledger.test", ...as, fetch: async () => Response.json({}, { status: 503 }) });
  const broken = await gather({ gh: { rest: async () => { throw new Error("502"); }, graphql: gh.graphql }, ledger: { ...ledger, giants: down.giants }, repo: REPO, trial, manifest: null, now: NOW });
  assert.match(broken.problems.join(), /PR #1: 502.*PR #5: 502.*giants team/);
  const dark = await gather({ gh, ledger: down, repo: REPO, trial, manifest: null, now: NOW });
  assert.match(dark.problems.join(), /ledger report.*replay report t1/);
  assert.equal(dark.ledger, null);
});

test("docs-gate-report.yml: weekly and manual, main only, read-only, pinned, no model and no secret", { skip: !existsSync(new URL("../../../.github/workflows/docs-gate-report.yml", import.meta.url)) && "not installed yet" }, () => {
  const text = readFileSync(new URL("../../../.github/workflows/docs-gate-report.yml", import.meta.url), "utf8");
  const wf = yaml.load(text);
  const job = wf.jobs.report;
  assert.deepEqual(Object.keys(wf.jobs), ["report"]);
  assert.deepEqual(wf.on.schedule, [{ cron: "30 1 * * 1" }]);
  assert.deepEqual(Object.keys(wf.on).sort(), [...ACTIONS_WORKFLOWS["docs-gate-report.yml"]].sort());
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(job.permissions, { contents: "read", "pull-requests": "read", actions: "read", "id-token": "write" });
  assert.doesNotMatch(text, /secrets\.|anthropic|claude-code-action/i);
  assert.doesNotMatch(text, /gh (pr|issue|label|variable|secret)|--method|-X /);
  for (const ref of job.steps.map((s) => s.uses).filter(Boolean)) assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, ref);
  const fetchStep = job.steps.find((s) => s.name === "Fetch the earlier weekly reports");
  assert.match(fetchStep.run, /head_repository\.full_name == env\.GITHUB_REPOSITORY/, "never a fork's artifact");
  assert.match(fetchStep.run, /\.event == "schedule" or \.event == "workflow_dispatch"/);
  assert.match(job.steps.find((s) => s.name === "Write the report").run, /report\.mjs run --out report --previous previous$/);
  const upload = job.steps.at(-1);
  assert.deepEqual([upload.if, upload.with.name, upload.with["retention-days"]], ["always()", "docs-gate-report", 90]);
});
