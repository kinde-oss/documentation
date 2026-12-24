// Code-checked labels: who added each one, on which head, and whether it counts.
// Specs: planning/docs-pr-automation/specs/10-code-checked-allowlist.md and
// 04-code-checked-refresh.md. Policy: decision-matrix.md, "Recompute on every
// label change". Shared by the grader and the gate. No model, no credit.
//
// A label counts only from its latest still-active addition in the PR timeline,
// added on the current head by a non-author who is an active member of the
// matching team, read live through the phase 0 GitHub App. There is no list
// file. The head of each label event comes from the record made when its
// delivery arrived (`heads`, keyed by timeline event ID). A commit date never
// proves freshness, so a label with no recorded head does not count.
//
// Only confirmed invalid labels are marked for removal. An unreadable timeline
// or a failed team lookup counts no label and removes none.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Label to the App client's team name (scripts/docs-ai-gate/worker/app.mjs).
export const CODE_CHECKED = Object.freeze({
  "product-code-checked": "giants",
  "sdk-code-checked": "sdk_engineers"
});
const TEAM_NAMES = { giants: "giants", sdk_engineers: "SDK engineers" };
const REMOVE = new Set(["bot", "self", "stale", "not-member"]);
const SHA = /^[0-9a-f]{40}$/;

// The latest still-active addition of each code-checked label, or null.
// Returns {problem} if the timeline cannot be read.
export function activeAdditions(timeline) {
  if (!Array.isArray(timeline)) return { problem: "the PR timeline is unreadable" };
  const additions = Object.fromEntries(Object.keys(CODE_CHECKED).map((l) => [l, null]));
  for (const e of timeline) {
    if (e?.event !== "labeled" && e?.event !== "unlabeled") continue;
    const name = e.label?.name;
    if (!Number.isSafeInteger(e.id) || typeof name !== "string") {
      return { problem: "a label event in the PR timeline is malformed" };
    }
    if (name in additions) additions[name] = e.event === "labeled" ? e : null;
  }
  return { additions };
}

/**
 * @param {{ timeline: object[], heads: Record<string, string|null>, head: string,
 *   author: { login: string, id: number },
 *   isTeamMember: (team: string, login: string) => Promise<boolean> }} input
 *   `isTeamMember` is the phase 0 App client's lookup; it throws when unsure.
 * @returns {Promise<{ labels: Record<string, LabelResult>, remove: string[], problem: string|null }>}
 *   LabelResult: { active, counted, reason, actor, event_id, head_sha, remove }.
 *   Reasons: absent, counted, inputs, unknown-actor, bot, self, unknown-head,
 *   stale, not-member, lookup-failed.
 */
export async function checkLabels({ timeline, heads, head, author, isTeamMember }) {
  const labels = {};
  const fail = (problem) => {
    for (const name of Object.keys(CODE_CHECKED)) labels[name] = result(name, null, "inputs");
    return { labels, remove: [], problem };
  };
  if (!SHA.test(head ?? "")) return fail("the current head is unknown");
  if (!Number.isSafeInteger(author?.id)) return fail("the PR author is unknown");
  const { additions, problem } = activeAdditions(timeline);
  if (problem) return fail(problem);

  const lookups = [];
  for (const [name, team] of Object.entries(CODE_CHECKED)) {
    const event = additions[name];
    const reason = precheck(event, heads, head, author);
    labels[name] = result(name, event, reason ?? "lookup-failed", heads);
    if (!reason) lookups.push({ name, team, login: event.actor.login });
  }

  const answers = await Promise.allSettled(lookups.map((l) => isTeamMember(l.team, l.login)));
  if (answers.some((a) => a.status === "rejected")) {
    // Unknown membership counts nothing and removes nothing, on any label.
    for (const label of Object.values(labels)) label.remove = false;
    return { labels, remove: [], problem: "team membership could not be read" };
  }
  lookups.forEach((l, i) => {
    const member = answers[i].value === true;
    Object.assign(labels[l.name], { counted: member, reason: member ? "counted" : "not-member", remove: !member });
  });
  return { labels, remove: Object.keys(labels).filter((n) => labels[n].remove), problem: null };
}

// The reason a label cannot count without a team lookup, or null if it needs one.
function precheck(event, heads, head, author) {
  if (!event) return "absent";
  const actor = event.actor;
  if (typeof actor?.login !== "string" || !Number.isSafeInteger(actor.id)) return "unknown-actor";
  if (actor.type === "Bot" || actor.login.endsWith("[bot]")) return "bot";
  if (actor.id === author.id) return "self";
  const at = recordedHead(heads, event);
  if (!at) return "unknown-head";
  if (at !== head) return "stale";
  return null;
}

function recordedHead(heads, event) {
  const sha = heads?.[event.id];
  return typeof sha === "string" && SHA.test(sha) ? sha : null;
}

function result(name, event, reason, heads) {
  return {
    active: Boolean(event),
    counted: false,
    reason,
    actor: event?.actor?.login ?? null,
    event_id: event?.id ?? null,
    head_sha: event ? recordedHead(heads, event) : null,
    remove: REMOVE.has(reason)
  };
}

const WHY = {
  "unknown-actor": () => "the account that added it is unknown",
  bot: () => "a bot added it",
  self: () => "the PR author cannot sign off their own PR",
  "unknown-head": () => "the commit it was added on is not recorded",
  stale: (l) => `it was added on an older commit (${l.head_sha.slice(0, 7)})`,
  "not-member": (l, team) => `@${l.actor} is not in the ${TEAM_NAMES[team]} team`,
  "lookup-failed": () => "team membership could not be read, so it was left in place",
  inputs: () => "the PR's label history could not be read"
};

// One line per active label that does not count, for the PR note.
export function notes({ labels }) {
  return Object.entries(labels)
    .filter(([, l]) => l.active && !l.counted)
    .map(([name, l]) => {
      const by = l.actor ? ` from @${l.actor}` : "";
      const action = l.remove ? " It was removed." : "";
      return `- \`${name}\`${by} does not count: ${WHY[l.reason](l, CODE_CHECKED[name])}.${action}`;
    })
    .join("\n");
}

/**
 * Spec 04: on a push, the labels tied to older heads to remove. Pure.
 * Keeps a sign-off already recorded on the new head and a label whose head is
 * not recorded (not proved older; it still counts for nothing). Throws on an
 * unreadable timeline or head so the job fails visibly.
 * @param {{ after: string, live_head: string, timeline: object[], heads: object }} input
 */
export function refresh({ after, live_head, timeline, heads }) {
  if (!SHA.test(after ?? "") || !SHA.test(live_head ?? "")) throw new Error("the pushed or live head is unknown");
  if (after !== live_head) return { state: "superseded", remove: [], keep: [] };
  const { additions, problem } = activeAdditions(timeline);
  if (problem) throw new Error(problem);
  const remove = [];
  const keep = [];
  for (const [label, event] of Object.entries(additions)) {
    if (!event) continue;
    const at = recordedHead(heads, event);
    if (at && at !== after) remove.push({ label, event_id: event.id, head_sha: at });
    else keep.push({ label, reason: at ? "current" : "unknown-head" });
  }
  return { state: "done", remove, keep };
}

// CLI for .github/workflows/docs-code-checked-refresh.yml:
//   node labels.mjs refresh --after SHA --pr pr.json --timeline timeline.json --heads heads.json
function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "refresh") throw new Error(`unknown command ${command}`);
  const required = ["after", "pr", "timeline", "heads"];
  const options = Object.fromEntries(required.map((k) => [k, { type: "string" }]));
  const { values: args } = parseArgs({ args: rest, options, strict: true });
  const missing = required.filter((k) => !args[k]);
  if (missing.length) throw new Error(`missing --${missing.join(", --")}`);
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const out = refresh({
    after: args.after,
    live_head: read(args.pr).head?.sha,
    timeline: read(args.timeline),
    heads: read(args.heads)
  });
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`labels: ${err.message}`);
    process.exit(1);
  }
}
