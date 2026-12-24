// docs-ai-gate comment commands: `/docs-ai approve`, `/docs-ai regrade`,
// `/docs-ai walkthrough` and `@claude review`.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#comment-commands
// Contract: planning/docs-pr-automation/contract.md#event-flow (issue_comment.created)
//
// Two halves, no model anywhere:
// - parseCommand and screenEvent run in docs-ai-commands.yml on main's code,
//   through the docs-ai-gate action. They drop edits, ordinary issues, bots and
//   comments that are not exactly one command, without contacting the ledger.
// - runCommand runs in the ledger service (POST /v1/commands). It rereads the
//   comment, the PR and the commenter's roles live through the App, because
//   only the App can read team membership, and decides. An accepted command is
//   stored once by its request ID, `comment:<id>`, so a redelivery returns the
//   first answer and never binds to a newer head.
//
// What an accepted command records:
// - approve: spending approval for the current head (reserve.mjs), never an intent.
// - regrade, walkthrough and review: an intent, the request a later job
//   reserves with. The ledger drains them into dispatches (results.mjs, reviews.mjs).
// - review while a round is pending or running on this head: `coalesced`,
//   joining that round. A new comment after the round finished is a new intent.
// The ledger's reserve checks spending, counters and approvals again when the
// job runs; this only keeps ineligible requests from becoming intents.

import {recordApproval, statement} from "./worker/reserve.mjs";

export const COMMANDS = Object.freeze({
  "/docs-ai approve": "approve",
  "/docs-ai regrade": "regrade",
  "/docs-ai walkthrough": "walkthrough",
  "@claude review": "review"
});
const KIND = {regrade: "grade", walkthrough: "walkthrough", review: "review"};
const BOT = /\[bot\]$/i;
const LEVEL = /^lv([1-6])$/;

// The command a comment holds, or null. Exactly one non-empty line, and that
// line exactly a command. Anything else is ordinary or ambiguous.
export function parseCommand(text) {
  if (typeof text !== "string") return null;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return lines.length === 1 && Object.hasOwn(COMMANDS, lines[0]) ? COMMANDS[lines[0]] : null;
}

// The workflow's first look at an issue_comment payload. `forward` sends only
// the PR and comment ID on; the ledger rereads everything else live.
export function screenEvent(event) {
  const ignore = (reason) => ({outcome: "ignored", reason});
  if (event?.action !== "created") return ignore("not-created");
  if (!event.issue?.pull_request) return ignore("not-a-pull-request");
  const user = event.comment?.user;
  if (user?.type === "Bot" || BOT.test(user?.login ?? "")) return ignore("bot");
  const command = parseCommand(event.comment?.body);
  if (!command) return ignore("not-a-command");
  const pr = event.issue.number;
  const id = event.comment.id;
  if (!positive(pr) || !positive(id)) return ignore("invalid-event");
  return {outcome: "forward", command, pr, comment_id: String(id)};
}

// Decide one command in the ledger service.
// input: {repo, pr, comment_id} from the commands workflow, already shape-checked.
// deps: {db, app (app.mjs client), policy, now?}
// Returns {v, repo, pr, request, command, sha, actor, outcome, reason}, plus
// `repeated: true` for a redelivery. outcome: ignored, rejected, approved,
// intent or coalesced. GitHub failures throw; the route refuses.
export async function runCommand(
  {repo, pr, comment_id: commentId},
  {db, app, policy, now = Date.now}
) {
  const request = `comment:${commentId}`;
  const earlier = await db
    .prepare("SELECT * FROM command_intents WHERE repo = ?1 AND pr = ?2 AND request = ?3")
    .bind(repo, pr, request)
    .first();
  if (earlier) return {...result(earlier), repeated: true};

  const base = {v: 1, repo, pr, request, command: null, sha: null, actor: null};
  const ignored = (reason) => ({...base, outcome: "ignored", reason});
  const comment = await app.issueComment(Number(commentId));
  if (!comment || comment.issue !== pr) return ignored("stale"); // deleted, or not this PR's
  if (BOT.test(comment.actor.login)) return ignored("bot");
  const command = parseCommand(comment.body);
  if (!command) return ignored("not-a-command"); // edited since it was sent

  let pull;
  try {
    pull = await app.pullRequest(pr);
  } catch (err) {
    if (err?.status === 404) return ignored("not-a-pull-request");
    throw err;
  }
  // The head observed now is the head this command is for. An approval also has
  // to prove that head was there when the comment was made (below).
  const row = {...base, command, sha: pull.head_sha, actor: String(comment.actor.id)};
  if (!pull.open) return {...row, outcome: "rejected", reason: "stale-commit"};
  const {reason, group} = await eligibility(command, {app, comment, pull});
  if (reason) return {...row, outcome: "rejected", reason};

  if (command === "approve") {
    if (!(await headSeenBefore(db, row, pull, comment))) {
      return {...row, outcome: "rejected", reason: "head-moved"};
    }
    const head = {v: 1, repo, pr, sha: row.sha};
    await recordApproval(db, head, row.actor, commentId, {now});
  }
  const limit = group === "writer" ? policy.limits.approved_writer_review_rounds : null;
  const stored = await store(db, row, limit, new Date(now()).toISOString());
  return stored ?? {...row, outcome: "rejected", reason: "counter-limit"};
}

// Whether the PR's current head was already there when the comment was made, so
// an approval never covers a commit pushed while the command was on its way.
// The proof is that nothing was pushed to the head's repository since. That can
// refuse for a push to another branch: comment again. If GitHub no longer says
// (a deleted fork), the ledger must have recorded the head before the comment.
// Times are GitHub's, to the second, so a push in the same second refuses.
export async function headSeenBefore(db, {repo, pr, sha}, pull, comment) {
  const asked = Date.parse(comment.created_at);
  if (!Number.isFinite(asked)) return false;
  const pushed = Date.parse(pull.pushed_at);
  if (Number.isFinite(pushed)) return pushed < asked;
  const row = await db
    .prepare("SELECT recorded_at FROM head_facts WHERE repo = ?1 AND pr = ?2 AND sha = ?3")
    .bind(repo, pr, sha)
    .first();
  return row !== null && Date.parse(row.recorded_at) < asked;
}

// A one-line reply for the PR, built from fixed text, the command, the head and
// the request ID only. Null when nothing should be posted.
export function replyFor(r) {
  if (r.outcome === "ignored" || r.repeated) return null;
  const said = `\`${commandText(r.command)}\``;
  if (r.outcome === "approved") {
    return (
      `docs-ai: ${said} accepted. Claude jobs may spend on commit ${r.sha} only. ` +
      "A new push needs a new approval. This is not a merge approval."
    );
  }
  if (r.outcome === "intent") {
    return `docs-ai: ${said} accepted as ${WHAT[r.command]} for commit ${r.sha} (request ${r.request}).`;
  }
  if (r.outcome === "coalesced") {
    return `docs-ai: ${said} joins the review round already pending or running for commit ${r.sha}.`;
  }
  const why =
    r.reason === "not-trusted" ? WHO[r.command] : (WHY[r.reason] ?? "it could not be checked");
  return `docs-ai: ${said} was not accepted: ${why}.`;
}

// --- Eligibility

// {reason} when the commenter may not ask for this here, plus the author's
// group where the command depends on it.
async function eligibility(command, {app, comment, pull}) {
  const author = comment.actor.id === pull.author.id;
  const no = {reason: "not-trusted"};
  if (command === "approve") {
    if (author) return no;
    return (await app.repoPermission(comment.actor.login)).write ? {} : no;
  }
  if (command === "review") {
    if (!author) return no;
    const group = await authorGroup(app, pull.author);
    if (group === "outside") return no;
    return pull.draft ? {reason: "draft"} : {group};
  }
  // regrade and walkthrough: a giant.
  if (!(await app.isTeamMember("giants", comment.actor.login))) return no;
  if (command === "walkthrough") {
    if (pull.fork || (await authorGroup(app, pull.author)) === "outside") return no;
    if (![5, 6].includes(levelOf(pull.labels))) return {reason: "level"};
  }
  return {};
}

async function authorGroup(app, author) {
  const roles = await app.roles(author.login);
  return roles.staff ? "team" : roles.write ? "writer" : "outside";
}

// The level shown on the PR: its highest lvN label. Until rows B4 and C6
// publish the effective level, the displayed label is the best live source.
function levelOf(labels) {
  const levels = (labels ?? [])
    .map((l) => LEVEL.exec(l)?.[1])
    .filter(Boolean)
    .map(Number);
  return levels.length ? Math.max(...levels) : null;
}

// --- Storage

// A review round is open on this head while an earlier review intent has not
// finished, an initial or label request is pending, a dispatched request's
// result is not out yet, or a round job is running. An intent finishes when the
// round it opened has no running job, when the ledger refused its request and
// never allowed or queued any job for it, or when the drain ended it
// (worker/reviews.mjs). Between a round's jobs, and while one is queued, only
// the dispatched request shows that the round is open.
export const OPEN_REVIEW = `
  EXISTS (SELECT 1 FROM command_intents AS i
    WHERE i.repo = :repo AND i.pr = :pr AND i.sha = :sha
      AND i.command = 'review' AND i.outcome = 'intent'
      AND NOT EXISTS (SELECT 1 FROM rounds AS r
        WHERE r.repo = i.repo AND r.pr = i.pr AND r.opened_by = i.request
          AND NOT EXISTS (SELECT 1 FROM runs WHERE scope = 'live' AND repo = r.repo
            AND pr = r.pr AND round = r.round AND ended_at IS NULL AND expires_at > :now))
      AND NOT (SELECT COALESCE(MIN(d.outcome NOT IN ('allowed', 'queued')), 0)
        FROM reserve_decisions AS d
        WHERE d.scope = 'live'
          AND json_extract(d.request_key, '$.repo') = i.repo
          AND json_extract(d.request_key, '$.pr') = i.pr
          AND json_extract(d.request_key, '$.request') = i.request)
      AND NOT EXISTS (SELECT 1 FROM review_intents AS v
        WHERE v.repo = i.repo AND v.pr = i.pr AND v.request = i.request AND v.state IN ('done', 'dropped')))
  OR EXISTS (SELECT 1 FROM review_intents AS v
    WHERE v.repo = :repo AND v.pr = :pr AND v.sha = :sha AND (v.state = 'dispatched' OR (v.state = 'waiting' AND v.request NOT LIKE 'comment:%'))
      AND NOT EXISTS (SELECT 1 FROM evidence AS e
        WHERE e.repo = v.repo AND e.pr = v.pr AND e.sha = v.sha AND e.check_name = 'docs-review'
          AND e.request = v.request AND e.status <> 'pending' AND e.stored_at >= v.dispatched_at))
  OR EXISTS (SELECT 1 FROM runs WHERE scope = 'live' AND repo = :repo AND pr = :pr
    AND sha = :sha AND round IS NOT NULL AND ended_at IS NULL AND expires_at > :now)`;
// Rounds count as reserve.mjs counts them: a review-again label's round is extra.
const OVER_LIMIT = `:round_limit IS NOT NULL AND (SELECT COUNT(*) FROM rounds
  WHERE repo = :repo AND pr = :pr AND opened_by NOT LIKE 'label:%') >= :round_limit`;
// Approve and intent rows insert as they are. A review coalesces into an open
// round, is refused at the round limit, or becomes an intent: one statement, so
// two comments cannot both open a round.
const INSERT = `
  WITH s AS (SELECT :command = 'review' AND (${OPEN_REVIEW}) AS open,
                    :command = 'review' AND (${OVER_LIMIT}) AS over)
  INSERT INTO command_intents (repo, pr, request, command, kind, sha, actor, outcome, created_at)
  SELECT :repo, :pr, :request, :command, :kind, :sha, :actor,
    CASE WHEN :command = 'approve' THEN 'approved' WHEN s.open THEN 'coalesced' ELSE 'intent' END,
    :now
  FROM s WHERE s.open OR NOT s.over
  ON CONFLICT DO NOTHING`;

// Store an accepted command once. A concurrent redelivery that lost the insert
// gets the stored row marked repeated, so it neither replies nor wakes twice.
// Null means the round limit refused a review.
async function store(db, row, limit, at) {
  const params = {...row, kind: KIND[row.command] ?? null, round_limit: limit, now: at};
  const [insert, read] = await db.batch([
    statement(db, INSERT, params),
    statement(
      db,
      "SELECT * FROM command_intents WHERE repo = :repo AND pr = :pr AND request = :request",
      params
    )
  ]);
  const stored = read.results[0];
  if (!stored) return null;
  return insert.meta.changes === 1 ? result(stored) : {...result(stored), repeated: true};
}

function result(stored) {
  return {
    v: 1,
    repo: stored.repo,
    pr: stored.pr,
    request: stored.request,
    command: stored.command,
    sha: stored.sha,
    actor: stored.actor,
    outcome: stored.outcome,
    reason: null
  };
}

// --- Reply text

const WHAT = {
  regrade: "a request for one fresh grade",
  walkthrough: "a walkthrough request",
  review: "a request for another review round"
};
const WHO = {
  approve: "it needs the Write role or above, and cannot come from the PR's author",
  regrade: "only a member of the giants team can ask for a fresh grade",
  walkthrough:
    "only a member of the giants team can ask, on a same-repository PR by the Kinde team or an approved writer",
  review: "only the PR's author can ask, when they are in the Kinde team or an approved writer"
};
const WHY = {
  "stale-commit": "the pull request is closed",
  "head-moved":
    "something was pushed around the time of the comment. Check the latest commit, then comment again",
  draft: "the pull request is a draft. Mark it ready for review first",
  level: "walkthroughs run only on lv5 and lv6 pull requests",
  "counter-limit":
    "this pull request has used its review rounds. A giant's review-again label grants one more",
  "ledger-unavailable": "the ledger could not check it. Nothing started. Comment again later"
};

function commandText(name) {
  return Object.keys(COMMANDS).find((t) => COMMANDS[t] === name) ?? "command";
}

function positive(n) {
  return Number.isSafeInteger(n) && n > 0;
}
