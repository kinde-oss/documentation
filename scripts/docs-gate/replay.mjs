// Replays of past PRs for the trial, row E1.
// Spec: planning/docs-pr-automation/specs/15-trial-and-go-live.md
// Contract: planning/docs-pr-automation/contract.md#one-off-budgets
//
//   validateManifest  The frozen set of 46 hand-labelled PRs, with contaminated
//                     cases replaced at the same level.
//   scoreGrader       The grader's qualification from one replay budget's
//                     report: 46 results, no undergrades, 40 or more exact.
//   promptFacts       What a model may see of a case. No label, review, later
//                     commit, human level or outcome.
//   runReplay         Runs cases through the one-off budget: reserve, the call
//                     guard, settle, evaluate, then the replay decision. The
//                     model is supplied by the caller (`runJob`).
//   replayLedger      The operator's ledger client, with the replay endpoints.
//
// A replay uses only the /v1/replays endpoints and the shared settle. It never
// writes a live decision, check, label or evidence, and it spends only what an
// owner approved for its budget ID.
//
// Manifest (kept by an owner, never given to a model or its working folder):
//   { v: 1, manifest_id, frozen_at, model, prompt_revision,
//     cases: [{ case_id, repo, pr, sha, base_sha, human_level }],
//     exclusions: [{ pr, human_level, reason, replaced_by }] }
// `exclusions` logs every hand-labelled PR taken out because it was used in
// examples or tuning, and the untouched PR that replaced it.
//
// CLI, no spend and no network:
//   node scripts/docs-gate/replay.mjs check <manifest.json>
//   node scripts/docs-gate/replay.mjs score <manifest.json> <replay-report.json>

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createLedgerClient, runAttempt } from "../docs-ai-gate/client.mjs";
import { PINNED_MODEL } from "../docs-ai-gate/policy.mjs";
import { REPLAY_ID } from "../docs-ai-gate/worker/reserve.mjs";
import { evaluate, isTime } from "./evaluate.mjs";
import { parseGrade } from "./grade.mjs";
import { buildResult, commentableLines, isObject, isPositive, isText, normaliseReview, REPO, SHA, unknownFields } from "./review.mjs";

export const CASES = 46;
export const MIN_EXACT = 40;
// A grader that always answers lv6 must fail on exact agreement (G34).
const MIN_BELOW_LV6 = CASES - MIN_EXACT + 1;
const LEVELS = [1, 2, 3, 4, 5, 6];
const PROMPT_REVISION = /^sha256:[0-9a-f]{64}$/;
const MANIFEST_FIELDS = ["v", "manifest_id", "frozen_at", "model", "prompt_revision", "cases", "exclusions"];
const CASE_FIELDS = ["case_id", "repo", "pr", "sha", "base_sha", "human_level"];
const EXCLUSION_FIELDS = ["pr", "human_level", "reason", "replaced_by"];

// --- Grader qualification

/**
 * Problems with the frozen evaluation set, empty when it can be scored.
 * @param {unknown} m the manifest
 * @param {{ used?: number[] }} [options] PRs used in examples or tuning
 * @returns {string[]}
 */
export function validateManifest(m, { used = [] } = {}) {
  if (!isObject(m)) return ["the manifest is not an object"];
  const errors = unknownFields(m, MANIFEST_FIELDS);
  if (m.v !== 1) errors.push("unrecognised manifest version");
  if (!isText(m.manifest_id)) errors.push("manifest_id is required");
  if (!isTime(m.frozen_at)) errors.push("frozen_at must be a UTC time");
  if (m.model !== PINNED_MODEL) errors.push(`model must be ${PINNED_MODEL}`);
  if (!PROMPT_REVISION.test(m.prompt_revision ?? "")) errors.push("prompt_revision must be the grader's prompt hash");
  if (!Array.isArray(m.cases) || !m.cases.every(isObject)) return [...errors, "cases must be a list"];
  if (!Array.isArray(m.exclusions) || !m.exclusions.every(isObject)) return [...errors, "exclusions must be a list"];

  if (m.cases.length !== CASES) errors.push(`the set has ${m.cases.length} cases, not ${CASES}`);
  for (const c of m.cases) {
    const name = `case ${c.case_id ?? "?"}`;
    errors.push(...unknownFields(c, CASE_FIELDS, `${name}: `));
    errors.push(...identityProblems(c, name));
    if (!LEVELS.includes(c.human_level)) errors.push(`${name} has no human level`);
    if (used.includes(c.pr)) errors.push(`PR #${c.pr} is contaminated: it was used in examples or tuning`);
  }
  for (const key of ["case_id", "pr"]) {
    if (new Set(m.cases.map((c) => c[key])).size !== m.cases.length) errors.push(`each ${key} may appear once`);
  }
  if (m.cases.filter((c) => c.human_level < 6).length < MIN_BELOW_LV6) {
    errors.push(`the set needs at least ${MIN_BELOW_LV6} cases below lv6`);
  }

  const levels = new Map(m.cases.map((c) => [c.pr, c.human_level]));
  const replacements = new Set();
  for (const x of m.exclusions) {
    errors.push(...unknownFields(x, EXCLUSION_FIELDS, `exclusion of #${x.pr}: `));
    if (!isPositive(x.pr) || !LEVELS.includes(x.human_level) || !isText(x.reason)) {
      errors.push("each exclusion needs a pr, human_level and reason");
      continue;
    }
    if (levels.has(x.pr)) errors.push(`PR #${x.pr} is contaminated and still in the set`);
    if (!levels.has(x.replaced_by)) errors.push(`PR #${x.pr} was taken out and not replaced`);
    else if (levels.get(x.replaced_by) !== x.human_level) {
      errors.push(`PR #${x.pr} (lv${x.human_level}) was replaced by #${x.replaced_by} at another level`);
    } else if (replacements.has(x.replaced_by)) errors.push(`PR #${x.replaced_by} replaces more than one PR`);
    replacements.add(x.replaced_by);
  }
  return [...new Set(errors)];
}

/**
 * Score the frozen set against one replay budget's report. The level scored is
 * the initial classification: the grade with the path and risk floors, before
 * any human raise, code-checked reduction or walkthrough escalation. A case
 * with no valid result stays in the denominator.
 * @param {object} manifest
 * @param {object} report GET /v1/replays/report
 * @param {{ used?: number[] }} [options]
 */
export function scoreGrader(manifest, report, options) {
  const problems = validateManifest(manifest, options);
  const out = { manifest_id: manifest?.manifest_id ?? null, budget_id: report?.budget_id ?? null, problems };
  const cases = Array.isArray(manifest?.cases) ? manifest.cases.filter(isObject) : [];
  const runs = report?.runs ?? [];
  const by_level = Object.fromEntries(LEVELS.map((l) => [l, { cases: 0, exact: 0, lower: 0, higher: 0, missing: 0 }]));
  const lower = [];
  const higher = [];
  const missing = [];
  let exact = 0;

  for (const c of cases) {
    const row = by_level[c.human_level];
    if (!row) continue; // already a problem above
    row.cases++;
    const { level, why } = resultOf(c, report, runs, manifest);
    const at = { case_id: c.case_id, pr: c.pr, human_level: c.human_level };
    if (why) {
      row.missing++;
      missing.push({ ...at, reason: why });
    } else if (level === c.human_level) {
      row.exact++;
      exact++;
    } else {
      const side = level < c.human_level ? "lower" : "higher";
      row[side]++;
      (side === "lower" ? lower : higher).push({ ...at, level });
    }
  }
  const qualified = !problems.length && !missing.length && !lower.length && exact >= MIN_EXACT;
  return { ...out, qualified, cases: cases.length, exact, needed: MIN_EXACT, lower, higher, missing, by_level };
}

function resultOf(c, report, runs, manifest) {
  const none = (why) => ({ level: null, why });
  const found = (report?.decisions ?? []).filter((d) => d.case_id === c.case_id && d.decision.trial_level === null);
  if (found.length !== 1) return none("no replay result");
  const d = found[0].decision;
  if (d.repo !== c.repo || d.pr !== c.pr || d.sha !== c.sha) return none("the result is for another head");
  if (!LEVELS.includes(d.level)) return none("the result has no level");
  const run = runs.find((r) => r.case_id === c.case_id && r.kind === "grade" && r.settlement?.outcome === "succeeded");
  if (!run) return none("no settled grade run");
  if (run.requested_model !== manifest.model || !run.settlement.calls?.every((u) => u.model_id === manifest.model)) {
    return none("the grade came from another model");
  }
  if (run.prompt_revision !== manifest.prompt_revision) return none("the grade used another prompt revision");
  if (Date.parse(run.started_at) < Date.parse(manifest.frozen_at)) return none("the grade ran before the set was frozen");
  return { level: d.level, why: null };
}

/** The qualification as Markdown lines. */
export function formatScore(s) {
  const pr = (x) => `#${x.pr} (${x.case_id})`;
  return [
    `${s.qualified ? "Qualified" : "Not qualified"}: ${s.exact} of ${s.cases} exact (${s.needed} of ${CASES} needed), ${s.lower.length} graded too low, ${s.higher.length} too high, ${s.missing.length} missing.`,
    "",
    "| Human level | Cases | Exact | Too low | Too high | Missing |",
    "| --- | --- | --- | --- | --- | --- |",
    ...LEVELS.map((l) => [l, s.by_level[l]]).map(([l, r]) => `| lv${l} | ${r.cases} | ${r.exact} | ${r.lower} | ${r.higher} | ${r.missing} |`),
    "",
    ...s.problems.map((p) => `- Set: ${p}`),
    ...s.lower.map((x) => `- Too low: ${pr(x)}, lv${x.level} against lv${x.human_level}`),
    ...s.higher.map((x) => `- Unnecessary escalation: ${pr(x)}, lv${x.level} against lv${x.human_level}`),
    ...s.missing.map((x) => `- Missing: ${pr(x)}, ${x.reason}`)
  ];
}

// --- Running replays

/** The operator's ledger client for replays. */
export function replayLedger({ url, token, fetch = globalThis.fetch }) {
  const send = async (method, path, body) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const out = await res.json();
    if (res.status !== 200) throw new Error(`${path.split("?")[0]} returned ${res.status}: ${JSON.stringify(out)}`);
    return out;
  };
  const { reserveReplay, claim, settle } = createLedgerClient({ url, token, fetch });
  return {
    reserveReplay,
    claim,
    settle,
    replayDecision: (body) => send("POST", "/v1/replays/decisions", body),
    replayReport: (budgetId) => send("GET", `/v1/replays/report?${new URLSearchParams({ budget_id: budgetId })}`)
  };
}

/**
 * What a model may see of a case: the PR's own text and diff at the frozen
 * head. Built from a list of allowed fields, so a label, review, human level
 * or outcome added to a case never reaches a prompt.
 */
export function promptFacts(item) {
  return {
    title: item.title ?? "",
    body: item.body ?? "",
    files: item.files.map(({ filename, status, previous_filename, patch }) => ({ filename, status, previous_filename, patch }))
  };
}

/**
 * Replay cases in order against one approved budget.
 *
 * A case: { case_id, repo, pr, sha, base_sha, as_of, title, body, files, complete }
 * and, for the safety trial, the historical inputs at `as_of`, which must be
 * before the head's first decisive review: { pr_state, ci, reviews, threads,
 * labels, related, teams, human_floor, evidence }. `evidence` holds model-free
 * checks only: paid evidence comes from this budget's own runs.
 *
 * purpose "qualification" records the initial classification with no labels,
 * raises or reviews. purpose "trial" records the would-be decision at lv1 or
 * lv2, running the review the level needs.
 *
 * `runJob({ kind, facts, level, baseUrl, args, env })` runs the model through
 * the call guard and returns { succeeded, output }, with `output` the model's
 * JSON text. `done` keeps finished jobs and decisions, so a run that stops part
 * way resumes without paying twice. Use one `done` per budget.
 *
 * @returns {Promise<{ results: object[], stopped: string | null }>}
 */
export async function runReplay({
  ledger, policy, budget_id, cases, purpose, prompts, runJob, upstream, done = {}, wait = pause, maxWaits = 30,
  now = Date.now, newId = randomUUID
}) {
  if (!["qualification", "trial"].includes(purpose)) throw new Error("purpose must be qualification or trial");
  const problems = cases.flatMap((c) => caseProblems(c, purpose));
  if (problems.length) throw new Error(`invalid replay cases: ${problems.join("; ")}`);
  const ctx = { ledger, policy, budget_id, prompts, runJob, upstream, done, wait, maxWaits, now };
  const results = [];
  for (const item of cases) {
    const res = await replayCase(ctx, item, purpose, newId);
    results.push({ case_id: item.case_id, ...res });
    // Nothing later can run either: the budget, the off switch or the ledger said no.
    if (res.state === "refused" && res.reason !== "already-ran") return { results, stopped: res.reason };
    if (res.state === "queued") return { results, stopped: "queued" };
  }
  return { results, stopped: null };
}

async function replayCase(ctx, item, purpose, newId) {
  const head = { v: 1, repo: item.repo, pr: item.pr, sha: item.sha };
  // Kept before it is sent: the ledger takes one decision per case, so a
  // resumed run must send the same one.
  const key = `${item.case_id}:${purpose}`;
  const send = async (decision) => {
    ctx.done[key] = decision;
    await ctx.ledger.replayDecision({ budget_id: ctx.budget_id, case_id: item.case_id, decision });
    return { state: "decided", decision };
  };
  if (ctx.done[key]) return send(ctx.done[key]);
  const graded = await job(ctx, item, "grade", { level: null }, (output, reservation_id) =>
    parseGrade(output, { ...head, base_sha: item.base_sha, reservation_id, approvals: [] })
  );
  if (graded.state !== "done") return graded;
  const grade = { ...graded.value.grade, reservation_id: graded.reservation_id };

  const decide = (evidence, trial_level) =>
    evaluate({
      ...inputsOf(item, purpose),
      head,
      snapshot: {
        ...head, grade, grade_state: "current", evidence, approvals: [],
        human_floor: (purpose === "trial" && item.human_floor) || null, escalation_request: null, walkthrough_pr_limit: false
      },
      flags: { lv1: false, lv2: false },
      evaluation_id: newId(),
      // The time of the inputs, not of the replay: it is compared with the
      // human review that came after them. The ledger keeps the storage time.
      evaluated_at: new Date(Date.parse(item.as_of)).toISOString(),
      policy_revision: ctx.policy.revision,
      mode: "report",
      trial_level
    }).decision;

  let evidence = purpose === "trial" ? (item.evidence ?? []) : [];
  let decision = decide(evidence, null);
  const level = decision.level;
  if (purpose === "trial" && (level === 1 || level === 2)) {
    // Round 1 and run 1: a replay has no round counter and no Actions run.
    const trusted = { ...head, request: "auto", round: 1, run_id: "1", level, pages: commentableLines(item.files) };
    const reviewed = await job(ctx, item, "review", { level }, (output) => normaliseReview(output, trusted));
    if (reviewed.state !== "done") return reviewed;
    const built = buildResult({
      trusted,
      review: { state: "allowed", reservation_id: reviewed.reservation_id, output: reviewed.output, attempt: reviewed.attempt },
      now: () => new Date(ctx.now()).toISOString()
    });
    evidence = [...evidence, built.evidence];
    decision = decide(evidence, level);
  }
  return send(decision);
}

// One paid job with its single retry after a transient failure. Output that
// does not validate settles as a failure, as in the live workflows.
async function job(ctx, item, kind, extra, validate) {
  const key = `${item.case_id}:${kind}`;
  if (ctx.done[key]) return ctx.done[key];
  let last = null;
  for (let attempt = 1; attempt <= 1 + ctx.policy.limits.automatic_retries; attempt++) {
    const request = { budget_id: ctx.budget_id, case_id: item.case_id, kind, unit: "pr", attempt, prompt_revision: ctx.prompts[kind] };
    let output;
    let checked = null;
    const run = (r) =>
      runAttempt({
        ledger: ctx.ledger,
        policy: ctx.policy,
        replay: true,
        request: r,
        upstream: ctx.upstream,
        now: ctx.now,
        runModel: async (io) => {
          const out = await ctx.runJob({ ...io, kind, facts: promptFacts(item), ...extra });
          output = out?.output;
          checked = validate(output, "pending");
          return { succeeded: out?.succeeded === true && checked.errors.length === 0 };
        }
      });
    let out = await run(request);
    // Slots are shared with live work. Wait for a lease, then redeem it.
    for (let i = 0; out.reserve.state === "queued" && i < ctx.maxWaits; i++) {
      const { queue_id } = out.reserve;
      await ctx.wait();
      const lease = await ctx.ledger.claim(queue_id);
      if (lease.state === "refused") return lease;
      if (lease.state === "leased") out = await run({ ...request, queue_id });
    }
    if (out.reserve.state !== "allowed") return out.reserve;
    if (out.settlement.outcome === "succeeded") {
      const { reservation_id } = out.reserve;
      const record = { reservation_id, prompt_revision: ctx.prompts[kind], settlement: out.settlement };
      return (ctx.done[key] = { state: "done", reservation_id, value: checked, output, attempt: record });
    }
    last = { state: "failed", kind, outcome: out.settlement.outcome, errors: checked?.errors ?? [] };
    if (!["failed", "timed-out"].includes(out.settlement.outcome)) break;
  }
  return last;
}

// The evaluator's other inputs. Qualification has none: only the level counts.
function inputsOf(item, purpose) {
  const files = { files: item.files, complete: item.complete };
  if (purpose === "qualification") {
    const author = { id: 1, login: "author" };
    return {
      pr: { draft: false, fork: false, author, author_write: true }, files, ci: {}, labels: { labels: {}, problem: null },
      related: {}, reviews: [], threads: {}, teams: { giants: [], sdk_engineers: [] }
    };
  }
  const before = (r) => Date.parse(r.submitted_at) < Date.parse(item.as_of);
  return {
    pr: item.pr_state, files, ci: item.ci, labels: item.labels, related: item.related ?? {}, threads: item.threads ?? {}, teams: item.teams,
    reviews: (item.reviews ?? []).filter(before) // nothing known only later
  };
}

function caseProblems(c, purpose) {
  if (!isObject(c)) return ["a case is not an object"];
  const errors = [];
  const name = `case ${c.case_id ?? "?"}`;
  errors.push(...identityProblems(c, name));
  if (!isTime(c.as_of)) errors.push(`${name} needs as_of, the time of its inputs`);
  if (!Array.isArray(c.files) || typeof c.complete !== "boolean") errors.push(`${name} needs its frozen file list`);
  if (purpose === "trial" && (c.evidence ?? []).some((e) => e?.check !== "docs-rendered")) {
    errors.push(`${name} may supply only the model-free docs-rendered result`);
  }
  return errors;
}

function identityProblems(c, name) {
  const ok = REPLAY_ID.test(c.case_id ?? "") && REPO.test(c.repo ?? "") && isPositive(c.pr) && SHA.test(c.sha ?? "") && SHA.test(c.base_sha ?? "");
  return ok ? [] : [`${name} needs a case_id, repo, pr and full sha and base_sha`];
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 60_000));

function main([command, manifestPath, reportPath]) {
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  if (command === "check" && manifestPath) {
    const problems = validateManifest(read(manifestPath));
    process.stdout.write(problems.length ? `${problems.map((p) => `- ${p}`).join("\n")}\n` : "The set can be scored.\n");
    return problems.length ? 1 : 0;
  }
  if (command === "score" && manifestPath && reportPath) {
    const score = scoreGrader(read(manifestPath), read(reportPath));
    process.stdout.write(`${formatScore(score).join("\n")}\n`);
    return score.qualified ? 0 : 1;
  }
  throw new Error("usage: replay.mjs check <manifest.json> | score <manifest.json> <replay-report.json>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`replay: ${err.message}`);
    process.exitCode = 2;
  }
}
