// CODEOWNERS keeps the content owners it had before the docs automation until
// go live (spec 11). GitHub uses the last matching line, so an added line can
// silently replace an owner.
import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {minimatch} from "minimatch";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const text = readFileSync(`${root}CODEOWNERS`, "utf8");
const GIANTS = "@kinde-oss/giants-kinde";
const SDK = "@kinde-oss/sdk-engineers";
const BEFORE = `* ${GIANTS}
package-lock.json ${SDK}
**/package-lock.json ${SDK}
package.json ${SDK}
**/package.json ${SDK}`;

const rulesOf = (source) =>
  source
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .map(([pattern, ...owners]) => ({pattern, owners}));

// The gitignore-style subset this file uses. A pattern with no slash matches at
// any depth, a leading slash anchors it and a trailing slash means everything below.
function matches(pattern, path) {
  const anchored = pattern.replace(/\/$/, "").includes("/");
  const glob = `${anchored ? "" : "**/"}${pattern.replace(/^\//, "")}${pattern.endsWith("/") ? "**" : ""}`;
  return minimatch(path, glob, {dot: true});
}
const ownersOf = (rules, path) => rules.findLast((r) => matches(r.pattern, path))?.owners ?? [];

const tracked = execFileSync("git", ["ls-files"], {cwd: root, encoding: "utf8", maxBuffer: 1e8}).split("\n").filter(Boolean);
const paths = [...tracked, ".github/tool/package.json", "scripts/tool/package.json", "scripts/tool/package-lock.json", "src/content/docs/new-page.mdx"];

test("every file keeps exactly the owners it had", () => {
  const before = rulesOf(BEFORE);
  const now = rulesOf(text);
  assert.ok(tracked.length > 100);
  for (const path of paths) assert.deepEqual(ownersOf(now, path), ownersOf(before, path), path);
  // The baseline itself reads as expected.
  assert.deepEqual(ownersOf(before, ".github/workflows/docs-gate.yml"), [GIANTS]);
  assert.deepEqual(ownersOf(before, "scripts/tool/package.json"), [SDK]);
});

test("the policy, workflows and scripts keep an owner once the blanket rule goes at go live", () => {
  const golive = rulesOf(text).filter((r) => r.pattern !== "*");
  for (const path of [".github/workflows/docs-gate.yml", ".github/docs-ai-policy.yml", ".github/actions/docs-ai-gate/action.yml", "scripts/docs-gate/evaluate.mjs", ".claude/skills/docs-pr-label/SKILL.md", ".claude/skills/docs-pr-label/scripts/pr-facts.sh", "AGENTS.md", "CODEOWNERS"]) {
    assert.deepEqual(ownersOf(golive, path), [GIANTS], path);
  }
  for (const path of ["package.json", "package-lock.json", "scripts/tool/package.json"]) assert.deepEqual(ownersOf(golive, path), [SDK], path);
});

test("no other CODEOWNERS file shadows this one", () => {
  // GitHub reads .github/, then the root, then docs/, and uses only the first it finds.
  assert.equal(existsSync(`${root}.github/CODEOWNERS`), false);
});
