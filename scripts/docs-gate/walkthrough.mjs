// The product walkthrough's trusted side (planning/docs-pr-automation/specs/14-walkthrough-agent.md,
// row D3). No model runs here and nothing here holds a model key or a
// test-business credential.
//
// One walkthrough request (`/docs-ai walkthrough` from a giant) covers every
// changed page of the PR's head. Each page is its own paid job: one
// reservation per page attempt, `unit` = the page's repository path. Claude
// drives headless Chromium through the Playwright MCP server, never computer
// use, on claude-opus-5-5 only, through the call guard's key.
//
// Page job (docs-walkthrough.yml, row D4, runs these on main's code):
//   prepare      Checks the PR is open on the requested head and the page is
//                one of its changed pages, and writes the trusted record and
//                the page text for the skill.
//   buildPage    Turns the job's files into one page `Evidence` (unit = the
//                page) and a step report. The checker (checkDriver) rejects a
//                driver that skipped the UI. A timeout, a cap, a partial run,
//                a rejected output or a missing recording is incomplete:
//                `missing`, never a pass. A completed run that disagrees with
//                the doc is `fail`.
//   publishReport  Posts the step report on the PR, one comment per page, in a
//                separate job with write permission and no secrets.
//
// Ledger (worker/results.mjs runs these, pure):
//   walkthroughPages  The expected pages, from the trusted change list.
//   pageState         One page's state from ledger facts.
//   planWalkthrough   What to do next for a request: dispatch, wait, stop,
//                     escalate, the PR-budget exception, or done.
//   aggregate         The one `docs-walkthrough` Evidence (unit "pr") for the
//                     head, from the stored page results of its latest request.
//
// Recordings are recordings.mjs's. Here one is {uploaded, uploaded_at, links}
// or {uploaded: false, reason}.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  githubClient, isObject, isPositive, isText, PAGE, pageText, plural, readJson, readText, REPO, RUN_ID, sanitise,
  setOutput, SHA, show, summaryComment, unknownFields, verifyAttempt, write
} from "./review.mjs";

export const CHECK = "docs-walkthrough";
export const VERSION = 1;
export const STEP_STATUSES = Object.freeze(["matched", "mismatch", "not-run"]);
// Proposed bounds: the step report goes into a PR comment.
export const MAX_STEPS = 60;
const MAX_TEXT = 1000;
const MAX_ACTIONS = 400;
// A settled page attempt that posted no result within this time did not finish.
export const RESULT_GRACE_MINUTES = 10;
// A dispatched page that has not reserved within this time is dispatched again.
export const DISPATCH_LEASE_MINUTES = 10;
// Dispatches of one page attempt that never reserved before the request stops.
export const MAX_DISPATCHES = 3;
// Settlement outcomes that permit the one retry. reserve.mjs also allows one
// after a lost runner, which walkthroughs do not use.
export const RETRYABLE = Object.freeze(["failed", "timed-out"]);
// Refusals after which the page is planned again: the PR budget (rechecked
// with holds), and waiting for an unpause or the ledger. Any other refusal,
// including the day and month limits, ends the request: those wait for
// capacity and a fresh `/docs-ai walkthrough`.
export const REPLAN = Object.freeze(["pr-limit", "paused", "ledger-unavailable", "budget-unverified"]);

// Playwright MCP tools that act through the page or read it. Anything else,
// including browser_evaluate, browser_run_code and network reads, reaches the
// product without the UI and fails the checker.
export const PLAYWRIGHT = "mcp__playwright__";
export const UI_TOOLS = Object.freeze(
  [
    "navigate", "navigate_back", "click", "type", "fill_form", "select_option", "press_key", "hover", "drag",
    "file_upload", "handle_dialog", "snapshot", "take_screenshot", "wait_for", "tabs", "resize", "close"
  ].map((t) => `browser_${t}`)
);
const INPUT_DIR = "walkthrough-input/";
const OUTPUT_FILE = "walkthrough-output.json";
const COMMENT_REQUEST = /^comment:[1-9]\d*$/;
const API_PATH = /\/api(\/|$)|\/oauth2\/token|\/graphql(\/|$)/i;

const TRUSTED_FIELDS = ["v", "repo", "pr", "sha", "request", "unit", "attempt", "run_id", "hosts"];
const WALK_FIELDS = ["v", "page", "finished", "steps", "end_state"];
const STEP_FIELDS = ["n", "instruction", "status", "observed", "actions"];
const END_FIELDS = ["status", "observed"];

// --- Pages

/**
 * The pages a walkthrough must cover: every changed docs page that exists at
 * the head (renamed pages by their new path), sorted. An incomplete or
 * unreadable change list is a problem, never a shorter list.
 * @param {{ files: object[], complete: boolean }} list
 * @returns {{ pages: string[], problem: string | null }}
 */
export function walkthroughPages({ files, complete } = {}) {
  if (complete !== true || !Array.isArray(files)) return { pages: [], problem: "the change list is incomplete" };
  if (!files.every((f) => isObject(f) && typeof f.filename === "string")) return { pages: [], problem: "the change list is unreadable" };
  const pages = files.filter((f) => f.status !== "removed" && PAGE.test(f.filename)).map((f) => f.filename);
  return { pages: [...new Set(pages)].sort(), problem: null };
}

// --- The ledger's plan

/**
 * One expected page's state for the planner.
 * @param {{
 *   run: { attempt: number, ended_at: number | null, expires_at: number, outcome: string | null } | null,
 *   result: { attempt: number, status: "pass" | "fail" | "missing", reason: string } | null,
 *   next: { queued: boolean, refused: string | null, dispatched_at: number | null, dispatches?: number },
 *   retries: number, now: number
 * }} facts  `run` is the page's latest attempt, `result` the result posted for
 *   it, `next` the queue, refusal and dispatch facts of the attempt to start next.
 * @returns {{ state: string, attempt: number, reason: string }}
 */
export function pageState({ run, result, next, retries, now }) {
  const at = (state, attempt, reason = "") => ({ state, attempt, reason });
  if (result?.status === "pass") return at("matched", result.attempt);
  if (result?.status === "fail") return at("mismatch", result.attempt, result.reason);
  if (run) {
    const retry = run.attempt === 1 && retries >= 1 && run.ended_at !== null && RETRYABLE.includes(run.outcome);
    if (!retry) {
      if (result?.status === "missing") return at("incomplete", run.attempt, result.reason);
      if (run.ended_at === null) {
        return run.expires_at > now ? at("running", run.attempt) : at("incomplete", run.attempt, "the runner was lost");
      }
      if (now - run.ended_at > RESULT_GRACE_MINUTES * 60_000) {
        return at("incomplete", run.attempt, `settled ${run.outcome} with no result`);
      }
      return at("running", run.attempt);
    }
  }
  const attempt = run ? 2 : 1;
  if (next.queued) return at("queued", attempt);
  if (next.refused) return at("refused", attempt, next.refused);
  if (next.dispatched_at !== null && now - next.dispatched_at < DISPATCH_LEASE_MINUTES * 60_000) return at("dispatched", attempt);
  // Not an attempt: the page job never reserved. Stop rather than dispatch forever.
  if ((next.dispatches ?? 0) >= MAX_DISPATCHES) return at("refused", attempt, "the page job did not start");
  return at(run ? "retry" : "unreserved", attempt, run ? `attempt 1 ${run.outcome}` : "");
}

/**
 * What to do next for one walkthrough request.
 *
 * The PR-budget exception (decision matrix, "Decide what is required"): before
 * dispatch, compare the caps of every page not yet reserved with the PR's
 * remaining allowance. If they fit, dispatch; each reservation rechecks
 * atomically, and a `pr-limit` refusal comes back here. If they would fit
 * once outstanding holds settle, wait. Only a shortfall that persists even if
 * every hold settled at zero records `pr-limit`. All pages or none: no partial
 * dispatch. Queues, pauses and the day and month limits never record it.
 *
 * @param {{
 *   pages: { unit: string, state: string, attempt: number, reason: string }[],
 *   cap: number,                       one page attempt's reservation, microdollars
 *   budget: { limit: number, settled: number, holds: number },  the PR's allowance,
 *                                      settled charges and unsettled holds, microdollars
 *   paused: boolean
 * }} input
 * @returns {{ action: "dispatch" | "wait" | "stop" | "escalate" | "pr-limit" | "done",
 *   reason: string, units?: { unit: string, attempt: number }[], needed?: number, remaining?: number }}
 */
export function planWalkthrough({ pages, cap, budget, paused }) {
  if (!Array.isArray(pages) || pages.length === 0) return { action: "stop", reason: "no changed pages" };
  if (![cap, budget?.limit, budget?.settled, budget?.holds].every(Number.isSafeInteger) || cap <= 0) {
    return { action: "wait", reason: "budget-unverified" };
  }
  const incomplete = pages.find((p) => p.state === "incomplete");
  if (incomplete) return { action: "escalate", unit: incomplete.unit, reason: `${incomplete.unit}: ${incomplete.reason}` };
  const stopped = pages.find((p) => p.state === "refused" && !REPLAN.includes(p.reason));
  if (stopped) return { action: "stop", reason: stopped.reason };

  const toStart = pages.filter((p) => ["unreserved", "retry"].includes(p.state) || (p.state === "refused" && REPLAN.includes(p.reason)));
  if (toStart.length === 0) {
    return pages.every((p) => p.state === "matched" || p.state === "mismatch")
      ? { action: "done", reason: "every page finished" }
      : { action: "wait", reason: "pages in flight" };
  }
  if (paused) return { action: "wait", reason: "paused" };
  // Unreserved: every page that still needs a reservation, including queued
  // and dispatched pages, which hold no credit yet.
  const unreserved = pages.filter((p) => ["unreserved", "retry", "refused", "queued", "dispatched"].includes(p.state)).length;
  const needed = unreserved * cap;
  const remaining = budget.limit - budget.settled - budget.holds;
  const facts = { needed, remaining };
  if (needed <= remaining) {
    return { action: "dispatch", reason: "", units: toStart.map(({ unit, attempt }) => ({ unit, attempt })), ...facts };
  }
  if (needed <= budget.limit - budget.settled) return { action: "wait", reason: "outstanding holds may free enough credit", ...facts };
  return { action: "pr-limit", reason: `${plural(unreserved, "page")} need ${usd(needed)}, ${usd(Math.max(remaining, 0))} left`, ...facts };
}

/**
 * The one docs-walkthrough aggregate for a head, from its latest request.
 * Null until a page result exists: nothing is invented, so a queued or
 * budget-limited request has no evidence and the gate holds.
 * @param {{
 *   head: { repo: string, pr: number, sha: string }, request: string,
 *   pages: string[],                 expected pages from the trusted change list
 *   results: { unit: string, attempt: number, run_id: string, status: string, reason: string,
 *     completed_at: string | null }[],  latest result per page
 *   reservation_ids: string[],       every page attempt of the request
 *   state: string, reason: string | null   the request's state in the ledger
 * }} input
 */
export function aggregate({ head, request, pages, results, reservation_ids, state, reason }) {
  if (!results.length) return null;
  // The newest page run, whatever order the pages finished in: the ledger keeps the highest run ID.
  const run_id = String(Math.max(...results.map((r) => Number(r.run_id))));
  const byUnit = new Map(results.map((r) => [r.unit, r]));
  const last = (list) => list.map((r) => r.completed_at).sort().at(-1);
  const out = (status, why, completed_at = null) => ({
    v: VERSION,
    repo: head.repo,
    pr: head.pr,
    sha: head.sha,
    check: CHECK,
    request,
    unit: "pr",
    run_id,
    reservation_ids: [...reservation_ids].sort(),
    status,
    reason: why,
    completed_at
  });
  const failed = results.filter((r) => r.status === "fail");
  if (failed.length) return out("fail", `the doc and the product disagree on ${failed.map((r) => r.unit).join(", ")}`, last(failed));
  const matched = pages.map((p) => byUnit.get(p)).filter((r) => r?.status === "pass");
  if (matched.length === pages.length) return out("pass", `${plural(pages.length, "page")} matched`, last(matched));
  if (state === "pr-limit") return out("missing", `the PR budget cannot cover the remaining pages (${reason}): verify every page by hand`);
  if (state === "stopped" || state === "dropped") return out("missing", `the walkthrough did not finish: ${reason}`);
  return out("pending", `${matched.length} of ${plural(pages.length, "page")} matched so far`);
}

const EVIDENCE_FIELDS = ["v", "repo", "pr", "sha", "check", "request", "unit", "run_id", "reservation_ids", "status", "reason", "completed_at"];

/**
 * Check one page's Evidence as the page job posts it to POST /v1/results:
 * one started attempt, its page as the unit, and a finished time for a
 * pass or fail. The ledger then checks the attempt's run itself.
 * @returns {string[]} problems, empty when valid
 */
export function validatePageEvidence(e) {
  if (!isObject(e)) return ["the evidence is not an object"];
  const errors = unknownFields(e, EVIDENCE_FIELDS);
  if (e.v !== VERSION) errors.push(`unrecognised version ${show(e.v)}`);
  if (!REPO.test(e.repo ?? "") || !isPositive(e.pr) || !SHA.test(e.sha ?? "")) errors.push("repo, pr or sha is malformed");
  if (e.check !== CHECK) errors.push(`check must be ${CHECK}`);
  if (!COMMENT_REQUEST.test(e.request ?? "")) errors.push("request must be a giant's comment");
  if (!PAGE.test(e.unit ?? "")) errors.push("unit must be a docs page");
  if (!RUN_ID.test(e.run_id ?? "")) errors.push("run_id must be an Actions run ID");
  if (!Array.isArray(e.reservation_ids) || e.reservation_ids.length !== 1 || !isText(e.reservation_ids[0])) {
    errors.push("reservation_ids must name the one attempt");
  }
  if (!["pass", "fail", "missing"].includes(e.status)) errors.push("status must be pass, fail or missing");
  if (!isText(e.reason, MAX_TEXT)) errors.push("reason must be text");
  const finished = e.status === "pass" || e.status === "fail";
  const time = typeof e.completed_at === "string" && !Number.isNaN(Date.parse(e.completed_at));
  if (finished ? !time : e.completed_at !== null) errors.push(finished ? "a pass or fail needs completed_at" : "completed_at must be null");
  return errors;
}

// --- The page job

/**
 * Check the page job's trusted record, written by prepare from GitHub.
 * @returns {string[]} problems, empty when valid
 */
export function validateTrusted(t) {
  if (!isObject(t)) return ["the trusted record is not an object"];
  const errors = unknownFields(t, TRUSTED_FIELDS);
  if (t.v !== VERSION) errors.push(`unrecognised version ${show(t.v)}`);
  if (!REPO.test(t.repo ?? "") || !isPositive(t.pr) || !SHA.test(t.sha ?? "")) errors.push("repo, pr or sha is malformed");
  if (!COMMENT_REQUEST.test(t.request ?? "")) errors.push("a walkthrough request is a giant's comment");
  if (!PAGE.test(t.unit ?? "")) errors.push(`unit is not a docs page: ${show(t.unit)}`);
  if (t.attempt !== 1 && t.attempt !== 2) errors.push("attempt must be 1 or 2");
  if (!RUN_ID.test(t.run_id ?? "")) errors.push("run_id must be an Actions run ID");
  if (!Array.isArray(t.hosts) || !t.hosts.every((h) => /^[a-z0-9.-]+$/.test(h))) errors.push("hosts must be a list of host names");
  return errors;
}

/**
 * Validate the skill's walkthrough-output.json for one page.
 * @returns {{ walk: object | null, errors: string[] }}
 */
export function normaliseWalk(raw, trusted) {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { walk: null, errors: ["the output is not JSON"] };
    }
  }
  if (!isObject(value)) return { walk: null, errors: ["the output is not an object"] };
  const errors = unknownFields(value, WALK_FIELDS);
  if (value.v !== VERSION) errors.push(`unrecognised version ${show(value.v)}`);
  if (value.page !== trusted.unit) errors.push(`page must be ${trusted.unit}`);
  if (typeof value.finished !== "boolean") errors.push("finished must be true or false");
  const steps = value.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
    errors.push(`steps must list 1 to ${MAX_STEPS} steps`);
  } else {
    steps.forEach((s, i) => errors.push(...stepProblems(s, `steps[${i}]`, STEP_FIELDS, i + 1)));
  }
  errors.push(...stepProblems(value.end_state, "end_state", END_FIELDS));
  return errors.length ? { walk: null, errors } : { walk: value, errors: [] };
}

function stepProblems(s, at, fields, n = null) {
  if (!isObject(s)) return [`${at} must be an object`];
  const errors = unknownFields(s, fields, `${at}.`);
  if (n !== null && s.n !== n) errors.push(`${at}.n must be ${n}`);
  if (n !== null && !isText(s.instruction, MAX_TEXT)) errors.push(`${at}.instruction must be text`);
  if (!STEP_STATUSES.includes(s.status)) errors.push(`${at}.status must be one of ${STEP_STATUSES.join(", ")}`);
  if (typeof s.observed !== "string" || s.observed.length > MAX_TEXT) errors.push(`${at}.observed must be text`);
  if (s.status !== "not-run" && !isText(s.observed)) errors.push(`${at}.observed must say what the product showed`);
  if (n !== null) {
    const ok = Array.isArray(s.actions) && s.actions.length <= MAX_ACTIONS && s.actions.every((a) => Number.isSafeInteger(a) && a >= 0);
    if (!ok) errors.push(`${at}.actions must list transcript call indexes`);
  }
  return errors;
}

/**
 * The checker: did the driver do every step it reports through the UI? The
 * transcript is every tool call of the attempt, in order, from Claude Code's
 * stream (transcriptFrom). Problems mean the run proves nothing.
 * @param {object} walk normalised output
 * @param {{ tool: string, input: object }[]} transcript
 * @param {{ hosts: string[] }} trusted
 * @returns {string[]} problems, empty when the run went through the UI
 */
export function checkDriver(walk, transcript, { hosts }) {
  if (!Array.isArray(transcript)) return ["no transcript of the driver's calls"];
  const problems = [];
  transcript.forEach((call, i) => {
    const why = callProblem(call, hosts);
    if (why) problems.push(`call ${i}: ${why}`);
  });
  const isUi = (i) => {
    const tool = transcript[i]?.tool;
    return typeof tool === "string" && tool.startsWith(PLAYWRIGHT) && UI_TOOLS.includes(tool.slice(PLAYWRIGHT.length));
  };
  let floor = 0;
  for (const step of walk.steps) {
    if (step.status === "not-run") continue;
    if (step.actions.length === 0) {
      problems.push(`step ${step.n} reports a result with no browser action`);
      continue;
    }
    const bad = step.actions.filter((a) => !isUi(a));
    if (bad.length) problems.push(`step ${step.n} cites calls that are not browser actions: ${bad.join(", ")}`);
    if (Math.min(...step.actions) < floor) problems.push(`step ${step.n} cites calls made before the previous step`);
    floor = Math.max(floor, ...step.actions);
  }
  if (!transcript.some((c) => c?.tool === `${PLAYWRIGHT}browser_navigate`)) problems.push("the driver never opened a page");
  return [...new Set(problems)];
}

function callProblem(call, hosts) {
  if (!isObject(call) || typeof call.tool !== "string") return "unreadable call";
  const input = isObject(call.input) ? call.input : {};
  if (call.tool === "Read") return String(input.file_path ?? "").includes(INPUT_DIR) ? null : "read a file outside the walkthrough input";
  if (call.tool === "Write") return String(input.file_path ?? "").endsWith(OUTPUT_FILE) ? null : "wrote a file other than the walkthrough output";
  if (!call.tool.startsWith(PLAYWRIGHT)) return `called ${call.tool}, not the browser`;
  const tool = call.tool.slice(PLAYWRIGHT.length);
  if (!UI_TOOLS.includes(tool)) return `${tool} reaches the product without the UI`;
  if (tool !== "browser_navigate") return null;
  let url;
  try {
    url = new URL(input.url);
  } catch {
    return "navigated to an unreadable URL";
  }
  if (url.protocol !== "https:") return `navigated to ${url.protocol} instead of https`;
  if (!hosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) return `navigated to ${url.hostname}, outside the test business`;
  if (API_PATH.test(url.pathname)) return `navigated to an API endpoint (${url.pathname}) instead of the UI`;
  return null;
}

// Claude Code's messages: claude-code-action's execution file is one JSON list,
// `--output-format stream-json` is one message per line.
function messagesFrom(text) {
  const parse = (json) => {
    try {
      return [JSON.parse(json)].flat();
    } catch {
      return [];
    }
  };
  const whole = parse(text);
  return whole.length ? whole : text.split("\n").flatMap(parse);
}

/**
 * The tool calls in Claude Code's messages, in order.
 * @param {string} text the execution file or the stream-json output
 * @returns {{ tool: string, input: object }[]}
 */
export function transcriptFrom(text) {
  const calls = [];
  for (const message of messagesFrom(String(text ?? ""))) {
    if (message?.type !== "assistant" || !Array.isArray(message.message?.content)) continue;
    for (const block of message.message.content) {
      if (block?.type === "tool_use") calls.push({ tool: block.name, input: block.input ?? {} });
    }
  }
  return calls;
}

/**
 * Build one page's Evidence and step report from the page job's files.
 * @param {{
 *   trusted: object,
 *   job: { state: string, reason?: string, reservation_id?: string, attempt?: object | null },
 *   output?: string, transcript?: { tool: string, input: object }[],
 *   recording?: { uploaded: boolean, uploaded_at?: string, links?: string[], reason?: string } | null,
 *   secrets?: string[]
 * }} input
 * @returns {{ publish: boolean, evidence: object, report: string }}
 *   `publish` is false when no attempt started: the ledger already knows a
 *   queue entry or refusal, and nothing is posted for it.
 */
export function buildPage({ trusted, job, output, transcript, recording = null, secrets = [] }) {
  const problems = validateTrusted(trusted);
  if (problems.length) throw new Error(`invalid trusted input: ${problems.join("; ")}`);
  const reservations = [];
  let walk = null;
  const finish = (status, reason, completed_at = null) => {
    const evidence = {
      v: VERSION,
      repo: trusted.repo,
      pr: trusted.pr,
      sha: trusted.sha,
      check: CHECK,
      request: trusted.request,
      unit: trusted.unit,
      run_id: trusted.run_id,
      reservation_ids: [...reservations],
      status,
      reason: redact(reason, secrets).slice(0, MAX_TEXT),
      completed_at
    };
    return { publish: reservations.length > 0, evidence, report: stepReport({ evidence, walk, recording, secrets }) };
  };
  if (!isObject(job)) return finish("missing", "the page job did not run");
  if (job.state === "queued") return finish("pending", "queued for a free slot");
  if (job.state !== "allowed") return finish("missing", `not started: ${job.reason || job.state}`);

  // From here an attempt started: anything short of a full, checked run is incomplete.
  reservations.push(job.reservation_id);
  const incomplete = (why) => finish("missing", `incomplete: ${why}`);
  const unverified = verifyAttempt(job.attempt ?? null, job.reservation_id);
  if (unverified.length) return incomplete(unverified.join("; "));
  const normalised = normaliseWalk(output, trusted);
  if (!normalised.walk) return incomplete(`output rejected: ${normalised.errors.join("; ")}`);
  walk = normalised.walk;
  const skipped = checkDriver(walk, transcript, trusted);
  if (skipped.length) return incomplete(`the checker rejected the run: ${skipped.join("; ")}`);
  const notRun = walk.steps.filter((s) => s.status === "not-run").map((s) => s.n);
  if (!walk.finished || notRun.length || walk.end_state.status === "not-run") {
    const which = notRun.length ? `steps ${notRun.join(", ")} not run` : "the end state was not reached";
    return incomplete(`partial run, ${which}`);
  }
  const uploadedAt = recording?.uploaded === true && typeof recording.uploaded_at === "string" && !Number.isNaN(Date.parse(recording.uploaded_at))
    ? recording.uploaded_at
    : null;
  if (!uploadedAt) return incomplete(`the recording was not uploaded${recording?.reason ? `: ${recording.reason}` : ""}`);
  const mismatched = walk.steps.filter((s) => s.status === "mismatch").map((s) => `step ${s.n}`);
  if (walk.end_state.status === "mismatch") mismatched.push("the end state");
  if (mismatched.length) return finish("fail", `the doc and the product disagree at ${mismatched.join(", ")}`, uploadedAt);
  return finish("pass", `${plural(walk.steps.length, "step")} and the end state matched`, uploadedAt);
}

/**
 * The step report for the PR: each step, whether the doc and the product
 * agreed, and where they did not. Secret values and token-like strings are
 * removed; no HTML and no mentions.
 */
export function stepReport({ evidence, walk, recording, secrets = [] }) {
  // Redact first: sanitise changes an email address or a password with an @ in it.
  const clean = (text) => sanitise(redact(text, secrets)).replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const verdict = { pass: "matched", fail: "mismatch", missing: "not finished", pending: "queued" }[evidence.status];
  // Plain URLs behind the store's sign-in, never presigned.
  const links = (recording?.links ?? []).map((url, i, all) => `[${all.length > 1 ? `tab ${i + 1}` : "watch"}](${url})`).join(", ");
  const watched = recording?.uploaded === true ? `Recording: in the private store, for giants only${links ? ` (${links})` : ""}.` : "Recording: not uploaded.";
  // Above the steps, so a report cut to length keeps it.
  const lines = [`#### \`${evidence.unit}\`: ${verdict}`, "", clean(evidence.reason), "", evidence.reservation_ids.length ? watched : "No attempt started."];
  if (walk) {
    lines.push("", "| Step | The doc says | The product showed | Result |", "| --- | --- | --- | --- |");
    for (const s of walk.steps) lines.push(`| ${s.n} | ${clean(s.instruction)} | ${clean(s.observed) || "-"} | ${s.status} |`);
    lines.push(`| End | What the page promises | ${clean(walk.end_state.observed) || "-"} | ${walk.end_state.status} |`);
  }
  // The whole report again: a secret must not survive in a part added later.
  return redact(lines.join("\n"), secrets);
}

const TOKEN_LIKE = /\b(sk-ant-[\w-]+|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w+|GOCSPX-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|AKIA[0-9A-Z]{16})/g;
// A secret the product made during the run is in no environment: 32 or more
// characters mixing cases and digits. Commit SHAs and IDs are lower case.
const RANDOM_LIKE = /(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{32,}/g;

/** Remove every secret value, also as sanitise, a URL or base64 writes it, and anything token-like. */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  const values = [...secrets]
    .filter((x) => typeof x === "string" && x.length >= 4)
    .flatMap((x) => [x, sanitise(x), encodeURIComponent(x), Buffer.from(x).toString("base64")])
    .filter((x) => x.length >= 4);
  for (const s of values.sort((a, b) => b.length - a.length)) out = out.split(s).join("[redacted]");
  return out.replace(TOKEN_LIKE, "[redacted]").replace(RANDOM_LIKE, "[redacted]");
}

const usd = (micros) => `$${(micros / 1e6).toFixed(2)}`;

// --- GitHub, for the page job

/**
 * Check the PR is open on the requested head, comes from this repository and
 * changes the page, then read the page at the head. Reads the PR through the
 * API, never a checkout of PR code. The ledger checks the author and the
 * requester when the job reserves.
 * @returns {Promise<{ run: boolean, reason: string, trusted?: object, page?: string }>}
 */
export async function prepare(gh, { repo, pr, sha, request, unit, attempt, run_id, hosts }) {
  const pull = await gh.rest("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull?.state !== "open") return { run: false, reason: "the PR is not open" };
  if (pull.head?.sha !== sha) return { run: false, reason: "the PR head moved" };
  // A deleted head repository counts as a fork.
  if (pull.head.repo?.full_name !== repo) return { run: false, reason: "a fork is never walked through" };
  const files = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await gh.rest("GET", `/repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("GitHub returned no file list");
    files.push(...batch);
    if (batch.length < 100) break;
  }
  const complete = !Number.isSafeInteger(pull.changed_files) || files.length === pull.changed_files;
  const { pages, problem } = walkthroughPages({ files, complete });
  if (problem) throw new Error(problem);
  if (!pages.includes(unit)) return { run: false, reason: `${unit} is not a changed page of this head` };
  const trusted = { v: VERSION, repo, pr, sha, request, unit, attempt, run_id, hosts };
  const errors = validateTrusted(trusted);
  if (errors.length) throw new Error(`invalid walkthrough input: ${errors.join("; ")}`);
  return { run: true, reason: "", trusted, page: await pageText(gh, repo, sha, unit) };
}

// GitHub refuses a comment over 65,536 characters.
const MAX_COMMENT = 60_000;

/**
 * Post one page's step report, edited in place when the page is walked again.
 * Nothing is posted for a closed PR, a moved head or a superseded request.
 * @param {{ rest: Function }} gh
 * @param {{ evidence: object, report: string, ledger: { state: string, reason: string }, botLogin: string }} input
 *   `ledger` is its answer to the posted evidence. Anything but recorded with
 *   no reason means the page does not count as the report says.
 */
export async function publishReport(gh, { evidence, report, ledger, botLogin }) {
  const errors = validatePageEvidence(evidence);
  if (errors.length || !isText(report)) throw new Error(`nothing to post: ${errors.join("; ") || "no report"}`);
  if (ledger.reason === "stale-commit") return { action: "skip", reason: "the request was superseded or its head moved on" };
  const { repo, pr, sha, unit, run_id } = evidence;
  const pull = await gh.rest("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull?.state !== "open") return { action: "skip", reason: "the PR is not open" };
  if (pull.head?.sha !== sha) return { action: "skip", reason: "the PR head moved" };

  const marker = `<!-- docs-walkthrough ${createHash("sha256").update(unit).digest("hex").slice(0, 16)} -->`;
  const lines = [marker, "### Product walkthrough", "", `Head \`${sha.slice(0, 12)}\`, [run ${run_id}](https://github.com/${repo}/actions/runs/${run_id}).`, ""];
  if (ledger.state !== "recorded" || ledger.reason) {
    lines.push(`**This page does not count as walked through:** ${sanitise(ledger.reason || "the ledger did not record the result")}.`, "");
  }
  let body = [...lines, report].join("\n");
  if (body.length > MAX_COMMENT) body = `${body.slice(0, body.lastIndexOf("\n", MAX_COMMENT))}\n\nThe report was too long to post in full.`;

  const own = await summaryComment(gh, repo, pr, botLogin, marker);
  if (own) await gh.rest("PATCH", `/repos/${repo}/issues/comments/${own.id}`, { body });
  else await gh.rest("POST", `/repos/${repo}/issues/${pr}/comments`, { body });
  return { action: own ? "edit" : "post", reason: "" };
}

// --- CLI, for docs-walkthrough.yml

const FLAGS = [
  "repo", "pr", "sha", "request", "unit", "attempt", "run-id", "hosts", "out", "trusted", "dir", "state", "reason", "reservation", "recording",
  "transcript", "evidence", "report", "ledger-state", "ledger-reason", "bot-login"
];

async function main(argv, env) {
  const [command, ...rest] = argv;
  const a = parseArgs({ args: rest, options: Object.fromEntries(FLAGS.map((f) => [f, { type: "string" }])), strict: true }).values;
  if (command === "prepare") {
    const out = await prepare(githubClient(env), {
      repo: a.repo,
      pr: Number(a.pr),
      sha: a.sha,
      request: a.request,
      unit: a.unit,
      attempt: Number(a.attempt || "1"),
      run_id: a["run-id"],
      hosts: (a.hosts ?? "").split(/[\s,]+/).filter(Boolean)
    });
    if (out.run) {
      write(join(a.out, "trusted.json"), JSON.stringify(out.trusted, null, 2));
      write(join(a.out, "page.md"), out.page);
    }
    setOutput(env, { run: out.run, reason: out.reason });
    process.stdout.write(`docs-walkthrough prepare: ${out.run ? "run" : `no run (${out.reason})`}\n`);
    return 0;
  }
  if (command === "build") {
    const trusted = readJson(a.trusted);
    const job = {
      state: a.state,
      reason: a.reason ?? "",
      reservation_id: a.reservation ?? "",
      attempt: a.dir ? readJson(join(a.dir, "attempt.json")) : null
    };
    // Every value in the walkthrough environment is a secret to keep out of the report.
    const secrets = Object.entries(env).filter(([k]) => k.startsWith("DOCS_WALKTHROUGH_")).map(([, v]) => v);
    const result = buildPage({
      trusted,
      job,
      output: a.dir ? readText(join(a.dir, OUTPUT_FILE)) : undefined,
      transcript: a.transcript ? transcriptFrom(readText(a.transcript)) : [],
      recording: a.recording ? readJson(a.recording) : null,
      secrets
    });
    write(join(a.out, "evidence.json"), JSON.stringify(result.evidence, null, 2));
    write(join(a.out, "report.md"), result.report);
    setOutput(env, { publish: result.publish, status: result.evidence.status });
    process.stdout.write(`docs-walkthrough ${trusted.unit}: ${result.evidence.status} (${result.evidence.reason})\n`);
    return 0;
  }
  if (command === "publish") {
    const out = await publishReport(githubClient(env), {
      evidence: readJson(a.evidence),
      report: readText(a.report),
      ledger: { state: a["ledger-state"] ?? "", reason: a["ledger-reason"] ?? "" },
      botLogin: a["bot-login"]
    });
    process.stdout.write(`docs-walkthrough report: ${out.action}${out.reason ? ` (${out.reason})` : ""}\n`);
    return 0;
  }
  process.stderr.write("usage: walkthrough.mjs prepare|build|publish --option value ...\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => (process.exitCode = code),
    (err) => {
      process.stderr.write(`docs-walkthrough: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
