import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync, sign} from "node:crypto";
import {readFileSync} from "node:fs";
import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS_URL,
  IdentityError,
  verifyActionsToken,
  verifyOperatorToken,
  verifyCaller,
  fetchJwks
} from "../identity.mjs";
import {createAppClient} from "../app.mjs";
import {fakeGitHub} from "./github.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
const CLAIMS = fixture("oidc-claims.json");
const org = fixture("github-org.json");

// Fake clock: 18 December 2026 00:00 UTC, one minute after the fixture token was issued.
const NOW = Date.UTC(2026, 11, 18);

// GitHub's signing key and an attacker's key, generated per run. No network.
const github = rsaKey("gh-key-1");
const attacker = rsaKey("gh-key-1");
const JWKS = {keys: [rsaKey("gh-key-0").jwk, github.jwk]};

const CONFIG = {
  jwks: JWKS,
  audience: "docs-ai-ledger",
  repository: "kinde-oss/documentation",
  repositoryId: 123456789,
  workflows: {
    "docs-grade.yml": ["workflow_dispatch"],
    "docs-ai-commands.yml": ["issue_comment"]
  },
  now: () => NOW
};

function rsaKey(kid) {
  const {privateKey, publicKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
  return {privateKey, jwk: {...publicKey.export({format: "jwk"}), kid, alg: "RS256", use: "sig"}};
}

const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");

function jwt(claims = {}, {key = github, header = {}} = {}) {
  const h = {alg: "RS256", typ: "JWT", kid: key.jwk.kid, ...header};
  const input = `${b64(h)}.${b64({...CLAIMS, ...claims})}`;
  return `${input}.${sign("sha256", Buffer.from(input), key.privateKey).toString("base64url")}`;
}

// Claims for a workflow file at a ref, keeping workflow_ref and job_workflow_ref together.
function workflowAt(file, ref = "refs/heads/main", repo = "kinde-oss/documentation") {
  const r = `${repo}/.github/workflows/${file}@${ref}`;
  return {workflow_ref: r, job_workflow_ref: r};
}

async function refused(promise, reason, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof IdentityError, `expected IdentityError, got ${err}`);
    assert.equal(err.reason, reason, err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function appClient(override) {
  const gh = fakeGitHub(org, {now: () => NOW, override});
  const {privateKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
  const app = createAppClient({
    appId: org.app.app_id,
    privateKey: privateKey.export({type: "pkcs8", format: "pem"}),
    installationId: org.app.installation_id,
    clientId: org.app.client_id,
    clientSecret: org.app.client_secret,
    orgId: org.org_id,
    repository: org.repository,
    teams: {staff: 2001, giants: 2002, sdk_engineers: 2003},
    fetch: gh.fetch,
    now: () => NOW
  });
  return {app, gh};
}

// Actions callers

test("an Actions job on main in an allowed workflow is identified", async () => {
  assert.deepEqual(await verifyActionsToken(jwt(), CONFIG), {
    type: "actions",
    repository: "kinde-oss/documentation",
    repository_id: 123456789,
    workflow: "docs-grade.yml",
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    sha: CLAIMS.sha,
    run_id: "9876543210",
    run_attempt: 1,
    actor: "giant-gina",
    actor_id: 3001
  });
  const cmd = await verifyActionsToken(
    jwt({...workflowAt("docs-ai-commands.yml"), event_name: "issue_comment"}),
    CONFIG
  );
  assert.equal(cmd.workflow, "docs-ai-commands.yml");
  assert.equal(GITHUB_OIDC_ISSUER, "https://token.actions.githubusercontent.com");
});

test("the signature must verify against the JWKS with RS256", async () => {
  // Same kid, wrong key.
  await refused(verifyActionsToken(jwt({}, {key: attacker}), CONFIG), "invalid-token", /signature/);
  // Payload altered after signing.
  const [h, , s] = jwt().split(".");
  const forged = `${h}.${b64({...CLAIMS, repository: "kinde-oss/documentation", actor: "x"})}.${s}`;
  await refused(verifyActionsToken(forged, CONFIG), "invalid-token", /signature/);
  // Unsigned and symmetric algorithms.
  const none = `${b64({alg: "none", kid: "gh-key-1"})}.${b64(CLAIMS)}.`;
  await refused(verifyActionsToken(none, CONFIG), "invalid-token");
  await refused(
    verifyActionsToken(jwt({}, {header: {alg: "HS256"}}), CONFIG),
    "invalid-token",
    /RS256/
  );
  // Unknown or missing key ID.
  await refused(
    verifyActionsToken(jwt({}, {header: {kid: "gh-key-9"}}), CONFIG),
    "invalid-token",
    /key/
  );
  await refused(verifyActionsToken(jwt({}, {header: {kid: undefined}}), CONFIG), "invalid-token");
  // An unknown key is flagged so the caller can refetch GitHub's JWKS once.
  const unknown = await verifyActionsToken(jwt({}, {header: {kid: "gh-key-9"}}), CONFIG).catch(
    (e) => e
  );
  assert.equal(unknown.unknownKey, "gh-key-9");
  // Critical header extensions are not understood.
  await refused(verifyActionsToken(jwt({}, {header: {crit: ["exp"]}}), CONFIG), "invalid-token");
  // A JWK published for another algorithm is not used.
  const otherAlg = {keys: [{...github.jwk, alg: "RS512"}]};
  await refused(verifyActionsToken(jwt(), {...CONFIG, jwks: otherAlg}), "invalid-token", /key/);
});

test("malformed tokens are refused", async () => {
  for (const token of [
    "",
    "abc",
    "a.b",
    "a.b.c.d",
    `${b64("not json")}.${b64(CLAIMS)}.sig`,
    `${b64({alg: "RS256", kid: "gh-key-1"})}.${b64("[1]")}.sig`,
    `${b64({alg: "RS256", kid: "gh-key-1"})}.${b64(CLAIMS)}.`,
    `${b64({alg: "RS256", kid: "gh-key-1"})}.${b64(CLAIMS)}.***`,
    null
  ]) {
    await refused(verifyActionsToken(token, CONFIG), "invalid-token");
  }
});

test("issuer, audience and expiry are checked", async () => {
  const cases = [
    [{iss: "https://token.actions.githubusercontent.com.evil.example"}, /issuer/],
    [{iss: undefined}, /issuer/],
    [{aud: "sts.amazonaws.com"}, /audience/],
    [{aud: ["sts.amazonaws.com"]}, /audience/],
    [{aud: undefined}, /audience/],
    [{exp: NOW / 1000}, /expired/],
    [{exp: NOW / 1000 - 1}, /expired/],
    [{exp: undefined}, /expir/],
    [{exp: "1797552240"}, /expir/],
    [{nbf: NOW / 1000 + 61}, /not yet valid/],
    [{iat: NOW / 1000 + 61}, /issued in the future/],
    [{iat: undefined}, /iat/]
  ];
  for (const [claims, pattern] of cases) {
    await refused(verifyActionsToken(jwt(claims), CONFIG), "invalid-token", pattern);
  }
  // An audience list that contains ours, and a minute of clock skew, are accepted.
  await verifyActionsToken(jwt({aud: ["other", "docs-ai-ledger"]}), CONFIG);
  await verifyActionsToken(jwt({nbf: NOW / 1000 + 60, iat: NOW / 1000 + 60}), CONFIG);
  await verifyActionsToken(jwt({exp: NOW / 1000 + 1}), CONFIG);
});

test("the token must be bound to this repository, an allowed workflow and main", async () => {
  const cases = [
    [{repository: "kinde-oss/docs-fork"}, /repository/],
    [{repository: "attacker/documentation"}, /repository/],
    // Same name, recreated repository.
    [{repository_id: "987654321"}, /repository/],
    [{ref: "refs/heads/feature"}, /ref/],
    [{ref: "refs/pull/12/merge"}, /ref/],
    [{ref: "refs/tags/main"}, /ref/],
    [{ref_type: "tag"}, /ref/],
    [workflowAt("docs-grade.yml", "refs/heads/feature"), /workflow/],
    [workflowAt("experiment.yml"), /workflow/],
    [workflowAt("docs-grade.yml", "refs/heads/main", "attacker/documentation"), /workflow/],
    [{workflow_ref: undefined}, /workflow/],
    // A reusable workflow from elsewhere, or a different file, runs the job.
    [{job_workflow_ref: "other/repo/.github/workflows/x.yml@refs/heads/main"}, /workflow/],
    [{job_workflow_ref: workflowAt("docs-ai-commands.yml").job_workflow_ref}, /workflow/],
    // An allowed file with an event it is not allowed for.
    [{event_name: "pull_request_target"}, /event/],
    [{...workflowAt("docs-ai-commands.yml"), event_name: "workflow_dispatch"}, /event/]
  ];
  for (const [claims, pattern] of cases) {
    await refused(verifyActionsToken(jwt(claims), CONFIG), "not-allowed", pattern);
  }
});

test("claims the ledger records must be well formed", async () => {
  for (const claims of [
    {sha: "abc"},
    {sha: CLAIMS.sha.toUpperCase()},
    {actor_id: "x"},
    {actor: undefined},
    {run_id: "12a"},
    {run_attempt: "0"},
    {sha: [CLAIMS.sha]},
    {actor_id: 3001}
  ]) {
    await refused(verifyActionsToken(jwt(claims), CONFIG), "invalid-token", /claim/);
  }
});

test("bad Actions configuration fails closed as unavailable", async () => {
  for (const patch of [
    {audience: ""},
    {repository: "documentation"},
    {repositoryId: "123456789"},
    {workflows: {}},
    {workflows: {"../x.yml": ["workflow_dispatch"]}},
    {workflows: {"docs-grade.yml": []}},
    {jwks: {}},
    {jwks: {keys: "x"}}
  ]) {
    await refused(verifyActionsToken(jwt(), {...CONFIG, ...patch}), "unavailable");
  }
});

test("fetchJwks reads GitHub's JWKS and fails closed", async () => {
  const seen = [];
  const ok = async (url) => {
    seen.push(url);
    return Response.json(JWKS);
  };
  assert.deepEqual(await fetchJwks(ok), JWKS);
  assert.deepEqual(seen, [GITHUB_OIDC_JWKS_URL]);
  assert.equal(
    GITHUB_OIDC_JWKS_URL,
    "https://token.actions.githubusercontent.com/.well-known/jwks"
  );

  for (const fetch of [
    async () => new Response("down", {status: 503}),
    async () => new Response("not json", {status: 200}),
    async () => Response.json({keys: "x"}),
    async () => {
      throw new TypeError("network down");
    }
  ]) {
    await refused(fetchJwks(fetch), "unavailable");
  }
});

// Local product-check client

test("a giant signed in through the App is identified", async () => {
  const {app} = appClient();
  assert.deepEqual(await verifyOperatorToken("ghu_giantGinaToken", app), {
    type: "operator",
    login: "giant-gina",
    id: 3001,
    giant: true
  });
});

test("an operator who is not a giant cannot reserve", async () => {
  const {app} = appClient();
  // Write role and a pending giants invitation are not enough.
  await refused(verifyOperatorToken("ghu_writerWrenToken", app), "not-allowed", /giant/);
  await refused(verifyOperatorToken("ghu_pendingPatToken", app), "not-allowed", /giant/);
});

test("operator tokens not issued to the App are refused", async () => {
  const {app, gh} = appClient();
  for (const token of ["gho_ghCliToken", "github_pat_x", "", undefined]) {
    await refused(verifyOperatorToken(token, app), "invalid-token");
  }
  // An Actions JWT is never accepted as an operator token.
  await refused(verifyOperatorToken(jwt(), app), "invalid-token");
  assert.ok(!gh.calls.some((c) => c.path.includes("/memberships/")));
});

test("operator lookups fail closed when GitHub fails", async () => {
  const check = appClient((c) => (c.path.endsWith("/token") ? {status: 502, body: {}} : undefined));
  await refused(verifyOperatorToken("ghu_giantGinaToken", check.app), "unavailable");
  const team = appClient((c) =>
    c.path.includes("/memberships/") ? {status: 403, body: {}} : undefined
  );
  await refused(verifyOperatorToken("ghu_giantGinaToken", team.app), "unavailable");
});

// One entry point for both caller types

test("verifyCaller routes a bearer token to the right check", async () => {
  const {app} = appClient();
  const deps = {actions: CONFIG, app};
  assert.equal((await verifyCaller(`Bearer ${jwt()}`, deps)).type, "actions");
  assert.equal((await verifyCaller("Bearer ghu_giantGinaToken", deps)).type, "operator");
  await refused(verifyCaller("Bearer ghu_writerWrenToken", deps), "not-allowed");
  for (const header of [undefined, "", "Bearer", "Bearer ", "Basic abc", "Bearer a b"]) {
    await refused(verifyCaller(header, deps), "invalid-token");
  }
});
