import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// Imported, not changed: the phase 0 App client and its fake GitHub (rows A2).
import { createAppClient, TEAMS } from "../../docs-ai-gate/worker/app.mjs";
import { fakeGitHub } from "../../docs-ai-gate/worker/test/github.mjs";
import { CODE_CHECKED, activeAdditions, checkLabels, refresh, notes } from "../labels.mjs";

const org = JSON.parse(
  readFileSync(new URL("../../docs-ai-gate/worker/test/fixtures/github-org.json", import.meta.url), "utf8")
);
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });

// A real App client over fake GitHub responses. `override` can fail a lookup.
function app({ override } = {}) {
  const gh = fakeGitHub(org, { now: () => Date.UTC(2026, 11, 18), override });
  const client = createAppClient({
    appId: org.app.app_id,
    privateKey: PEM,
    installationId: org.app.installation_id,
    clientId: org.app.client_id,
    clientSecret: org.app.client_secret,
    orgId: org.org_id,
    repository: org.repository,
    teams: { staff: org.teams.staff.id, giants: org.teams.giants.id, sdk_engineers: org.teams.sdk_engineers.id },
    fetch: gh.fetch,
    now: () => Date.UTC(2026, 11, 18)
  });
  return { client, gh };
}

const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const user = (login) => ({ login, id: org.users[login]?.id ?? 9000, type: "User" });
const BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot" };
const AUTHOR = { login: "writer-wren", id: org.users["writer-wren"].id };

let nextId = 100;
const labeled = (label, actor, at = "2026-12-18T01:00:00Z") => ({
  id: nextId++,
  event: "labeled",
  actor,
  created_at: at,
  label: { name: label, color: "ededed" }
});
const unlabeled = (label, actor) => ({ ...labeled(label, actor), event: "unlabeled" });
const committed = { event: "committed", sha: HEAD, author: { date: "2030-01-01T00:00:00Z" } };

// Heads recorded on delivery, keyed by timeline event ID.
const on = (sha, ...events) => Object.fromEntries(events.map((e) => [String(e.id), sha]));

async function check({ timeline, heads, author = AUTHOR, head = HEAD, override }) {
  const { client, gh } = app({ override });
  const result = await checkLabels({ timeline, heads, head, author, isTeamMember: client.isTeamMember });
  return { ...result, gh };
}

test("each code-checked label maps to a team the App client knows", () => {
  assert.deepEqual(CODE_CHECKED, { "product-code-checked": "giants", "sdk-code-checked": "sdk_engineers" });
  for (const team of Object.values(CODE_CHECKED)) assert.ok(TEAMS.includes(team), team);
});

test("only the latest still-active addition of each code-checked label is used", () => {
  const first = labeled("product-code-checked", user("giant-gina"));
  const second = labeled("product-code-checked", user("giant-gina"));
  const { additions } = activeAdditions([
    first,
    unlabeled("product-code-checked", user("giant-gina")),
    committed,
    second,
    labeled("sdk-code-checked", user("sdk-sam")),
    unlabeled("sdk-code-checked", user("sdk-sam")),
    labeled("lv4", BOT)
  ]);
  assert.equal(additions["product-code-checked"].id, second.id);
  assert.equal(additions["sdk-code-checked"], null);
});

test("an unreadable timeline counts no label and removes none", async () => {
  const bad = [
    null,
    "not a timeline",
    [{ event: "labeled", actor: user("giant-gina"), label: { name: "product-code-checked" } }],
    [{ id: 1, event: "labeled", actor: user("giant-gina") }],
    [{ id: 1, event: "labeled", actor: user("giant-gina"), label: {} }]
  ];
  for (const timeline of bad) {
    const result = await check({ timeline, heads: {} });
    assert.ok(result.problem, `expected a problem for ${JSON.stringify(timeline)}`);
    assert.deepEqual(result.remove, []);
    for (const label of Object.values(result.labels)) assert.equal(label.counted, false);
    assert.equal(result.gh.calls.length, 0, "no team lookup without a readable timeline");
  }
});

test("a product-code-checked label added by a giant after the head commit counts", async () => {
  const add = labeled("product-code-checked", user("giant-gina"));
  const result = await check({ timeline: [committed, add], heads: on(HEAD, add) });
  assert.equal(result.problem, null);
  assert.deepEqual(result.labels["product-code-checked"], {
    active: true,
    counted: true,
    reason: "counted",
    actor: "giant-gina",
    event_id: add.id,
    head_sha: HEAD,
    remove: false
  });
  assert.equal(result.labels["sdk-code-checked"].reason, "absent");
  assert.deepEqual(result.remove, []);
});

test("membership is read live through the App, never from a list", async () => {
  const add = labeled("sdk-code-checked", user("sdk-sam"));
  const { gh, labels } = await check({ timeline: [add], heads: on(HEAD, add) });
  assert.equal(labels["sdk-code-checked"].counted, true);
  const lookups = gh.calls.filter((c) => c.path.includes("/memberships/"));
  assert.deepEqual(
    lookups.map((c) => c.path),
    [`/organizations/${org.org_id}/team/${org.teams.sdk_engineers.id}/memberships/sdk-sam`]
  );
});

test("a label from someone outside the matching team lowers nothing and is removed with a note", async () => {
  for (const [label, login] of [
    ["product-code-checked", "staff-sid"],
    ["product-code-checked", "sdk-sam"],
    ["product-code-checked", "pending-pat"],
    ["product-code-checked", "outside-olly"],
    ["sdk-code-checked", "giant-gina"]
  ]) {
    const add = labeled(label, user(login));
    const result = await check({ timeline: [add], heads: on(HEAD, add) });
    assert.equal(result.labels[label].counted, false, `${login} on ${label}`);
    assert.equal(result.labels[label].reason, "not-member");
    assert.equal(result.labels[label].remove, true);
    assert.deepEqual(result.remove, [label]);
    assert.match(notes(result), new RegExp(`${label}.*@${login}.*removed`, "s"));
  }
});

test("a label added by the Actions bot lowers nothing, is removed and needs no lookup", async () => {
  const add = labeled("sdk-code-checked", BOT);
  const result = await check({ timeline: [add], heads: on(HEAD, add) });
  assert.equal(result.labels["sdk-code-checked"].counted, false);
  assert.equal(result.labels["sdk-code-checked"].reason, "bot");
  assert.deepEqual(result.remove, ["sdk-code-checked"]);
  assert.equal(result.gh.calls.length, 0);
});

test("a team member cannot sign off their own PR", async () => {
  const add = labeled("product-code-checked", user("giant-gina"));
  const result = await check({
    timeline: [add],
    heads: on(HEAD, add),
    author: { login: "Giant-Gina", id: org.users["giant-gina"].id }
  });
  assert.equal(result.labels["product-code-checked"].counted, false);
  assert.equal(result.labels["product-code-checked"].reason, "self");
  assert.deepEqual(result.remove, ["product-code-checked"]);
});

test("a label added by a team member before the head commit does not count and is removed", async () => {
  const add = labeled("product-code-checked", user("giant-gina"), "2026-12-18T23:59:00Z");
  // The commit claims a later author date; only the head recorded on delivery matters.
  const result = await check({ timeline: [add, committed], heads: on(OLD, add) });
  assert.equal(result.labels["product-code-checked"].counted, false);
  assert.equal(result.labels["product-code-checked"].reason, "stale");
  assert.equal(result.labels["product-code-checked"].head_sha, OLD);
  assert.deepEqual(result.remove, ["product-code-checked"]);
  assert.match(notes(result), /older commit/);
});

test("a label whose head cannot be proved does not count and is not removed", async () => {
  for (const heads of [{}, { 999: HEAD }, null, "x"]) {
    const add = labeled("sdk-code-checked", user("sdk-sam"));
    const ambiguous = heads === null ? { [add.id]: null } : heads === "x" ? { [add.id]: "not-a-sha" } : heads;
    const result = await check({ timeline: [add], heads: ambiguous });
    assert.equal(result.labels["sdk-code-checked"].counted, false);
    assert.equal(result.labels["sdk-code-checked"].reason, "unknown-head");
    assert.deepEqual(result.remove, []);
  }
});

test("a deleted account's label does not count and is not removed", async () => {
  const add = labeled("product-code-checked", null);
  const result = await check({ timeline: [add], heads: on(HEAD, add) });
  assert.equal(result.labels["product-code-checked"].reason, "unknown-actor");
  assert.deepEqual(result.remove, []);
});

test("a team lookup that fails counts no label and removes none", async () => {
  const product = labeled("product-code-checked", user("giant-gina"));
  const sdk = labeled("sdk-code-checked", user("outside-olly"));
  const failSdk = (call) => (call.path.includes(`/team/${org.teams.sdk_engineers.id}/`) ? { status: 502, body: {} } : undefined);
  const result = await check({ timeline: [product, sdk], heads: on(HEAD, product, sdk), override: failSdk });
  assert.match(result.problem, /team membership/);
  for (const name of ["product-code-checked", "sdk-code-checked"]) {
    assert.equal(result.labels[name].counted, false, name);
    assert.equal(result.labels[name].reason, "lookup-failed", name);
    assert.equal(result.labels[name].remove, false, name);
  }
  assert.deepEqual(result.remove, []);
});

test("a lookup failure also holds back removal of stale and bot labels", async () => {
  const product = labeled("product-code-checked", BOT);
  const sdk = labeled("sdk-code-checked", user("sdk-sam"));
  const fail = (call) => (call.path.includes("/memberships/") ? { status: 500, body: {} } : undefined);
  const result = await check({ timeline: [product, sdk], heads: on(HEAD, product, sdk), override: fail });
  assert.equal(result.labels["product-code-checked"].reason, "bot");
  assert.equal(result.labels["product-code-checked"].remove, false);
  assert.deepEqual(result.remove, []);
});

test("an author without an account ID or a malformed head counts nothing", async () => {
  const add = labeled("product-code-checked", user("giant-gina"));
  for (const input of [{ author: { login: "writer-wren" } }, { head: "abc" }]) {
    const result = await check({ timeline: [add], heads: on(HEAD, add), ...input });
    assert.ok(result.problem);
    assert.equal(result.labels["product-code-checked"].counted, false);
    assert.deepEqual(result.remove, []);
  }
});

// Spec 04: remove code-checked labels on new commits.

test("a push removes a label tied to an older head", () => {
  const add = labeled("product-code-checked", user("giant-gina"));
  const result = refresh({ after: HEAD, live_head: HEAD, timeline: [add], heads: on(OLD, add) });
  assert.equal(result.state, "done");
  assert.deepEqual(result.remove, [{ label: "product-code-checked", event_id: add.id, head_sha: OLD }]);
});

test("a push invalidates both labels", () => {
  const product = labeled("product-code-checked", user("giant-gina"));
  const sdk = labeled("sdk-code-checked", user("sdk-sam"));
  const result = refresh({ after: HEAD, live_head: HEAD, timeline: [product, sdk], heads: on(OLD, product, sdk) });
  assert.deepEqual(result.remove.map((r) => r.label), ["product-code-checked", "sdk-code-checked"]);
});

test("a push to a PR carrying neither label does nothing", () => {
  const result = refresh({ after: HEAD, live_head: HEAD, timeline: [labeled("lv4", BOT), committed], heads: {} });
  assert.deepEqual(result, { state: "done", remove: [], keep: [] });
});

test("a delayed refresh preserves a fresh label on the new head", () => {
  const old = labeled("sdk-code-checked", user("sdk-sam"));
  const fresh = labeled("sdk-code-checked", user("sdk-sam"));
  const timeline = [old, unlabeled("sdk-code-checked", user("sdk-sam")), fresh];
  const result = refresh({ after: HEAD, live_head: HEAD, timeline, heads: { ...on(OLD, old), ...on(HEAD, fresh) } });
  assert.deepEqual(result.remove, []);
  assert.deepEqual(result.keep, [{ label: "sdk-code-checked", reason: "current" }]);
});

test("a label with no recorded head is kept, since it is not proved older", () => {
  const add = labeled("product-code-checked", user("giant-gina"));
  const result = refresh({ after: HEAD, live_head: HEAD, timeline: [add], heads: {} });
  assert.deepEqual(result.remove, []);
  assert.deepEqual(result.keep, [{ label: "product-code-checked", reason: "unknown-head" }]);
});

test("a refresh superseded by a newer push does nothing", () => {
  const add = labeled("product-code-checked", user("giant-gina"));
  const result = refresh({ after: OLD, live_head: HEAD, timeline: [add], heads: on(OLD, add) });
  assert.deepEqual(result, { state: "superseded", remove: [], keep: [] });
});

test("a refresh with an unreadable timeline fails visibly", () => {
  assert.throws(() => refresh({ after: HEAD, live_head: HEAD, timeline: {}, heads: {} }), /timeline/);
  assert.throws(() => refresh({ after: "short", live_head: "short", timeline: [], heads: {} }), /head/);
});

test("the refresh command reads files and prints the labels to remove", () => {
  const dir = mkdtempSync(join(tmpdir(), "labels-"));
  const add = labeled("product-code-checked", user("giant-gina"));
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ head: { sha: HEAD } }));
  writeFileSync(join(dir, "timeline.json"), JSON.stringify([add]));
  writeFileSync(join(dir, "heads.json"), JSON.stringify(on(OLD, add)));
  const cli = fileURLToPath(new URL("../labels.mjs", import.meta.url));
  const args = ["refresh", "--after", HEAD, "--pr", "pr.json", "--timeline", "timeline.json", "--heads", "heads.json"];
  const out = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).remove.map((r) => r.label), ["product-code-checked"]);

  writeFileSync(join(dir, "timeline.json"), "{}");
  const bad = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
});
