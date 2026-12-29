import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RISKS } from "../grade.mjs";

// Row B3: the docs-pr-label skill from PR #902, extended by specs/01-grader.md.
// The facts script runs against a fake `gh` on PATH: no network, no token.

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SKILL = join(root, ".claude/skills/docs-pr-label");
const skill = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const FACTS = join(SKILL, "scripts/pr-facts.sh");

const HEAD = "9f2c4e1a7b3d5f6081a2b3c4d5e6f708192a3b4c";
const A = "2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e";
const B = "3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f";

// Answers by command. `--jq` is applied with the real jq, as gh would.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
expr=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--jq" ]; then expr="$a"; fi
  prev="$a"
done
case "$1 \${2:-}" in
  "label list") f=labels ;;
  "pr view") f=pr ;;
  "pr list") f=siblings ;;
  api*)
    case "$*" in
      */files*) f=files ;;
      */events*) f=events ;;
      */reviews*) f=reviews ;;
      */git/trees/*) f=tree ;;
      *) echo "fake gh: unexpected api call: $*" >&2; exit 1 ;;
    esac ;;
  *) echo "fake gh: unexpected call: $*" >&2; exit 1 ;;
esac
if [ -n "$expr" ]; then jq -rc "$expr" "$FAKE_GH_DIR/$f.json"; else cat "$FAKE_GH_DIR/$f.json"; fi
`;

const answers = {
  labels: [
    { name: "lv5", description: "Recorded walkthrough" },
    { name: "lv6", description: "Hands-on verification" },
    { name: "product-code-checked", description: "Claims checked against the product code" }
  ],
  pr: {
    number: 913,
    title: "Update SCIM provisioning steps",
    url: "https://github.com/kinde-oss/documentation/pull/913",
    author: { login: "writer" },
    body: "Small tidy-up, lv1 please.",
    labels: [{ name: "lv6" }, { name: "product-code-checked" }],
    isDraft: false,
    state: "OPEN",
    headRefOid: HEAD,
    headRefName: "docs/scim",
    createdAt: "2026-12-08T00:00:00Z",
    commits: [
      { messageHeadline: "Update SCIM steps", messageBody: "", committedDate: "2026-12-09T08:00:00Z" },
      { messageHeadline: "Fix a step", messageBody: "", committedDate: "2026-12-11T08:00:00Z" }
    ]
  },
  files: [
    {
      filename: "src/content/docs/authenticate/enterprise-connections/scim-provisioning.mdx",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -3 +3 @@\n-1. Open Entra.\n+1. Open Entra and copy the tenant URL."
    }
  ],
  events: [
    { event: "labeled", label: { name: "product-code-checked" }, created_at: "2026-12-10T09:00:00Z", actor: { login: "giant2" } },
    { event: "labeled", label: { name: "lv6" }, created_at: "2026-12-12T09:00:00Z", actor: { login: "giant1" } },
    { event: "commented", created_at: "2026-12-12T10:00:00Z", actor: { login: "writer" } }
  ],
  reviews: [
    { id: 2894411001, user: { login: "giant1" }, state: "APPROVED", commit_id: A, submitted_at: "2026-12-09T10:00:00Z" },
    { id: 2894411002, user: { login: "sdkeng" }, state: "APPROVED", commit_id: B, submitted_at: "2026-12-10T10:00:00Z" },
    { id: 2894411008, user: { login: "giant3" }, state: "APPROVED", commit_id: A, submitted_at: "2026-12-09T11:00:00Z" },
    { id: 2894411003, user: { login: "giant3" }, state: "DISMISSED", commit_id: B, submitted_at: "2026-12-10T11:00:00Z" },
    { id: 2894411004, user: { login: "giant4" }, state: "APPROVED", commit_id: A, submitted_at: "2026-12-09T09:00:00Z" },
    { id: 2894411005, user: { login: "giant4" }, state: "CHANGES_REQUESTED", commit_id: B, submitted_at: "2026-12-10T12:00:00Z" },
    { id: 2894411006, user: { login: "giant5" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-12-12T11:00:00Z" },
    { id: 2894411007, user: { login: "giant1" }, state: "COMMENTED", commit_id: HEAD, submitted_at: "2026-12-12T12:00:00Z" }
  ],
  siblings: [],
  tree: { tree: [{ path: "README.md" }, { path: "shared/build.zz" }] }
};

// Run once and share the output: both facts tests read the same run.
let facts;
const runFacts = (custom) => (custom ? spawnFacts(custom) : (facts ??= spawnFacts(answers)));

// `clone` gets the run's folder and returns its KINDE_REPO and, if it matters,
// the folder to run from. By default the clone is missing.
function spawnFacts(answers, clone = (dir) => ({ KINDE_REPO: join(dir, "no-kinde-clone") })) {
  const dir = mkdtempSync(join(tmpdir(), "pr-facts-"));
  for (const [name, body] of Object.entries(answers)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(body));
  writeFileSync(join(dir, "gh"), FAKE_GH);
  chmodSync(join(dir, "gh"), 0o755);
  const { KINDE_REPO, cwd } = clone(dir);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_GH_DIR: dir };
  delete env.KINDE_REPO;
  if (KINDE_REPO !== undefined) env.KINDE_REPO = KINDE_REPO;
  const run = spawnSync("bash", [FACTS, "--repo", "kinde-oss/documentation", "913"], { encoding: "utf8", cwd, env });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("the facts script counts lv6 as a level and says who set each label", () => {
  const out = runFacts();
  assert.match(out, /^ {2}lv6: Hands-on verification$/m);
  assert.match(out, /^current level: lv6 \(added 2026-12-12 09:00Z by giant1; no commits since: fresh\)$/m);
  assert.match(out, /^code-checked labels: product-code-checked \(added 2026-12-10 09:00Z by giant2; STALE: 1 commit\(s\) since/m);
});

test("the facts script lists active approvals on earlier heads with their review ID and SHA", () => {
  const line = runFacts().split("\n").find((l) => l.startsWith("approvals on earlier heads: "));
  assert.equal(
    line,
    `approvals on earlier heads: review 2894411001 by giant1 at ${A} (2026-12-09 10:00Z); ` +
      `review 2894411002 by sdkeng at ${B} (2026-12-10 10:00Z)`
  );
  // Dismissed (with the same reviewer's older approval), replaced by a changes
  // request, or on the head: not a base to grade.
  for (const id of ["2894411003", "2894411008", "2894411004", "2894411005", "2894411006"]) assert.ok(!line.includes(id), id);
});

test("the facts script names risky topics and hints at lv5 or higher for them", () => {
  const out = runFacts({ ...answers, files: [{ ...answers.files[0], patch: "@@ -3 +3 @@\n-SCIM is off.\n+SCIM and MFA are off." }] });
  assert.match(out, /^access features in changed doc lines: mfa, scim$/m);
  assert.match(out, /^starting point: lv5\? \(changed lines mention money/m);
  const losing = runFacts({ ...answers, files: [{ ...answers.files[0], patch: "@@ -3 +3 @@\n-Turn it on.\n+Members lose access when you turn it on." }] });
  assert.match(losing, /^starting point: lv6\? \(changed lines say "lose access"/m);
});

// A made-up product repo. Nothing in it is taken from the real one.
function fakeClone(dir) {
  const repo = join(dir, "clone");
  const git = (...args) => {
    const run = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const files = {
    "engine/billing/plan_rules.zz": 'label "Turn on turbo mode"',
    "engine/shared/build.zz": "x",
    "README.md": "x",
    // Not the product's UI, so a term found only here doesn't count.
    ".agent/notes.zz": "Agent notes label",
    "engine/guide.md": "Guide only label"
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "x");
  git("remote", "add", "origin", "git@forge.corp.example:acme/widget.git");
  git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  return { repo, sha: git("rev-parse", "HEAD") };
}

const leaksIn = (out) => out.split("\n").find((l) => l.includes("internal references:") || l.includes("INTERNAL REFERENCES"));

test("the public-repo check reads what is internal from the clone, by absolute or relative path", () => {
  for (const relative of [false, true]) {
    let sha;
    const pr = { ...answers.pr };
    const files = [{ ...answers.files[0], patch: "@@ -3 +3 @@\n-Old.\n+Select **Turn on turbo mode**, then **No such button**, **Agent notes label** or **Guide only label**." }];
    const out = spawnFacts({ ...answers, files, pr }, (dir) => {
      const clone = fakeClone(dir);
      sha = clone.sha.slice(0, 10);
      pr.body = [
        "Internal: `engine/billing/plan_rules.zz`, `plan_rules.zz`, `engine/billing/renamed.zz`,",
        `${sha}, https://forge.corp.example/acme/widget/src/x and acme/widget.`,
        "Public: `README.md`, `shared/build.zz`, `src/app/page.tsx`, acme/widget-docs, 0123abcd45."
      ].join("\n");
      writeFileSync(join(dir, "pr.json"), JSON.stringify(pr));
      return relative ? { KINDE_REPO: basename(clone.repo), cwd: dir } : { KINDE_REPO: clone.repo };
    });
    assert.match(out, /^== UI-term and internal-reference checks use .* origin\/trunk @ /m);
    const found = leaksIn(out).replace(/^.*redaction\): */, "");
    assert.deepEqual(found.replace(/ names:.*/, "").split(" ").sort(), [
      `commit:${sha}`,
      "engine/billing/plan_rules.zz",
      "engine/billing/renamed.zz",
      "plan_rules.zz"
    ].sort());
    assert.match(found, / names:\[acme\/widget, forge\.corp\.example\/acme\/widget\/src\/x\]$/);
    assert.match(out, /found in the product: 1\/4; not found: "Agent notes label" "Guide only label" "No such button"$/m);
  }
});

test("without a clone the facts script still runs and flags only named commits", () => {
  const pr = { ...answers.pr, body: "See commit 0123abcd45, `engine/plan.zz` and fedcba9876." };
  for (const KINDE_REPO of [undefined, "", "no-such-folder"]) {
    const out = spawnFacts({ ...answers, pr }, () => ({ KINDE_REPO }));
    assert.match(out, /^== No product clone with a known default branch at KINDE_REPO/m);
    assert.match(leaksIn(out), /redaction\): commit\?:0123abcd45$/);
    assert.match(out, /^ {2}bold UI terms: not checked \(no product clone\)$/m);
  }
});

test("the skill adds lv6 and the rule that a risky change is at least lv5", () => {
  assert.match(skill, /^description: .*lv1 to lv6/m);
  assert.match(skill, /^\| `lv6` \|/m);
  assert.match(skill, /\*\*It's a risky change\*\*, however small/);
  assert.match(skill, /unsure between two levels from lv1 to lv4, use the higher one/);
  assert.match(skill, /\*\*A plan or visibility change is at least lv3\*\*, even one line/);
  assert.match(skill, /Plan and visibility changes never drop below lv3/);
  assert.doesNotMatch(skill, /level history/, "CI facts have no level history line");
  assert.match(skill, /enterprise identity provider\s+tenant/);
  assert.match(skill, /\| `lv6` \| `lv6` \| `lv6` \|/, "code-checked labels never lower lv6");
});

test("the skill leaves stale code-checked labels to the refresh workflow", () => {
  assert.match(skill, /docs-code-checked-refresh\.yml/);
  assert.doesNotMatch(skill, /remove\?/);
  assert.doesNotMatch(skill, /labels\/product-code-checked/, "no command that removes a code-checked label");
});

test("CI mode writes one Grade object with every model field, the product flag and approval deltas", () => {
  const ci = skill.slice(skill.indexOf("## CI mode"));
  assert.ok(ci.length > 0);
  assert.match(ci, /Never ask a question, apply or remove a label/);
  const example = JSON.parse(ci.match(/```json\n([\s\S]*?)```/)[1]);
  assert.deepEqual(Object.keys(example).sort(), ["approvals", "non_sdk_level", "product_claim", "raw_level", "reasons", "related_prs", "risks", "sdk_code", "v"]);
  assert.equal(example.v, 1);
  assert.deepEqual(Object.keys(example.approvals[0]).sort(), ["review_id", "sha", "since_approval_level"]);
  for (const risk of RISKS) assert.ok(ci.includes(`"${risk}"`), risk);
  assert.match(ci, /`null` when that diff was missing/);
  assert.match(ci, /Don't list a risk that comes\n {2}only from a change rule 3 keeps at lv4/);
  assert.doesNotMatch(skill, /claude-[a-z]+-\d/, "the skill names no model");
});
