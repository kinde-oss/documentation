import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
// minimatch is not a direct dependency: it comes in through the glob devDependency.
import { minimatch } from "minimatch";
import { classify } from "../classify.mjs";

// actions/labeler v5 matches changed-file globs with minimatch and `dot: true`.
// This mirrors the two matchers the config uses so the rules can be checked offline.
const config = yaml.load(readFileSync(new URL("../../../.github/labeler.yml", import.meta.url), "utf8"));
const match = (file, glob) => minimatch(file, glob, { dot: true });
const list = (globs) => [globs].flat();

function labelsFor(files) {
  return Object.entries(config)
    .filter(([, rules]) =>
      rules.some((rule) =>
        rule["changed-files"].some((m) => {
          if (m["any-glob-to-any-file"]) return list(m["any-glob-to-any-file"]).some((g) => files.some((f) => match(f, g)));
          if (m["all-globs-to-any-file"]) return files.some((f) => list(m["all-globs-to-any-file"]).every((g) => match(f, g)));
          throw new Error(`unsupported matcher ${Object.keys(m)}`);
        })
      )
    )
    .map(([label]) => label)
    .sort();
}

test("the config only uses matchers this test understands", () => {
  assert.deepEqual(Object.keys(config).sort(), ["lv4", "sdk", "security and privacy", "site"]);
});

test("an SDK page gets lv4 and keeps sdk", () => {
  assert.deepEqual(labelsFor(["src/content/docs/developer-tools/sdks/native/ios-sdk.mdx"]), ["lv4", "sdk"]);
});

test("a workflow change gets site", () => {
  assert.deepEqual(labelsFor([".github/workflows/validate-links.yml"]), ["site"]);
});

test("files outside src/content get site, including look-alikes", () => {
  for (const file of ["scripts/validate-links.js", "planning/docs-pr-automation/prd.md", "src/content.config.ts", "astro.config.mjs", "src/data/sidebarData.ts", "CODEOWNERS"]) {
    assert.deepEqual(labelsFor([file]), ["site"], file);
  }
});

test("non-SDK pages get neither new label", () => {
  assert.deepEqual(labelsFor(["src/content/docs/build/tokens/about-tokens.mdx", "src/content/docs/get-started/guides/first-things-first.mdx"]), []);
});

test("the existing security and privacy rule still applies", () => {
  assert.deepEqual(labelsFor(["src/content/docs/trust-center/agreements/terms-of-service.mdx"]), ["security and privacy"]);
});

test("a mixed PR gets every matching label", () => {
  assert.deepEqual(
    labelsFor(["src/content/docs/developer-tools/sdks/native/ios-sdk.mdx", "src/content/docs/trust-center/security/x.mdx", "package.json"]),
    ["lv4", "sdk", "security and privacy", "site"]
  );
});

test("classify projects the same path labels as the labeler config", () => {
  for (const files of [
    ["src/content/docs/developer-tools/sdks/native/ios-sdk.mdx"],
    ["src/content/docs/trust-center/security/x.mdx", ".github/workflows/validate-links.yml"],
    ["src/content/docs/build/tokens/about-tokens.mdx"],
    ["scripts/validate-links.js", "src/content/docs/developer-tools/sdks/backend/node.mdx"]
  ]) {
    const result = classify({ files: files.map((filename) => ({ filename, status: "modified" })), complete: true });
    assert.deepEqual(result.labels, labelsFor(files), files.join(", "));
  }
});

test("the labeler takes its lv4 off again when the PR is already lv5 or lv6", () => {
  const wf = yaml.load(readFileSync(new URL("../../../.github/workflows/labeler.yml", import.meta.url), "utf8"));
  const { run } = wf.jobs.labeler.steps.find((step) => step.run);
  const dir = mkdtempSync(join(tmpdir(), "labeler-"));
  // A stand-in gh: lists $LABELS, or records a removal.
  writeFileSync(join(dir, "gh"), '#!/bin/sh\nif [ "$2" = "-X" ]; then echo "$3 $4" >&2; else printf "%s\\n" $LABELS; fi\n', { mode: 0o755 });
  const removed = (labels) => {
    const env = { PATH: `${dir}:${process.env.PATH}`, LABELS: labels, PR: "5", GITHUB_REPOSITORY: "o/r" };
    const r = spawnSync("bash", ["-e", "-c", run], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stderr.trim();
  };
  assert.equal(removed("sdk lv4 lv5"), "DELETE repos/o/r/issues/5/labels/lv4");
  assert.equal(removed("lv6 lv4"), "DELETE repos/o/r/issues/5/labels/lv4");
  for (const labels of ["sdk lv4", "lv5 sdk", "lv3 lv4", ""]) assert.equal(removed(labels), "", labels);
});
