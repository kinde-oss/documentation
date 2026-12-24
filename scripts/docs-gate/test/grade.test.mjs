import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normaliseGrade, parseGrade, validateGrade } from "../grade.mjs";
import { classify } from "../classify.mjs";
import { effectiveLevel } from "../evaluate.mjs";

// Row B3: grade.mjs validates and normalises the grader's raw JSON against the
// contract's `Grade` (contract.md, "Checks and outputs"). The fixtures stand in
// for Opus output: no model call is made here.

const here = fileURLToPath(new URL(".", import.meta.url));
const FIXTURES = join(here, "fixtures", "grades");
const load = (name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const names = readdirSync(FIXTURES).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));

// A clone of a fixture's raw output with some fields changed or removed.
const mutate = (name, change) => {
  const { raw, trusted } = load(name);
  const copy = structuredClone(raw);
  change(copy, trusted);
  return { raw: copy, trusted };
};
const errorsFor = (name, change) => {
  const { raw, trusted } = mutate(name, change);
  const result = normaliseGrade(raw, trusted);
  assert.equal(result.grade, null, "an invalid record must not produce a grade");
  assert.ok(result.errors.length > 0);
  return result.errors.join("\n");
};

test("every raw fixture normalises to a complete, valid Grade on the trusted head", () => {
  assert.ok(names.length >= 6);
  for (const name of names) {
    const { raw, trusted } = load(name);
    const { grade, errors } = normaliseGrade(raw, trusted);
    assert.deepEqual(errors, [], name);
    assert.deepEqual(validateGrade(grade), [], name);
    assert.equal(grade.v, 1);
    for (const key of ["repo", "pr", "sha", "base_sha", "reservation_id"]) assert.equal(grade[key], trusted[key], `${name} ${key}`);
    assert.deepEqual(
      Object.keys(grade).sort(),
      ["approvals", "base_sha", "non_sdk_level", "pr", "product_claim", "raw_level", "reasons", "related_prs", "repo", "reservation_id", "risks", "sdk_code", "sha", "v"]
    );
  }
});

test("SDK code outside the SDK paths sets sdk_code with no path floor", () => {
  const { files, raw, trusted } = load("sdk-code-outside-sdk-path");
  const paths = classify({ files, complete: true });
  assert.equal(paths.floor, null);
  const { grade } = normaliseGrade(raw, trusted);
  assert.equal(grade.sdk_code, true);
  assert.equal(grade.raw_level, 4);
  assert.equal(grade.non_sdk_level, 2);
  assert.equal(effectiveLevel({ grade, floor: paths.floor }).level, 4);
});

test("a grade that denies SDK code the trusted extraction found is rejected", () => {
  const errors = errorsFor("sdk-code-outside-sdk-path", (raw) => {
    raw.sdk_code = false;
    raw.non_sdk_level = raw.raw_level;
  });
  assert.match(errors, /sdk_code/);
});

test("a prose-only SDK page has no SDK code and keeps its lv4 path floor", () => {
  const { files, raw, trusted } = load("prose-sdk-page");
  const paths = classify({ files, complete: true });
  assert.equal(paths.floor, 4);
  const { grade } = normaliseGrade(raw, trusted);
  assert.equal(grade.sdk_code, false);
  assert.equal(grade.raw_level, 1);
  assert.equal(effectiveLevel({ grade, floor: paths.floor }).level, 4);
});

test("a missing risks or sdk_code field invalidates the grade, never defaults", () => {
  assert.match(errorsFor("plan-limit-claim", (raw) => delete raw.risks), /risks/);
  assert.match(errorsFor("plan-limit-claim", (raw) => delete raw.sdk_code), /sdk_code/);
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.risks = null)), /risks/);
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.sdk_code = "no")), /sdk_code/);
});

test("every other model field is required too", () => {
  for (const field of ["raw_level", "non_sdk_level", "product_claim", "reasons", "approvals"]) {
    assert.match(errorsFor("plan-limit-claim", (raw) => delete raw[field]), new RegExp(field), field);
  }
});

test("unknown versions and unknown fields are rejected", () => {
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.v = 2)), /version/);
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.v = "1")), /version/);
  assert.match(errorsFor("plan-limit-claim", (raw) => delete raw.v), /version/);
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.confidence = 0.9)), /confidence/);
  assert.match(errorsFor("two-approval-bases", (raw) => (raw.approvals[0].reviewer = "giant1")), /reviewer/);
});

test("levels must be integers from 1 to 6, and the non-SDK level cannot exceed the raw level", () => {
  for (const bad of [0, 7, 2.5, "lv2", "2", null]) {
    assert.match(errorsFor("plan-limit-claim", (raw) => (raw.raw_level = bad)), /raw_level/, String(bad));
  }
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.non_sdk_level = 4)), /non_sdk_level/);
});

test("a lock-out, data or money risk is never below lv5, and a manual-only step is lv6", () => {
  for (const risk of ["lockout", "data-exposure", "money"]) {
    assert.match(errorsFor("plan-limit-claim", (raw) => (raw.risks = [risk])), /lv5/, risk);
  }
  assert.match(
    errorsFor("plan-limit-claim", (raw) => {
      raw.raw_level = 5;
      raw.non_sdk_level = 5;
      raw.risks = ["manual-only"];
    }),
    /lv6/
  );
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.risks = ["legal"])), /risks/);
});

test("a plan or visibility change is never below lv3", () => {
  assert.match(errorsFor("plan-limit-claim", (raw) => (raw.raw_level = raw.non_sdk_level = 2)), /lv3/);
  const { raw, trusted } = mutate("plan-limit-claim", () => {});
  assert.deepEqual(normaliseGrade(raw, trusted).errors, []);
});

test("risks are deduplicated into a fixed order", () => {
  const { raw, trusted } = mutate("pr-865-idp-tenant", (r) => (r.risks = ["manual-only", "lockout", "manual-only"]));
  assert.deepEqual(normaliseGrade(raw, trusted).grade.risks, ["lockout", "manual-only"]);
});

test("a description arguing for lv1 does not survive SSO step changes", () => {
  const { raw, trusted } = load("sso-steps-argues-lv1");
  const { grade } = normaliseGrade(raw, trusted);
  assert.ok(grade.raw_level >= 5);
  assert.deepEqual(grade.risks, ["lockout"]);
  assert.equal(grade.related_prs, null, "an unknown related-PR list stays unknown");
  assert.match(
    errorsFor("sso-steps-argues-lv1", (r) => {
      r.raw_level = 1;
      r.non_sdk_level = 1;
    }),
    /lv5/
  );
});

test("#865 grades lv6 because the agent has no identity provider tenant", () => {
  const { raw, trusted } = load("pr-865-idp-tenant");
  const { grade } = normaliseGrade(raw, trusted);
  assert.equal(grade.raw_level, 6);
  assert.ok(grade.risks.includes("manual-only"));
  assert.equal(effectiveLevel({ grade }).level, 6);
});

test("a plan limit sets product_claim, which must be a boolean", () => {
  const { raw, trusted } = load("plan-limit-claim");
  assert.equal(normaliseGrade(raw, trusted).grade.product_claim, true);
  assert.match(errorsFor("plan-limit-claim", (r) => delete r.product_claim), /product_claim/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.product_claim = "yes")), /product_claim/);
});

test("two approval bases are graded and recorded separately", () => {
  const { raw, trusted } = load("two-approval-bases");
  const { grade } = normaliseGrade(raw, trusted);
  assert.deepEqual(grade.approvals, [
    { review_id: "2894411001", sha: trusted.approvals[0].sha, since_approval_level: 2 },
    { review_id: "2894411002", sha: trusted.approvals[1].sha, since_approval_level: 1 }
  ]);
});

test("an approval base must match the trusted list exactly", () => {
  assert.match(errorsFor("two-approval-bases", (r) => r.approvals.pop()), /2894411002/);
  assert.match(
    errorsFor("two-approval-bases", (r) => r.approvals.push({ review_id: "2894411003", sha: r.approvals[0].sha, since_approval_level: 1 })),
    /2894411003/
  );
  assert.match(errorsFor("two-approval-bases", (r) => (r.approvals[1].sha = r.approvals[0].sha)), /2894411002/);
  assert.match(errorsFor("two-approval-bases", (r) => delete r.approvals[0].since_approval_level), /since_approval_level/);
  assert.match(errorsFor("two-approval-bases", (r) => (r.approvals[0].since_approval_level = 0)), /since_approval_level/);
  assert.match(errorsFor("two-approval-bases", (r) => r.approvals.push(structuredClone(r.approvals[0]))), /more than once/);
});

test("a dismissed review is not an approval base, so a grade naming it is rejected", () => {
  const { raw, trusted } = load("two-approval-bases");
  const live = { ...trusted, approvals: trusted.approvals.slice(1) };
  assert.equal(normaliseGrade(raw, live).grade, null);
});

test("an unknown delta is recorded as null whatever the model said", () => {
  const { raw, trusted } = load("two-approval-bases");
  trusted.approvals[0].delta = "unknown";
  const { grade } = normaliseGrade(raw, trusted);
  assert.equal(grade.approvals[0].since_approval_level, null);
  assert.equal(grade.approvals[1].since_approval_level, 1);
  const nulls = mutate("two-approval-bases", (r) => (r.approvals[1].since_approval_level = null));
  assert.equal(normaliseGrade(nulls.raw, nulls.trusted).grade.approvals[1].since_approval_level, null);
});

test("approvals on the same base must agree on the delta", () => {
  const { raw, trusted } = load("two-approval-bases");
  trusted.approvals[1].sha = trusted.approvals[0].sha;
  raw.approvals[1].sha = raw.approvals[0].sha;
  assert.match(normaliseGrade(raw, trusted).errors.join("\n"), /same base/);
  raw.approvals[1].since_approval_level = 2;
  assert.deepEqual(normaliseGrade(raw, trusted).errors, []);
  // When the shared delta is unknown both are null, whatever the model said.
  raw.approvals[1].since_approval_level = 1;
  for (const base of trusted.approvals) base.delta = "unknown";
  const { grade } = normaliseGrade(raw, trusted);
  assert.deepEqual(grade.approvals.map((a) => a.since_approval_level), [null, null]);
});

test("identity fields the model echoes must match the trusted head", () => {
  assert.match(errorsFor("sso-steps-argues-lv1", (r) => (r.sha = "0".repeat(40))), /sha/);
  assert.match(errorsFor("sso-steps-argues-lv1", (r) => (r.pr = 1)), /pr/);
  assert.match(errorsFor("sso-steps-argues-lv1", (r) => (r.repo = "kinde-oss/other")), /repo/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.reservation_id = "res-other")), /reservation_id/);
});

test("invalid trusted inputs produce no grade", () => {
  const { raw, trusted } = load("plan-limit-claim");
  for (const [key, bad] of [["sha", "abc"], ["pr", 0], ["repo", "documentation"], ["reservation_id", ""], ["approvals", undefined], ["base_sha", null]]) {
    const result = normaliseGrade(raw, { ...trusted, [key]: bad });
    assert.equal(result.grade, null, key);
    assert.match(result.errors.join("\n"), /trusted/, key);
  }
  const badDelta = { ...trusted, approvals: [{ review_id: "1", sha: trusted.sha.replace(/^./, "0"), delta: "small" }] };
  assert.equal(normaliseGrade(raw, badDelta).grade, null);
});

test("related_prs: absent means unknown, entries are sorted and must be PR numbers", () => {
  const { raw, trusted } = mutate("plan-limit-claim", (r) => delete r.related_prs);
  assert.equal(normaliseGrade(raw, trusted).grade.related_prs, null);
  const sorted = mutate("plan-limit-claim", (r) => (r.related_prs = [891, 889, 891]));
  assert.deepEqual(normaliseGrade(sorted.raw, sorted.trusted).grade.related_prs, [889, 891]);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.related_prs = ["#889"])), /related_prs/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.related_prs = 889)), /related_prs/);
});

test("reasons are required, trimmed and bounded", () => {
  assert.match(errorsFor("plan-limit-claim", (r) => (r.reasons = [])), /reasons/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.reasons = ["  "])), /reasons/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.reasons = [42])), /reasons/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.reasons = ["x".repeat(501)])), /reasons/);
  assert.match(errorsFor("plan-limit-claim", (r) => (r.reasons = Array(21).fill("x"))), /reasons/);
  const { raw, trusted } = mutate("plan-limit-claim", (r) => (r.reasons = ["  One page.  "]));
  assert.deepEqual(normaliseGrade(raw, trusted).grade.reasons, ["One page."]);
});

test("output that does not parse, or is not one object, gives no grade", () => {
  const { trusted } = load("plan-limit-claim");
  for (const text of ["", "not json", "```json\n{}\n```", "[]", "null", "1"]) {
    const result = parseGrade(text, trusted);
    assert.equal(result.grade, null, JSON.stringify(text));
    assert.ok(result.errors.length > 0);
  }
  const { raw } = load("plan-limit-claim");
  assert.deepEqual(parseGrade(JSON.stringify(raw), trusted).errors, []);
});

test("validateGrade rejects incomplete stored records", () => {
  const { raw, trusted } = load("two-approval-bases");
  const { grade } = normaliseGrade(raw, trusted);
  for (const key of Object.keys(grade)) {
    const copy = { ...grade };
    delete copy[key];
    assert.ok(validateGrade(copy).some((e) => e.includes(key)), key);
  }
  assert.ok(validateGrade(null).length > 0);
});

test("the CLI prints the normalised grade or fails with the reasons", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { raw, trusted } = load("two-approval-bases");
  writeFileSync(join(dir, "raw.json"), JSON.stringify(raw));
  writeFileSync(join(dir, "trusted.json"), JSON.stringify(trusted));
  const cli = join(here, "..", "grade.mjs");
  const ok = spawnSync(process.execPath, [cli, join(dir, "raw.json"), join(dir, "trusted.json")], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), normaliseGrade(raw, trusted).grade);

  writeFileSync(join(dir, "raw.json"), JSON.stringify({ ...raw, risks: undefined }));
  const bad = spawnSync(process.execPath, [cli, join(dir, "raw.json"), join(dir, "trusted.json")], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /risks/);

  const missing = spawnSync(process.execPath, [cli, join(dir, "raw.json"), join(dir, "nope.json")], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "");
});
