// Cloudflare Worker entry for the docs-ai-gate ledger service: a fetch handler
// for the routes and a scheduled handler for the minute queue tick.
// Spec: planning/docs-pr-automation/specs/00-docs-ai-gate.md#ledger-service
// Setup and configuration names: scripts/docs-ai-gate/setup.md
//
// Bindings: DB (the D1 database), RECORDINGS (the private R2 bucket of
// walkthrough recordings, only read here; without it no walkthrough page can
// pass), plus the GitHub App and OIDC settings from setup.md step 4. `createWorker({fetch, now, newId})` lets tests inject fake
// GitHub responses, a fake clock and predictable IDs; the default export uses
// the platform's own.

import {createAppClient} from "./app.mjs";
import {IdentityError, fetchJwks, verifyCaller} from "./identity.mjs";
import {ACTIONS_WORKFLOWS, handle, tick} from "./routes.mjs";

// Anyone can send the Worker a bad token, so a bad one costs GitHub little: the
// signing keys are refetched for an unknown key at most once a minute, and a
// token GitHub refused is remembered for a few minutes, up to a bounded number.
// Many different made-up tokens still cost one call each: only a rate limit in
// front of the Worker would stop that.
const JWKS_REFETCH_MS = 60 * 1000;
const REFUSED_MS = 5 * 60 * 1000;
const MAX_REFUSED = 1000;

export function createWorker({fetch = globalThis.fetch, now = Date.now, newId} = {}) {
  // One App client (and so one cached installation token) and one JWKS per isolate.
  let app = null;
  let appEnv = null;
  let jwks = null;
  let jwksAt = 0;
  let fetching = null; // one shared fetch, so callers waiting on new keys all get them
  const refusedUntil = new Map(); // authorization header -> ms

  function appFor(env) {
    if (appEnv !== env) {
      app = createAppClient({
        appId: env.GITHUB_APP_ID,
        privateKey: env.GITHUB_APP_PRIVATE_KEY,
        installationId: Number(env.GITHUB_APP_INSTALLATION_ID),
        clientId: env.GITHUB_APP_CLIENT_ID,
        clientSecret: env.GITHUB_APP_CLIENT_SECRET,
        orgId: Number(env.GITHUB_ORG_ID),
        repository: env.GITHUB_REPOSITORY,
        teams: {
          staff: Number(env.GITHUB_TEAM_STAFF),
          giants: Number(env.GITHUB_TEAM_GIANTS),
          sdk_engineers: Number(env.GITHUB_TEAM_SDK_ENGINEERS)
        },
        fetch,
        now
      });
      appEnv = env;
    }
    return app;
  }

  // Verify with the cached JWKS, refetching once if GitHub rotated its keys.
  async function verify(env, authorization) {
    const actions = (keys) => ({
      jwks: keys,
      audience: env.LEDGER_OIDC_AUDIENCE,
      repository: env.GITHUB_REPOSITORY,
      repositoryId: Number(env.GITHUB_REPOSITORY_ID),
      workflows: ACTIONS_WORKFLOWS,
      now
    });
    const isJwt = /^Bearer eyJ/i.test(authorization ?? "");
    if (refusedUntil.get(authorization) > now()) {
      throw new IdentityError("invalid-token", "GitHub refused this token a moment ago");
    }
    const refetch = () =>
      (fetching ??= fetchJwks(fetch)
        .then((keys) => {
          jwks = keys;
          jwksAt = now();
        })
        .finally(() => {
          fetching = null;
        }));
    if (isJwt && !jwks) await refetch();
    try {
      return await verifyCaller(authorization, {actions: actions(jwks), app: appFor(env)});
    } catch (err) {
      if (err.unknownKey && (fetching || now() - jwksAt >= JWKS_REFETCH_MS)) {
        await refetch();
        return verifyCaller(authorization, {actions: actions(jwks), app: appFor(env)});
      }
      if (err.reason === "invalid-token" && /^Bearer ghu_\w{1,250}$/i.test(authorization)) {
        if (refusedUntil.size >= MAX_REFUSED) refusedUntil.clear();
        refusedUntil.set(authorization, now() + REFUSED_MS);
      }
      throw err;
    }
  }

  function deps(env) {
    return {
      db: env.DB,
      app: appFor(env),
      repository: env.GITHUB_REPOSITORY,
      verify: (authorization) => verify(env, authorization),
      webhookSecret: env.GITHUB_WEBHOOK_SECRET,
      recordings: env.RECORDINGS,
      now,
      ...(newId ? {newId} : {})
    };
  }

  return {
    async fetch(request, env) {
      try {
        return await handle(request, deps(env));
      } catch {
        // Fail closed: no detail, never an allowed reservation.
        return new Response(JSON.stringify({state: "refused", reason: "ledger-unavailable"}), {
          status: 503,
          headers: {"content-type": "application/json"}
        });
      }
    },
    async scheduled(_event, env, ctx) {
      const run = tick(deps(env));
      if (ctx?.waitUntil) ctx.waitUntil(run);
      await run;
    }
  };
}

export default createWorker();
