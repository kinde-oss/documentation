// A ledger on a local D1 with a fake clock and predictable IDs, shared by the
// settlement and queue suites.

import assert from "node:assert/strict";
import yaml from "js-yaml";
import {loadPolicy, validatePolicy} from "../../policy.mjs";
import {reserve, reserveReplay} from "../reserve.mjs";
import {createD1} from "./d1.mjs";
import {POLICY_TEXT} from "./policy-text.mjs";

export const policy = loadPolicy(POLICY_TEXT);
export function policyWith(limits) {
  const obj = yaml.load(POLICY_TEXT);
  Object.assign(obj.limits, limits);
  return validatePolicy(obj);
}

export const REPO = "kinde-oss/documentation";
export const T0 = Date.UTC(2026, 11, 18, 12); // 18 December 2026 12:00 UTC
export const MIN = 60 * 1000;
export const sha = (n) => n.toString(16).padStart(40, "0");
export const TEAM = {id: "1001", group: "team"};
export const OUTSIDER = {id: "3003", group: "outside"};
export const GIANT = {id: "4004", giant: true};

// An automatic grade on PR `pr`, head sha(pr) unless given.
export function grade(pr, o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: sha(pr),
    kind: "grade",
    request: "auto",
    unit: "pr",
    attempt: 1,
    actor: null,
    round: null,
    ...o
  };
}
export const product = (pr, o = {}) => grade(pr, {kind: "product-check", ...o});

// GitHub facts for a PR that is open on the request's head, by a team member.
export function live(r, o = {}) {
  return {
    paused: false,
    open: true,
    head_sha: r.sha,
    fork: false,
    author: TEAM,
    requester: null,
    ...o
  };
}

// IDs count up, or down with `descending`, so tests can tell queue ID order
// from insertion order.
export function setup({use = policy, descending = false} = {}) {
  const db = createD1();
  const clock = {t: T0};
  let n = descending ? 0xffffff : 0;
  const newId = () =>
    `00000000-0000-4000-8000-${(descending ? --n : ++n).toString(16).padStart(12, "0")}`;
  const opts = {now: () => clock.t, newId};
  const go = (r, l = {}) => reserve(db, use, r, live(r, l), opts);
  const replay = (r, l = {paused: false}) => reserveReplay(db, use, r, l, opts);
  return {db, clock, opts, go, replay, use};
}

export const allowed = (res) => {
  assert.equal(res.state, "allowed", JSON.stringify(res));
  return res;
};
export const queued = (res) => {
  assert.equal(res.state, "queued", JSON.stringify(res));
  return res;
};

export const opus = (o = {}) => ({
  model_id: "claude-opus-5-5",
  input: 1000,
  cache_write_5m: 0,
  cache_read: 0,
  output: 100,
  ...o
});

export async function runRow(db, reservationId) {
  return db.prepare("SELECT * FROM runs WHERE reservation_id = ?1").bind(reservationId).first();
}

export async function queueRows(db) {
  return (await db.prepare("SELECT * FROM queue ORDER BY queue_id").all()).results;
}
