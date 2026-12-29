// GitHub App webhook deliveries for the docs gate (row C7).
// Spec: planning/docs-pr-automation/specs/11-docs-gate.md#trigger-and-events
// Contract: planning/docs-pr-automation/contract.md#event-flow
//
// POST /v1/events receives the App's deliveries, signed with the App's
// webhook secret. The service never trusts event order: each delivery only
// records what can be known at delivery time (the head a label was added on),
// marks the affected heads pending in enforce mode and dispatches docs-gate.yml
// on main, which rereads live state from GitHub. A delivery ID is handled
// once. A missed delivery is caught by the gate's five-minute sweep. No model,
// no spend here: a review request is only stored, and the ledger starts it when
// its rules allow. Reconciliation never creates a paid request.
//
//   pull_request labeled           Record the label event's head, then reconcile the PR.
//   pull_request (any listed)      Reconcile the PRs whose grade names this PR as related.
//   pull_request opened, reopened, ready_for_review, synchronize, closed, and
//   labeled review-again           Record, move or cancel a review request (reviews.mjs, row X1).
//   pull_request_review            Submitted, edited or dismissed: reconcile the PR.
//   pull_request_review_thread     Resolved or unresolved: reconcile the PR.
//
// The PR's own open, push, draft and label events also start docs-gate.yml
// through pull_request_target. The App dispatch covers what that cannot:
// reviews, threads, related PRs, and label heads recorded after the workflow read them.

import {recordReviewEvent} from "./reviews.mjs";
import {GATE_WORKFLOW, dependents, markPending, recordLabelHead} from "./results.mjs";

const PR_ACTIONS = [
  "opened", "reopened", "synchronize", "closed", "ready_for_review", "converted_to_draft",
  "labeled", "unlabeled"
];
const REVIEW_ACTIONS = ["submitted", "edited", "dismissed"];
const THREAD_ACTIONS = ["resolved", "unresolved"];
const SIGNATURE = /^sha256=([0-9a-f]{64})$/;
const DELIVERY = /^[\w-]{1,100}$/;
const encoder = new TextEncoder();

// True when `header` is the HMAC-SHA256 of the raw body under the secret.
export async function verifySignature(secret, body, header) {
  const m = SIGNATURE.exec(header ?? "");
  if (!m || typeof secret !== "string" || secret === "") return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), {name: "HMAC", hash: "SHA-256"}, false, [
    "sign"
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  const want = Uint8Array.from(m[1].match(/../g), (h) => parseInt(h, 16));
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac[i] ^ want[i];
  return diff === 0;
}

// One verified delivery. deps: {db, app, repository}; policy: main's policy.
// Returns {state: "handled" | "repeated" | "ignored", reconcile: PR numbers}.
// GitHub failures throw before the delivery is marked handled, so GitHub's
// redelivery or the sweep tries again.
export async function handleDelivery(deps, policy, {event, delivery, payload}, {now = Date.now} = {}) {
  const {db, repository} = deps;
  if (!DELIVERY.test(delivery ?? "")) return {state: "ignored", reason: "no delivery ID", reconcile: []};
  const seen = await db.prepare("SELECT 1 AS seen FROM deliveries WHERE delivery_id = ?1").bind(delivery).first();
  if (seen) return {state: "repeated", reconcile: []};
  if (payload?.repository?.full_name !== repository) return {state: "ignored", reason: "another repository", reconcile: []};

  const pr = payload.pull_request?.number;
  const plan = planFor(event, payload.action);
  if (!plan || !Number.isSafeInteger(pr)) return {state: "ignored", reason: `${event}.${payload.action}`, reconcile: []};

  const headSha = payload.pull_request.head?.sha;
  let eventId = null;
  if (plan.label) {
    eventId = await recordLabelHead(
      deps,
      {pr, label: payload.label?.name, actor_id: payload.sender?.id, head_sha: headSha, delivery},
      {now}
    );
  }
  if (event === "pull_request") {
    const change = {action: payload.action, pr, label: payload.label?.name, eventId, headSha};
    await recordReviewEvent(deps, policy, change, {now});
  }
  const targets = new Set(plan.self ? [pr] : []);
  if (plan.related) for (const n of await dependents(db, repository, pr)) targets.add(n);
  const reconcile = [...targets].sort((a, b) => a - b);
  await requestGate(deps, policy, reconcile, {now});

  await db
    .prepare("INSERT INTO deliveries (delivery_id, event, received_at) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING")
    .bind(delivery, `${event}.${payload.action}`, new Date(now()).toISOString())
    .run();
  return {state: "handled", reconcile};
}

// Mark each PR's head pending (enforce mode), then dispatch the gate on main.
// A failed dispatch is left to the sweep; a failed pending mark throws.
export async function requestGate(deps, policy, prs, {now = Date.now} = {}) {
  await Promise.all(prs.map((pr) => markPending(deps, pr, policy, {now})));
  // A failed dispatch is caught by the five-minute sweep of every open PR.
  await Promise.all(prs.map((pr) => deps.app.dispatchWorkflow(GATE_WORKFLOW, {pr: String(pr)}).catch(() => {})));
}

// What a delivery changes: the PR itself, the PRs that name it as related,
// and whether it added a label whose head to record.
function planFor(event, action) {
  if (event === "pull_request" && PR_ACTIONS.includes(action)) {
    const label = action === "labeled" || action === "unlabeled";
    return {self: label, related: true, label: action === "labeled"};
  }
  if (event === "pull_request_review" && REVIEW_ACTIONS.includes(action)) return {self: true, related: false};
  if (event === "pull_request_review_thread" && THREAD_ACTIONS.includes(action)) return {self: true, related: false};
  return null;
}
