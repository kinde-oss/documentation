// Caller identity for the docs-ai-gate ledger service.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#ledger-service
// Contract: planning/docs-pr-automation/contract.md#ledger-service
//
// Two caller types, decided on 18 December. There is no shared ledger token.
// - Actions jobs present GitHub's OIDC token. It must be signed by GitHub
//   (RS256, checked against GitHub's JWKS), issued for this service's audience,
//   unexpired, and bound to this repository, an allowed workflow file on main and
//   an event that workflow may run for.
// - The local product-check client presents the operator's GitHub user token,
//   issued to the docs gate App, and the operator must be in the giants team.
//
// Every failure throws an IdentityError. `reason` is "invalid-token" (refuse as
// unauthenticated), "not-allowed" (refuse as forbidden) or "unavailable" (a key,
// configuration or GitHub lookup failed). All three refuse: nothing fails open.
// Uses WebCrypto only, so it runs unchanged in Node 22 and in a Worker.

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

const MAIN = "refs/heads/main";
const SKEW_SECONDS = 60;
// The App's user tokens. No other kind of GitHub token can be an operator's.
const USER_TOKEN = /^ghu_\w{1,250}$/;
const RS256 = {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"};
const WORKFLOW_FILE = /^[\w.-]+\.ya?ml$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const encoder = new TextEncoder();
// Imported JWKS keys, by kid and modulus, so a rotated key is imported afresh.
const importedKeys = new Map();

export class IdentityError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "IdentityError";
    this.reason = reason;
  }
}

// Verify an `Authorization` header from either caller type. A JWT goes to the
// Actions check; anything else is treated as an operator's GitHub user token.
// deps: {actions: <verifyActionsToken options>, app: <createAppClient result>}
export async function verifyCaller(authorization, {actions, app}) {
  const match = /^Bearer (\S+)$/i.exec(authorization ?? "");
  if (!match) throw invalid("expected an Authorization: Bearer token");
  const token = match[1];
  return isJwt(token) ? verifyActionsToken(token, actions) : verifyOperatorToken(token, app);
}

// Verify a GitHub Actions OIDC token.
// options: {jwks: {keys: JWK[]}, audience, repository: "owner/name",
//   repositoryId: number, workflows: {"file.yml": ["event_name", ...]}, now?: () => ms}
export async function verifyActionsToken(token, options) {
  const {jwks, audience, repository, repositoryId, workflows, now = Date.now} = options ?? {};
  checkActionsConfig({jwks, audience, repository, repositoryId, workflows});

  const {header, claims, signed, signature} = decodeJwt(token);
  if (header.alg !== "RS256") throw invalid("token must be signed with RS256");
  if (header.crit !== undefined) throw invalid("token has critical header extensions");
  if (typeof header.kid !== "string" || !header.kid) throw invalid("token has no key ID");

  const jwk = jwks.keys.find(
    (k) =>
      k?.kid === header.kid &&
      k.kty === "RSA" &&
      (k.alg === undefined || k.alg === "RS256") &&
      (k.use === undefined || k.use === "sig")
  );
  if (!jwk) {
    // Callers may refetch the JWKS once on `unknownKey`, in case GitHub rotated keys.
    const err = invalid(`no RS256 signing key ${header.kid} in GitHub's JWKS`);
    err.unknownKey = header.kid;
    throw err;
  }
  const key = await importJwk(jwk);
  if (!(await crypto.subtle.verify(RS256, key, signature, signed))) {
    throw invalid("token signature does not verify");
  }

  checkTimes(claims, Math.floor(now() / 1000));
  if (claims.iss !== GITHUB_OIDC_ISSUER) throw invalid("token issuer is not GitHub Actions");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) throw invalid("token audience is not the ledger service");

  if (claims.repository !== repository || claims.repository_id !== String(repositoryId)) {
    throw forbidden(
      `token is for repository ${claims.repository} (${claims.repository_id}), not ${repository} (${repositoryId})`
    );
  }
  if (claims.ref !== MAIN || claims.ref_type !== "branch") {
    throw forbidden(`token ref ${claims.ref} (${claims.ref_type}) is not the ${MAIN} branch`);
  }
  const workflow = workflowFile(claims.workflow_ref, repository);
  if (!workflow || !Object.hasOwn(workflows, workflow)) {
    throw forbidden(`workflow ${claims.workflow_ref} is not an allowed workflow on main`);
  }
  // The job itself must run that same file, not a reusable workflow from elsewhere.
  if (claims.job_workflow_ref !== claims.workflow_ref) {
    throw forbidden(`job workflow ${claims.job_workflow_ref} differs from ${claims.workflow_ref}`);
  }
  if (!workflows[workflow].includes(claims.event_name)) {
    throw forbidden(`workflow ${workflow} may not call the ledger on event ${claims.event_name}`);
  }

  const strings = [claims.sha, claims.run_id, claims.run_attempt, claims.actor, claims.actor_id];
  const ok =
    strings.every((x) => typeof x === "string") &&
    /^[0-9a-f]{40}$/.test(claims.sha) &&
    /^\d+$/.test(claims.run_id) &&
    /^[1-9]\d*$/.test(claims.run_attempt) &&
    claims.actor !== "" &&
    /^\d+$/.test(claims.actor_id);
  if (!ok) throw invalid("token has a malformed sha, run, attempt or actor claim");

  return {
    type: "actions",
    repository,
    repository_id: repositoryId,
    workflow,
    event_name: claims.event_name,
    ref: claims.ref,
    sha: claims.sha,
    run_id: claims.run_id,
    run_attempt: Number(claims.run_attempt),
    actor: claims.actor,
    actor_id: Number(claims.actor_id)
  };
}

// Verify the local product-check client's operator. `app` is the GitHub App
// client from app.mjs. The token must belong to the App and the user must be an
// active member of the giants team.
export async function verifyOperatorToken(token, app) {
  if (typeof token !== "string" || !USER_TOKEN.test(token)) {
    throw invalid("expected the operator's GitHub user token");
  }
  let user;
  try {
    user = await app.checkUserToken(token);
  } catch (err) {
    throw new IdentityError("unavailable", `could not check the operator token: ${err.message}`);
  }
  if (!user) throw invalid("operator token was not issued to the docs gate App");

  let giant;
  try {
    giant = await app.isTeamMember("giants", user.login);
  } catch (err) {
    throw new IdentityError("unavailable", `could not read giants membership: ${err.message}`);
  }
  if (giant !== true) throw forbidden(`${user.login} is not a giant`);
  return {type: "operator", login: user.login, id: user.id, giant: true};
}

// Fetch GitHub's OIDC signing keys. `fetch` is injected so tests stay offline.
// The caller may cache the result and refetch when a token names an unknown key.
export async function fetchJwks(fetch, url = GITHUB_OIDC_JWKS_URL) {
  let body;
  try {
    const res = await fetch(url, {headers: {accept: "application/json"}});
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (err) {
    throw new IdentityError("unavailable", `could not fetch GitHub's JWKS: ${err.message}`);
  }
  if (!Array.isArray(body?.keys)) {
    throw new IdentityError("unavailable", "GitHub's JWKS has no keys list");
  }
  return {keys: body.keys};
}

export function base64urlEncode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(text) {
  if (typeof text !== "string" || !/^[\w-]*$/.test(text)) throw new Error("not base64url");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) =>
    c.charCodeAt(0)
  );
}

async function importJwk(jwk) {
  const id = `${jwk.kid}:${jwk.n}`;
  if (!importedKeys.has(id)) {
    try {
      const key = await crypto.subtle.importKey("jwk", {...jwk, alg: "RS256"}, RS256, false, [
        "verify"
      ]);
      importedKeys.set(id, key);
    } catch (err) {
      throw new IdentityError("unavailable", `JWKS key ${jwk.kid} is unusable: ${err.message}`);
    }
  }
  return importedKeys.get(id);
}

function decodeJwt(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3 || parts.some((p) => !p)) throw invalid("token is not a signed JWT");
  try {
    const json = (p) => JSON.parse(new TextDecoder().decode(base64urlDecode(p)));
    const header = json(parts[0]);
    const claims = json(parts[1]);
    if (!isObject(header) || !isObject(claims)) throw new Error("not an object");
    return {
      header,
      claims,
      signed: encoder.encode(`${parts[0]}.${parts[1]}`),
      signature: base64urlDecode(parts[2])
    };
  } catch {
    throw invalid("token is not a signed JWT");
  }
}

function checkTimes(claims, now) {
  const {exp, nbf, iat} = claims;
  if (!Number.isInteger(exp)) throw invalid("token has no expiry");
  if (exp <= now) throw invalid("token has expired");
  if (!Number.isInteger(iat)) throw invalid("token has no iat");
  if (iat > now + SKEW_SECONDS) throw invalid("token was issued in the future");
  if (nbf !== undefined && (!Number.isInteger(nbf) || nbf > now + SKEW_SECONDS)) {
    throw invalid("token is not yet valid");
  }
}

function workflowFile(ref, repository) {
  const prefix = `${repository}/.github/workflows/`;
  const suffix = `@${MAIN}`;
  if (typeof ref !== "string" || !ref.startsWith(prefix) || !ref.endsWith(suffix)) return null;
  const file = ref.slice(prefix.length, -suffix.length);
  return WORKFLOW_FILE.test(file) ? file : null;
}

function checkActionsConfig({jwks, audience, repository, repositoryId, workflows}) {
  const problems = [];
  if (!Array.isArray(jwks?.keys)) problems.push("jwks.keys must be a list");
  if (typeof audience !== "string" || !audience) problems.push("audience is required");
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) {
    problems.push("repository must be owner/name");
  }
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    problems.push("repositoryId must be a positive integer");
  }
  const entries = isObject(workflows) ? Object.entries(workflows) : [];
  if (!entries.length) problems.push("workflows must list at least one workflow file");
  for (const [file, events] of entries) {
    if (!WORKFLOW_FILE.test(file)) problems.push(`workflows.${file}: not a workflow file name`);
    if (!Array.isArray(events) || !events.length || !events.every((e) => typeof e === "string")) {
      problems.push(`workflows.${file}: must list allowed event names`);
    }
  }
  if (problems.length) {
    throw new IdentityError("unavailable", `Actions identity config: ${problems.join("; ")}`);
  }
}

function isJwt(token) {
  return /^[\w-]+\.[\w-]+\.[\w-]*$/.test(token) && token.startsWith("eyJ");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(message) {
  return new IdentityError("invalid-token", message);
}

function forbidden(message) {
  return new IdentityError("not-allowed", message);
}
