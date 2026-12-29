// GitHub App interface for the docs-ai-gate ledger service: live role and team
// data, read with the docs gate App's installation token.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#comment-commands
// Contract: planning/docs-pr-automation/contract.md#ledger-service
//
// Nothing is cached except the installation token, so a removed role or team
// membership takes effect on the next lookup. Unknown is never approval: any
// response other than a clear answer throws a GitHubError, and callers refuse.
// `fetch` and `now` are injected so tests use fake GitHub responses and a fake
// clock. Uses WebCrypto only, so it runs unchanged in Node 22 and in a Worker.

import {base64urlEncode} from "./identity.mjs";

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";
// Kinde staff, giants and SDK engineers, configured by immutable team ID.
export const TEAMS = Object.freeze(["staff", "giants", "sdk_engineers"]);
// GitHub's base permission: maintain reads as write, triage as read.
const PERMISSIONS = ["admin", "write", "read", "none"];
const WRITE_OR_HIGHER = ["admin", "write"];
// Reads only: organisation members (teams), repository metadata (permissions),
// the policy file on main, pull requests and the comments and label events
// that request work.
const READ_PERMISSIONS = {
  members: "read",
  metadata: "read",
  contents: "read",
  pull_requests: "read",
  issues: "read"
};
// The off switch variable, workflow dispatch and check runs, and nothing else.
const SERVICE_PERMISSIONS = {
  actions_variables: "read",
  actions: "write",
  checks: "write"
};
const POLICY_PATH = ".github/docs-ai-policy.yml";
const PAUSE_VARIABLE = "DOCS_AI_PAUSED";
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const REFRESH_BEFORE_MS = 5 * 60 * 1000;
const RS256 = {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"};
const encoder = new TextEncoder();

export class GitHubError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

// config: {appId, privateKey (PKCS#8 PEM), installationId, clientId, clientSecret,
//   orgId, repository: "owner/name", teams: {staff, giants, sdk_engineers},
//   fetch, now?: () => ms, apiBase?}
export function createAppClient(config) {
  checkConfig(config);
  const {appId, privateKey, installationId, clientId, clientSecret, orgId, repository, teams} =
    config;
  const {fetch, now = Date.now, apiBase = API} = config;
  let signingKey = null;
  // Installation tokens by purpose, each limited to its own permissions above
  // and to the one repository, whatever else the installation is granted.
  const tokens = {read: {value: null, minting: null}, service: {value: null, minting: null}};

  async function request(method, path, auth, body) {
    let res;
    try {
      res = await fetch(`${apiBase}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: auth,
          "content-type": "application/json",
          "user-agent": "docs-ai-gate",
          "x-github-api-version": API_VERSION
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (err) {
      throw new GitHubError(`${method} ${path} failed: ${err.message}`);
    }
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        throw new GitHubError(`${method} ${path}: response is not JSON`, res.status);
      }
    }
    return {status: res.status, body: json};
  }

  async function appJwt() {
    if (!signingKey) {
      try {
        signingKey = await crypto.subtle.importKey("pkcs8", pemBytes(privateKey), RS256, false, [
          "sign"
        ]);
      } catch (err) {
        throw new GitHubError(`App private key could not be imported: ${err.message}`);
      }
    }
    const t = Math.floor(now() / 1000);
    const json = (x) => base64urlEncode(encoder.encode(JSON.stringify(x)));
    // Backdate a minute for clock drift; GitHub allows at most ten minutes.
    const input = `${json({alg: "RS256", typ: "JWT"})}.${json({iat: t - 60, exp: t + 540, iss: String(appId)})}`;
    const sig = await crypto.subtle.sign(RS256, signingKey, encoder.encode(input));
    return `${input}.${base64urlEncode(new Uint8Array(sig))}`;
  }

  async function mint(purpose) {
    const path = `/app/installations/${installationId}/access_tokens`;
    const body = {
      repositories: [repository.split("/")[1]],
      permissions: purpose === "read" ? READ_PERMISSIONS : SERVICE_PERMISSIONS
    };
    const res = await request("POST", path, `Bearer ${await appJwt()}`, body);
    if (res.status !== 201)
      throw new GitHubError(`POST ${path} returned ${res.status}`, res.status);
    const expiresAt = Date.parse(res.body?.expires_at);
    if (typeof res.body?.token !== "string" || !Number.isFinite(expiresAt)) {
      throw new GitHubError(`POST ${path} returned a malformed token`);
    }
    return {value: res.body.token, expiresAt};
  }

  // One installation token per purpose, shared by concurrent lookups, refreshed
  // five minutes before it expires. A failed mint is retried on the next call.
  function installationToken(purpose = "read") {
    const slot = tokens[purpose];
    const t = slot.value;
    if (t && t.expiresAt - REFRESH_BEFORE_MS > now()) return Promise.resolve(t.value);
    slot.minting ??= mint(purpose)
      .then((minted) => {
        slot.value = minted;
        return minted.value;
      })
      .finally(() => {
        slot.minting = null;
      });
    return slot.minting;
  }

  async function call(method, path, purpose = "read", body) {
    const used = await installationToken(purpose);
    const res = await request(method, path, `Bearer ${used}`, body);
    // Drop a rejected token, unless a concurrent call has already replaced it.
    if (res.status === 401 && tokens[purpose].value?.value === used) tokens[purpose].value = null;
    return res;
  }

  const get = (path, purpose) => call("GET", path, purpose);

  function teamId(name) {
    if (!TEAMS.includes(name)) throw new Error(`unknown team ${name}`);
    return teams[name];
  }

  // Confirm a configured team ID resolves. Used by the setup smoke test, because a
  // membership lookup cannot tell a missing team from a non-member.
  async function team(name) {
    const id = teamId(name);
    const path = `/organizations/${orgId}/team/${id}`;
    const res = await get(path);
    if (res.status !== 200 || res.body?.id !== id) {
      throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    }
    return {id, slug: res.body.slug, name: res.body.name};
  }

  // True only for an active member. Pending invitations and 404 are not members.
  async function isTeamMember(name, login) {
    const id = teamId(name);
    checkLogin(login);
    const path = `/organizations/${orgId}/team/${id}/memberships/${encodeURIComponent(login)}`;
    const res = await get(path);
    if (res.status === 404) return false;
    const state = res.body?.state;
    if (res.status !== 200 || (state !== "active" && state !== "pending")) {
      throw new GitHubError(`GET ${path} returned ${res.status} ${state ?? ""}`.trim(), res.status);
    }
    return state === "active";
  }

  // The user's role on the target repository. `write` means Write or higher.
  async function repoPermission(login) {
    checkLogin(login);
    const path = `/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`;
    const res = await get(path);
    if (res.status !== 200) throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    const {permission, role_name: roleName, user} = res.body ?? {};
    const ok =
      PERMISSIONS.includes(permission) &&
      typeof roleName === "string" &&
      typeof user?.login === "string" &&
      user.login.toLowerCase() === login.toLowerCase() &&
      Number.isSafeInteger(user.id);
    if (!ok) throw new GitHubError(`GET ${path} returned a malformed permission`);
    return {
      login: user.login,
      id: user.id,
      permission,
      role_name: roleName,
      write: WRITE_OR_HIGHER.includes(permission)
    };
  }

  // Every role the gate needs for one account, read live. All or nothing.
  async function roles(login) {
    const [staff, giant, sdkEngineer, perm] = await Promise.all([
      isTeamMember("staff", login),
      isTeamMember("giants", login),
      isTeamMember("sdk_engineers", login),
      repoPermission(login)
    ]);
    return {...perm, staff, giant, sdk_engineer: sdkEngineer};
  }

  // The account behind a user token issued to this App, or null if GitHub does
  // not recognise it as one of the App's tokens. Other tokens (gh CLI, personal
  // access tokens, other apps) return null.
  async function checkUserToken(userToken) {
    if (typeof userToken !== "string" || !userToken) return null;
    const path = `/applications/${clientId}/token`;
    const basic = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
    const res = await request("POST", path, basic, {access_token: userToken});
    if (res.status === 404 || res.status === 422) return null;
    if (res.status !== 200)
      throw new GitHubError(`POST ${path} returned ${res.status}`, res.status);
    const {app, user, expires_at: expires} = res.body ?? {};
    if (app?.client_id !== clientId) return null;
    if (expires != null && !(Date.parse(expires) > now())) return null;
    if (typeof user?.login !== "string" || !Number.isSafeInteger(user.id)) {
      throw new GitHubError(`POST ${path} returned a malformed user`);
    }
    return {login: user.login, id: user.id};
  }

  // The open and draft state, head, author and labels of a pull request on the
  // target repository.
  async function pullRequest(number) {
    checkNumber(number);
    const path = `/repos/${repository}/pulls/${number}`;
    const res = await get(path);
    if (res.status !== 200) throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    const b = res.body ?? {};
    const ok =
      b.number === number &&
      ["open", "closed"].includes(b.state) &&
      typeof b.head?.sha === "string" &&
      typeof b.base?.repo?.full_name === "string" &&
      typeof b.user?.login === "string" &&
      Number.isSafeInteger(b.user.id) &&
      typeof b.draft === "boolean" &&
      Array.isArray(b.labels) &&
      b.labels.every((l) => typeof l?.name === "string");
    if (!ok) throw new GitHubError(`GET ${path} returned a malformed pull request`);
    return {
      number,
      open: b.state === "open",
      head_sha: b.head.sha,
      // A deleted head repository counts as a fork.
      fork: b.head.repo?.full_name !== b.base.repo.full_name,
      // The last push to any branch of the head repository, or null if unknown.
      pushed_at: b.head.repo?.pushed_at ?? null,
      author: {login: b.user.login, id: b.user.id},
      draft: b.draft,
      labels: b.labels.map((l) => l.name)
    };
  }

  // The trusted change list of a pull request (row D3: the pages a walkthrough
  // must cover). GitHub lists at most 3,000 files; reaching that is incomplete.
  async function pullRequestFiles(number) {
    checkNumber(number);
    const files = [];
    for (let page = 1; page <= 30; page++) {
      const path = `/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`;
      const res = await get(path);
      const ok =
        res.status === 200 &&
        Array.isArray(res.body) &&
        res.body.every((f) => typeof f?.filename === "string" && typeof f.status === "string");
      if (!ok) throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
      files.push(
        ...res.body.map((f) => ({
          filename: f.filename,
          status: f.status,
          previous_filename: f.previous_filename ?? null
        }))
      );
      if (res.body.length < 100) return {files, complete: true};
    }
    return {files, complete: false};
  }

  // The account behind an immutable account ID.
  async function user(id) {
    checkNumber(id);
    const path = `/user/${id}`;
    const res = await get(path);
    if (res.status !== 200 || res.body?.id !== id || typeof res.body.login !== "string") {
      throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    }
    return {login: res.body.login, id};
  }

  // An issue comment: its author, text and the issue or PR number it is on.
  async function issueComment(id) {
    checkNumber(id);
    const path = `/repos/${repository}/issues/comments/${id}`;
    const res = await get(path);
    if (res.status === 404) return null;
    const b = res.body ?? {};
    const pr = issueNumber(b.issue_url);
    if (res.status !== 200 || b.id !== id || !Number.isSafeInteger(b.user?.id) || !pr) {
      throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    }
    return {id, actor: {login: b.user.login, id: b.user.id}, issue: pr, body: b.body ?? "", created_at: b.created_at ?? null};
  }

  // An issue event, such as a giant adding the review-again label.
  async function issueEvent(id) {
    checkNumber(id);
    const path = `/repos/${repository}/issues/events/${id}`;
    const res = await get(path);
    if (res.status === 404) return null;
    const b = res.body ?? {};
    if (res.status !== 200 || b.id !== id || !Number.isSafeInteger(b.actor?.id)) {
      throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    }
    return {
      id,
      event: b.event,
      label: b.label?.name ?? null,
      actor: {login: b.actor.login, id: b.actor.id},
      issue: b.issue?.number ?? null
    };
  }

  // The reviewed policy file, read from main only.
  async function policyText() {
    const path = `/repos/${repository}/contents/${POLICY_PATH}?ref=main`;
    const res = await get(path);
    if (res.status !== 200 || res.body?.encoding !== "base64" || res.body.path !== POLICY_PATH) {
      throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    }
    const bytes = Uint8Array.from(atob(res.body.content.replace(/\s+/g, "")), (c) =>
      c.charCodeAt(0)
    );
    return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
  }

  // The off switch. Set to any non-empty value means paused. Unknown throws.
  async function paused() {
    const path = `/repos/${repository}/actions/variables/${PAUSE_VARIABLE}`;
    const res = await get(path, "service");
    if (res.status === 404) return false;
    if (res.status !== 200 || typeof res.body?.value !== "string") {
      throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
    }
    return res.body.value.trim() !== "";
  }

  // Dispatch a named workflow on main. GitHub answers 204.
  async function dispatchWorkflow(file, inputs) {
    if (!/^[\w.-]+\.ya?ml$/.test(file)) throw new GitHubError(`invalid workflow ${file}`);
    const path = `/repos/${repository}/actions/workflows/${file}/dispatches`;
    const res = await call("POST", path, "service", {ref: "main", inputs});
    if (res.status !== 204)
      throw new GitHubError(`POST ${path} returned ${res.status}`, res.status);
  }

  // Create a completed check run on a head commit (the trusted publisher).
  // Uses the service token: the App needs `checks: write`. GitHub answers 201.
  async function createCheckRun(check) {
    const path = `/repos/${repository}/check-runs`;
    const res = await call("POST", path, "service", check);
    if (res.status !== 201 || !Number.isSafeInteger(res.body?.id)) {
      throw new GitHubError(`POST ${path} returned ${res.status}`, res.status);
    }
    return {id: res.body.id};
  }

  // --- Reads for the gate (row C7)

  // Every page of a list endpoint. Throws past `pages` pages: never a partial list.
  async function listAll(path, pages = 10) {
    const out = [];
    for (let page = 1; page <= pages; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const res = await get(`${path}${sep}per_page=100&page=${page}`);
      if (res.status !== 200 || !Array.isArray(res.body)) {
        throw new GitHubError(`GET ${path} returned ${res.status}`, res.status);
      }
      out.push(...res.body);
      if (res.body.length < 100) return out;
    }
    throw new GitHubError(`GET ${path} has more than ${pages} pages`);
  }

  // The label events of a PR, oldest first: {id, event, label, actor: {id, login, bot}}.
  async function issueEvents(number) {
    checkNumber(number);
    const list = await listAll(`/repos/${repository}/issues/${number}/events`);
    const events = [];
    for (const e of list) {
      if (e?.event !== "labeled" && e?.event !== "unlabeled") continue;
      if (!Number.isSafeInteger(e.id) || typeof e.label?.name !== "string" || !actorOk(e.actor)) {
        throw new GitHubError(`a label event on #${number} is malformed`);
      }
      events.push({id: e.id, event: e.event, label: e.label.name, actor: actorOf(e.actor)});
    }
    return events.sort((a, b) => a.id - b.id);
  }

  // A team's active members: [{id, login}]. Pending invitations are not members.
  async function teamMembers(name) {
    const id = teamId(name);
    const list = await listAll(`/organizations/${orgId}/team/${id}/members`);
    if (!list.every((u) => Number.isSafeInteger(u?.id) && typeof u.login === "string")) {
      throw new GitHubError(`team ${name} returned a malformed member`);
    }
    return list.map((u) => ({id: u.id, login: u.login}));
  }

  // The reviews of a PR, with bodies: {id, user: {id, login, type}, state,
  // commit_id, body, submitted_at}.
  async function reviews(number) {
    checkNumber(number);
    const list = await listAll(`/repos/${repository}/pulls/${number}/reviews`);
    return list.map((r) => {
      if (!Number.isSafeInteger(r?.id) || !actorOk(r.user) || typeof r.state !== "string") {
        throw new GitHubError(`a review on #${number} is malformed`);
      }
      return {
        id: r.id,
        user: {id: r.user.id, login: r.user.login, type: r.user.type ?? "User"},
        state: r.state,
        commit_id: r.commit_id ?? null,
        body: r.body ?? "",
        submitted_at: r.submitted_at ?? null
      };
    });
  }

  return {
    appJwt,
    installationToken,
    team,
    isTeamMember,
    repoPermission,
    roles,
    checkUserToken,
    pullRequest,
    pullRequestFiles,
    user,
    issueComment,
    issueEvent,
    policyText,
    paused,
    dispatchWorkflow,
    createCheckRun,
    issueEvents,
    teamMembers,
    reviews
  };

  function issueNumber(url) {
    const prefix = `${apiBase}/repos/${repository}/issues/`;
    if (typeof url !== "string" || !url.startsWith(prefix)) return null;
    const n = Number(url.slice(prefix.length));
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
}

function actorOk(a) {
  return Number.isSafeInteger(a?.id) && typeof a.login === "string";
}

function actorOf(a) {
  return {id: a.id, login: a.login, bot: a.type === "Bot" || a.login.endsWith("[bot]")};
}

function checkNumber(n) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new GitHubError(`invalid number ${n}`);
}

function checkLogin(login) {
  if (typeof login !== "string" || !LOGIN.test(login)) {
    throw new GitHubError(`invalid GitHub login ${JSON.stringify(login)}`);
  }
}

function pemBytes(pem) {
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function checkConfig(c) {
  const problems = [];
  const positive = (x) => Number.isSafeInteger(x) && x > 0;
  const text = (x) => typeof x === "string" && x !== "";
  if (!/^[1-9]\d*$/.test(String(c?.appId))) problems.push("appId must be a numeric App ID");
  if (!text(c?.privateKey) || !c.privateKey.includes("-----BEGIN PRIVATE KEY-----")) {
    problems.push("privateKey must be a PKCS#8 PEM (BEGIN PRIVATE KEY)");
  }
  if (!positive(c?.installationId)) problems.push("installationId must be a positive integer");
  if (!text(c?.clientId)) problems.push("clientId is required");
  if (!text(c?.clientSecret)) problems.push("clientSecret is required");
  if (!positive(c?.orgId)) problems.push("orgId must be a positive integer");
  if (!text(c?.repository) || !/^[\w.-]+\/[\w.-]+$/.test(c.repository)) {
    problems.push("repository must be owner/name");
  }
  const teams = c?.teams ?? {};
  for (const name of TEAMS) {
    if (!positive(teams[name])) problems.push(`teams.${name} must be a team ID`);
  }
  for (const name of Object.keys(teams)) {
    if (!TEAMS.includes(name)) problems.push(`teams.${name} is not a known team`);
  }
  if (typeof c?.fetch !== "function") problems.push("fetch must be a function");
  if (problems.length) throw new Error(`GitHub App config: ${problems.join("; ")}`);
}
