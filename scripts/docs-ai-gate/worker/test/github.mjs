// Fake GitHub REST API for Worker tests. Serves the App endpoints that app.mjs
// uses from an org fixture (see fixtures/github-org.json) and records every call.
// Optional state the fixture or a test may add: `pulls` by number (author,
// head_sha, state, fork, draft, labels), `comments`
// and `issue_events` by ID, `variables` by name, `files` (main's file text by
// path). Workflow dispatches are recorded in `dispatches`, created check runs
// in `checkRuns`.
// Row C7 adds the reads of the gate's reconciler and App: a PR's `files`,
// `reviews` and `threads` (thread ID to resolved), `runs` by head SHA (CI
// workflow file to conclusion), the open PR list, label events and timeline
// from `issue_events`, team member lists and the GraphQL review threads.
// Row X2 adds GitHub's test merge of each PR into `main_sha` (a PR's `merge`
// overrides its fields, null means still being computed) and the CI job logs.
// A CI run is a conclusion, or a list of run objects whose `tested` merge and
// `log` can be set. With neither, it tested the PR's current merge.
// A PR's `pushed_at` is its head repository's last push, a minute ago unless set
// (null means the fork is gone). A comment was made now unless `at` is set.
// Any other request throws, so a test can never reach the network.
//
// `override(call, state)` may return {status, body} to replace a route's answer,
// or undefined to fall through to the fixture. `state` is a deep copy of the
// fixture that a test may mutate between calls, for example to remove a role.

import {createHash} from "node:crypto";
import {CI_WORKFLOWS} from "../../../docs-gate/reconcile.mjs";

const API = "https://api.github.com";

export function fakeGitHub(fixture, {now = () => 0, override} = {}) {
  const state = structuredClone(fixture);
  state.pulls ??= {};
  state.comments ??= {};
  state.issue_events ??= {};
  state.variables ??= {};
  state.files ??= {};
  state.main_sha ??= "ba5e".repeat(10);
  const jobs = {}; // CI run ID (also its job's ID) to {name, log}
  const calls = [];
  const dispatches = [];
  const checkRuns = [];
  let minted = 0;

  async function fetch(url, init = {}) {
    const u = new URL(url);
    if (u.origin !== API) throw new Error(`unexpected request to ${u.origin}`);
    const headers = new Headers(init.headers);
    const call = {
      method: (init.method ?? "GET").toUpperCase(),
      path: u.pathname,
      query: u.search,
      auth: headers.get("authorization"),
      headers,
      body: init.body ? JSON.parse(init.body) : undefined
    };
    calls.push(call);
    const res = override?.(call, state) ?? route(call);
    if (!res) throw new Error(`unexpected request ${call.method} ${call.path}`);
    const body = res.text ?? (res.body === undefined ? null : JSON.stringify(res.body));
    return new Response(body, {status: res.status});
  }

  function route(call) {
    const {method, path, auth} = call;
    const org = state.org_id;
    let m;

    if (
      method === "POST" &&
      path === `/app/installations/${state.app.installation_id}/access_tokens`
    ) {
      if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth ?? "")) return unauthorised();
      minted++;
      const expires = new Date(now() + 60 * 60 * 1000).toISOString();
      return {status: 201, body: {token: `ghs_fake${minted}`, expires_at: expires}};
    }

    if (method === "POST" && path === `/applications/${state.app.client_id}/token`) {
      const basic = `Basic ${btoa(`${state.app.client_id}:${state.app.client_secret}`)}`;
      if (auth !== basic) return unauthorised();
      const login = state.user_tokens[call.body?.access_token];
      if (!login) return notFound();
      return {
        status: 200,
        body: {
          app: {client_id: state.app.client_id, name: "docs gate"},
          user: {login, id: state.users[login].id},
          expires_at: new Date(now() + 8 * 60 * 60 * 1000).toISOString()
        }
      };
    }

    if (!/^Bearer ghs_/.test(auth ?? "")) return unauthorised();
    const repo = `/repos/${state.repository}`;

    if (
      method === "POST" &&
      (m = path.match(new RegExp(`^${repo}/actions/workflows/([^/]+)/dispatches$`)))
    ) {
      dispatches.push({workflow: decodeURIComponent(m[1]), ...call.body});
      return {status: 204};
    }
    if (method === "POST" && path === "/graphql") return graphql(call.body);
    if (method === "POST" && path === `${repo}/check-runs`) {
      const id = 9000 + checkRuns.length + 1;
      checkRuns.push({id, ...call.body});
      return {status: 201, body: {id, name: call.body.name, head_sha: call.body.head_sha}};
    }
    if (method !== "GET") return undefined;

    if ((m = path.match(new RegExp(`^${repo}/pulls/(\\d+)$`)))) {
      const pr = state.pulls[m[1]];
      if (!pr) return notFound();
      const user = state.users[pr.author];
      const base = {repo: {full_name: state.repository}};
      return {
        status: 200,
        body: {
          number: Number(m[1]),
          state: pr.state ?? "open",
          head: {
            sha: pr.head_sha,
            repo:
              pr.pushed_at === null
                ? null
                : {
                    full_name: pr.fork ? `fork/${state.repository.split("/")[1]}` : state.repository,
                    pushed_at: pr.pushed_at ?? new Date(now() - 60_000).toISOString()
                  }
          },
          base,
          user: {login: pr.author, id: user.id},
          draft: pr.draft ?? false,
          labels: (pr.labels ?? []).map((name) => ({name})),
          changed_files: pr.changed_files ?? (pr.files ?? []).length
        }
      };
    }
    if ((m = path.match(new RegExp(`^${repo}/pulls/(\\d+)/(files|reviews)$`)))) {
      const pr = state.pulls[m[1]];
      if (!pr) return notFound();
      if (pageOf(call) > 1) return {status: 200, body: []};
      const list = m[2] === "files" ? (pr.files ?? []) : (pr.reviews ?? []).map((r) => review(r));
      return {status: 200, body: list};
    }
    if ((m = path.match(new RegExp(`^${repo}/issues/(\\d+)/(events|timeline)$`)))) {
      if (pageOf(call) > 1) return {status: 200, body: []};
      const events = Object.entries(state.issue_events)
        .filter(([, e]) => e.pr === Number(m[1]))
        .map(([id, e]) => ({
          id: Number(id),
          event: e.event ?? "labeled",
          label: {name: e.label},
          actor: actor(e.actor),
          created_at: e.at ?? new Date(now()).toISOString()
        }))
        .sort((a, b) => a.id - b.id);
      return {status: 200, body: events};
    }
    if (path === `${repo}/pulls` && /[?&]state=open/.test(call.query)) {
      if (pageOf(call) > 1) return {status: 200, body: []};
      const open = Object.entries(state.pulls)
        .filter(([, pr]) => (pr.state ?? "open") === "open")
        .map(([n, pr]) => ({number: Number(n), state: "open", head: {sha: pr.head_sha}}));
      return {status: 200, body: open};
    }
    if ((m = path.match(new RegExp(`^${repo}/actions/workflows/([^/]+)/runs$`)))) {
      const runs = ciRuns(decodeURIComponent(m[1]), new URLSearchParams(call.query).get("head_sha"));
      return {status: 200, body: {total_count: runs.length, workflow_runs: runs}};
    }
    if ((m = path.match(new RegExp(`^${repo}/actions/runs/(\\d+)/jobs$`)))) {
      const job = jobs[m[1]];
      return job ? {status: 200, body: {jobs: [{id: Number(m[1]), name: job.name}]}} : notFound();
    }
    if ((m = path.match(new RegExp(`^${repo}/actions/jobs/(\\d+)/logs$`)))) {
      const log = jobs[m[1]]?.log;
      return log === undefined ? notFound() : {status: 200, text: log};
    }
    if ((m = path.match(new RegExp(`^${repo}/issues/comments/(\\d+)$`)))) {
      const c = state.comments[m[1]];
      if (!c) return notFound();
      return {
        status: 200,
        body: {
          id: Number(m[1]),
          user: {login: c.author, id: state.users[c.author].id},
          body: c.body ?? "",
          created_at: c.at ?? new Date(now()).toISOString(),
          issue_url: `${API}${repo}/issues/${c.pr}`
        }
      };
    }
    if ((m = path.match(new RegExp(`^${repo}/issues/events/(\\d+)$`)))) {
      const e = state.issue_events[m[1]];
      if (!e) return notFound();
      return {
        status: 200,
        body: {
          id: Number(m[1]),
          event: e.event ?? "labeled",
          label: {name: e.label},
          actor: {login: e.actor, id: state.users[e.actor].id},
          issue: {number: e.pr}
        }
      };
    }
    if ((m = path.match(new RegExp(`^${repo}/actions/variables/([^/]+)$`)))) {
      const value = state.variables[decodeURIComponent(m[1])];
      return value === undefined ? notFound() : {status: 200, body: {name: m[1], value}};
    }
    if ((m = path.match(new RegExp(`^${repo}/contents/(.+)$`)))) {
      if (call.query !== "?ref=main") return notFound();
      const file = decodeURIComponent(m[1]);
      const text = state.files[file];
      if (text === undefined) return notFound();
      return {
        status: 200,
        body: {path: file, encoding: "base64", content: Buffer.from(text).toString("base64")}
      };
    }
    if ((m = path.match(/^\/user\/(\d+)$/))) {
      const id = Number(m[1]);
      const login = Object.keys(state.users).find((l) => state.users[l].id === id);
      return login ? {status: 200, body: {login, id}} : notFound();
    }

    if ((m = path.match(new RegExp(`^/organizations/${org}/team/(\\d+)$`)))) {
      const team = teamById(Number(m[1]));
      return team
        ? {status: 200, body: {id: team.id, slug: team.slug, name: team.slug}}
        : notFound();
    }

    if ((m = path.match(new RegExp(`^/organizations/${org}/team/(\\d+)/members$`)))) {
      const team = teamById(Number(m[1]));
      if (!team) return notFound();
      if (pageOf(call) > 1) return {status: 200, body: []};
      const active = Object.entries(team.members).filter(([, st]) => st === "active");
      return {status: 200, body: active.map(([login]) => ({login, id: state.users[login].id}))};
    }

    if ((m = path.match(new RegExp(`^/organizations/${org}/team/(\\d+)/memberships/([^/]+)$`)))) {
      const team = teamById(Number(m[1]));
      const memberState = team?.members[decodeURIComponent(m[2])];
      return memberState ? {status: 200, body: {state: memberState, role: "member"}} : notFound();
    }

    if (
      (m = path.match(new RegExp(`^/repos/${state.repository}/collaborators/([^/]+)/permission$`)))
    ) {
      const login = decodeURIComponent(m[1]);
      const user = state.users[login];
      if (!user) return notFound();
      return {
        status: 200,
        body: {
          permission: user.permission,
          role_name: user.role_name,
          user: {login, id: user.id}
        }
      };
    }
    return undefined;
  }

  function actor(login) {
    const user = state.users[login];
    return {login, id: user.id, type: user.type ?? (login.endsWith("[bot]") ? "Bot" : "User")};
  }

  function review(r) {
    return {
      id: r.id,
      user: actor(r.user),
      state: r.state,
      commit_id: r.sha,
      body: r.body ?? "",
      submitted_at: r.at
    };
  }

  // GitHub's test merge of a PR into main. Its ID changes with either side.
  function testMerge(pr) {
    if (pr.merge === null) return null;
    const oid = createHash("sha1").update(`${state.main_sha} ${pr.head_sha}`).digest("hex");
    return {oid, at: "2026-01-01T00:00:00Z", parents: [state.main_sha, pr.head_sha], ...pr.merge};
  }

  // The test merge query from reconcile.mjs. w0 and w1 are the CI workflow files.
  function mergeQuery(pr) {
    const merge = testMerge(pr);
    const main = {w0: {oid: "links-on-main"}, w1: {oid: "duplicates-on-main"}};
    const pullRequest = {
      mergeable: merge ? (merge.mergeable ?? "MERGEABLE") : "UNKNOWN",
      baseRef: {target: {oid: state.main_sha}},
      potentialMergeCommit: merge && {
        oid: merge.oid,
        committedDate: merge.at,
        parents: {nodes: merge.parents.map((oid) => ({oid}))},
        ...main,
        ...merge.workflows
      }
    };
    return {status: 200, body: {data: {repository: {defaultBranchRef: {target: main}, pullRequest}}}};
  }

  // The runs of one CI workflow on a head, newest last, with their job's log.
  function ciRuns(file, head) {
    const [n, pr] = Object.entries(state.pulls).find(([, p]) => p.head_sha === head) ?? [];
    const set = state.runs?.[head]?.[file] ?? [];
    const name = Object.keys(CI_WORKFLOWS).find((job) => CI_WORKFLOWS[job] === file);
    return (Array.isArray(set) ? set : [{conclusion: set}]).map((r, i) => {
      const id = r.id ?? Object.keys(jobs).length + 1;
      const pending = r.conclusion === "pending";
      const tested = r.tested ?? (pr && testMerge(pr)?.oid);
      jobs[id] = {name, log: r.log === undefined ? checkoutLog(tested, r.pr ?? n) : r.log};
      return {
        id,
        path: `.github/workflows/${file}`,
        event: "pull_request",
        repository: {full_name: state.repository},
        head_sha: head,
        status: pending ? "in_progress" : "completed",
        conclusion: pending ? null : r.conclusion,
        created_at: r.at ?? new Date(now() + i).toISOString(),
        ...r.run
      };
    });
  }

  // The reviewThreads query from review.mjs and reconcile.mjs.
  function graphql(body) {
    const pr = state.pulls[body?.variables?.pr];
    if (pr && /potentialMergeCommit/.test(body.query)) return mergeQuery(pr);
    if (!pr || !/reviewThreads/.test(body.query)) return undefined;
    const nodes = Object.entries(pr.threads ?? {}).map(([id, resolved]) => ({id, isResolved: resolved}));
    return {
      status: 200,
      body: {data: {repository: {pullRequest: {reviewThreads: {pageInfo: {hasNextPage: false, endCursor: null}, nodes}}}}}
    };
  }

  function teamById(id) {
    return Object.values(state.teams).find((t) => t.id === id);
  }

  return {fetch, calls, state, dispatches, checkRuns, minted: () => minted};
}

/** A CI job's log up to its second step, in the shape GitHub serves. */
export function checkoutLog(merge, pr, action = "actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09") {
  const at = "2026-12-20T15:54:38.9977761Z";
  return [
    "Current runner version: '2.338.2'",
    `##[group]Run ${action}`,
    "##[endgroup]",
    `[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --depth=1 origin +${merge}:refs/remotes/pull/${pr}/merge`,
    `[command]/usr/bin/git checkout --progress --force refs/remotes/pull/${pr}/merge`,
    "##[group]Run npm install",
    ""
  ].map((line) => line && `${at} ${line}`).join("\n");
}

function pageOf(call) {
  return Number(new URLSearchParams(call.query).get("page") ?? "1");
}

function notFound() {
  return {status: 404, body: {message: "Not Found"}};
}

function unauthorised() {
  return {status: 401, body: {message: "Bad credentials"}};
}
