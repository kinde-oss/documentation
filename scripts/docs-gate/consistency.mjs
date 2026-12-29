// The consistency reviewer's trusted side (planning/docs-pr-automation/specs/07-consistency-reviewer.md,
// contract "Checks and outputs"). An extra step of the reviewer in
// docs-review.yml, on the same rounds. No model runs here and nothing here
// holds a model key:
//
//   prepare  After review.mjs prepare. Decides whether the round needs a
//            consistency run (every lv3 PR, and any PR touching three or more
//            pages), finds the pages on main that link to the changed pages,
//            and checks moved and new pages for a redirect and a sidebar entry
//            in the head's astro.config.mjs and sidebar data, read as text
//            through the API. The model gets lists, not a search tool.
//   build    Turns the model job's files into one docs-consistency Evidence.
//            Output counts only from an attempt the guard settled as succeeded
//            with every call on claude-opus-5-5.
//   publish  Adds the report to the reviewer's one summary comment as its own
//            section and writes the Evidence to send to the ledger.
//
// A missing, queued, refused or incomplete report is never a pass. The giant
// who approves an lv3 PR reads the report; it does not block on its own.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { PINNED_MODEL } from "../docs-ai-gate/policy.mjs";
import {
  MARKER, PAGE, VERSION, SHA, REPO, REQUEST, RUN_ID, FINDING_ID, STATUSES,
  isObject, isText, isPositive, show, unknownFields, plural, readJson, readText, githubClient, setOutput, write,
  pageText, requiredCoverage, sanitise, summaryComment, validateTrusted, verifyAttempt, withSection
} from "./review.mjs";

export const CHECK = "docs-consistency";
export const KIND = "consistency";
// Spec 07 trigger, decided 18 December: every lv3 PR, and any PR touching
// three or more pages at any level.
export const MIN_PAGES = 3;
// Proposed bounds on what the model reads, inside the policy's consistency
// caps (300k new input tokens). Anything left out makes the report incomplete.
export const MAX_LINKING_PAGES = 40;
export const MAX_LINKING_BYTES = 600_000;
export const MAX_FINDINGS = 30;
export const TYPES = Object.freeze(["term", "step", "label"]);
const MAX_TEXT = 1000;
const MAX_QUOTE = 300;
const MAX_SUMMARY = 2000;

const PAGE_ID = /^page_id:\s*["']?([0-9a-f-]{36})["']?\s*$/m;
const REPORT_FIELDS = ["v", "summary", "findings"];
const FINDING_FIELDS = ["id", "type", "problem", "pages"];
const QUOTE_FIELDS = ["path", "quote"];
const EVIDENCE_FIELDS = ["v", "repo", "pr", "sha", "check", "request", "unit", "run_id", "reservation_ids", "status", "reason", "completed_at"];
const START = "<!-- docs-review-section consistency -->";
const END = "<!-- /docs-review-section consistency -->";

// --- When it runs

/**
 * Every changed docs page the PR touches, whatever its status. A rename
 * counts once.
 * @param {{ filename: string }[]} files
 * @returns {string[]}
 */
export function touchedPages(files) {
  return [...new Set((files ?? []).map((f) => f?.filename).filter((p) => PAGE.test(p ?? "")))].sort();
}

/**
 * Whether a review round adds the consistency run: an lv3 PR whatever its page
 * count, or three or more pages at any level. Never without a review level.
 * @param {unknown} level the effective level
 * @param {{ filename: string }[]} files
 * @returns {{ run: boolean, reason: string }}
 */
export function consistencyTrigger(level, files) {
  if (!requiredCoverage(level)) return { run: false, reason: "no review level" };
  const pages = touchedPages(files).length;
  if (level === 3) return { run: true, reason: `lv3 with ${plural(pages, "page")}` };
  if (pages >= MIN_PAGES) return { run: true, reason: `lv${level} with ${plural(pages, "page")}` };
  return { run: false, reason: `lv${level} with ${plural(pages, "page")}` };
}

// --- Inputs without a model

/**
 * A page's URL path, as Starlight builds it from the file path.
 * @param {string} path a repository path under src/content/docs
 */
export function pageUrl(path) {
  const slug = path
    .replace(/^src\/content\/docs\//, "")
    .replace(/\.(md|mdx|mdoc)$/, "")
    .replace(/(^|\/)index$/, "")
    .toLowerCase();
  return slug ? `/${slug}/` : "/";
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A link to `url` in Markdown, MDX or HTML, relative or on docs.kinde.com.
function linkPattern(url) {
  const path = escapeRegExp(url.replace(/\/$/, ""));
  return new RegExp(`(?:[(\\["'\\s<=]|https://docs\\.kinde\\.com)${path}/?(?=[)#?"'\\s>\\]]|$)`, "m");
}

/**
 * The pages on main that link to a changed page, by URL (the old URL too for
 * a moved page) or by page_id in relatedArticles. The model reads them all,
 * so the list is capped; pages left out make the report incomplete.
 * @param {{ path: string, url: string, oldPath?: string | null, oldUrl?: string | null, pageId?: string | null }[]} changed
 * @param {[string, string][]} corpus [path, text] for every page on main
 * @returns {{ linking: { path: string, links: string[] }[], omitted: string[] }}
 */
export function inboundLinks(changed, corpus) {
  const skip = new Set(changed.flatMap((c) => [c.path, c.oldPath].filter(Boolean)));
  const targets = changed.map((c) => ({
    path: c.path,
    urls: [c.url, c.oldUrl].filter((u) => u && u !== "/").map((u) => u.replace(/\/$/, "")),
    pageId: c.pageId ?? null
  }));
  const found = [];
  for (const [path, text] of corpus) {
    if (skip.has(path)) continue;
    const links = targets
      .filter((t) => t.urls.some((u) => text.includes(u) && linkPattern(u).test(text)) || (t.pageId && text.includes(t.pageId)))
      .map((t) => t.path);
    if (links.length) found.push({ path, links, bytes: Buffer.byteLength(text) });
  }
  // Pages linking to more changed pages first, then by path.
  found.sort((a, b) => b.links.length - a.links.length || (a.path < b.path ? -1 : 1));
  const linking = [];
  const omitted = [];
  let bytes = 0;
  for (const f of found) {
    if (linking.length < MAX_LINKING_PAGES && bytes + f.bytes <= MAX_LINKING_BYTES) {
      linking.push({ path: f.path, links: f.links });
      bytes += f.bytes;
    } else omitted.push(f.path);
  }
  return { linking, omitted };
}

/**
 * The redirects object in astro.config.mjs, read as text. Null when there is
 * no readable redirects block.
 * @param {string} text
 * @returns {Map<string, string> | null}
 */
export function parseRedirects(text) {
  const start = /\bredirects\s*:\s*\{/.exec(text ?? "");
  if (!start) return null;
  let depth = 0;
  let end = -1;
  for (let i = start.index + start[0].length - 1; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const block = text.slice(start.index, end);
  const out = new Map();
  // "/from": "/to", or "/from": { status: 301, destination: "/to" }.
  const pair = /(["'])(\/[^"']*)\1\s*:\s*(?:\{[^}]*?\bdestination\s*:\s*)?(["'])(\/[^"']*)\3/g;
  for (const m of block.matchAll(pair)) out.set(slash(m[2]), slash(m[4]));
  return out;
}

const slash = (url) => (url.endsWith("/") || /\.[a-z]+$/.test(url) ? url : `${url}/`);

/**
 * The sidebar's autogenerated directories and explicit links, read as text
 * from src/data/sidebarData.ts. Null when it lists neither.
 * @param {string} text
 * @returns {{ directories: string[], links: string[] } | null}
 */
export function parseSidebar(text) {
  const directories = [...(text ?? "").matchAll(/\bdirectory\s*:\s*["']([^"']+)["']/g)].map((m) => m[1].replace(/^\/|\/$/g, ""));
  const links = [...(text ?? "").matchAll(/\b(?:link|slug)\s*:\s*["']([^"']+)["']/g)].map((m) => slash(m[1].startsWith("/") ? m[1] : `/${m[1]}`));
  return directories.length || links.length ? { directories, links } : null;
}

/**
 * Moved and new pages, checked without a model: a moved page needs a redirect
 * from its old URL to its new one, and a new or moved page needs a sidebar
 * entry (an autogenerated directory that holds it, or an explicit link).
 * A file that could not be read skips its check; the scope records it as incomplete.
 * @param {{ filename: string, status: string, previous_filename?: string }[]} files
 * @param {{ redirects: Map<string, string> | null, sidebar: object | null }} site
 * @returns {{ type: "redirect" | "sidebar", path: string, problem: string }[]}
 */
export function structuralProblems(files, { redirects, sidebar }) {
  const problems = [];
  for (const f of files ?? []) {
    if (!PAGE.test(f?.filename ?? "")) continue;
    const url = pageUrl(f.filename);
    if (redirects && f.status === "renamed" && PAGE.test(f.previous_filename ?? "")) {
      const from = pageUrl(f.previous_filename);
      const to = redirects.get(from);
      if (from !== url && to !== url) {
        problems.push({
          type: "redirect",
          path: f.filename,
          problem: to
            ? `Moved from ${from}, but its redirect goes to ${to}, not ${url}.`
            : `Moved from ${from} with no redirect to ${url} in astro.config.mjs.`
        });
      }
    }
    if (sidebar && (f.status === "added" || f.status === "renamed")) {
      const dir = dirname(f.filename.replace(/^src\/content\/docs\//, "")).toLowerCase();
      const listed =
        sidebar.links.includes(url) ||
        sidebar.directories.some((d) => dir === d.toLowerCase() || dir.startsWith(`${d.toLowerCase()}/`));
      if (!listed) problems.push({ type: "sidebar", path: f.filename, problem: `No sidebar entry shows ${url}.` });
    }
  }
  return problems;
}

/**
 * The consistency input for one round, from review.mjs's trusted record and
 * file list, main's pages and the head's site files.
 * @param {{ trusted: object, files: object[], heads: Record<string, string>,
 *   corpus: [string, string][], astroConfig: string | null, sidebar: string | null }} input
 *   `heads` are the changed pages' text at the head.
 */
export function prepareScope({ trusted, files, heads, corpus, astroConfig, sidebar }) {
  const problems = validateTrusted(trusted);
  if (problems.length) throw new Error(`invalid trusted input: ${problems.join("; ")}`);
  const trigger = consistencyTrigger(trusted.level, files);
  const base = { v: VERSION, run: trigger.run, reason: trigger.reason };
  if (!trigger.run) return base;

  const changed = (files ?? [])
    .filter((f) => PAGE.test(f.filename) && f.status !== "removed")
    .map((f) => ({
      path: f.filename,
      url: pageUrl(f.filename),
      oldPath: f.status === "renamed" ? f.previous_filename ?? null : null,
      oldUrl: f.status === "renamed" && PAGE.test(f.previous_filename ?? "") ? pageUrl(f.previous_filename) : null,
      pageId: PAGE_ID.exec(heads[f.filename] ?? "")?.[1] ?? null
    }));
  const { linking, omitted } = inboundLinks(changed, corpus);
  const redirects = parseRedirects(astroConfig);
  const site = parseSidebar(sidebar);
  const incomplete = [];
  if (omitted.length) incomplete.push(`${plural(omitted.length, "linking page")} not read`);
  if (!redirects) incomplete.push("the redirects in astro.config.mjs could not be read");
  if (!site) incomplete.push("the sidebar data could not be read");
  return {
    ...base,
    changed: changed.map((c) => c.path),
    linking,
    omitted,
    structural: structuralProblems(files, { redirects, sidebar: site }),
    incomplete
  };
}

// --- Model output

/**
 * Validate the consistency job's JSON. Missing, malformed or out-of-scope
 * output rejects the whole report: it is never read as "no disagreements".
 * @param {unknown} raw parsed JSON or the file's text
 * @param {{ changed: string[], linking: { path: string }[] }} scope
 * @returns {{ report: object | null, errors: string[] }}
 */
export function normaliseReport(raw, scope) {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = undefined;
    }
  }
  if (!isObject(raw)) return { report: null, errors: ["the consistency output is not one JSON object"] };
  const changed = new Set(scope?.changed ?? []);
  const readable = new Set([...changed, ...(scope?.linking ?? []).map((l) => l.path)]);
  const errors = unknownFields(raw, REPORT_FIELDS);
  if (raw.v !== VERSION) errors.push(`unrecognised version ${show(raw.v)}`);
  if (!isText(raw.summary, MAX_SUMMARY)) errors.push(`summary must be text of at most ${MAX_SUMMARY} characters`);
  if (!Array.isArray(raw.findings)) errors.push("findings must be a list");
  else {
    if (raw.findings.length > MAX_FINDINGS) errors.push(`findings has more than ${MAX_FINDINGS} entries`);
    const seen = new Set();
    for (const f of raw.findings) errors.push(...findingProblems(f, changed, readable, seen));
  }
  if (errors.length) return { report: null, errors: [...new Set(errors)] };
  return {
    report: {
      v: VERSION,
      summary: raw.summary.trim(),
      findings: raw.findings.map((f) => ({ ...f, problem: f.problem.trim() }))
    },
    errors: []
  };
}

function findingProblems(f, changed, readable, seen) {
  if (!isObject(f)) return ["a finding is not an object"];
  const id = FINDING_ID.test(f.id ?? "") ? f.id : null;
  const at = `${id ?? "a finding"}: `;
  const errors = unknownFields(f, FINDING_FIELDS, at);
  if (!id) errors.push(`finding id must be 1 to 20 letters, digits, - or _, got ${show(f.id)}`);
  else if (seen.has(id)) errors.push(`${id} appears more than once`);
  else seen.add(id);
  if (!TYPES.includes(f.type)) errors.push(`${at}type must be one of ${TYPES.join(", ")}, got ${show(f.type)}`);
  if (!isText(f.problem, MAX_TEXT)) errors.push(`${at}problem must be text of at most ${MAX_TEXT} characters`);
  if (!Array.isArray(f.pages)) return [...errors, `${at}pages must be a list`];
  const paths = new Set();
  for (const p of f.pages) {
    if (!isObject(p)) {
      errors.push(`${at}a page is not an object`);
      continue;
    }
    errors.push(...unknownFields(p, QUOTE_FIELDS, at));
    if (!readable.has(p.path)) errors.push(`${at}${show(p.path)} is not a page in the input`);
    else if (paths.has(p.path)) errors.push(`${at}${p.path} appears more than once`);
    else paths.add(p.path);
    if (!isText(p.quote, MAX_QUOTE)) errors.push(`${at}each page needs a quote of at most ${MAX_QUOTE} characters`);
  }
  if (paths.size < 2) errors.push(`${at}a disagreement names at least two pages`);
  if (![...paths].some((p) => changed.has(p))) errors.push(`${at}a disagreement involves a changed page`);
  return errors;
}

// --- Building the result

/**
 * Build the docs-consistency Evidence and the report section.
 * @param {{ trusted: object, scope: object, job: object | null, now?: () => string }} input
 *   `job` is { state, reason, reservation_id, output, attempt } as for review.mjs.
 * @returns {{ evidence: object, findings: object[], structural: object[], summary: string | null, section: string }}
 */
export function buildConsistency({ trusted, scope, job, now = () => new Date().toISOString() }) {
  const problems = validateTrusted(trusted);
  if (problems.length) throw new Error(`invalid trusted input: ${problems.join("; ")}`);
  if (!scope?.run) throw new Error("this round has no consistency run");
  const structural = scope.structural ?? [];
  const incomplete = scope.incomplete ?? [];
  const reservations = [];

  const finish = (status, reason, findings = [], summary = null) => {
    const evidence = {
      v: VERSION,
      repo: trusted.repo,
      pr: trusted.pr,
      sha: trusted.sha,
      check: CHECK,
      request: trusted.request,
      unit: "pr",
      run_id: trusted.run_id,
      reservation_ids: [...reservations],
      status,
      reason,
      completed_at: status === "pass" || status === "fail" ? now() : null
    };
    const result = { evidence, findings, structural, summary };
    return { ...result, section: renderSection(result, { round: trusted.round, scope }) };
  };

  if (!isObject(job)) return finish("missing", "the consistency run did not run");
  const why = job.reason ? `: ${job.reason}` : "";
  if (job.state === "queued") return finish("pending", "the consistency run is queued");
  if (job.state !== "allowed") return finish("missing", `the consistency run did not run${why}`);
  if (job.reservation_id) reservations.push(job.reservation_id);
  const unverified = verifyAttempt(job.attempt ?? null, job.reservation_id || null);
  if (unverified.length) return finish("missing", `consistency result discarded: ${unverified.join("; ")}`);
  const { report, errors } = normaliseReport(job.output, scope);
  if (!report) return finish("missing", `consistency output rejected: ${errors.join("; ")}`);

  const found = [];
  if (report.findings.length) found.push(plural(report.findings.length, "disagreement"));
  if (structural.length) {
    found.push(`${structural.length} missing ${structural.length === 1 ? "redirect or sidebar entry" : "redirects or sidebar entries"}`);
  }
  const gaps = incomplete.length ? `incomplete: ${incomplete.join("; ")}` : "";
  if (found.length) return finish("fail", [found.join(", "), gaps].filter(Boolean).join("; "), report.findings, report.summary);
  // A report that could not read everything is never a pass.
  if (gaps) return finish("missing", `${gaps}; no disagreements in what was read`, [], report.summary);
  return finish("pass", "no disagreements", [], report.summary);
}

// --- Rendering

/**
 * The consistency section of the reviewer's one summary comment.
 * @param {{ evidence: object, findings: object[], structural: object[], summary: string | null }} result
 * @param {{ round: number, scope: object }} info
 */
export function renderSection({ evidence, findings, structural, summary }, { round, scope }) {
  const { status, reason } = evidence;
  const done = status === "pass" || status === "fail";
  const word = done ? status : status === "pending" ? "pending" : "did not run";
  const lines = [START, `#### Consistency across linked pages, round ${round}: ${word}`, ""];
  lines.push(
    `Head \`${evidence.sha.slice(0, 12)}\`. Read ${plural(scope.changed?.length ?? 0, "changed page")} and ${plural(scope.linking?.length ?? 0, "page")} linking to them.`
  );
  if (done) lines.push(`Result: ${reason}.`);
  else lines.push(`The report is missing: ${sanitise(reason)}. This is not a pass.`);
  if (summary) lines.push("", sanitise(summary));
  if (findings.length) {
    lines.push("", "Disagreements:");
    for (const f of findings) {
      const pages = f.pages.map((p) => `\`${p.path}\` ("${sanitise(p.quote)}")`).join(", ");
      lines.push(`- **${f.type[0].toUpperCase()}${f.type.slice(1)}**: ${sanitise(f.problem)} ${pages}`);
    }
  }
  if (structural.length) {
    lines.push("", "Moved and new pages:");
    for (const s of structural) lines.push(`- \`${s.path}\`: ${s.problem}`);
  }
  if (scope.omitted?.length) lines.push("", `Not read: ${scope.omitted.map((p) => `\`${p}\``).join(", ")}.`);
  lines.push(END);
  return lines.join("\n");
}

// --- Checking evidence

/**
 * Check a docs-consistency Evidence record.
 * @returns {string[]} problems, empty when valid
 */
export function validateConsistencyEvidence(e) {
  if (!isObject(e)) return ["the evidence is not an object"];
  const errors = unknownFields(e, EVIDENCE_FIELDS);
  if (e.v !== VERSION) errors.push(`unrecognised version ${show(e.v)}`);
  if (!REPO.test(e.repo ?? "") || !isPositive(e.pr) || !SHA.test(e.sha ?? "")) errors.push("repo, pr or sha is malformed");
  if (e.check !== CHECK) errors.push(`check must be ${CHECK}, got ${show(e.check)}`);
  if (!REQUEST.test(e.request ?? "")) errors.push(`request is malformed: ${show(e.request)}`);
  if (e.unit !== "pr") errors.push("unit must be pr");
  if (!RUN_ID.test(e.run_id ?? "")) errors.push("run_id must be an Actions run ID");
  const rids = Array.isArray(e.reservation_ids) && e.reservation_ids.every((r) => isText(r));
  if (!rids) errors.push("reservation_ids must be a list of reservation IDs");
  if (!STATUSES.includes(e.status)) errors.push(`status is not a known status: ${show(e.status)}`);
  if (typeof e.reason !== "string") errors.push("reason must be text");
  const timeOk = e.completed_at === null || (typeof e.completed_at === "string" && !Number.isNaN(Date.parse(e.completed_at)));
  if (!timeOk) errors.push("completed_at must be null or a UTC time");
  if (e.status === "pass" || e.status === "fail") {
    if (rids && e.reservation_ids.length !== 1) errors.push(`a ${e.status} needs exactly one paid consistency attempt`);
    if (e.completed_at === null) errors.push(`a ${e.status} needs completed_at`);
  }
  return errors;
}

/**
 * The ledger-side check for the publisher in front of POST /v1/results (C7):
 * the evidence's attempt is a settled, successful consistency run on this
 * head with every call on the pinned model. `runs` come from the ledger.
 * @param {object} evidence
 * @param {object[]} runs contract `Run` records
 * @returns {string[]} problems, empty when verified
 */
export function verifyConsistencySettlements(evidence, runs) {
  const errors = validateConsistencyEvidence(evidence);
  if (errors.length) return errors;
  for (const rid of evidence.reservation_ids) {
    const run = (runs ?? []).find((r) => r?.reservation_id === rid);
    if (!run) {
      errors.push(`${rid} has no ledger run`);
      continue;
    }
    if (run.repo !== evidence.repo || run.pr !== evidence.pr || run.sha !== evidence.sha) errors.push(`${rid} ran on another head`);
    if (run.kind !== KIND) errors.push(`${rid}: a ${run.kind} run cannot supply docs-consistency evidence`);
    if (run.requested_model !== PINNED_MODEL) errors.push(`${rid} requested ${run.requested_model}`);
    if (evidence.status === "pass" || evidence.status === "fail") {
      const attempt = { reservation_id: rid, prompt_revision: run.prompt_revision, settlement: run.settlement };
      errors.push(...verifyAttempt(attempt, rid).map((p) => `${rid}: ${p}`));
    }
  }
  return [...new Set(errors)];
}

// --- GitHub

/**
 * Put the report in the reviewer's one summary comment, replacing this
 * section from an earlier round. Nothing is posted for a closed PR or a moved
 * head.
 * @param {{ evidence: object, section: string }} result
 * @param {{ rest: Function }} gh
 * @param {{ botLogin: string }} options
 */
export async function publishConsistency(result, gh, { botLogin }) {
  const { repo, pr, sha } = result.evidence;
  const pull = await gh.rest("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull?.state !== "open") return { action: "skip", reason: "the PR is not open" };
  if (pull.head?.sha !== sha) return { action: "skip", reason: "the PR head moved: the result is stale" };
  const existing = await summaryComment(gh, repo, pr, botLogin);
  const comment = existing
    ? await gh.rest("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body: withSection(existing.body, result.section) })
    : await gh.rest("POST", `/repos/${repo}/issues/${pr}/comments`, { body: `${MARKER}\n${result.section}` });
  return { action: "published", evidence: result.evidence, comment_id: comment?.id ?? null };
}

// A site file at the head as text, or null when it cannot be read.
const siteFile = (gh, repo, sha, path) => pageText(gh, repo, sha, path).catch(() => null);

// Every page under main's src/content/docs, as [repository path, text].
function readCorpus(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const path = `src/content/docs/${relative(dir, full).split("\\").join("/")}`;
        if (PAGE.test(path)) out.push([path, readFileSync(full, "utf8")]);
      }
    }
  };
  walk(dir);
  return out;
}

// --- CLI, for docs-review.yml

const FLAGS = ["input", "content", "out", "trusted", "scope", "dir", "state", "reason", "reservation", "result", "bot-login"];

export async function main(argv, env, gh = null) {
  const [command, ...rest] = argv;
  const a = parseArgs({ args: rest, options: Object.fromEntries(FLAGS.map((f) => [f, { type: "string" }])), strict: true }).values;
  if (command === "prepare") {
    // review.mjs prepare wrote trusted.json, diff.json and pages/ into --input.
    const trusted = readJson(join(a.input, "trusted.json"));
    const files = readJson(join(a.input, "diff.json"));
    if (!isObject(trusted) || !Array.isArray(files)) throw new Error("no trusted.json and diff.json from review.mjs prepare");
    let scope = { v: VERSION, ...consistencyTrigger(trusted.level, files) };
    let corpus = [];
    if (scope.run) {
      const client = gh ?? githubClient(env);
      const heads = Object.fromEntries(Object.keys(trusted.pages ?? {}).map((p) => [p, readText(join(a.input, "pages", p)) ?? ""]));
      const [astroConfig, sidebar] = await Promise.all([
        siteFile(client, trusted.repo, trusted.sha, "astro.config.mjs"),
        siteFile(client, trusted.repo, trusted.sha, "src/data/sidebarData.ts")
      ]);
      corpus = readCorpus(a.content);
      scope = prepareScope({ trusted, files, heads, corpus, astroConfig, sidebar });
    }
    write(join(a.out, "scope.json"), JSON.stringify(scope, null, 2));
    const texts = new Map(corpus);
    for (const { path } of scope.linking ?? []) write(join(a.out, "linking", path), texts.get(path));
    setOutput(env, { run: scope.run, reason: scope.reason });
    process.stdout.write(`docs-consistency prepare: ${scope.run ? `run (${scope.reason}, ${plural(scope.linking.length, "linking page")})` : `no run (${scope.reason})`}\n`);
    return 0;
  }
  if (command === "build") {
    const dir = a.dir;
    const attempt = dir ? readJson(join(dir, "attempt.json")) : null;
    const job = a.state
      ? { state: a.state, reason: a.reason ?? "", reservation_id: a.reservation ?? "", output: dir ? readText(join(dir, "consistency-output.json")) : undefined, attempt }
      : null;
    const result = buildConsistency({ trusted: readJson(a.trusted), scope: readJson(a.scope), job });
    write(a.out, JSON.stringify(result, null, 2));
    process.stdout.write(`docs-consistency: ${result.evidence.status} (${result.evidence.reason})\n`);
    return 0;
  }
  if (command === "publish") {
    const out = await publishConsistency(readJson(a.result), gh ?? githubClient(env), { botLogin: a["bot-login"] });
    setOutput(env, { published: out.action === "published" });
    if (out.action !== "published") {
      process.stdout.write(`docs-consistency: nothing posted, ${out.reason}\n`);
      return 0;
    }
    write(a.out, JSON.stringify(out.evidence, null, 2));
    process.stdout.write(`docs-consistency: posted, ${out.evidence.status} (${out.evidence.reason})\n`);
    return 0;
  }
  process.stderr.write("usage: consistency.mjs prepare|build|publish --option value ...\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => (process.exitCode = code),
    (err) => {
      process.stderr.write(`docs-consistency: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
