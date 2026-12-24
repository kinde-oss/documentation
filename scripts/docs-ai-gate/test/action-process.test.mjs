// Runs the action's CLI as real processes, as the composite action does: the
// reserve step starts the guard in the background, a request reaches it over
// local HTTP, and the settle step stops it and reads its journal. The ledger
// and OIDC endpoints are a local server; nothing leaves the machine, and the
// only request sent to the guard is one it must refuse without a call.

import {test} from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {loadPolicy} from "../policy.mjs";

const CLIENT = fileURLToPath(new URL("../client.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const policy = loadPolicy(readFileSync(join(ROOT, ".github/docs-ai-policy.yml"), "utf8"));
const RID = "rsv_00000000-0000-4000-8000-0000000000aa";

function localLedger() {
  const sent = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    sent.push({path: req.url, auth: req.headers.authorization, body});
    const reply = req.url.startsWith("/oidc")
      ? {value: "eyJlocal.oidc.token"}
      : req.url === "/v1/reserve"
        ? {
            state: "allowed",
            reservation_id: RID,
            max_usd_micros: policy.jobs["sdk-method-check"].max_usd_micros
          }
        : body;
    res.writeHead(200, {"content-type": "application/json"});
    res.end(JSON.stringify(reply));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({url: `http://127.0.0.1:${server.address().port}`, sent, close: () => server.close()})
    )
  );
}

function runCli(env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLIENT, "action"], {cwd: ROOT, env}, (err, stdout, stderr) =>
      resolve({code: err ? err.code : 0, stderr})
    );
  });
}

const readKv = (file) =>
  Object.fromEntries(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      })
  );

test("reserve starts the guard process; settle stops it and settles its journal", async () => {
  const ledger = await localLedger();
  const dir = mkdtempSync(join(tmpdir(), "docs-ai-gate-"));
  const files = (name) => {
    const f = join(dir, name);
    writeFileSync(f, "");
    return f;
  };
  const base = {
    PATH: process.env.PATH,
    RUNNER_TEMP: dir,
    GITHUB_REPOSITORY: "kinde-oss/documentation",
    ACTIONS_ID_TOKEN_REQUEST_URL: `${ledger.url}/oidc?api-version=2.0`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
    DOCS_AI_LEDGER_URL: ledger.url,
    GITHUB_STEP_SUMMARY: files("summary.md")
  };
  try {
    const reserve = {
      ...base,
      GITHUB_OUTPUT: files("out1"),
      GITHUB_ENV: files("env1"),
      INPUT_OPERATION: "reserve",
      INPUT_KIND: "sdk-method-check",
      INPUT_PR: "12",
      INPUT_SHA: "b".repeat(40),
      INPUT_REQUEST: "auto",
      INPUT_UNIT: "pr",
      INPUT_PROMPT_FILES: ".github/docs-ai-policy.yml"
    };
    assert.equal((await runCli(reserve)).code, 0);
    const out = readKv(reserve.GITHUB_OUTPUT);
    const env = readKv(reserve.GITHUB_ENV);
    assert.equal(out.state, "allowed");
    assert.equal(out.model, "claude-opus-5-5");
    assert.equal(env.ANTHROPIC_BASE_URL, out["base-url"]);
    assert.equal(
      ledger.sent.find((s) => s.path === "/v1/reserve").auth,
      "Bearer eyJlocal.oidc.token"
    );

    // A helper asking for another model is refused by the running guard.
    const res = await fetch(`${out["base-url"]}/v1/messages`, {
      method: "POST",
      headers: {"content-type": "application/json", "x-api-key": "k"},
      body: JSON.stringify({model: "claude-haiku-5", max_tokens: 10, messages: []})
    });
    assert.equal(res.status, 403);

    const settle = {
      ...base,
      GITHUB_OUTPUT: files("out2"),
      GITHUB_ENV: files("env2"),
      INPUT_OPERATION: "settle",
      INPUT_RESERVATION_ID: RID,
      INPUT_ATTEMPT_FILE: join(dir, "attempt.json")
    };
    assert.equal((await runCli(settle)).code, 0);
    const attempt = JSON.parse(readFileSync(settle.INPUT_ATTEMPT_FILE, "utf8"));
    // No call was made, and with no execution file the job did not succeed.
    assert.deepEqual(attempt.settlement, {
      reservation_id: RID,
      used_usd_micros: 0,
      calls: [],
      outcome: "failed"
    });
    assert.equal(attempt.prompt_revision, out["prompt-revision"]);
    // The guard is gone.
    await assert.rejects(fetch(`${out["base-url"]}/v1/messages`, {method: "POST", body: "{}"}));
  } finally {
    ledger.close();
  }
});
