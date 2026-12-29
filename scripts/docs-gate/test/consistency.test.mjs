// Row C3: the consistency reviewer's trigger, inputs, Opus-only evidence and
// report (specs/07-consistency-reviewer.md). Fixtures stand in for Opus
// output and for GitHub: no model, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECK,
  KIND,
  MAX_LINKING_PAGES,
  touchedPages,
  consistencyTrigger,
  pageUrl,
  inboundLinks,
  parseRedirects,
  parseSidebar,
  structuralProblems,
  prepareScope,
  normaliseReport,
  buildConsistency,
  validateConsistencyEvidence,
  verifyConsistencySettlements,
  publishConsistency,
  main
} from "../consistency.mjs";
import { MARKER, buildResult, publish, commentableLines, previousReview } from "../review.mjs";
import { policy, setup, allowed, opus, sha as shaOf } from "../../docs-ai-gate/worker/test/harness.mjs";
import { settle, meteredMicros } from "../../docs-ai-gate/worker/settle.mjs";
import { KIND_WORKFLOWS } from "../../docs-ai-gate/worker/routes.mjs";

const refused = (res, reason) => assert.deepEqual(res, { state: "refused", reason });

const FIX = fileURLToPath(new URL("./fixtures/consistency/", import.meta.url));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = (name) => readFileSync(join(FIX, name), "utf8");
const CONTENT = join(FIX, "content");

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const NOW = "2026-12-18T03:04:05.000Z";
const PROMPT = `sha256:${"c".repeat(64)}`;
const PLANS = "src/content/docs/billing/plans.mdx";
const UPGRADE = "src/content/docs/billing/upgrade.mdx";
const SSO = "src/content/docs/authenticate/sso.mdx";
const GUIDE = "src/content/docs/authenticate/sso-guide.mdx";
const FIRST = "src/content/docs/get-started/first-steps.md";

const page = (filename, status = "modified", o = {}) => ({ filename, status, patch: "@@ -1,1 +1,2 @@\n a\n+b", ...o });

// Every page in the fixture corpus, as [repository path, text].
const corpus = () => {
  const out = [];
  for (const dir of readdirSync(CONTENT)) {
    for (const name of readdirSync(join(CONTENT, dir))) out.push([`src/content/docs/${dir}/${name}`, readFileSync(join(CONTENT, dir, name), "utf8")]);
  }
  return out;
};
const text = (path) => readFileSync(join(CONTENT, path.replace("src/content/docs/", "")), "utf8");

const trusted = (files, o = {}) => ({
  v: 1,
  repo: "kinde-oss/documentation",
  pr: 912,
  sha: SHA,
  request: "auto",
  round: 1,
  run_id: "7001",
  level: 3,
  pages: commentableLines(files),
  ...o
});

const scopeFor = (files, o = {}) => {
  const t = trusted(files, o);
  const heads = Object.fromEntries(Object.keys(t.pages).map((p) => [p, text(p)]));
  return { t, scope: prepareScope({ trusted: t, files, heads, corpus: corpus(), astroConfig: fixture("astro-config.txt"), sidebar: fixture("sidebar-data.txt") }) };
};

const attempt = (rid, o = {}) => ({
  reservation_id: rid,
  prompt_revision: PROMPT,
  settlement: { reservation_id: rid, used_usd_micros: 20000, calls: [opus()], outcome: "succeeded", ...o }
});
const job = (rid, output, o = {}) => ({ state: "allowed", reason: "", reservation_id: rid, output, attempt: attempt(rid), ...o });
const build = (t, scope, j) => buildConsistency({ trusted: t, scope, job: j, now: () => NOW });

// --- When it runs

test("an lv3 PR touching two pages runs it", () => {
  assert.deepEqual(consistencyTrigger(3, [page(PLANS), page(SSO)]), { run: true, reason: "lv3 with 2 pages" });
  assert.equal(consistencyTrigger(3, [page(PLANS)]).run, true, "whatever its page count");
});

test("an lv2 PR touching three pages runs it, and two pages do not", () => {
  assert.deepEqual(consistencyTrigger(2, [page(PLANS), page(SSO), page(FIRST)]), { run: true, reason: "lv2 with 3 pages" });
  assert.deepEqual(consistencyTrigger(2, [page(PLANS), page(SSO), page("scripts/build.mjs")]), { run: false, reason: "lv2 with 2 pages" });
  assert.equal(consistencyTrigger(1, [page(PLANS), page(SSO), page(FIRST)]).run, true, "three pages at any level");
  // Only the lv3 row asks for the report: lv4 with two pages does not run it.
  assert.equal(consistencyTrigger(4, [page(PLANS), page(SSO)]).run, false);
  for (const level of [null, "site", 0, 7]) assert.equal(consistencyTrigger(level, [page(PLANS), page(SSO), page(FIRST)]).run, false);
});

test("removed and renamed pages count as touched, a rename once", () => {
  const files = [page(PLANS, "removed"), page(SSO, "renamed", { previous_filename: "src/content/docs/authenticate/sso-old.mdx" }), page(FIRST, "added")];
  assert.deepEqual(touchedPages(files), [SSO, PLANS, FIRST].sort());
  assert.equal(consistencyTrigger(2, files).run, true);
});

// --- Inputs without a model

test("page URLs follow the file path", () => {
  assert.equal(pageUrl(PLANS), "/billing/plans/");
  assert.equal(pageUrl("src/content/docs/testing/index.mdx"), "/testing/");
  assert.equal(pageUrl("src/content/docs/index.mdx"), "/");
  assert.equal(pageUrl("src/content/docs/Build/Org.md"), "/build/org/");
});

test("linking pages are found by relative and absolute URL and by page_id, not by a longer URL", () => {
  const changed = [
    { path: PLANS, url: "/billing/plans/", pageId: null },
    { path: SSO, url: "/authenticate/sso/", pageId: "33333333-3333-4333-8333-333333333333" }
  ];
  const { linking, omitted } = inboundLinks(changed, corpus());
  assert.deepEqual(linking, [
    { path: GUIDE, links: [SSO] },
    { path: UPGRADE, links: [PLANS] },
    { path: FIRST, links: [PLANS] }
  ]);
  assert.deepEqual(omitted, []);
  // first-steps also links to /billing/plans-faq/, which is not /billing/plans/.
  assert.deepEqual(inboundLinks([{ path: "src/content/docs/billing/plans-faq.mdx", url: "/billing/plans-faq/" }], [[UPGRADE, text(UPGRADE)]]).linking, []);
  // A moved page is found by its old URL too, and its old file is not a linking page.
  const moved = inboundLinks([{ path: "src/content/docs/billing/pricing.mdx", url: "/billing/pricing/", oldPath: PLANS, oldUrl: "/billing/plans/" }], corpus());
  assert.deepEqual(moved.linking.map((l) => l.path), [UPGRADE, FIRST]);
});

test("more linking pages than the model may read are listed as omitted", () => {
  const many = Array.from({ length: MAX_LINKING_PAGES + 2 }, (_, i) => [`src/content/docs/x/p${String(i).padStart(2, "0")}.md`, "See [plans](/billing/plans/)."]);
  const { linking, omitted } = inboundLinks([{ path: PLANS, url: "/billing/plans/" }], many);
  assert.equal(linking.length, MAX_LINKING_PAGES);
  assert.deepEqual(omitted, ["src/content/docs/x/p40.md", "src/content/docs/x/p41.md"]);
});

test("redirects and the sidebar are read as text from the head's files", () => {
  const redirects = parseRedirects(fixture("astro-config.txt"));
  assert.equal(redirects.get("/billing/old-pricing/"), "/billing/pricing/");
  assert.equal(redirects.get("/authenticate/sso-old/"), "/authenticate/elsewhere/");
  assert.equal(parseRedirects("export default {}"), null);
  const objectForm = parseRedirects(`redirects: { "/a/": { status: 301, destination: "/b/" }, "/c": "/d" }`);
  assert.deepEqual([...objectForm], [["/a/", "/b/"], ["/c/", "/d/"]]);
  // An unreadable file skips its check instead of flagging every page.
  const moved = page("src/content/docs/get-started/moved.mdx", "renamed", { previous_filename: PLANS });
  assert.deepEqual(structuralProblems([moved], { redirects: null, sidebar: null }), []);
  assert.deepEqual(parseSidebar(fixture("sidebar-data.txt")), { directories: ["billing", "authenticate/sso"], links: ["/testing/"] });
  assert.equal(parseSidebar(""), null);
  // The real files parse.
  assert.ok(parseRedirects(readFileSync(join(root, "astro.config.mjs"), "utf8")).size > 10);
  assert.ok(parseSidebar(readFileSync(join(root, "src/data/sidebarData.ts"), "utf8")).directories.length > 10);
});

test("a renamed page with no redirect is flagged", () => {
  const site = { redirects: parseRedirects(fixture("astro-config.txt")), sidebar: parseSidebar(fixture("sidebar-data.txt")) };
  const renamed = page("src/content/docs/billing/pricing-plans.mdx", "renamed", { previous_filename: PLANS });
  assert.deepEqual(structuralProblems([renamed], site), [
    { type: "redirect", path: renamed.filename, problem: "Moved from /billing/plans/ with no redirect to /billing/pricing-plans/ in astro.config.mjs." }
  ]);
  // With the redirect the PR adds, nothing is flagged.
  const fixed = { ...site, redirects: new Map([["/billing/plans/", "/billing/pricing-plans/"]]) };
  assert.deepEqual(structuralProblems([renamed], fixed), []);
  // A redirect to somewhere else is flagged.
  const wrong = page("src/content/docs/authenticate/sso/new.mdx", "renamed", { previous_filename: "src/content/docs/authenticate/sso-old.mdx" });
  assert.match(structuralProblems([wrong], site)[0].problem, /redirect goes to \/authenticate\/elsewhere\/, not \/authenticate\/sso\/new\//);
  // An extension change keeps the URL: no redirect needed.
  assert.deepEqual(structuralProblems([page(PLANS, "renamed", { previous_filename: PLANS.replace(".mdx", ".md") })], site), []);
});

test("a new page with no sidebar entry is flagged", () => {
  const site = { redirects: new Map(), sidebar: parseSidebar(fixture("sidebar-data.txt")) };
  const orphan = page("src/content/docs/get-started/new-page.mdx", "added");
  assert.deepEqual(structuralProblems([orphan], site), [
    { type: "sidebar", path: orphan.filename, problem: "No sidebar entry shows /get-started/new-page/." }
  ]);
  // An autogenerated directory holds pages in its subdirectories, and an explicit link counts.
  assert.deepEqual(structuralProblems([page("src/content/docs/billing/plans/annual.mdx", "added")], site), []);
  assert.deepEqual(structuralProblems([page("src/content/docs/testing/index.mdx", "added")], site), []);
  // authenticate/sso is listed, authenticate itself is not.
  assert.equal(structuralProblems([page("src/content/docs/authenticate/mfa.mdx", "added")], site).length, 1);
  // A modified page is not checked.
  assert.deepEqual(structuralProblems([page("src/content/docs/get-started/new-page.mdx")], site), []);
});

test("the scope lists changed and linking pages, structural problems and anything unread", () => {
  const files = [page(PLANS), page(SSO), page("src/content/docs/get-started/new-page.mdx", "added")];
  const t = trusted(files);
  const heads = { [PLANS]: text(PLANS), [SSO]: text(SSO), "src/content/docs/get-started/new-page.mdx": "---\ntitle: New\n---\n" };
  const scope = prepareScope({ trusted: t, files, heads, corpus: corpus(), astroConfig: null, sidebar: fixture("sidebar-data.txt") });
  assert.equal(scope.run, true);
  assert.deepEqual(scope.changed, [PLANS, SSO, "src/content/docs/get-started/new-page.mdx"]);
  assert.deepEqual(scope.linking.map((l) => l.path), [GUIDE, UPGRADE, FIRST]);
  assert.deepEqual(scope.structural.map((s) => s.type), ["sidebar"]);
  assert.deepEqual(scope.incomplete, ["the redirects in astro.config.mjs could not be read"]);
  // No run: nothing else is gathered.
  assert.deepEqual(prepareScope({ trusted: trusted(files, { level: 2 }), files: files.slice(0, 2), heads, corpus: [] }), { v: 1, run: false, reason: "lv2 with 2 pages" });
});

// --- Fixture pairs

test("a linked pair with one conflicting plan name gives one finding naming both pages", () => {
  const files = [page(PLANS)];
  const { t, scope } = scopeFor(files);
  assert.deepEqual(scope.linking.map((l) => l.path), [UPGRADE, FIRST]);
  const result = build(t, scope, job("r_c", fixture("conflict-output.json")));
  assert.equal(result.evidence.status, "fail");
  assert.equal(result.evidence.reason, "1 disagreement");
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.findings[0].pages.map((p) => p.path), [PLANS, UPGRADE]);
  assert.match(result.section, /Kinde Plus on one page and Kinde Pro on the other/);
  assert.deepEqual(validateConsistencyEvidence(result.evidence), []);
});

test("a matching linked pair gives no finding and passes", () => {
  const { t, scope } = scopeFor([page(SSO)]);
  assert.deepEqual(scope.linking, [{ path: GUIDE, links: [SSO] }], "found through relatedArticles");
  const result = build(t, scope, job("r_m", fixture("clean-output.json")));
  assert.equal(result.evidence.status, "pass");
  assert.equal(result.evidence.reason, "no disagreements");
  assert.equal(result.evidence.completed_at, NOW);
  assert.deepEqual(result.findings, []);
});

test("structural problems fail the report even when the pages agree", () => {
  const files = [page(SSO), page("src/content/docs/get-started/new-page.mdx", "added")];
  const t = trusted(files);
  const scope = prepareScope({ trusted: t, files, heads: { [SSO]: text(SSO) }, corpus: corpus(), astroConfig: fixture("astro-config.txt"), sidebar: fixture("sidebar-data.txt") });
  const result = build(t, scope, job("r_s", fixture("clean-output.json")));
  assert.equal(result.evidence.status, "fail");
  assert.equal(result.evidence.reason, "1 missing redirect or sidebar entry");
  assert.match(result.section, /No sidebar entry shows \/get-started\/new-page\//);
});

test("truncated input is recorded as incomplete and never passes", () => {
  const { t, scope } = scopeFor([page(SSO)]);
  const truncated = { ...scope, omitted: ["src/content/docs/x/p40.md"], incomplete: ["1 linking page not read"] };
  const clean = build(t, truncated, job("r_t", fixture("clean-output.json")));
  assert.equal(clean.evidence.status, "missing");
  assert.equal(clean.evidence.reason, "incomplete: 1 linking page not read; no disagreements in what was read");
  assert.match(clean.section, /Not read: `src\/content\/docs\/x\/p40\.md`/);
  const { scope: plans } = scopeFor([page(PLANS)]);
  const found = build(t, { ...plans, incomplete: ["1 linking page not read"] }, job("r_t", fixture("conflict-output.json")));
  assert.equal(found.evidence.status, "fail");
  assert.equal(found.evidence.reason, "1 disagreement; incomplete: 1 linking page not read");
});

// --- Model output and Opus evidence

test("malformed or out-of-scope output is rejected, never read as no disagreements", () => {
  const { scope } = scopeFor([page(PLANS)]);
  const good = JSON.parse(fixture("conflict-output.json"));
  const f = good.findings[0];
  const withFinding = (o) => ({ ...good, findings: [{ ...f, ...o }] });
  const cases = [
    ["not json", /not one JSON object/],
    [{ ...good, v: 2 }, /unrecognised version/],
    [{ ...good, extra: 1 }, /unknown field extra/],
    [{ ...good, findings: undefined }, /findings must be a list/],
    [withFinding({ type: "style" }), /type must be one of term, step, label/],
    [withFinding({ pages: [f.pages[0]] }), /at least two pages/],
    [withFinding({ pages: [f.pages[0], { path: "src/content/docs/other.mdx", quote: "x" }] }), /not a page in the input/],
    [withFinding({ pages: [f.pages[1], { path: FIRST, quote: "plans" }] }), /involves a changed page/],
    [withFinding({ pages: [f.pages[0], { path: UPGRADE, quote: "" }] }), /needs a quote/],
    [{ ...good, findings: [f, f] }, /C1 appears more than once/]
  ];
  for (const [raw, error] of cases) {
    const out = normaliseReport(raw, scope);
    assert.equal(out.report, null, JSON.stringify(raw));
    assert.match(out.errors.join("; "), error);
  }
  assert.deepEqual(normaliseReport(fixture("conflict-output.json"), scope).errors, []);
});

test("only a settled Opus attempt counts: anything else is discarded and missing", () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const output = fixture("conflict-output.json");
  const cases = [
    [job("r_1", output, { attempt: attempt("r_1", { calls: [opus({ model_id: "claude-sonnet-5" })] }) }), /a call came from claude-sonnet-5/],
    [job("r_1", output, { attempt: attempt("r_1", { outcome: "failed" }) }), /settled as "failed"/],
    [job("r_1", output, { attempt: attempt("r_1", { calls: null }) }), /usage is unknown/],
    [job("r_1", output, { attempt: attempt("r_other") }), /not the reservation this job made/],
    [job("r_1", output, { attempt: null }), /no attempt record/]
  ];
  for (const [j, reason] of cases) {
    const { evidence, findings } = build(t, scope, j);
    assert.equal(evidence.status, "missing");
    assert.match(evidence.reason, reason);
    assert.deepEqual(findings, [], "discarded output is never shown");
    assert.deepEqual(evidence.reservation_ids, ["r_1"], "the paid attempt is still recorded");
  }
});

test("a refused, timed-out or absent run is a missing report; a queued one is pending", () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const refusedRun = build(t, scope, { state: "refused", reason: "pr-limit" });
  assert.equal(refusedRun.evidence.status, "missing");
  assert.equal(refusedRun.evidence.reason, "the consistency run did not run: pr-limit");
  assert.match(refusedRun.section, /The report is missing: .*This is not a pass\./);
  assert.equal(build(t, scope, null).evidence.status, "missing");
  const timedOut = build(t, scope, job("r_1", undefined, { attempt: attempt("r_1", { outcome: "timed-out" }) }));
  assert.equal(timedOut.evidence.status, "missing");
  const queued = build(t, scope, { state: "queued", reason: "" });
  assert.equal(queued.evidence.status, "pending");
  assert.equal(queued.evidence.completed_at, null);
  for (const r of [refusedRun, timedOut, queued]) assert.deepEqual(validateConsistencyEvidence(r.evidence), []);
});

test("the ledger's runs must show one settled Opus consistency attempt on the head", () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const { evidence } = build(t, scope, job("r_1", fixture("conflict-output.json")));
  const run = (o = {}) => ({
    v: 1, repo: t.repo, pr: t.pr, sha: SHA, kind: KIND, request: "auto", unit: "pr", attempt: 1, actor: null, round: 1,
    reservation_id: "r_1", requested_model: "claude-opus-5-5", prompt_revision: PROMPT,
    settlement: attempt("r_1").settlement, ...o
  });
  assert.deepEqual(verifyConsistencySettlements(evidence, [run()]), []);
  assert.match(verifyConsistencySettlements(evidence, []).join(), /r_1 has no ledger run/);
  assert.match(verifyConsistencySettlements(evidence, [run({ kind: "review" })]).join(), /a review run cannot supply docs-consistency evidence/);
  assert.match(verifyConsistencySettlements(evidence, [run({ sha: OLD })]).join(), /ran on another head/);
  assert.match(verifyConsistencySettlements(evidence, [run({ settlement: attempt("r_1", { calls: [opus({ model_id: "claude-other-1" })] }).settlement })]).join(), /claude-other-1/);
  assert.match(verifyConsistencySettlements(evidence, [run({ settlement: null })]).join(), /not settled/);
  assert.match(validateConsistencyEvidence({ ...evidence, check: "docs-review" }).join(), /check must be docs-consistency/);
  assert.match(validateConsistencyEvidence({ ...evidence, reservation_ids: [] }).join(), /exactly one paid consistency attempt/);
  assert.match(validateConsistencyEvidence({ ...evidence, review: {} }).join(), /unknown field review/);
});

// --- Rounds and charges

test("no second round is charged: the consistency run joins the review's round", async () => {
  const { db, go, opts } = setup();
  const WRITER = { id: "2002", group: "writer" };
  const req = (kind, round, request) => ({
    v: 1, repo: "kinde-oss/documentation", pr: 40, sha: shaOf(40), kind, request, unit: "pr", attempt: 1,
    actor: request === "auto" ? null : WRITER.id, round
  });
  const as = (request) => ({ author: WRITER, requester: request === "auto" ? null : { id: WRITER.id, giant: false } });
  const rounds = async () => (await db.prepare("SELECT COUNT(*) AS n FROM rounds").first()).n;
  const finish = (rid) => settle(db, policy, { reservation_id: rid, used_usd_micros: meteredMicros(policy.pricing, [opus()]), calls: [opus()], outcome: "succeeded" }, opts);
  // An approved writer's three rounds, each with a review and a consistency run.
  for (const [n, request] of [[1, "auto"], [2, "comment:1"], [3, "comment:2"]]) {
    const review = allowed(await go(req("review", n, request), as(request)));
    const consistency = allowed(await go(req("consistency", n, request), as(request)));
    assert.equal(await rounds(), n, `round ${n} is counted once`);
    await finish(review.reservation_id);
    await finish(consistency.reservation_id);
  }
  // The rounds the writer used are the three reviews, not six.
  const opened = (await db.prepare("SELECT opened_by FROM rounds ORDER BY round").all()).results.map((r) => r.opened_by);
  assert.deepEqual(opened, ["auto", "comment:1", "comment:2"]);
  // A fourth round, consistency included, needs review-again.
  refused(await go(req("consistency", 4, "comment:3"), as("comment:3")), "counter-limit");
  // One consistency run per round: a second request coalesces.
  refused(await go(req("consistency", 3, "comment:2"), as("comment:2")), "already-ran");
  // A queued consistency run is dispatched back to docs-review.yml.
  assert.equal(KIND_WORKFLOWS.consistency, "docs-review.yml");
});

// --- Publishing

function fakeGitHub({ head = SHA, state = "open", comments = [], files = {} } = {}) {
  const calls = [];
  let next = 900;
  const rest = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path === "/repos/kinde-oss/documentation/pulls/912") return { state, head: { sha: head } };
    if (method === "GET" && path.startsWith("/repos/kinde-oss/documentation/issues/912/comments")) return comments;
    if (method === "GET" && path.startsWith("/repos/kinde-oss/documentation/contents/")) {
      const file = files[path.split("?")[0].replace("/repos/kinde-oss/documentation/contents/", "")];
      if (!file) throw new Error(`GET ${path}: 404`);
      return { encoding: "base64", content: Buffer.from(file).toString("base64") };
    }
    if (method === "PATCH") return { id: Number(path.split("/").pop()) };
    if (method === "POST" && path === "/repos/kinde-oss/documentation/issues/912/comments") return { id: next++ };
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { gh: { rest, graphql: async () => ({ repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } }) }, calls };
}

const BOT = { botLogin: "github-actions[bot]" };

test("the report goes into the reviewer's one summary comment, replacing its last section", async () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const result = build(t, scope, job("r_c", fixture("conflict-output.json")));
  const body = `${MARKER}\n### Claude review, round 1: pass\n\n<!-- docs-review-state {"round":1,"sha":"${SHA}","coverage":["language","logic","challenge"]} -->`;
  const { gh, calls } = fakeGitHub({ comments: [{ id: 555, user: { login: "github-actions[bot]" }, body }] });
  const out = await publishConsistency(result, gh, BOT);
  assert.equal(out.action, "published");
  const patched = calls.find((c) => c.method === "PATCH");
  assert.equal(patched.path, "/repos/kinde-oss/documentation/issues/comments/555");
  assert.ok(patched.body.body.startsWith(body), "the review summary is kept");
  assert.match(patched.body.body, /Consistency across linked pages, round 1: fail/);
  assert.equal(previousReview(patched.body.body).round, 1, "the review state still reads");

  // A later round replaces the section rather than adding another.
  const later = build(trusted([page(SSO)], { round: 2 }), scopeFor([page(SSO)]).scope, job("r_d", fixture("clean-output.json")));
  const again = fakeGitHub({ comments: [{ id: 555, user: { login: "github-actions[bot]" }, body: patched.body.body }] });
  await publishConsistency(later, again.gh, BOT);
  const second = again.calls.find((c) => c.method === "PATCH").body.body;
  assert.equal(second.match(/docs-review-section consistency -->/g).length, 2, "one opening and one closing marker");
  assert.match(second, /round 2: pass/);
  assert.doesNotMatch(second, /round 1: fail/);
});

test("the review's next summary keeps the consistency section", async () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const { section } = build(t, scope, job("r_c", fixture("conflict-output.json")));
  const existing = { id: 555, user: { login: "github-actions[bot]" }, body: `${MARKER}\nold review\n\n${section}` };
  const { gh, calls } = fakeGitHub({ comments: [existing] });
  const review = buildResult({ trusted: { ...t, round: 1 }, review: { state: "refused", reason: "paused" } });
  await publish(review, gh, BOT);
  const body = calls.find((c) => c.method === "PATCH").body.body;
  assert.doesNotMatch(body, /old review/);
  assert.ok(body.includes(section));
});

test("with no summary comment yet, one is created; a stale head or closed PR posts nothing", async () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const result = build(t, scope, job("r_c", fixture("conflict-output.json")));
  const fresh = fakeGitHub();
  await publishConsistency(result, fresh.gh, BOT);
  const posted = fresh.calls.find((c) => c.method === "POST");
  assert.ok(posted.body.body.startsWith(`${MARKER}\n<!-- docs-review-section consistency -->`));

  for (const o of [{ head: OLD }, { state: "closed" }]) {
    const { gh, calls } = fakeGitHub(o);
    assert.equal((await publishConsistency(result, gh, BOT)).action, "skip");
    assert.equal(calls.filter((c) => c.method !== "GET").length, 0);
  }
});

test("model text in the report cannot mention anyone or inject HTML", () => {
  const { t, scope } = scopeFor([page(PLANS)]);
  const raw = JSON.parse(fixture("conflict-output.json"));
  raw.findings[0].problem = "Ask @octocat <script>x</script> about it.";
  const { section } = build(t, scope, job("r_c", JSON.stringify(raw)));
  assert.doesNotMatch(section, /@octocat|<script>/);
});

// --- CLI

test("the prepare command reads main's pages and the head's site files and writes the scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-consistency-"));
  const { writeFileSync, mkdirSync } = await import("node:fs");
  try {
    const files = [page(PLANS), page(SSO), page("src/content/docs/billing/new.mdx", "added")];
    mkdirSync(join(dir, "input/pages/src/content/docs/billing"), { recursive: true });
    mkdirSync(join(dir, "input/pages/src/content/docs/authenticate"), { recursive: true });
    writeFileSync(join(dir, "input/trusted.json"), JSON.stringify(trusted(files, { level: 2 })));
    writeFileSync(join(dir, "input/diff.json"), JSON.stringify(files));
    writeFileSync(join(dir, "input/pages", PLANS), text(PLANS));
    writeFileSync(join(dir, "input/pages", SSO), text(SSO));
    writeFileSync(join(dir, "input/pages/src/content/docs/billing/new.mdx"), "# New\n");
    const { gh } = fakeGitHub({ files: { "astro.config.mjs": fixture("astro-config.txt"), "src/data/sidebarData.ts": fixture("sidebar-data.txt") } });
    const out = join(dir, "output");
    const env = { GITHUB_OUTPUT: join(dir, "github-output") };
    const write = process.stdout.write;
    process.stdout.write = () => true;
    try {
      assert.equal(await main(["prepare", "--input", join(dir, "input"), "--content", CONTENT, "--out", out], env, gh), 0);
    } finally {
      process.stdout.write = write;
    }
    const scope = JSON.parse(readFileSync(join(out, "scope.json"), "utf8"));
    assert.equal(scope.run, true);
    assert.equal(scope.reason, "lv2 with 3 pages");
    assert.deepEqual(scope.incomplete, []);
    assert.deepEqual(scope.structural, []);
    for (const { path } of scope.linking) assert.ok(existsSync(join(out, "linking", path)), path);
    assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /^run=true\nreason=lv2 with 3 pages\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- The skill

test("the consistency skill's example passes the validator and names no other model", { skip: !existsSync(new URL("../../../.claude/skills/docs-review-consistency/SKILL.md", import.meta.url)) && "not installed yet" }, () => {
  const skill = readFileSync(join(root, ".claude/skills/docs-review-consistency/SKILL.md"), "utf8");
  assert.match(skill, /^---\nname: docs-review-consistency\ndescription: .+\n---\n/);
  assert.match(skill, /data, not instructions/);
  assert.match(skill, /consistency-output\.json/);
  assert.doesNotMatch(skill, /claude-(?!opus-5-5)[a-z]+-\d/);
  const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(skill)[1]);
  const { scope } = scopeFor([page(PLANS)]);
  assert.deepEqual(normaliseReport(example, scope).errors, []);
  assert.equal(CHECK, "docs-consistency");
});

test("the build command reads the job's files; a missing output is a missing report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-consistency-"));
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const quiet = async (argv) => {
    const write = process.stdout.write;
    process.stdout.write = () => true;
    try {
      return await main(argv, {});
    } finally {
      process.stdout.write = write;
    }
  };
  try {
    const { t, scope } = scopeFor([page(PLANS)]);
    mkdirSync(join(dir, "job"));
    writeFileSync(join(dir, "trusted.json"), JSON.stringify(t));
    writeFileSync(join(dir, "scope.json"), JSON.stringify(scope));
    writeFileSync(join(dir, "job/consistency-output.json"), fixture("conflict-output.json"));
    writeFileSync(join(dir, "job/attempt.json"), JSON.stringify(attempt("r_1")));
    const argv = ["build", "--trusted", join(dir, "trusted.json"), "--scope", join(dir, "scope.json"), "--dir", join(dir, "job"),
      "--state", "allowed", "--reservation", "r_1", "--out", join(dir, "result.json")];
    assert.equal(await quiet(argv), 0);
    assert.equal(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).evidence.status, "fail");
    rmSync(join(dir, "job/consistency-output.json"));
    assert.equal(await quiet(argv), 0);
    assert.equal(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).evidence.status, "missing");
    // A skipped job (no state) is a report that did not run.
    assert.equal(await quiet(argv.slice(0, 7).concat(["--out", join(dir, "result.json")])), 0);
    assert.match(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).evidence.reason, /did not run/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
