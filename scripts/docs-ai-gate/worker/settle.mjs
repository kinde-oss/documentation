// Settlement for the docs-ai-gate ledger: the settle side of the Worker.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#ledger-service
// Contract: planning/docs-pr-automation/contract.md#ledger-service
//
// A reservation holds its full cap from the moment it is allowed. Settlement
// replaces that hold with the charge, once, in one statement guarded by
// `ended_at IS NULL`, so duplicate or concurrent settlements cannot release
// credit twice. A late settlement, after the run expired and freed its slot,
// is reconciled the same way. Spend stays on the reservation's UTC start day
// and month. A run that is never settled keeps its full hold.
//
// Waking the queue after settlement is the route's job (A5): it calls
// queue.mjs claimNext once settle returns.

import {PINNED_MODEL} from "../policy.mjs";

export const OUTCOMES = Object.freeze(["succeeded", "failed", "timed-out", "cancelled", "limit"]);
const SETTLEMENT_FIELDS = ["reservation_id", "used_usd_micros", "calls", "outcome"];
const USAGE_FIELDS = ["model_id", "input", "cache_write_5m", "cache_read", "output"];
const TOKEN_FIELDS = USAGE_FIELDS.slice(1);
export const RESERVATION_ID = /^rsv_[0-9a-f-]{36}$/;

export class SettleError extends Error {
  // code: invalid-settlement | unknown-reservation | conflict | ledger-unavailable
  constructor(code, message) {
    super(message);
    this.name = "SettleError";
    this.code = code;
  }
}

// Record the outcome and usage of one attempt, live or replay. Returns the
// stored Settlement. Repeating it returns the same; different data throws
// a `conflict`.
export async function settle(db, policy, settlement, {now = Date.now} = {}) {
  const check = validateSettlement(settlement);
  if (!check.ok) throw new SettleError("invalid-settlement", check.message);
  const {reservation_id, used_usd_micros, outcome} = settlement;
  const calls = settlement.calls === null ? null : settlement.calls.map(canonicalUsage);
  const callsJson = calls === null ? null : JSON.stringify(calls);
  // Known usage is charged at the higher of the reported amount and the metered
  // calls. Unknown usage keeps the full cap, or more if more was reported.
  const charge =
    used_usd_micros !== null && calls !== null
      ? Math.max(used_usd_micros, meteredMicros(policy.pricing, calls))
      : null;

  let results;
  try {
    results = await db.batch([
      db
        .prepare(
          `UPDATE runs SET ended_at = ?2, outcome = ?3, used_usd_micros = ?4, calls = ?5,
             charged_usd_micros = COALESCE(?6, MAX(max_usd_micros, COALESCE(?4, 0)))
           WHERE reservation_id = ?1 AND ended_at IS NULL`
        )
        .bind(
          reservation_id,
          new Date(now()).toISOString(),
          outcome,
          used_usd_micros,
          callsJson,
          charge
        ),
      db
        .prepare("SELECT used_usd_micros, calls, outcome FROM runs WHERE reservation_id = ?1")
        .bind(reservation_id)
    ]);
  } catch {
    throw new SettleError("ledger-unavailable", "the ledger could not be read or written");
  }

  const row = results[1].results[0];
  if (!row) throw new SettleError("unknown-reservation", `no reservation ${reservation_id}`);
  if (
    row.outcome !== outcome ||
    row.used_usd_micros !== used_usd_micros ||
    row.calls !== callsJson
  ) {
    throw new SettleError("conflict", `${reservation_id} is already settled with other data`);
  }
  return {reservation_id, used_usd_micros, calls, outcome};
}

// Cost of the calls at the policy's meter prices, in microdollars, rounded up once.
export function meteredMicros(pricing, calls) {
  const p = pricing.meter_micros_per_mtok;
  let total = 0n;
  for (const c of calls) {
    for (const f of TOKEN_FIELDS) total += BigInt(c[f]) * BigInt(p[f]);
  }
  return Number((total + 999_999n) / 1_000_000n);
}

// Check a Settlement against the contract. Success requires known usage, some
// output and the pinned model on every call; anything else must settle as a
// failure. A job that made no call produced nothing to accept.
export function validateSettlement(s) {
  if (!isObject(s) || !sameKeys(s, SETTLEMENT_FIELDS)) {
    return fail(`a settlement has exactly ${SETTLEMENT_FIELDS.join(", ")}`);
  }
  if (typeof s.reservation_id !== "string" || !RESERVATION_ID.test(s.reservation_id)) {
    return fail("reservation_id is malformed");
  }
  if (s.used_usd_micros !== null && !isCount(s.used_usd_micros)) {
    return fail("used_usd_micros must be null or a non-negative integer");
  }
  if (s.calls !== null && !(Array.isArray(s.calls) && s.calls.every(validUsage))) {
    return fail("calls must be null or a list of Usage records");
  }
  if (!OUTCOMES.includes(s.outcome)) return fail("outcome is not recognised");
  if (s.outcome === "succeeded") {
    if (s.used_usd_micros === null || s.calls === null) {
      return fail("success needs known usage");
    }
    if (!s.calls.some((c) => c.output > 0)) return fail("success needs a call with output");
    if (!s.calls.every((c) => c.model_id === PINNED_MODEL)) {
      return fail(`success needs ${PINNED_MODEL} on every call`);
    }
  }
  return {ok: true};
}

function validUsage(u) {
  return (
    isObject(u) &&
    sameKeys(u, USAGE_FIELDS) &&
    (u.model_id === null || typeof u.model_id === "string") &&
    TOKEN_FIELDS.every((f) => isCount(u[f]))
  );
}

// Fixed key order, so stored and repeated settlements compare as text.
function canonicalUsage(u) {
  return Object.fromEntries(USAGE_FIELDS.map((f) => [f, u[f]]));
}

function isCount(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

function fail(message) {
  return {ok: false, message};
}
