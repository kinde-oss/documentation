import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync, verify} from "node:crypto";
import {readFileSync} from "node:fs";
import {createAppClient, GitHubError} from "../app.mjs";
import {fakeGitHub} from "./github.mjs";

const org = JSON.parse(readFileSync(new URL("fixtures/github-org.json", import.meta.url)));
const {privateKey: appKey, publicKey: appPublicKey} = generateKeyPairSync("rsa", {
  modulusLength: 2048
});
const PEM = appKey.export({type: "pkcs8", format: "pem"});
const T0 = Date.UTC(2026, 11, 18);

function setup({override, clock = {t: T0}, ...config} = {}) {
  const gh = fakeGitHub(org, {now: () => clock.t, override});
  const app = createAppClient({
    appId: org.app.app_id,
    privateKey: PEM,
    installationId: org.app.installation_id,
    clientId: org.app.client_id,
    clientSecret: org.app.client_secret,
    orgId: org.org_id,
    repository: org.repository,
    teams: {
      staff: org.teams.staff.id,
      giants: org.teams.giants.id,
      sdk_engineers: org.teams.sdk_engineers.id
    },
    fetch: gh.fetch,
    now: () => clock.t,
    ...config
  });
  return {app, gh, clock};
}

function decodeJwt(jwt) {
  const [h, p, s] = jwt.split(".");
  const json = (x) => JSON.parse(Buffer.from(x, "base64url").toString());
  return {
    header: json(h),
    payload: json(p),
    input: `${h}.${p}`,
    signature: Buffer.from(s, "base64url")
  };
}

async function rejectsGitHub(promise, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof GitHubError, `expected GitHubError, got ${err}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test("the App JWT is RS256, signed by the App key and short-lived", async () => {
  const {app} = setup();
  const jwt = decodeJwt(await app.appJwt());
  assert.deepEqual(jwt.header, {alg: "RS256", typ: "JWT"});
  assert.deepEqual(jwt.payload, {iat: T0 / 1000 - 60, exp: T0 / 1000 + 540, iss: "424242"});
  assert.ok(verify("sha256", Buffer.from(jwt.input), appPublicKey, jwt.signature));
});

test("the installation token is scoped to the one repository with read permissions", async () => {
  const {app, gh} = setup();
  assert.equal(await app.installationToken(), "ghs_fake1");
  const [call] = gh.calls;
  assert.equal(call.method, "POST");
  assert.equal(call.path, "/app/installations/5150/access_tokens");
  assert.deepEqual(call.body, {
    repositories: ["documentation"],
    permissions: {
      members: "read",
      metadata: "read",
      contents: "read",
      pull_requests: "read",
      issues: "read"
    }
  });
  assert.equal(call.headers.get("accept"), "application/vnd.github+json");
  assert.equal(call.headers.get("x-github-api-version"), "2022-11-28");
  assert.ok(call.headers.get("user-agent"));
});

test("the installation token is cached until five minutes before expiry", async () => {
  const {app, gh, clock} = setup();
  await Promise.all([app.roles("giant-gina"), app.roles("sdk-sam")]);
  assert.equal(gh.minted(), 1, "concurrent lookups share one token");
  clock.t += 54 * 60 * 1000;
  await app.installationToken();
  assert.equal(gh.minted(), 1);
  clock.t += 2 * 60 * 1000;
  assert.equal(await app.installationToken(), "ghs_fake2");
});

test("a failed or malformed token mint fails closed and is retried next time", async () => {
  let fail = true;
  const {app, gh} = setup({
    override: (call) =>
      fail && call.path.endsWith("/access_tokens") ? {status: 500, body: {}} : undefined
  });
  await rejectsGitHub(app.isTeamMember("giants", "giant-gina"), /access_tokens.*500/);
  fail = false;
  assert.equal(await app.isTeamMember("giants", "giant-gina"), true);
  assert.equal(gh.minted(), 1);

  const bad = setup({
    override: (call) =>
      call.path.endsWith("/access_tokens") ? {status: 201, body: {token: 7}} : undefined
  });
  await rejectsGitHub(bad.app.installationToken(), /malformed/);
});

test("roles read live team membership and repository permission", async () => {
  const {app} = setup();
  assert.deepEqual(await app.roles("giant-gina"), {
    login: "giant-gina",
    id: 3001,
    staff: true,
    giant: true,
    sdk_engineer: false,
    permission: "admin",
    role_name: "admin",
    write: true
  });
  assert.deepEqual(await app.roles("sdk-sam"), {
    login: "sdk-sam",
    id: 3002,
    staff: true,
    giant: false,
    sdk_engineer: true,
    permission: "write",
    role_name: "write",
    write: true
  });
  // Staff comes from the staff team, never from Write.
  const wren = await app.roles("writer-wren");
  assert.equal(wren.staff, false);
  assert.equal(wren.write, true);
  assert.equal(wren.role_name, "docs-writer");
  const sid = await app.roles("staff-sid");
  assert.equal(sid.staff, true);
  assert.equal(sid.write, false);
});

test("Write or higher is admin, maintain or write; triage and read are not", async () => {
  const {app} = setup();
  const cases = {
    "giant-gina": true,
    "maintainer-mo": true,
    "sdk-sam": true,
    "writer-wren": true,
    "triage-tia": false,
    "outside-olly": false
  };
  for (const [login, write] of Object.entries(cases)) {
    assert.equal((await app.repoPermission(login)).write, write, login);
  }
});

test("removing Write is seen on the next lookup, with no cached roles", async () => {
  const {app, gh} = setup();
  assert.equal((await app.roles("writer-wren")).write, true);
  gh.state.users["writer-wren"].permission = "read";
  gh.state.users["writer-wren"].role_name = "read";
  assert.equal((await app.roles("writer-wren")).write, false);
  delete gh.state.teams.giants.members["giant-gina"];
  assert.equal((await app.roles("giant-gina")).giant, false);
});

test("team membership: active is a member; pending and 404 are not", async () => {
  const {app, gh} = setup();
  assert.equal(await app.isTeamMember("giants", "giant-gina"), true);
  assert.equal(await app.isTeamMember("giants", "pending-pat"), false);
  assert.equal(await app.isTeamMember("giants", "writer-wren"), false);
  assert.equal(await app.isTeamMember("sdk_engineers", "giant-gina"), false);
  const paths = gh.calls.filter((c) => c.method === "GET").map((c) => c.path);
  assert.deepEqual(paths, [
    "/organizations/1001/team/2002/memberships/giant-gina",
    "/organizations/1001/team/2002/memberships/pending-pat",
    "/organizations/1001/team/2002/memberships/writer-wren",
    "/organizations/1001/team/2003/memberships/giant-gina"
  ]);
});

test("unknown membership is never approval: lookup failures throw", async () => {
  for (const res of [
    {status: 403, body: {message: "Resource not accessible by integration"}},
    {status: 500, body: {}},
    {status: 200, body: {state: "unknown"}},
    {status: 200, body: {}},
    {status: 200, body: null}
  ]) {
    const {app} = setup({override: (c) => (c.path.includes("/memberships/") ? res : undefined)});
    await rejectsGitHub(app.isTeamMember("giants", "giant-gina"));
    await rejectsGitHub(app.roles("giant-gina"));
  }
  const thrown = setup({
    override: (c) => {
      if (c.path.includes("/memberships/")) throw new TypeError("network down");
    }
  });
  await rejectsGitHub(thrown.app.isTeamMember("giants", "giant-gina"), /network down/);
});

test("a non-JSON response fails closed", async () => {
  const {app} = setup({
    fetch: async (url) =>
      url.endsWith("/access_tokens")
        ? Response.json(
            {token: "ghs_x", expires_at: new Date(T0 + 3600e3).toISOString()},
            {
              status: 201
            }
          )
        : new Response("<html>oops</html>", {status: 200})
  });
  await rejectsGitHub(app.isTeamMember("giants", "giant-gina"), /not JSON/);
});

test("permission lookups fail closed on errors and unknown values", async () => {
  const {app} = setup();
  await rejectsGitHub(app.repoPermission("no-such-user"), /404/);
  for (const body of [
    {permission: "maintain", role_name: "maintain", user: {login: "giant-gina", id: 3001}},
    {permission: "write", role_name: "write", user: {login: "someone-else", id: 1}},
    {permission: "write", role_name: "write", user: {login: "giant-gina", id: "3001"}},
    {permission: "write", user: {login: "giant-gina", id: 3001}}
  ]) {
    const bad = setup({
      override: (c) => (c.path.endsWith("/permission") ? {status: 200, body} : undefined)
    });
    await rejectsGitHub(bad.app.repoPermission("giant-gina"));
  }
});

test("a 401 drops the cached installation token", async () => {
  let revoked = true;
  const {app, gh} = setup({
    override: (c) =>
      revoked && c.path.includes("/memberships/") ? {status: 401, body: {}} : undefined
  });
  await rejectsGitHub(app.isTeamMember("giants", "giant-gina"), /401/);
  revoked = false;
  assert.equal(await app.isTeamMember("giants", "giant-gina"), true);
  assert.equal(gh.minted(), 2);
});

test("logins and team names are validated before any request", async () => {
  const {app, gh} = setup();
  for (const login of ["", "../x", "a/b", "-lead", "x".repeat(40), 42, null]) {
    await rejectsGitHub(app.isTeamMember("giants", login), /login/);
    await rejectsGitHub(app.repoPermission(login), /login/);
  }
  await assert.rejects(app.isTeamMember("admins", "giant-gina"), /unknown team/);
  assert.equal(gh.calls.length, 0);
  assert.equal((await app.repoPermission("dependabot[bot]").catch((e) => e)).status, 404);
});

test("team() confirms each configured team ID resolves", async () => {
  const {app} = setup();
  assert.deepEqual(await app.team("giants"), {id: 2002, slug: "giants", name: "giants"});
  assert.deepEqual(await app.team("sdk_engineers"), {
    id: 2003,
    slug: "sdk-engineers",
    name: "sdk-engineers"
  });
  const missing = setup({teams: {staff: 2001, giants: 9999, sdk_engineers: 2003}});
  await rejectsGitHub(missing.app.team("giants"), /404/);
});

test("checkUserToken accepts only tokens issued to this App", async () => {
  const {app, gh} = setup();
  assert.deepEqual(await app.checkUserToken("ghu_giantGinaToken"), {login: "giant-gina", id: 3001});
  const call = gh.calls.at(-1);
  assert.equal(call.path, "/applications/Iv23liFakeClientId00/token");
  assert.equal(call.auth, `Basic ${btoa("Iv23liFakeClientId00:fake-client-secret")}`);
  assert.deepEqual(call.body, {access_token: "ghu_giantGinaToken"});

  assert.equal(await app.checkUserToken("gho_someOtherAppToken"), null);
  assert.equal(await app.checkUserToken(""), null);
  assert.equal(await app.checkUserToken(undefined), null);

  const otherApp = setup({
    override: (c) =>
      c.path.endsWith("/token")
        ? {
            status: 200,
            body: {app: {client_id: "Iv23other"}, user: {login: "giant-gina", id: 3001}}
          }
        : undefined
  });
  assert.equal(await otherApp.app.checkUserToken("ghu_giantGinaToken"), null);

  const expired = setup({
    override: (c) =>
      c.path.endsWith("/token")
        ? {
            status: 200,
            body: {
              app: {client_id: org.app.client_id},
              user: {login: "giant-gina", id: 3001},
              expires_at: new Date(T0 - 1000).toISOString()
            }
          }
        : undefined
  });
  assert.equal(await expired.app.checkUserToken("ghu_giantGinaToken"), null);

  for (const res of [
    {status: 500, body: {}},
    {status: 200, body: {app: {client_id: org.app.client_id}, user: {login: "giant-gina"}}}
  ]) {
    const broken = setup({override: (c) => (c.path.endsWith("/token") ? res : undefined)});
    await rejectsGitHub(broken.app.checkUserToken("ghu_giantGinaToken"));
  }
});

test("bad configuration is rejected when the client is created", () => {
  const good = {
    appId: "1",
    privateKey: PEM,
    installationId: 1,
    clientId: "Iv1",
    clientSecret: "s",
    orgId: 1,
    repository: "o/r",
    teams: {staff: 1, giants: 2, sdk_engineers: 3},
    fetch: async () => {}
  };
  assert.doesNotThrow(() => createAppClient(good));
  const pkcs1 = appKey.export({type: "pkcs1", format: "pem"});
  for (const [patch, pattern] of [
    [{privateKey: pkcs1}, /PKCS#8/],
    [{appId: "0"}, /appId/],
    [{appId: "kinde-docs-gate"}, /appId/],
    [{repository: "documentation"}, /repository/],
    [{orgId: "kinde-oss"}, /orgId/],
    [{teams: {staff: 1, giants: 2}}, /teams\.sdk_engineers/],
    [{teams: {staff: 1, giants: 2, sdk_engineers: 3, admins: 4}}, /teams\.admins/],
    [{clientSecret: ""}, /clientSecret/],
    [{fetch: undefined}, /fetch/]
  ]) {
    assert.throws(() => createAppClient({...good, ...patch}), pattern);
  }
});

test("pull requests, comments and label events are read with the read token", async () => {
  const {app, gh} = setup();
  gh.state.pulls[5] = {author: "writer-wren", head_sha: "f".repeat(40), pushed_at: "2026-12-17T09:00:00Z"};
  gh.state.pulls[6] = {
    author: "outside-olly",
    head_sha: "e".repeat(40),
    fork: true,
    pushed_at: null,
    state: "closed",
    draft: true,
    labels: ["lv5", "sdk"]
  };
  gh.state.comments[11] = {author: "maintainer-mo", pr: 5, body: "/docs-ai approve", at: "2026-12-17T10:00:00Z"};
  gh.state.issue_events[21] = {actor: "giant-gina", pr: 5, label: "review-again"};
  assert.deepEqual(await app.pullRequest(5), {
    number: 5,
    open: true,
    head_sha: "f".repeat(40),
    fork: false,
    pushed_at: "2026-12-17T09:00:00Z",
    author: {login: "writer-wren", id: 3005},
    draft: false,
    labels: []
  });
  assert.deepEqual(await app.pullRequest(6), {
    number: 6,
    open: false,
    head_sha: "e".repeat(40),
    fork: true,
    pushed_at: null,
    author: {login: "outside-olly", id: 3006},
    draft: true,
    labels: ["lv5", "sdk"]
  });
  assert.deepEqual(await app.issueComment(11), {
    id: 11,
    actor: {login: "maintainer-mo", id: 3004},
    issue: 5,
    body: "/docs-ai approve",
    created_at: "2026-12-17T10:00:00Z"
  });
  assert.equal(await app.issueComment(12), null);
  assert.deepEqual(await app.issueEvent(21), {
    id: 21,
    event: "labeled",
    label: "review-again",
    actor: {login: "giant-gina", id: 3001},
    issue: 5
  });
  assert.deepEqual(await app.user(3005), {login: "writer-wren", id: 3005});
  await rejectsGitHub(app.pullRequest(99), /404/);
  await rejectsGitHub(app.pullRequest(0), /invalid/);
  assert.equal(gh.minted(), 1, "one read token");
});

test("the policy is read from main only, and the off switch fails closed", async () => {
  const {app, gh} = setup();
  await rejectsGitHub(app.policyText(), /404/);
  gh.state.files[".github/docs-ai-policy.yml"] = "version: 1\n";
  assert.equal(await app.policyText(), "version: 1\n");
  assert.ok(gh.calls.some((c) => c.query === "?ref=main"));

  assert.equal(await app.paused(), false);
  gh.state.variables.DOCS_AI_PAUSED = "true";
  assert.equal(await app.paused(), true);
  gh.state.variables.DOCS_AI_PAUSED = " ";
  assert.equal(await app.paused(), false);
  const failing = setup({
    override: (call) => (call.path.includes("/variables/") ? {status: 403, body: {}} : undefined)
  });
  await rejectsGitHub(failing.app.paused(), /403/);
});

test("dispatch and the off switch use a separate token with only the permissions they need", async () => {
  const {app, gh} = setup();
  await app.dispatchWorkflow("docs-grade.yml", {pr: "1"});
  assert.deepEqual(gh.dispatches, [{workflow: "docs-grade.yml", ref: "main", inputs: {pr: "1"}}]);
  const mints = gh.calls.filter((c) => c.path.endsWith("/access_tokens"));
  assert.deepEqual(
    mints.map((c) => c.body),
    [
      {
        repositories: ["documentation"],
        permissions: {actions_variables: "read", actions: "write", checks: "write"}
      }
    ]
  );
  await rejectsGitHub(app.dispatchWorkflow("../evil", {}), /invalid workflow/);
});
