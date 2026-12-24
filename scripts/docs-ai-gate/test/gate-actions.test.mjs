// The docs-ai-gate action's gate operations (row C7): label-heads for the
// code-checked refresh, and reconcile after a workflow's own write.
import {test} from "node:test";
import assert from "node:assert/strict";
import {runAction} from "../client.mjs";

function setup(inputs, answer) {
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://oidc.test/")) return Response.json({value: "eyJoidc.token.sig"});
    const u = new URL(url);
    sent.push({method: init.method, path: u.pathname, query: u.search, body: init.body ? JSON.parse(init.body) : undefined});
    if (!answer) throw new Error("unreachable");
    return Response.json(answer.body, {status: answer.status ?? 200});
  };
  const out = {output: {}, summary: "", written: {}};
  const env = {
    GITHUB_REPOSITORY: "kinde-oss/documentation",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
    DOCS_AI_LEDGER_URL: "https://ledger.test"
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase().replace(/-/g, "_")}`] = v;
  const io = {
    env,
    fetch,
    writeFile: (path, text) => (out.written[path] = text),
    write: {output: (k, v) => (out.output[k] = v), env: () => {}, summary: (t) => (out.summary += t)}
  };
  return {io, out, sent};
}

const SHA = "a".repeat(40);

test("label-heads writes the recorded heads, and fails rather than guess", async () => {
  const inputs = {operation: "label-heads", pr: "12", "result-file": "heads.json"};
  const ok = setup(inputs, {body: {v: 1, repo: "kinde-oss/documentation", pr: 12, heads: {501: SHA}}});
  assert.equal(await runAction("label-heads", ok.io), 0);
  assert.deepEqual(JSON.parse(ok.out.written["heads.json"]), {501: SHA});
  assert.deepEqual(ok.sent[0], {method: "GET", path: "/v1/label-heads", query: "?repo=kinde-oss%2Fdocumentation&pr=12", body: undefined});

  for (const answer of [null, {status: 503, body: {state: "refused"}}, {body: {pr: 13, heads: {}}}, {body: {pr: 12, heads: {x: "y"}}}]) {
    const bad = setup(inputs, answer);
    assert.equal(await runAction("label-heads", bad.io), 1, JSON.stringify(answer));
    assert.deepEqual(bad.out.written, {});
  }
});

test("reconcile asks the ledger to dispatch the gate for the PR", async () => {
  const ok = setup({operation: "reconcile", pr: "12"}, {body: {v: 1, repo: "kinde-oss/documentation", pr: 12, state: "requested", reconcile: [12]}});
  assert.equal(await runAction("reconcile", ok.io), 0);
  assert.deepEqual(ok.sent[0].body, {v: 1, repo: "kinde-oss/documentation", pr: 12});
  assert.equal(ok.out.output.state, "requested");
  const down = setup({operation: "reconcile", pr: "12"}, null);
  assert.equal(await runAction("reconcile", down.io), 1);
});
