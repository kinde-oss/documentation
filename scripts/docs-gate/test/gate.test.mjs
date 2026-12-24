import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, conclusion, parseChecklist, HOLDS } from "../evaluate.mjs";

// The gate evaluator: decision-matrix.md G01 to G30 as evaluator fixtures.
// Unless a case changes it, the PR is a ready lv1 same-repo team PR, both
// levels qualified, green current evidence, no claim, no label and no
// approval. Each transition is a separate evaluation of the same PR.
// Inputs that rows C7 and D3 will produce (snapshot human_floor,
// escalation_request, walkthrough_pr_limit, approval snapshots, thread states,
// live team membership) are plain fixtures here.

const REPO = "kinde-oss/documentation";
const PR = 900;
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BASE = "c".repeat(40);
const AUTHOR = { id: 100, login: "writer", type: "User" };
const GIANT = { id: 200, login: "giant", type: "User" };
const GIANT2 = { id: 201, login: "giant-two", type: "User" };
const SDK_ENG = { id: 300, login: "sdk-engineer", type: "User" };
const LEGAL = { id: 400, login: "legal-owner", type: "User" };
const OUTSIDER = { id: 500, login: "someone", type: "User" };
const BOT = { id: 600, login: "helper[bot]", type: "Bot" };

const PAGE = "src/content/docs/build/tokens/about-tokens.mdx";
const SDK_PAGE = "src/content/docs/developer-tools/sdks/backend/node-sdk.mdx";
const LEGAL_PAGE = "src/content/docs/trust-center/agreements/terms-of-service.mdx";
const modified = (filename, patch = "@@ -1 +1 @@\n-old\n+new") => ({ filename, status: "modified", patch });
const WORKFLOW_EDIT = modified(
  ".github/workflows/validate-links.yml",
  '@@ -20,3 +20,3 @@\n       - name: Set up Node.js\n-        node-version: "22"\n+        node-version: "24"\n'
);
const MANIFEST = modified(
  "package.json",
  ['@@ -20,3 +20,3 @@', '     "@inkeep/cxkit-js": "^0.5.64",', '-    "astro": "^5.1.1",', '+    "astro": "^5.2.0",', '     "astro-auto-import": "^0.4.4",'].join("\n")
);
const MOVED_TO = "src/content/docs/build/tokens/token-basics.mdx";
const redirect = (extra = "") =>
  modified(
    "astro.config.mjs",
    [
      "@@ -60,4 +60,5 @@ export default defineConfig({",
      '     "/billing/":',
      '       "/billing/about-billing/about-billing/",',
      '+    "/build/tokens/about-tokens/": "/build/tokens/token-basics/",',
      '     "/build/":',
      '       "/build/applications/about-applications/",'
    ].join("\n") + extra
  );
const MOVE = { filename: MOVED_TO, previous_filename: PAGE, status: "renamed" };

const CHECKLIST = ["Plan: trial", "Environment: test", "Accounts: none", "- [x] Created the application", "- [x] Confirmed the documented result"].join("\n");
const manualBody = (product, sdk) => `${CHECKLIST}\nProduct claim: ${product}\nSDK code: ${sdk}`;
const HAND = "SDK snippets: checked by hand";

const grade = (raw_level, extra = {}) => ({
  v: 1,
  repo: REPO,
  pr: PR,
  sha: HEAD,
  base_sha: BASE,
  reservation_id: "res-grade",
  raw_level,
  non_sdk_level: raw_level,
  sdk_code: false,
  risks: [],
  product_claim: false,
  related_prs: [],
  reasons: ["fixture"],
  approvals: [],
  ...extra
});

const evidence = (check, status = "pass", extra = {}) => ({
  v: 1,
  repo: REPO,
  pr: PR,
  sha: HEAD,
  check,
  request: "auto",
  unit: "pr",
  run_id: "7001",
  reservation_ids: check === "docs-rendered" ? [] : ["res-" + check],
  status,
  reason: status === "pass" ? "" : `${check} ${status}`,
  completed_at: status === "pending" ? null : "2026-12-18T10:00:00Z",
  ...(check === "docs-review" ? { review: { provider: "claude", round: 1, coverage: ["language", "logic", "challenge"], thread_ids: [] } } : {}),
  ...extra
});
const REVIEW = evidence("docs-review");
const RENDERED = evidence("docs-rendered");
const SNIPPETS = evidence("docs-sdk-snippets");
const WALKTHROUGH = evidence("docs-walkthrough", "pass", { completed_at: "2026-12-18T11:00:00Z" });

const label = (counted) => ({ active: counted, counted, reason: counted ? "counted" : "absent" });
const labels = ({ product = false, sdk = false } = {}) => ({
  labels: { "product-code-checked": label(product), "sdk-code-checked": label(sdk) },
  remove: [],
  problem: null
});

let reviewId = 1000;
const review = (user, state, { sha = HEAD, body = "", at = "2026-12-18T12:00:00Z" } = {}) => ({
  id: ++reviewId,
  user,
  state,
  commit_id: sha,
  body,
  submitted_at: at
});
const approve = (user, options) => review(user, "APPROVED", options);
const snap = (r, level) => ({
  v: 1,
  repo: REPO,
  pr: PR,
  sha: r.commit_id,
  review_id: String(r.id),
  reviewer_id: String(r.user.id),
  approved_at: r.submitted_at,
  level,
  active: true,
  manual: null
});

function base({ g = grade(1), state = "current", ev = [REVIEW, RENDERED], approvals = [], ...rest } = {}) {
  return {
    head: { v: 1, repo: REPO, pr: PR, sha: HEAD },
    evaluation_id: "eval-1",
    evaluated_at: "2026-12-18T13:00:00Z",
    policy_revision: "sha256:" + "0".repeat(64),
    mode: "enforce",
    trial_level: null,
    pr: { draft: false, fork: false, author: AUTHOR, author_write: true },
    files: { files: [modified(PAGE)], complete: true },
    ci: { "validate-links": "success", "check-duplicates": "success" },
    snapshot: {
      v: 1,
      repo: REPO,
      pr: PR,
      sha: HEAD,
      grade: g,
      grade_state: state,
      evidence: ev,
      approvals,
      human_floor: null,
      escalation_request: null,
      walkthrough_pr_limit: false
    },
    labels: labels(),
    related: {},
    reviews: [],
    threads: {},
    teams: { giants: [GIANT.id, GIANT2.id], sdk_engineers: [SDK_ENG.id], legal: [LEGAL.id] },
    flags: { lv1: true, lv2: true },
    ...rest
  };
}
// Shallow-merges into the snapshot.
const withSnapshot = (input, changes) => ({ ...input, snapshot: { ...input.snapshot, ...changes } });

const run = (input) => evaluate(input).decision;
const outcome = (input) => {
  const d = run(input);
  return [d.verdict, d.reasons];
};
const PASS = ["pass", []];
const hold = (...reasons) => ["hold", reasons];

// --- Shape

test("a pass is a contract Decision with no reasons", () => {
  const d = run(base());
  assert.deepEqual(d, {
    v: 1,
    repo: REPO,
    pr: PR,
    sha: HEAD,
    evaluation_id: "eval-1",
    evaluated_at: "2026-12-18T13:00:00Z",
    policy_revision: "sha256:" + "0".repeat(64),
    mode: "enforce",
    level: 1,
    trial_level: null,
    verdict: "pass",
    reasons: [],
    route: "normal",
    review_ids: [],
    evidence_ids: ["docs-rendered:7001", "docs-review:7001"]
  });
});

test("hold reasons come once each in the matrix's code order", () => {
  const input = base({
    pr: { draft: true, fork: false, author: AUTHOR, author_write: true },
    ci: { "validate-links": "failure", "check-duplicates": "success" },
    ev: [],
    files: { files: [modified(PAGE), WORKFLOW_EDIT], complete: true },
    flags: { lv1: false, lv2: false }
  });
  assert.deepEqual(outcome(input), hold("draft", "ci", "giant", "review", "rendered"));
  assert.deepEqual(HOLDS.slice(0, 3), ["inputs", "draft", "ci"]);
});

// --- G01 to G05

test("G01: lv1 passes, then removing the current rendered result holds rendered", () => {
  assert.deepEqual(outcome(base()), PASS);
  assert.deepEqual(outcome(base({ ev: [REVIEW] })), hold("rendered"));
  assert.deepEqual(outcome(base({ ev: [REVIEW, evidence("docs-rendered", "fail")] })), hold("rendered"));
});

test("G02: lv2 with a logic thread open, resolved, then reopened", () => {
  const withThread = evidence("docs-review", "fail", {
    review: { provider: "claude", round: 1, coverage: ["language", "logic"], thread_ids: ["T1"] }
  });
  const at = (state) => base({ g: grade(2), ev: [withThread, RENDERED], threads: { T1: state } });
  assert.deepEqual(outcome(at("open")), hold("review"));
  assert.deepEqual(outcome(at("resolved")), PASS);
  assert.deepEqual(outcome(at("open")), hold("review"));
  assert.deepEqual(outcome(base({ g: grade(2), ev: [withThread, RENDERED], threads: {} })), hold("review"), "an unreported thread is open");
});

test("G03: lv1 qualified and lv2 not, an lv2 PR holds giant until a giant approves", () => {
  const input = base({ g: grade(2), flags: { lv1: true, lv2: false } });
  assert.deepEqual(outcome(input), hold("giant"));
  const approval = approve(GIANT);
  const d = run({ ...input, reviews: [approval] });
  assert.deepEqual([d.verdict, d.reasons], PASS);
  assert.deepEqual(d.review_ids, [String(approval.id)]);
  assert.deepEqual(outcome(base({ flags: { lv1: true, lv2: false } })), PASS, "lv1 qualifies on its own");
});

test("G04: a fork lv1 with spending approval only holds giant", () => {
  const fork = { draft: false, fork: true, author: OUTSIDER, author_write: false };
  assert.deepEqual(outcome(base({ pr: fork })), hold("giant"));
  assert.deepEqual(outcome(base({ pr: fork, reviews: [approve(SDK_ENG)] })), hold("giant"), "only a giant covers lv1");
  assert.deepEqual(outcome(base({ pr: fork, reviews: [approve(GIANT)] })), PASS);
});

test("G05: a same-repo approved writer at lv2 passes, then holds giant after losing Write", () => {
  const writer = { draft: false, fork: false, author: AUTHOR, author_write: true };
  assert.deepEqual(outcome(base({ g: grade(2), pr: writer })), PASS);
  assert.deepEqual(outcome(base({ g: grade(2), pr: { ...writer, author_write: false } })), hold("giant"));
});

// --- G06 and G07: product sign-off

test("G06: a claim with no product label holds product at all six levels", () => {
  const claim = { product_claim: true };
  const cases = {
    1: base({ g: grade(1, claim) }),
    2: base({ g: grade(2, claim) }),
    3: base({ g: grade(3, claim), reviews: [approve(GIANT)] }),
    4: base({ g: grade(4, claim), ev: [REVIEW, RENDERED, SNIPPETS], reviews: [approve(SDK_ENG)] }),
    5: base({ g: grade(5, claim), ev: [REVIEW, RENDERED, WALKTHROUGH], reviews: [approve(GIANT)] }),
    6: base({ g: grade(6, claim), reviews: [approve(GIANT, { body: CHECKLIST })] })
  };
  for (const [level, input] of Object.entries(cases)) {
    const sufficient = { ...input, labels: labels({ product: true }) };
    assert.deepEqual(outcome(sufficient), PASS, `lv${level} with the label`);
    assert.deepEqual(outcome(input), hold("product"), `lv${level} without the label`);
    assert.equal(run(input).level, Number(level));
  }
});

test("G07: lv3 with a product label and one stale related PR holds giant, then passes at lv2", () => {
  const g = grade(3, { product_claim: true, related_prs: [901, 903] });
  const input = base({ g, labels: labels({ product: true }) });
  const stale = run({ ...input, related: { 901: true, 903: false } });
  assert.equal(stale.level, 3);
  assert.deepEqual([stale.verdict, stale.reasons], hold("giant"));
  const fresh = run({ ...input, related: { 901: true, 903: true } });
  assert.equal(fresh.level, 2);
  assert.deepEqual([fresh.verdict, fresh.reasons], PASS);
});

// --- G08 to G10: SDK

const sdkFiles = { files: [modified(SDK_PAGE)], complete: true };
const sdkGrade = (extra = {}) => grade(4, { non_sdk_level: 1, sdk_code: true, ...extra });
const sdkBase = (extra = {}) => base({ g: sdkGrade(), files: sdkFiles, ev: [REVIEW, RENDERED, SNIPPETS], ...extra });

test("G08: SDK floor lv4 with non-SDK lv1: add then remove a valid SDK label", () => {
  assert.deepEqual(outcome(sdkBase()), hold("sdk"));
  const reduced = run(sdkBase({ labels: labels({ sdk: true }) }));
  assert.equal(reduced.level, 1);
  assert.deepEqual([reduced.verdict, reduced.reasons], PASS);
  assert.deepEqual(outcome(sdkBase({ labels: labels() })), hold("sdk"), "removed: lv4 again without another grade");
});

test("G09: a self, stale, bot or unlisted SDK label always holds sdk", () => {
  for (const reason of ["self", "stale", "bot", "not-member", "unknown-head"]) {
    const l = labels();
    l.labels["sdk-code-checked"] = { active: true, counted: false, reason };
    assert.deepEqual(outcome(sdkBase({ labels: l })), hold("sdk"), reason);
  }
});

test("G10: lv4 with unsupported snippets and only a listed label holds sdk and sdk-manual until hand review", () => {
  const unsupported = evidence("docs-sdk-snippets", "unsupported");
  const input = sdkBase({ ev: [REVIEW, RENDERED, unsupported], labels: labels({ sdk: true }) });
  const held = run(input);
  assert.equal(held.level, 4, "the reduction waits for hand verification");
  assert.deepEqual([held.verdict, held.reasons], hold("sdk", "sdk-manual"));
  assert.deepEqual(outcome(withSnapshot(input, { evidence: [REVIEW, RENDERED] })), hold("sdk", "sdk-manual"), "missing snippets too");
  // An SDK engineer approval alone covers sdk, not the hand check.
  assert.deepEqual(outcome({ ...input, reviews: [approve(SDK_ENG)] }), hold("sdk-manual"));
  // The hand check from a giant outside the SDK team does not count.
  assert.deepEqual(outcome({ ...input, reviews: [approve(GIANT, { body: HAND })] }), hold("sdk", "sdk-manual"));
  const confirmed = run({ ...input, reviews: [approve(SDK_ENG, { body: HAND })] });
  assert.equal(confirmed.level, 1);
  assert.deepEqual([confirmed.verdict, confirmed.reasons], PASS);
  // A hand check on an older head does not count.
  assert.deepEqual(outcome({ ...input, reviews: [approve(SDK_ENG, { body: HAND, sha: OLD })] }), hold("sdk", "sdk-manual"));
});

test("a failed snippet check is a mismatch and never allows the SDK reduction", () => {
  const failed = evidence("docs-sdk-snippets", "fail");
  const input = sdkBase({ ev: [REVIEW, RENDERED, failed], labels: labels({ sdk: true }), reviews: [approve(SDK_ENG, { body: HAND })] });
  const d = run(input);
  assert.equal(d.level, 4);
  assert.deepEqual([d.verdict, d.reasons], hold("mismatch"));
});

// --- G11 to G14: walkthrough (the evaluator half; D3 produces the evidence and escalations)

const lv5 = (extra = {}) => base({ g: grade(5), ev: [REVIEW, RENDERED, WALKTHROUGH], ...extra });

test("G11: lv5 giant approval before the recording, then after, then a push", () => {
  const before = approve(GIANT, { at: "2026-12-18T10:30:00Z" });
  assert.deepEqual(outcome(lv5({ reviews: [before] })), hold("walkthrough-approval"));
  const after = approve(GIANT, { at: "2026-12-18T11:30:00Z" });
  assert.deepEqual(outcome(lv5({ reviews: [before, after] })), PASS);
  // A push: the recording and approval are on the old head, and old approvals never survive at lv5.
  const g = grade(5, { approvals: [{ review_id: String(after.id), sha: OLD, since_approval_level: 1 }] });
  const pushed = { ...after, commit_id: OLD };
  const input = lv5({ g, reviews: [pushed], ev: [REVIEW, RENDERED, { ...WALKTHROUGH, sha: OLD }], approvals: [snap(pushed, 5)] });
  assert.deepEqual(outcome(input), hold("walkthrough", "walkthrough-approval"));
});

test("G12: outside lv5, giant approval without a checklist, then complete, passes via the manual route", () => {
  const outside = { draft: false, fork: true, author: OUTSIDER, author_write: false };
  const noChecklist = run(lv5({ pr: outside, ev: [REVIEW, RENDERED], reviews: [approve(GIANT)] }));
  assert.deepEqual([noChecklist.verdict, noChecklist.reasons, noChecklist.route], [...hold("checklist"), "manual-walkthrough"]);
  const complete = run(lv5({ pr: outside, ev: [REVIEW, RENDERED], reviews: [approve(GIANT, { body: CHECKLIST })] }));
  assert.deepEqual([complete.verdict, complete.reasons, complete.route, complete.level], ["pass", [], "manual-walkthrough", 5]);
});

test("G13: lv5 queued, then attempted but incomplete, then matched", () => {
  const queued = evidence("docs-walkthrough", "pending", { reason: "queued" });
  const q = run(lv5({ ev: [REVIEW, RENDERED, queued] }));
  assert.deepEqual([q.level, q.verdict, q.reasons], [5, ...hold("walkthrough", "walkthrough-approval")]);

  const checklistApproval = approve(GIANT, { body: CHECKLIST, at: "2026-12-18T10:30:00Z" });
  const escalated = withSnapshot(lv5({ ev: [REVIEW, RENDERED, evidence("docs-walkthrough", "missing")] }), { escalation_request: "walkthrough:comment:77" });
  const e = run(escalated);
  assert.deepEqual([e.level, e.route, e.verdict, e.reasons], [6, "normal", ...hold("checklist")]);
  assert.deepEqual(outcome({ ...escalated, reviews: [checklistApproval] }), PASS, "lv6 with the checklist");

  // A successful re-run clears the escalation: lv5 again, and the earlier approval predates the recording.
  const matched = run(lv5({ reviews: [checklistApproval] }));
  assert.deepEqual([matched.level, matched.verdict, matched.reasons], [5, ...hold("walkthrough-approval")]);
});

test("G14: G13 with an independent human lv6 raise stays lv6 after the match", () => {
  const raised = withSnapshot(lv5({ reviews: [approve(GIANT, { at: "2026-12-18T11:30:00Z" })] }), { human_floor: 6 });
  const d = run(raised);
  assert.deepEqual([d.level, d.verdict, d.reasons], [6, ...hold("checklist")]);
});

test("a daily or queue limit is not the manual walkthrough exception", () => {
  const limited = evidence("docs-walkthrough", "pending", { reason: "day-limit" });
  const d = run(lv5({ ev: [REVIEW, RENDERED, limited], reviews: [approve(GIANT, { body: CHECKLIST })] }));
  assert.deepEqual([d.route, d.verdict, d.reasons], ["normal", ...hold("walkthrough", "walkthrough-approval")]);
});

// --- G15 and G16: lv6 with SDK code

test("G15: lv6 SDK code, a giant's complete checklist holds sdk, then a non-author SDK engineer's passes", () => {
  const g = grade(6, { sdk_code: true });
  assert.deepEqual(outcome(base({ g })), hold("sdk"));
  assert.deepEqual(outcome(base({ g, reviews: [approve(GIANT, { body: CHECKLIST })] })), hold("sdk"));
  assert.deepEqual(outcome(base({ g, reviews: [approve(SDK_ENG)] })), hold("checklist"), "an SDK engineer without the checklist");
  assert.deepEqual(outcome(base({ g, reviews: [approve(SDK_ENG, { body: CHECKLIST })] })), PASS, "no giant approval needed");
  const selfReview = base({ g, pr: { draft: false, fork: false, author: SDK_ENG, author_write: true }, reviews: [approve(SDK_ENG, { body: CHECKLIST })] });
  assert.deepEqual(outcome(selfReview), hold("sdk"), "the author cannot approve");
});

test("G16: an old SDK engineer checklist approval survives a lv1 delta, then not a lv2 delta", () => {
  const old = approve(SDK_ENG, { sha: OLD, body: CHECKLIST });
  const at = (since) =>
    base({
      g: grade(6, { sdk_code: true, approvals: [{ review_id: String(old.id), sha: OLD, since_approval_level: since }] }),
      reviews: [old],
      approvals: [snap(old, 6)]
    });
  const survived = run(at(1));
  assert.deepEqual([survived.verdict, survived.reasons, survived.review_ids], ["pass", [], [String(old.id)]]);
  assert.deepEqual(outcome(at(2)), hold("sdk"));
  assert.deepEqual(outcome(at(null)), hold("sdk"), "an unknown delta");
});

test("an old approval needs its snapshot, its grade entry and a level at least as high as today's", () => {
  const old = approve(GIANT, { sha: OLD });
  const entry = { review_id: String(old.id), sha: OLD, since_approval_level: 1 };
  const lv3 = (extra) => base({ g: grade(3, { approvals: [entry] }), reviews: [old], approvals: [snap(old, 3)], ...extra });
  assert.deepEqual(outcome(lv3()), PASS, "typo fix after approval");
  assert.deepEqual(outcome(lv3({ approvals: [] })), hold("giant"), "missing snapshot");
  assert.deepEqual(outcome(lv3({ approvals: [{ ...snap(old, 3), active: false }] })), hold("giant"), "inactive snapshot");
  assert.deepEqual(outcome(lv3({ approvals: [snap(old, 2)] })), hold("giant"), "approved at a lower level");
  assert.deepEqual(outcome(lv3({ g: grade(3) })), hold("giant"), "missing from Grade.approvals");
  assert.deepEqual(outcome(lv3({ g: grade(3, { approvals: [{ ...entry, sha: BASE }] }) })), hold("giant"), "another SHA");
});

// --- G17 to G19: paths

test("G17: a legal page and workflow change with only a giant approval holds legal", () => {
  const files = { files: [modified(LEGAL_PAGE), WORKFLOW_EDIT], complete: true };
  const input = base({ g: grade(2), files });
  assert.deepEqual(outcome(input), hold("giant", "legal"));
  assert.deepEqual(outcome({ ...input, reviews: [approve(GIANT)] }), hold("legal"));
  assert.deepEqual(outcome({ ...input, reviews: [approve(GIANT), approve(LEGAL)] }), PASS);
  assert.deepEqual(outcome({ ...input, reviews: [approve(GIANT), approve(LEGAL, { sha: OLD })] }), hold("legal"), "site and legal approvals must be on the head");
});

test("G18: a page move with its redirect keeps page rules, then an unrelated config edit adds giant", () => {
  assert.deepEqual(outcome(base({ files: { files: [MOVE, redirect()], complete: true } })), PASS);
  const extra = "\n@@ -120,3 +121,3 @@\n   integrations: [\n-    sitemap(),\n+    sitemap({ filter: () => true }),\n   ],";
  assert.deepEqual(outcome(base({ files: { files: [MOVE, redirect(extra)], complete: true } })), hold("giant"));
});

test("G19: dependency-only skips, then adding a content change evaluates content and requires a giant", () => {
  const dep = run(base({ files: { files: [MANIFEST], complete: true }, snapshot: null }));
  assert.deepEqual([dep.verdict, dep.reasons, dep.level], ["skip", ["dependency"], null]);
  assert.deepEqual(outcome(base({ files: { files: [MANIFEST, modified(PAGE)], complete: true } })), hold("giant"));
});

// --- G20 to G24

test("G20: a fifth current grade decides normally, then a sixth head without a grade holds regrade", () => {
  assert.deepEqual(outcome(base()), PASS);
  const d = run(base({ g: null, state: "exhausted" }));
  assert.deepEqual([d.verdict, d.reasons, d.level], ["hold", ["regrade"], null]);
});

test("G21: lv3 giant approval passes, then dismissal, changes requested or a new lv4 head", () => {
  const approval = approve(GIANT);
  const lv3 = (reviews, extra) => base({ g: grade(3), reviews, ...extra });
  assert.deepEqual(outcome(lv3([approval])), PASS);
  assert.deepEqual(outcome(lv3([{ ...approval, state: "DISMISSED" }])), hold("giant"));
  assert.deepEqual(outcome(lv3([approval, review(GIANT2, "CHANGES_REQUESTED")])), hold("changes"));
  assert.deepEqual(outcome(lv3([approval, review(GIANT, "CHANGES_REQUESTED", { at: "2026-12-18T12:30:00Z" })])), hold("giant", "changes"));
  assert.deepEqual(outcome(lv3([approval, review(OUTSIDER, "CHANGES_REQUESTED")])), PASS, "only an authorised request holds");
  assert.deepEqual(outcome(lv3([approval, review(GIANT2, "CHANGES_REQUESTED", { sha: OLD })])), hold("changes"), "a request stays until dismissed");
  assert.deepEqual(outcome(lv3([approval, review(GIANT, "COMMENTED", { at: "2026-12-18T12:30:00Z" })])), PASS, "a later comment is not decisive");
  const lv4 = base({ g: grade(4, { non_sdk_level: 3, sdk_code: true }), files: sdkFiles, ev: [REVIEW, RENDERED, SNIPPETS], reviews: [approval] });
  assert.deepEqual(outcome(lv4), hold("sdk"));
});

test("G22: a site-only PR with no grade and a giant approval passes without Claude", () => {
  const input = base({ g: null, state: "not-required", ev: [], files: { files: [WORKFLOW_EDIT], complete: true } });
  assert.deepEqual(outcome(input), hold("giant"));
  const d = run({ ...input, reviews: [approve(GIANT)] });
  assert.deepEqual([d.verdict, d.reasons, d.level], ["pass", [], "site"]);
});

test("G23: missing input, draft, failed CI or unverifiable result", () => {
  const missing = [
    { snapshot: null },
    { teams: null },
    { reviews: null },
    { labels: { labels: {}, remove: [], problem: "team membership could not be read" } },
    { files: { files: [modified(PAGE)], complete: false } },
    { ci: null },
    { threads: null },
    { related: null },
    { flags: null },
    { pr: { draft: false, fork: false, author: AUTHOR } }
  ];
  for (const change of missing) {
    const d = run(base(change));
    assert.deepEqual([d.verdict, d.reasons, d.level], ["hold", ["inputs"], null], JSON.stringify(change));
  }
  const otherHead = run(withSnapshot(base(), { sha: OLD }));
  assert.deepEqual(otherHead.reasons, ["inputs"], "a snapshot for another head");
  assert.deepEqual(outcome(base({ g: { ...grade(1), sha: OLD } })), hold("inputs"), "a grade for another head");
  assert.deepEqual(outcome(base({ g: { ...grade(1), raw_level: 9 } })), hold("inputs"), "an invalid grade");
  assert.deepEqual(outcome(base({ g: null })), hold("inputs"), "current with no grade");
  assert.deepEqual(outcome(base({ state: "not-required" })), hold("inputs"), "content marked not-required");
  assert.deepEqual(outcome(base({ reviews: [{ id: 1, state: "APPROVED" }] })), hold("inputs"), "a malformed review");

  assert.deepEqual(outcome(base({ pr: { draft: true, fork: false, author: AUTHOR, author_write: true } })), hold("draft"));
  assert.deepEqual(outcome(base({ ci: { "validate-links": "success", "check-duplicates": "failure" } })), hold("ci"));
  assert.deepEqual(outcome(base({ ci: { "validate-links": "success" } })), hold("ci"), "a missing CI result");

  const unverifiable = [
    { ...RENDERED, sha: OLD },
    { ...RENDERED, repo: "someone/else" },
    { ...RENDERED, status: "great" },
    { ...RENDERED, completed_at: null },
    { ...RENDERED, unit: "src/content/docs/a.mdx" }
  ];
  for (const bad of unverifiable) assert.deepEqual(outcome(base({ ev: [REVIEW, bad] })), hold("rendered"), JSON.stringify(bad));
  assert.deepEqual(outcome(base({ ev: [REVIEW, RENDERED, RENDERED] })), hold("rendered"), "two current results");
  assert.deepEqual(outcome(base({ ev: [{ ...REVIEW, review: { ...REVIEW.review, provider: "coderabbit" } }, RENDERED] })), hold("review"));
  for (const status of ["pending", "missing", "unsupported"]) {
    assert.deepEqual(outcome(base({ ev: [evidence("docs-review", status), RENDERED] })), hold("review"), status);
  }
});

test("G24: report mode records the same verdict and never blocks", () => {
  const cases = [base(), base({ ev: [REVIEW] }), base({ files: { files: [MANIFEST], complete: true } })];
  for (const input of cases) {
    const enforced = run(input);
    const reported = run({ ...input, mode: "report" });
    assert.equal(reported.mode, "report");
    assert.deepEqual({ ...reported, mode: "enforce" }, enforced);
    assert.equal(conclusion(reported), "neutral");
  }
  assert.equal(conclusion(run(base())), "success");
  assert.equal(conclusion(run(base({ ev: [REVIEW] }))), "failure");
  assert.equal(conclusion(run(base({ files: { files: [MANIFEST], complete: true } }))), "skipped");
});

test("a trial comparison evaluates the candidate level as if qualified, in report mode only", () => {
  const unqualified = base({ g: grade(2), flags: { lv1: true, lv2: false } });
  assert.deepEqual(outcome(unqualified), hold("giant"));
  const trial = run({ ...unqualified, mode: "report", trial_level: 2 });
  assert.deepEqual([trial.verdict, trial.trial_level, trial.mode], ["pass", 2, "report"]);
  assert.throws(() => run({ ...unqualified, trial_level: 2 }), /report/);
});

// --- G25 to G29: the manual-grade route

const manual = (extra = {}) => base({ g: null, state: "unavailable", ev: [], ...extra });

test("G25: no grade after a failed grader run holds grade, then a giant's checklist review passes via manual-grade", () => {
  const none = run(manual());
  assert.deepEqual([none.verdict, none.reasons, none.route, none.level], ["hold", ["grade"], "manual-grade", 6]);
  const approval = approve(GIANT, { body: manualBody("no", "no") });
  const { decision, manual: declared } = evaluate(manual({ reviews: [approval] }));
  assert.deepEqual([decision.verdict, decision.reasons, decision.route, decision.level], ["pass", [], "manual-grade", 6]);
  assert.deepEqual(declared, { review_id: String(approval.id), product_claim: false, sdk_code: false });
  assert.deepEqual(outcome(manual({ reviews: [approve(GIANT, { body: CHECKLIST })] })), hold("grade"), "no classification");
  assert.deepEqual(outcome(manual({ reviews: [approve(GIANT, { body: manualBody("maybe", "no") })] })), hold("grade"), "invalid value");
  const incomplete = manualBody("no", "no").replace("- [x] Created", "- [ ] Created");
  assert.deepEqual(outcome(manual({ reviews: [approve(GIANT, { body: incomplete })] })), hold("checklist"));
});

test("G26: SDK code yes from a giant outside the SDK team holds sdk, then an SDK engineer's full review passes", () => {
  const giant = approve(GIANT, { body: manualBody("no", "yes") });
  assert.deepEqual(outcome(manual({ reviews: [giant] })), hold("sdk"));
  assert.deepEqual(outcome(manual({ reviews: [{ ...giant, state: "DISMISSED" }, approve(SDK_ENG, { body: manualBody("no", "yes") })] })), PASS);
});

test("G27: one non-author SDK engineer supplies both fields and the checklist; a push invalidates it", () => {
  const sdk = approve(SDK_ENG, { body: manualBody("no", "yes") });
  const d = run(manual({ reviews: [sdk] }));
  assert.deepEqual([d.verdict, d.route, d.review_ids], ["pass", "manual-grade", [String(sdk.id)]]);
  const pushed = evaluate(manual({ reviews: [{ ...sdk, commit_id: OLD }] }));
  assert.deepEqual([pushed.decision.verdict, pushed.decision.reasons, pushed.manual], ["hold", ["grade"], null]);
});

test("G28: product yes holds product and exposes one claim, passes with sign-off, then dismissal withdraws it", () => {
  const sdk = approve(SDK_ENG, { body: manualBody("yes", "yes") });
  const first = evaluate(manual({ reviews: [sdk] }));
  assert.deepEqual([first.decision.verdict, first.decision.reasons], hold("product"));
  assert.deepEqual(first.manual, { review_id: String(sdk.id), product_claim: true, sdk_code: true });
  const signed = evaluate(manual({ reviews: [sdk], labels: labels({ product: true }) }));
  assert.deepEqual([signed.decision.verdict, signed.decision.level], ["pass", 6], "no label lowers a manual grade");
  const dismissed = evaluate(manual({ reviews: [{ ...sdk, state: "DISMISSED" }], labels: labels({ product: true }) }));
  assert.deepEqual([dismissed.decision.verdict, dismissed.decision.reasons, dismissed.manual], ["hold", ["grade"], null]);
});

test("G29: an unreachable ledger holds inputs, then a terminal failure passes via manual-grade; a pending grade holds grade", () => {
  const reviews = [approve(GIANT, { body: manualBody("no", "no") })];
  const outage = run(manual({ reviews, snapshot: null }));
  assert.deepEqual([outage.verdict, outage.reasons, outage.route], ["hold", ["inputs"], "normal"]);
  assert.deepEqual(outcome(manual({ reviews })), PASS);
  const pending = run(manual({ reviews, state: "pending" }));
  assert.deepEqual([pending.verdict, pending.reasons, pending.route, pending.level], ["hold", ["grade"], "normal", null]);
});

test("manual classifications that conflict, or deny SDK code the diff shows, hold for clarification", () => {
  const conflict = [approve(GIANT, { body: manualBody("no", "no") }), approve(GIANT2, { body: manualBody("yes", "no") })];
  assert.deepEqual(outcome(manual({ reviews: conflict })), hold("grade"));
  const denies = manual({ files: sdkFiles, reviews: [approve(GIANT, { body: manualBody("no", "no") })] });
  assert.deepEqual(outcome(denies), hold("grade"));
  const sdkOnlyNo = manual({ reviews: [approve(SDK_ENG, { body: manualBody("no", "no") })] });
  assert.deepEqual(outcome(sdkOnlyNo), hold("giant"), "without SDK code the reviewer must be a giant");
});

test("the manual route still applies site and legal rules", () => {
  const files = { files: [modified(LEGAL_PAGE), WORKFLOW_EDIT], complete: true };
  assert.deepEqual(outcome(manual({ files, reviews: [approve(GIANT, { body: manualBody("no", "no") })] })), hold("legal"));
});

// --- G30: walkthrough PR-budget shortfall

test("G30: a PR-budget shortfall holds checklist, then a giant's full checklist passes via manual-walkthrough", () => {
  const input = withSnapshot(lv5({ ev: [REVIEW, RENDERED] }), { walkthrough_pr_limit: true });
  const short = run(input);
  assert.deepEqual([short.verdict, short.reasons, short.route, short.level], ["hold", ["checklist"], "manual-walkthrough", 5]);
  const done = run({ ...input, reviews: [approve(GIANT, { body: CHECKLIST })] });
  assert.deepEqual([done.verdict, done.route, done.level], ["pass", "manual-walkthrough", 5]);
  assert.deepEqual(done.evidence_ids.filter((id) => id.startsWith("docs-walkthrough")), [], "no synthetic recording");
  const old = approve(GIANT, { body: CHECKLIST, sha: OLD });
  assert.deepEqual(outcome({ ...input, reviews: [old], snapshot: { ...input.snapshot, approvals: [snap(old, 5)] } }), hold("checklist"), "the checklist must be current");
  const sdk = withSnapshot(lv5({ g: grade(5, { sdk_code: true }), ev: [REVIEW, RENDERED], reviews: [approve(GIANT, { body: CHECKLIST })] }), { walkthrough_pr_limit: true });
  assert.deepEqual(outcome(sdk), hold("sdk"), "with SDK code an SDK engineer");
  const mismatch = withSnapshot(lv5({ ev: [REVIEW, RENDERED, evidence("docs-walkthrough", "fail")], reviews: [approve(GIANT, { body: CHECKLIST })] }), { walkthrough_pr_limit: true });
  assert.deepEqual(outcome(mismatch), hold("mismatch"), "a known mismatch still blocks");
});

// --- Advisory evidence and other rules

test("lv3 shows a missing or failed consistency report without blocking", () => {
  const approved = base({ g: grade(3), reviews: [approve(GIANT)] });
  const missing = evaluate(approved);
  assert.equal(missing.decision.verdict, "pass");
  assert.deepEqual(missing.advisory, ["docs-consistency: missing"]);
  const failed = evaluate({ ...approved, snapshot: { ...approved.snapshot, evidence: [REVIEW, RENDERED, evidence("docs-consistency", "fail")] } });
  assert.equal(failed.decision.verdict, "pass");
  assert.deepEqual(failed.advisory, ["docs-consistency: fail"]);
  const ok = evaluate({ ...approved, snapshot: { ...approved.snapshot, evidence: [REVIEW, RENDERED, evidence("docs-consistency")] } });
  assert.deepEqual(ok.advisory, []);
});

test("a bot or the author never approves", () => {
  assert.deepEqual(outcome(base({ g: grade(3), reviews: [approve(BOT)] })), hold("giant"));
  const giantAuthor = { draft: false, fork: false, author: GIANT, author_write: true };
  assert.deepEqual(outcome(base({ g: grade(3), pr: giantAuthor, reviews: [approve(GIANT)] })), hold("giant"));
});

test("a draft never passes, even dependency-only", () => {
  const draft = { draft: true, fork: false, author: AUTHOR, author_write: true };
  assert.deepEqual(outcome(base({ pr: draft, files: { files: [MANIFEST], complete: true } })), hold("draft"));
});

test("invalid evaluation metadata throws rather than producing a decision", () => {
  assert.throws(() => run(base({ mode: "maybe" })));
  assert.throws(() => run(base({ head: { v: 1, repo: REPO, pr: PR, sha: "short" } })));
  assert.throws(() => run(base({ evaluation_id: "" })));
});

// --- Checklist parsing

test("the checklist parser ignores quoted text and fenced examples", () => {
  assert.equal(parseChecklist(CHECKLIST).complete, true);
  assert.equal(parseChecklist(`> ${CHECKLIST.split("\n").join("\n> ")}`).complete, false);
  assert.equal(parseChecklist("```md\n" + CHECKLIST + "\n```").complete, false);
  assert.equal(parseChecklist(`${CHECKLIST}\n\n\`\`\`\n- [ ] an example\nPlan: other\n\`\`\``).complete, true);
  assert.equal(parseChecklist(`${CHECKLIST}\n> - [ ] quoted`).complete, true);
});

test("the checklist needs each field once with a value, a task and nothing unchecked", () => {
  const lines = CHECKLIST.split("\n");
  const variants = {
    "missing plan": lines.filter((l) => !l.startsWith("Plan")),
    "empty environment": lines.map((l) => (l.startsWith("Environment") ? "Environment: " : l)),
    "two accounts": [...lines, "Accounts: another"],
    "no tasks": lines.slice(0, 3),
    "an empty task": [...lines.slice(0, 3), "- [x] "],
    "an unchecked task": [...lines, "- [ ] Did the last step"]
  };
  for (const [name, body] of Object.entries(variants)) assert.equal(parseChecklist(body.join("\n")).complete, false, name);
  assert.equal(parseChecklist(CHECKLIST.replace("- [x] Created", "* [X] Created")).complete, true);
  assert.equal(parseChecklist(null).complete, false);
});

test("the manual classification needs each field exactly once with yes or no", () => {
  assert.deepEqual(parseChecklist(manualBody("yes", "no")).manual, { product_claim: true, sdk_code: false });
  assert.equal(parseChecklist(CHECKLIST + "\nProduct claim: yes").manual, null);
  assert.equal(parseChecklist(manualBody("yes", "no") + "\nSDK code: no").manual, null);
  assert.equal(parseChecklist(manualBody("Yes", "no")).manual, null);
  assert.equal(parseChecklist(HAND).hand_verified, true);
  assert.equal(parseChecklist(`> ${HAND}`).hand_verified, false);
});
