// The whole ledger service for tests: the Worker entry on a local D1, fake
// GitHub (App reads, OIDC keys, dispatches), a fake clock and predictable IDs.
// Requests go through worker.fetch exactly as a deployed Worker receives them.

import {POLICY_TEXT} from "./policy-text.mjs";
import {createHmac, generateKeyPairSync, sign} from "node:crypto";
import {readFileSync} from "node:fs";
import {GITHUB_OIDC_JWKS_URL} from "../identity.mjs";
import {createWorker} from "../index.mjs";
import {createD1} from "./d1.mjs";
import {fakeGitHub} from "./github.mjs";
import {T0, sha} from "./harness.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
export const CLAIMS = fixture("oidc-claims.json");
export const ORG = fixture("github-org.json");
export {POLICY_TEXT};
export const REPO = ORG.repository;
export const ID = Object.fromEntries(Object.entries(ORG.users).map(([l, u]) => [l, String(u.id)]));
export const PROMPT = `sha256:${"ab".repeat(32)}`;
export const GIANT_TOKEN = "ghu_giantGinaToken";
export const WRITER_TOKEN = "ghu_writerWrenToken";
export const WEBHOOK_SECRET = "fake-webhook-secret";

const oidcKey = (() => {
  const {privateKey, publicKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
  return {privateKey, jwk: {...publicKey.export({format: "jwk"}), kid: "gh-1", alg: "RS256"}};
})();
const appKey = generateKeyPairSync("rsa", {modulusLength: 2048})
  .privateKey.export({type: "pkcs8", format: "pem"})
  .toString();
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");

// Reserve answers only jobs the ledger dispatched. Tests about anything else skip
// the dispatch: `sent` puts the intent there for the length of the call. Pass
// `strict` to go without, as a workflow run by hand would.
export function service({override, strict = false} = {}) {
  const clock = {t: T0};
  const gh = fakeGitHub(ORG, {now: () => clock.t, override});
  gh.state.files[".github/docs-ai-policy.yml"] = POLICY_TEXT;
  let jwksFetches = 0;
  const fetch = async (url, init) => {
    if (String(url) === GITHUB_OIDC_JWKS_URL) {
      jwksFetches++;
      return Response.json({keys: [oidcKey.jwk]});
    }
    return gh.fetch(url, init);
  };
  let n = 0;
  const newId = () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`;
  const worker = createWorker({fetch, now: () => clock.t, newId});
  const db = createD1();
  const env = {
    DB: db,
    GITHUB_APP_ID: ORG.app.app_id,
    GITHUB_APP_PRIVATE_KEY: appKey,
    GITHUB_APP_INSTALLATION_ID: String(ORG.app.installation_id),
    GITHUB_APP_CLIENT_ID: ORG.app.client_id,
    GITHUB_APP_CLIENT_SECRET: ORG.app.client_secret,
    GITHUB_ORG_ID: String(ORG.org_id),
    GITHUB_REPOSITORY: REPO,
    GITHUB_REPOSITORY_ID: String(ORG.repository_id),
    GITHUB_TEAM_STAFF: "2001",
    GITHUB_TEAM_GIANTS: "2002",
    GITHUB_TEAM_SDK_ENGINEERS: "2003",
    LEDGER_OIDC_AUDIENCE: "docs-ai-ledger",
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET
  };

  // A GitHub OIDC token for a workflow file on main, issued now.
  function oidc(workflow, event = "workflow_dispatch", claims = {}) {
    const ref = `${REPO}/.github/workflows/${workflow}@refs/heads/main`;
    const iat = Math.floor(clock.t / 1000);
    const body = {
      ...CLAIMS,
      workflow_ref: ref,
      job_workflow_ref: ref,
      event_name: event,
      iat,
      nbf: iat,
      exp: iat + 300,
      ...claims
    };
    const input = `${b64({alg: "RS256", typ: "JWT", kid: "gh-1"})}.${b64(body)}`;
    return `${input}.${sign("sha256", Buffer.from(input), oidcKey.privateKey).toString("base64url")}`;
  }

  const holds = new Map(); // seeded intent to the calls using it
  async function sent(body, run) {
    if (strict || !body?.kind || !Number.isInteger(body.pr)) return run();
    const at = new Date(clock.t).toISOString();
    const {repo, pr, sha: head, request: asked, actor, unit, attempt} = body;
    const rows =
      body.kind === "grade"
        ? [["grade_intents", {repo, pr, sha: head, request: asked, actor, attempt, state: "dispatched", ready_at: at, dispatched_at: at, created_at: at, updated_at: at}]]
        : body.kind === "walkthrough"
          ? [
              ["walkthrough_requests", {repo, pr, request: asked, sha: head, actor, state: "active", created_at: at, updated_at: at}],
              ["walkthrough_units", {repo, pr, request: asked, unit, attempt, dispatched_at: at}]
            ]
          : [["review_intents", {repo, pr, request: asked, sha: head, actor, state: "dispatched", ready_at: at, dispatched_at: at, created_at: at, updated_at: at}]];
    const mine = [];
    for (const [table, row] of rows) {
      const keys = ["repo", "pr", "request", ...(table === "grade_intents" ? ["sha"] : []), ...(table === "walkthrough_units" ? ["unit", "attempt"] : [])];
      const id = JSON.stringify([table, ...keys.map((k) => row[k])]);
      const cols = Object.keys(row);
      let added = holds.has(id);
      if (!added) {
        const res = await db
          .prepare(`INSERT OR IGNORE INTO ${table} (${cols}) VALUES (${cols.map((_, i) => `?${i + 1}`)})`)
          .bind(...Object.values(row))
          .run();
        added = holds.has(id) || res.meta.changes > 0;
      }
      if (!added) continue;
      holds.set(id, (holds.get(id) ?? 0) + 1);
      mine.push({id, table, keys, row});
    }
    try {
      return await run();
    } finally {
      for (const {id, table, keys, row} of mine) {
        holds.set(id, holds.get(id) - 1);
        if (holds.get(id) > 0) continue;
        holds.delete(id);
        await db
          .prepare(`DELETE FROM ${table} WHERE ${keys.map((k, i) => `${k} = ?${i + 1}`).join(" AND ")}`)
          .bind(...keys.map((k) => row[k]))
          .run();
      }
    }
  }

  // Send one request through the Worker. `as` is a bearer token.
  async function call(method, path, {body, as} = {}) {
    const headers = {"content-type": "application/json"};
    if (as) headers.authorization = `Bearer ${as}`;
    const res = await ledgerFetch(`https://ledger.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return {status: res.status, body: await res.json()};
  }

  // A GitHub App webhook delivery, signed with the App's webhook secret (row C7).
  async function deliver(event, payload, {delivery = `d-${++n}`, secret = WEBHOOK_SECRET} = {}) {
    const text = JSON.stringify({repository: {full_name: REPO}, ...payload});
    const mac = createHmac("sha256", secret).update(text).digest("hex");
    const res = await worker.fetch(
      new Request("https://ledger.test/v1/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": delivery,
          "x-hub-signature-256": `sha256=${mac}`
        },
        body: text
      }),
      env
    );
    return {status: res.status, body: await res.json()};
  }

  // Main's policy file as the ledger reads it, with `gate` replaced (row C7).
  function gatePolicy(gate) {
    const text = POLICY_TEXT.replace(/\ngate:\n(?: .*\n)*/, "\n");
    gh.state.files[".github/docs-ai-policy.yml"] =
      `${text}\ngate:\n  mode: ${gate.mode}\n  qualified:\n    lv1: ${gate.lv1 ?? false}\n    lv2: ${gate.lv2 ?? false}\n`;
    return gh.state.files[".github/docs-ai-policy.yml"];
  }

  // The fetch a client uses to reach this Worker.
  function ledgerFetch(url, init) {
    const send = () => worker.fetch(new Request(url, init), env);
    if (!String(url).endsWith("/v1/reserve") || !init?.body) return send();
    return sent(JSON.parse(init.body), send);
  }

  // An open same-repo PR by `author` on head sha(pr).
  function pull(pr, author, o = {}) {
    gh.state.pulls[pr] = {author, head_sha: sha(pr), state: "open", fork: false, ...o};
  }

  return {
    clock,
    gh,
    db,
    env,
    worker,
    oidc,
    call,
    ledgerFetch,
    deliver,
    gatePolicy,
    pull,
    jwksFetches: () => jwksFetches,
    tick: () => worker.scheduled({cron: "* * * * *"}, env, {waitUntil() {}})
  };
}

// A live Request for the ledger, as the gate action sends it.
export function request(pr, o = {}) {
  return {
    v: 1,
    repo: REPO,
    pr,
    sha: sha(pr),
    kind: "grade",
    request: "auto",
    unit: "pr",
    attempt: 1,
    actor: null,
    round: null,
    prompt_revision: PROMPT,
    ...o
  };
}

export const opusCall = (o = {}) => ({
  model_id: "claude-opus-5-5",
  input: 2000,
  cache_write_5m: 0,
  cache_read: 0,
  output: 500,
  ...o
});

export function settlement(reservationId, o = {}) {
  return {
    reservation_id: reservationId,
    used_usd_micros: 18000,
    calls: [opusCall()],
    outcome: "succeeded",
    ...o
  };
}
