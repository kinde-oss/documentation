import { test } from "node:test";
import assert from "node:assert/strict";
import { effectiveLevel } from "../evaluate.mjs";

// The effective-level function only: decision-matrix.md, "Classify before
// spending" step 4 and "Recompute on every label change" steps 1 to 3.
// `labels` takes the shape checkLabels returns; only `counted` matters here.

const grade = (raw_level, extra = {}) => ({
  raw_level,
  non_sdk_level: raw_level,
  sdk_code: false,
  risks: [],
  related_prs: [],
  ...extra
});
const counted = (...names) => Object.fromEntries(names.map((n) => [n, { counted: true }]));
const ignored = (...names) => Object.fromEntries(names.map((n) => [n, { counted: false, reason: "stale" }]));
const PRODUCT = "product-code-checked";
const SDK = "sdk-code-checked";
const level = (input) => effectiveLevel(input).level;

test("with no label the level is the raw grade raised to the SDK path floor", () => {
  assert.equal(level({ grade: grade(1) }), 1);
  assert.equal(level({ grade: grade(1), floor: 4 }), 4);
  assert.equal(level({ grade: grade(5), floor: 4 }), 5);
});

test("risks set floors of lv5 and lv6", () => {
  for (const risk of ["lockout", "data-exposure", "money"]) assert.equal(level({ grade: grade(1, { risks: [risk] }) }), 5);
  assert.equal(level({ grade: grade(2, { risks: ["money", "manual-only"] }) }), 6);
});

test("G08: a fresh SDK label replaces lv4 with the non-SDK level, and removing it restores lv4", () => {
  const sdkPr = grade(4, { non_sdk_level: 1, sdk_code: true });
  assert.equal(level({ grade: sdkPr, floor: 4 }), 4);
  const reduced = effectiveLevel({ grade: sdkPr, floor: 4, labels: counted(SDK) });
  assert.equal(reduced.level, 1);
  assert.deepEqual(reduced.applied, ["sdk"]);
  assert.equal(level({ grade: sdkPr, floor: 4, labels: {} }), 4);
});

test("the SDK replacement is a replacement, not a one-level subtraction", () => {
  assert.equal(level({ grade: grade(4, { non_sdk_level: 2, sdk_code: true }), labels: counted(SDK) }), 2);
  assert.equal(level({ grade: grade(2), floor: 4, labels: counted(SDK) }), 2);
});

test("the SDK label does nothing when the SDK change is not what made it lv4", () => {
  const result = effectiveLevel({ grade: grade(4, { non_sdk_level: 4, sdk_code: true }), floor: 4, labels: counted(SDK) });
  assert.equal(result.level, 4);
  assert.deepEqual(result.applied, []);
  assert.equal(level({ grade: grade(3), labels: counted(SDK) }), 3);
});

test("no label lowers lv5 or lv6", () => {
  for (const raw of [5, 6]) {
    const g = grade(raw, { non_sdk_level: 1, sdk_code: true });
    assert.equal(level({ grade: g, floor: 4, labels: counted(SDK, PRODUCT) }), raw);
  }
  const risky = grade(4, { non_sdk_level: 2, sdk_code: true, risks: ["lockout"] });
  assert.equal(level({ grade: risky, labels: counted(SDK, PRODUCT) }), 5);
});

test("G09: a self, stale, bot or unlisted SDK label is ignored", () => {
  const sdkPr = grade(4, { non_sdk_level: 1, sdk_code: true });
  for (const reason of ["self", "stale", "bot", "not-member", "unknown-head", "lookup-failed"]) {
    assert.equal(level({ grade: sdkPr, floor: 4, labels: { [SDK]: { counted: false, reason } } }), 4, reason);
  }
  assert.equal(level({ grade: sdkPr, floor: 4, labels: { [SDK]: { counted: "yes" } } }), 4);
});

test("a fresh product label maps lv2 to lv1", () => {
  const result = effectiveLevel({ grade: grade(2), labels: counted(PRODUCT) });
  assert.equal(result.level, 1);
  assert.deepEqual(result.applied, ["product"]);
  assert.equal(level({ grade: grade(2), labels: ignored(PRODUCT) }), 2);
});

test("G07: lv3 maps to lv2 only when every related PR has a fresh product check", () => {
  const lv3 = grade(3, { related_prs: [901, 903] });
  assert.equal(level({ grade: lv3, labels: counted(PRODUCT), related: { 901: true, 903: false } }), 3);
  assert.equal(level({ grade: lv3, labels: counted(PRODUCT), related: { 901: true } }), 3);
  assert.equal(level({ grade: lv3, labels: counted(PRODUCT), related: { 901: true, 903: true } }), 2);
  assert.equal(level({ grade: grade(3), labels: counted(PRODUCT) }), 2, "an explicit empty list qualifies");
});

test("a plan or visibility change never drops below lv3, whatever the labels", () => {
  const g = (raw, o = {}) => grade(raw, { risks: ["plan-or-visibility"], ...o });
  assert.equal(level({ grade: g(3), labels: counted(PRODUCT) }), 3);
  assert.equal(level({ grade: g(4, { non_sdk_level: 1, sdk_code: true }), floor: 4, labels: counted(SDK, PRODUCT) }), 3);
  assert.equal(level({ grade: g(5), labels: counted(PRODUCT) }), 5, "it never lowers a higher level");
});

test("unknown related PRs do not qualify", () => {
  assert.equal(level({ grade: grade(3, { related_prs: null }), labels: counted(PRODUCT), related: {} }), 3);
  assert.equal(level({ grade: grade(3, { related_prs: [901] }), labels: counted(PRODUCT) }), 3);
});

test("the product label applies once and never touches lv1, lv4 or above", () => {
  assert.equal(level({ grade: grade(1), labels: counted(PRODUCT) }), 1);
  assert.equal(level({ grade: grade(3), labels: counted(PRODUCT) }), 2, "lv3 stops at lv2, not lv1");
  assert.equal(level({ grade: grade(4), labels: counted(PRODUCT) }), 4);
});

test("labels apply in the matrix's order: the SDK replacement, then the product mapping", () => {
  const g = grade(4, { non_sdk_level: 3, sdk_code: true, related_prs: [] });
  const result = effectiveLevel({ grade: g, floor: 4, labels: counted(SDK, PRODUCT) });
  assert.equal(result.level, 2);
  assert.deepEqual(result.applied, ["sdk", "product"]);
});

test("the result is the maximum with the risk floor, human raise and walkthrough escalation", () => {
  const sdkPr = grade(4, { non_sdk_level: 1, sdk_code: true });
  assert.equal(level({ grade: sdkPr, labels: counted(SDK), human_floor: 3 }), 3);
  assert.equal(level({ grade: grade(2), labels: counted(PRODUCT), human_floor: 2 }), 2);
  assert.equal(level({ grade: grade(1), escalation: "walkthrough:comment:77" }), 6);
  // G14: an independent human lv6 raise stays after the escalation clears.
  assert.equal(level({ grade: grade(5), human_floor: 6, escalation: null }), 6);
});

test("the result explains how the level was reached", () => {
  const result = effectiveLevel({
    grade: grade(4, { non_sdk_level: 1, sdk_code: true, risks: ["money"] }),
    floor: 4,
    labels: counted(SDK),
    human_floor: 3
  });
  assert.deepEqual(result, {
    level: 5,
    base: 4,
    reduced: 1,
    applied: ["sdk"],
    floors: { risk: 5, human: 3, escalation: null },
    problem: null
  });
});

test("an invalid grade or floor gives no level rather than a guess", () => {
  const bad = [
    { grade: null },
    { grade: grade(7) },
    { grade: grade(2, { non_sdk_level: 3 }) },
    { grade: grade(2, { sdk_code: "no" }) },
    { grade: grade(2, { risks: ["typo"] }) },
    { grade: grade(2, { risks: undefined }) },
    { grade: grade(2, { related_prs: undefined }) },
    { grade: grade(2, { related_prs: [0] }) },
    { grade: grade(2), floor: 3 },
    { grade: grade(2), human_floor: 0 },
    { grade: grade(2), escalation: 6 }
  ];
  for (const input of bad) {
    const result = effectiveLevel(input);
    assert.equal(result.level, null, JSON.stringify(input));
    assert.equal(typeof result.problem, "string");
  }
});
