-- docs-ai-gate ledger: Cloudflare D1 (SQLite).
-- Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#ledger-service
-- Contract: planning/docs-pr-automation/contract.md#one-record-per-request-one-charge-per-attempt
--
-- Money is integer microdollars. Times are UTC ISO 8601 strings from
-- Date#toISOString, all the same length, so they compare correctly as text.
-- reserve.mjs decides and writes each reservation in one D1 batch, which is
-- one transaction. The unique indexes below are a second line of defence: a
-- duplicate request key cannot be stored even if that logic were wrong.

-- Owner-approved one-off budgets for replays. Never a live balance. Write-once.
CREATE TABLE IF NOT EXISTS replay_budgets (
  budget_id TEXT PRIMARY KEY,
  approved_by TEXT NOT NULL,
  limit_usd_micros INTEGER NOT NULL CHECK (limit_usd_micros > 0),
  expires_at TEXT NOT NULL,
  policy_revision TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- One row per paid job attempt, live or replay. While unsettled the row holds
-- its full cap; settlement (A4) replaces the hold with the charge. Budgets sum
-- charged_usd_micros only, so an attempt never counts twice.
CREATE TABLE IF NOT EXISTS runs (
  reservation_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('live', 'replay')),
  -- Live request key: (repo, pr, sha, kind, request, unit, attempt).
  repo TEXT,
  pr INTEGER,
  sha TEXT,
  request TEXT,
  -- Replay key: (budget_id, case_id, kind, unit, attempt).
  budget_id TEXT REFERENCES replay_budgets (budget_id),
  case_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('grade', 'review', 'challenge', 'consistency',
    'sdk-method-check', 'walkthrough', 'product-check')),
  unit TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
  actor TEXT,
  round INTEGER CHECK (round > 0),
  author TEXT,
  queue_id TEXT,
  policy_revision TEXT NOT NULL,
  requested_model TEXT NOT NULL CHECK (requested_model = 'claude-opus-5-5'),
  prompt_revision TEXT,
  max_usd_micros INTEGER NOT NULL CHECK (max_usd_micros > 0),
  charged_usd_micros INTEGER NOT NULL CHECK (charged_usd_micros >= 0),
  -- UTC start day and month: spend is attributed here even if settled later.
  day TEXT NOT NULL,
  month TEXT NOT NULL,
  started_at TEXT NOT NULL,
  -- Start plus the job's timeout plus five minutes. After this an unsettled
  -- run frees its concurrency slot, but keeps its full charge.
  expires_at TEXT NOT NULL,
  -- Settlement, written by A4. ended_at IS NULL means unsettled.
  ended_at TEXT,
  outcome TEXT CHECK (outcome IN ('succeeded', 'failed', 'timed-out', 'cancelled', 'limit')),
  used_usd_micros INTEGER CHECK (used_usd_micros >= 0),
  calls TEXT, -- JSON Usage[]; null means unknown usage
  CHECK (
    (scope = 'live' AND repo IS NOT NULL AND pr IS NOT NULL AND sha IS NOT NULL
      AND request IS NOT NULL AND budget_id IS NULL AND case_id IS NULL)
    OR (scope = 'replay' AND budget_id IS NOT NULL AND case_id IS NOT NULL
      AND repo IS NULL AND pr IS NULL AND sha IS NULL AND request IS NULL AND round IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS runs_live_key
  ON runs (repo, pr, sha, kind, request, unit, attempt) WHERE scope = 'live';
CREATE UNIQUE INDEX IF NOT EXISTS runs_replay_key
  ON runs (budget_id, case_id, kind, unit, attempt) WHERE scope = 'replay';
-- One job per kind and unit in a round, however many requests coalesce into it.
CREATE UNIQUE INDEX IF NOT EXISTS runs_round_unit
  ON runs (repo, pr, round, kind, unit, attempt) WHERE round IS NOT NULL;
-- Covering indexes for the PR, day, month and replay budget sums, and the slot count.
CREATE INDEX IF NOT EXISTS runs_pr_spend
  ON runs (repo, pr, charged_usd_micros) WHERE scope = 'live';
CREATE INDEX IF NOT EXISTS runs_day_spend
  ON runs (day, charged_usd_micros) WHERE scope = 'live';
CREATE INDEX IF NOT EXISTS runs_month_spend
  ON runs (month, charged_usd_micros) WHERE scope = 'live';
CREATE INDEX IF NOT EXISTS runs_budget_spend
  ON runs (budget_id, charged_usd_micros) WHERE scope = 'replay';
CREATE INDEX IF NOT EXISTS runs_unsettled ON runs (expires_at) WHERE ended_at IS NULL;

-- Review rounds. A review, its challenge, consistency pass and SDK method check
-- share one round, charged to the counters once when its first job reserves.
-- opened_by is the request that opened it: auto, comment:<id> or label:<id>.
-- Each request opens at most one round per PR.
CREATE TABLE IF NOT EXISTS rounds (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  round INTEGER NOT NULL CHECK (round > 0),
  sha TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  reservation_id TEXT NOT NULL REFERENCES runs (reservation_id),
  opened_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, round),
  UNIQUE (repo, pr, opened_by)
);

-- Jobs refused by the concurrency limit. An entry holds no credit and no slot
-- until A4 leases it; an unexpired lease holds one slot. Redeeming the lease
-- through reserve removes the entry.
CREATE TABLE IF NOT EXISTS queue (
  queue_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('live', 'replay')),
  repo TEXT,
  pr INTEGER,
  sha TEXT,
  request TEXT,
  budget_id TEXT REFERENCES replay_budgets (budget_id),
  case_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('grade', 'review', 'challenge', 'consistency',
    'sdk-method-check', 'walkthrough', 'product-check')),
  unit TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
  actor TEXT,
  round INTEGER,
  author TEXT,
  urgent INTEGER NOT NULL CHECK (urgent IN (0, 1)),
  policy_revision TEXT NOT NULL,
  queued_at TEXT NOT NULL,
  lease_until TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS queue_live_key
  ON queue (repo, pr, sha, kind, request, unit, attempt) WHERE scope = 'live';
CREATE UNIQUE INDEX IF NOT EXISTS queue_replay_key
  ON queue (budget_id, case_id, kind, unit, attempt) WHERE scope = 'replay';
CREATE INDEX IF NOT EXISTS queue_lease ON queue (lease_until) WHERE lease_until IS NOT NULL;

-- Spending approval (/docs-ai approve) for one outside head. A push needs a new one.
CREATE TABLE IF NOT EXISTS approvals (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  actor TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, sha)
);

-- Every reserve decision that reached the ledger, including refusals and queueing.
-- ref_id is the reservation or queue ID. request_key is the request's key as JSON.
CREATE TABLE IF NOT EXISTS reserve_decisions (
  decision_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('live', 'replay')),
  request_key TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  ref_id TEXT
);
-- The drains look up a request's latest decision on every tick.
CREATE INDEX IF NOT EXISTS reserve_decisions_pr ON reserve_decisions
  (json_extract(request_key, '$.repo'), json_extract(request_key, '$.pr'), decided_at) WHERE scope = 'live';

-- Accepted comment commands (A6, scripts/docs-ai-gate/commands.mjs), one row per
-- comment, keyed by its request ID comment:<id>. A redelivery returns this row
-- and never binds the comment to a newer head. `approved` recorded spending
-- approval for sha; `intent` is a request a job will reserve with (kind and
-- request); `coalesced` joined a review round already pending or running on sha.
-- Rejected and ignored comments are not stored.
CREATE TABLE IF NOT EXISTS command_intents (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  request TEXT NOT NULL CHECK (request LIKE 'comment:%'),
  command TEXT NOT NULL CHECK (command IN ('approve', 'regrade', 'walkthrough', 'review')),
  kind TEXT CHECK (kind IN ('grade', 'walkthrough', 'review')),
  sha TEXT NOT NULL,
  actor TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('approved', 'intent', 'coalesced')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, request),
  CHECK (kind IS CASE command WHEN 'approve' THEN NULL WHEN 'regrade' THEN 'grade'
    ELSE command END)
);
CREATE INDEX IF NOT EXISTS command_intents_head
  ON command_intents (repo, pr, sha, command, outcome);

-- Grades and their intents (B4, worker/results.mjs and scripts/docs-gate/intents.mjs).

-- What main's classifier found for a head, sent by docs-grade.yml's intent job
-- on pull_request_target. Write-once: the classification of a head never changes.
CREATE TABLE IF NOT EXISTS head_facts (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  grade_required INTEGER NOT NULL CHECK (grade_required IN (0, 1)),
  sdk_floor INTEGER NOT NULL CHECK (sdk_floor IN (0, 1)),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, sha)
);

-- One request for a grade on one head: `auto` from a push or open, after the
-- quiet period (ready_at), or a giant's /docs-ai regrade copied from
-- command_intents. The ledger drains waiting and dispatched rows on every tick
-- and after each result. A repeated event for the same head is not a new request.
CREATE TABLE IF NOT EXISTS grade_intents (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  request TEXT NOT NULL CHECK (request = 'auto' OR request LIKE 'comment:%'),
  actor TEXT,
  attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'dispatched', 'done', 'dropped')),
  reason TEXT,
  ready_at TEXT NOT NULL,
  dispatched_at TEXT,
  dispatches INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, sha, request),
  CHECK ((request = 'auto') = (actor IS NULL))
);
CREATE INDEX IF NOT EXISTS grade_intents_open
  ON grade_intents (state, created_at) WHERE state IN ('waiting', 'dispatched');

-- Requests for a review round (X1, worker/reviews.mjs and scripts/docs-gate/intents.mjs):
-- `auto` is the PR's one initial review, comment:<id> an accepted @claude review
-- copied from command_intents, label:<id> a giant's review-again event. Only
-- `auto` moves to a new head, and only until a round has started. The ledger
-- drains waiting and dispatched rows once their head has a grade. `level` is
-- the depth the review was asked for with. `sdk` is the SDK check that goes
-- with it: due (GitHub has not taken it yet) or sent.
CREATE TABLE IF NOT EXISTS review_intents (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  request TEXT NOT NULL CHECK (request = 'auto' OR request LIKE 'comment:%' OR request LIKE 'label:%'),
  sha TEXT NOT NULL,
  actor TEXT,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'dispatched', 'done', 'dropped')),
  reason TEXT,
  ready_at TEXT NOT NULL,
  round INTEGER CHECK (round > 0),
  level INTEGER CHECK (level BETWEEN 1 AND 6),
  sdk TEXT NOT NULL DEFAULT 'none' CHECK (sdk IN ('none', 'due', 'sent')),
  dispatched_at TEXT,
  dispatches INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, request),
  CHECK ((request = 'auto') = (actor IS NULL))
);
CREATE INDEX IF NOT EXISTS review_intents_open
  ON review_intents (repo, created_at, pr, request) WHERE state IN ('waiting', 'dispatched');

-- Published grades, one per paid grade attempt. The current grade of a head is
-- the one whose run started last, so a late completion never replaces a newer
-- request's grade. `grade` is the validated Grade JSON as published.
CREATE TABLE IF NOT EXISTS grades (
  reservation_id TEXT PRIMARY KEY REFERENCES runs (reservation_id),
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  grade TEXT NOT NULL,
  product_claim INTEGER NOT NULL CHECK (product_claim IN (0, 1)),
  started_at TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  check_run_id INTEGER,
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS grades_head ON grades (repo, pr, sha, started_at);

-- Approval snapshots by review ID (contract ApprovalSnapshot). Written by the
-- App reconciler's PUT /v1/reviews (row C7); read here by the snapshot and the
-- claims feed. `manual_*` hold a validated manual classification from a
-- checklist review, both null when there is none. No review text is stored.
CREATE TABLE IF NOT EXISTS approval_snapshots (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  review_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  level TEXT CHECK (level IN ('1', '2', '3', '4', '5', '6', 'site')),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  manual_product_claim INTEGER CHECK (manual_product_claim IN (0, 1)),
  manual_sdk_code INTEGER CHECK (manual_sdk_code IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, review_id),
  CHECK ((manual_product_claim IS NULL) = (manual_sdk_code IS NULL))
);

-- The gate's inputs and decisions (C7, worker/results.mjs and worker/events.mjs).

-- Verifier results (contract Evidence), one row per head, check and Actions
-- run. The current result of a check on a head is the one with the highest
-- run_id: a newer request supersedes older evidence at once, and a late
-- completion of an older run is ignored. A terminal result is final for its
-- run attempt; a rerun (higher run_attempt) may replace it. docs-walkthrough
-- rows are aggregates the ledger builds from walkthrough_units (row D3), and
-- which of them is current also depends on the request (currentWalkthrough).
CREATE TABLE IF NOT EXISTS evidence (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  check_name TEXT NOT NULL CHECK (check_name IN
    ('docs-review', 'docs-consistency', 'docs-rendered', 'docs-sdk-snippets', 'docs-walkthrough')),
  run_id INTEGER NOT NULL,
  run_attempt INTEGER NOT NULL,
  request TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'pass', 'fail', 'missing', 'unsupported')),
  evidence TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  check_run_id INTEGER,
  PRIMARY KEY (repo, pr, sha, check_name, run_id)
);
CREATE INDEX IF NOT EXISTS evidence_pr ON evidence (repo, pr, check_name, stored_at);

-- Gate decisions (contract Decision), appended once per distinct evaluation:
-- an evaluation equal to the head's latest one in the same mode and trial is
-- not stored again. `active` decisions (no trial, the current policy revision
-- and gate mode) are the only ones published as the docs-gate check.
CREATE TABLE IF NOT EXISTS decisions (
  evaluation_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('report', 'enforce')),
  trial_level INTEGER CHECK (trial_level IN (1, 2)),
  policy_revision TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'hold', 'skip')),
  evaluated_at TEXT NOT NULL,
  decision TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  stored_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_head ON decisions (repo, pr, sha, evaluated_at);
CREATE INDEX IF NOT EXISTS decisions_time ON decisions (stored_at);

-- What the docs-gate check currently shows on a head. `pending` is set when a
-- delivery invalidates the head in enforce mode, before it is evaluated again;
-- `published` names the decision shown. A decision evaluated before the one
-- shown is never published over it.
CREATE TABLE IF NOT EXISTS gate_checks (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'published')),
  evaluation_id TEXT,
  evaluated_at TEXT,
  mode TEXT,
  check_run_id INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, sha)
);

-- The head each label was added on, recorded when its App delivery arrived,
-- keyed by the timeline event ID (scripts/docs-gate/labels.mjs `heads`). A
-- label event with no row here has no proved head and counts for nothing.
CREATE TABLE IF NOT EXISTS label_events (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  event_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  delivery_id TEXT NOT NULL UNIQUE,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (repo, event_id)
);
CREATE INDEX IF NOT EXISTS label_events_pr ON label_events (repo, pr);

-- Reverse index of related PRs, replaced from each published grade: `pr`
-- depends on `related_pr`. A change to the related PR reconciles `pr`.
CREATE TABLE IF NOT EXISTS related_links (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  related_pr INTEGER NOT NULL,
  PRIMARY KEY (repo, pr, related_pr)
);
CREATE INDEX IF NOT EXISTS related_links_reverse ON related_links (repo, related_pr);

-- Automatic escalations to lv6 (spec 14: an attempted walkthrough that could
-- not finish), recorded once per request and cleared by row D3: only a newer
-- request's complete match clears one, never a label, an older request or a
-- late result. The snapshot shows the latest uncleared one as
-- `escalation_request`.
CREATE TABLE IF NOT EXISTS escalations (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  request TEXT NOT NULL,
  cause TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  cleared_at TEXT,
  PRIMARY KEY (repo, pr, request)
);

-- App webhook deliveries already handled, by X-GitHub-Delivery ID.
CREATE TABLE IF NOT EXISTS deliveries (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  received_at TEXT NOT NULL
);

-- Replay decisions (E1, worker/replays.mjs), keyed by budget and case, never by
-- a live head, and read only by GET /v1/replays/report. Write-once: a case has
-- one plain evaluation (trial_level 0, the grader's qualification) and one per
-- trial level in a budget, so it cannot be rerun there until it scores well.
CREATE TABLE IF NOT EXISTS replay_decisions (
  budget_id TEXT NOT NULL REFERENCES replay_budgets (budget_id),
  case_id TEXT NOT NULL,
  trial_level INTEGER NOT NULL CHECK (trial_level IN (0, 1, 2)),
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  decision TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  PRIMARY KEY (budget_id, case_id, trial_level)
);

-- Spending alerts (A7, worker/alerts.mjs), posted to Slack by docs-ai-alerts.yml.
-- One row per alert ID, inserted once when due: month:<YYYY-MM>:<pct> at 50, 75
-- and 90 percent of the month's allowance, and pr:<owner/name>#<pr> when a PR
-- reaches its allowance. sent_at is set once the workflow has posted it, so
-- each alert is posted once, and a failed post is retried on the next run.
CREATE TABLE IF NOT EXISTS alerts (
  alert_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('month', 'pr')),
  month TEXT,
  threshold_pct INTEGER CHECK (threshold_pct IN (50, 75, 90)),
  repo TEXT,
  pr INTEGER,
  spent_usd_micros INTEGER NOT NULL CHECK (spent_usd_micros >= 0),
  limit_usd_micros INTEGER NOT NULL CHECK (limit_usd_micros > 0),
  detected_at TEXT NOT NULL,
  sent_at TEXT,
  CHECK (
    (kind = 'month' AND month IS NOT NULL AND threshold_pct IS NOT NULL
      AND repo IS NULL AND pr IS NULL)
    OR (kind = 'pr' AND repo IS NOT NULL AND pr IS NOT NULL
      AND month IS NULL AND threshold_pct IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS alerts_pending ON alerts (detected_at) WHERE sent_at IS NULL;

-- Walkthroughs (D3, worker/results.mjs and scripts/docs-gate/walkthrough.mjs).

-- One giant's `/docs-ai walkthrough` on one head, copied once from
-- command_intents. `pages` is the expected page list (JSON) read from the
-- trusted change list, null until read. The newest request for a PR
-- supersedes older ones. State: new (pages not read), active, done,
-- pr-limit (the PR-budget exception: a shortfall that persists after holds
-- settle), stopped (a refusal or an incomplete page ended it) or dropped
-- (superseded or stale head). A pr-limit request on the current head is the
-- snapshot's walkthrough_pr_limit.
CREATE TABLE IF NOT EXISTS walkthrough_requests (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  request TEXT NOT NULL CHECK (request LIKE 'comment:%'),
  sha TEXT NOT NULL,
  actor TEXT NOT NULL,
  pages TEXT,
  state TEXT NOT NULL CHECK (state IN ('new', 'active', 'done', 'pr-limit', 'stopped', 'dropped')),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, request)
);
CREATE INDEX IF NOT EXISTS walkthrough_requests_open
  ON walkthrough_requests (state) WHERE state IN ('new', 'active');

-- One row per page attempt of a request: its last dispatch to
-- docs-walkthrough.yml and, once posted, its page Evidence (unit = page).
-- Results are write-once; a page attempt that starts has one reservation.
CREATE TABLE IF NOT EXISTS walkthrough_units (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  request TEXT NOT NULL,
  unit TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
  dispatched_at TEXT,
  dispatches INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  reservation_id TEXT REFERENCES runs (reservation_id),
  status TEXT CHECK (status IN ('pass', 'fail', 'missing')),
  reason TEXT,
  completed_at TEXT,
  recorded_at TEXT,
  PRIMARY KEY (repo, pr, request, unit, attempt),
  CHECK ((status IS NULL) = (reservation_id IS NULL))
);
