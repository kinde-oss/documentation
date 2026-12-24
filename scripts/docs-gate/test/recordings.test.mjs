// Row D4: recordings go to the private store only, and evidence needs the
// stored object. A fake store with signed uploads, an Access sign-in and the
// Worker's binding. No network, no bucket, no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browserConfig, configProblem, confirmRecording, main, publicProblem, readVideos, recordingPrefix, signedHeaders, uploadRecording
} from "../recordings.mjs";
import { fakeStore, STORE, WEBM } from "./fixtures/walkthrough/fake-store.mjs";

const SHA = "a".repeat(40);
const RID = "rsv_00000000-0000-4000-8000-000000000001";
const attempt = { pr: 860, sha: SHA, reservation_id: RID };
const T = Date.parse("2026-12-18T12:00:00.000Z");
const run = { ...attempt, started_at: "2026-12-18T11:50:00.000Z" };
const PREFIX = `walkthroughs/pr-860/${SHA}/${RID}/`;
const now = () => T;
const setup = (o) => fakeStore({ now, ...o });
const upload = (s, o = {}) => uploadRecording({ videos: [WEBM, WEBM], attempt, store: STORE, ...o }, { fetch: s.fetch, now });
const CLOSE = [{ tool: "mcp__playwright__browser_navigate" }, { tool: "mcp__playwright__browser_close" }, { tool: "Write" }];
const temp = () => mkdtempSync(join(tmpdir(), "recordings-"));

// --- Upload

test("the signature matches AWS's published PutObject example", () => {
  // docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  const headers = signedHeaders({
    method: "PUT",
    url: "https://examplebucket.s3.amazonaws.com/test%24file.text",
    headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
    body: "Welcome to Amazon S3.",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    now: Date.parse("2013-05-24T00:00:00Z")
  });
  assert.match(headers.authorization, /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
});

test("every video goes to the attempt's own prefix, the manifest last, and the ledger then finds it", async () => {
  const s = setup();
  const recording = await upload(s);
  assert.deepEqual([...s.objects.keys()], [`${PREFIX}1.webm`, `${PREFIX}2.webm`, `${PREFIX}manifest.json`]);
  assert.deepEqual(recording, {
    uploaded: true, uploaded_at: "2026-12-18T12:00:00.000Z", links: [`${STORE.url}${PREFIX}1.webm`, `${STORE.url}${PREFIX}2.webm`]
  });
  assert.deepEqual(await confirmRecording(s.bucket, run), { uploaded_at: "2026-12-18T12:00:00.000Z", reason: "" });
});

test("a stored recording is never overwritten, and a refused or failing store is not an upload", async () => {
  const s = setup();
  await upload(s);
  await assert.rejects(upload(s), /did not accept 1\.webm \(412\)/);
  for (const [accessKeyId, secretAccessKey] of [["read-only-key", "read-only-secret"], ["other-bucket-key", "other-bucket-secret"], [STORE.accessKeyId, "wrong"], ["nobody", "x"]]) {
    const denied = setup();
    await assert.rejects(upload(denied, { store: { ...STORE, accessKeyId, secretAccessKey } }), /\(403\)/, accessKeyId);
    assert.equal(denied.objects.size, 0);
    assert.equal(denied.puts().length, 1, "a refusal is not retried");
  }
  const down = setup();
  down.state.putStatus = 503;
  await assert.rejects(upload(down), /\(503\)/);
  assert.equal(down.puts().length, 3, "a store error is retried");
});

// --- Access

test("access: no sign-in reaches a sign-in page, a writer is refused, only a giant watches", async () => {
  const s = setup();
  const { links } = await upload(s);
  const status = async (visitor) => (await s.fetch(links[0], { visitor })).status;
  assert.deepEqual([await status(null), await status("writer"), await status("giant")], [302, 403, 200]);
  assert.equal((await s.fetch(`${STORE.endpoint}/${STORE.bucket}/${PREFIX}1.webm`)).status, 403, "the S3 endpoint refuses an unsigned read");
  for (const link of links) {
    const { search, username, password } = new URL(link);
    assert.deepEqual([search, username, password], ["", "", ""], "a presigned link would skip the sign-in");
  }
});

test("a public recordings site is caught before anything is uploaded", async () => {
  const s = setup({ site: "public" });
  await assert.rejects(upload(s), /answered an anonymous request with 404/);
  assert.equal(s.puts().length, 0);
});

test("only the Access sign-in proves the site is private", async () => {
  const answer = (status, location) => async () => new Response(null, { status, headers: location ? { location } : {} });
  assert.equal(await publicProblem(STORE.url, answer(302, "https://kinde.cloudflareaccess.com/cdn-cgi/access/login/x")), null);
  // A 403 can be a bot challenge in front of a public bucket.
  for (const bad of [answer(200), answer(401), answer(403), answer(404), answer(500), answer(302), answer(302, "https://recordings.kinde-docs.example/1.webm"),
    answer(302, "https://cloudflareaccess.com.evil.example/"), async () => { throw new Error("down"); }]) {
    assert.notEqual(await publicProblem(STORE.url, bad), null);
  }
});

// --- The ledger's check

test("the ledger confirms nothing it cannot see: missing, partial, foreign, stale or altered recordings", async () => {
  const reasonAfter = async (change) => {
    const s = setup();
    await upload(s);
    change(s.objects);
    const { uploaded_at, reason } = await confirmRecording(s.bucket, run);
    assert.equal(uploaded_at, null);
    return reason;
  };
  const manifest = (m) => (o) => o.set(`${PREFIX}manifest.json`, { body: Buffer.from(JSON.stringify(m)), uploaded: new Date(T) });
  const videos = [{ name: "1.webm", bytes: WEBM.length }];
  assert.match(await reasonAfter((o) => o.clear()), /not in the private store/);
  assert.match(await reasonAfter((o) => o.delete(`${PREFIX}manifest.json`)), /not in the private store/);
  assert.match(await reasonAfter((o) => o.delete(`${PREFIX}2.webm`)), /incomplete \(2\.webm\)/);
  assert.match(await reasonAfter((o) => { o.get(`${PREFIX}1.webm`).body = Buffer.alloc(0); }), /incomplete \(1\.webm\)/);
  assert.match(await reasonAfter((o) => { o.get(`${PREFIX}1.webm`).uploaded = new Date(T - 3_600_000); }), /older than the attempt/);
  for (const bad of [null, {}, { v: 1, reservation_id: RID, videos: [] }, { v: 1, reservation_id: "rsv_other", videos }, { v: 2, reservation_id: RID, videos },
    { v: 1, reservation_id: RID, videos: [{ name: "../1.webm", bytes: 3 }] }, { v: 1, reservation_id: RID, videos: [...videos, ...videos] }]) {
    assert.match(await reasonAfter(manifest(bad)), /manifest is unreadable/, JSON.stringify(bad));
  }
  const s = setup();
  await upload(s);
  const other = { ...run, reservation_id: RID.replace(/1$/, "2") };
  assert.match((await confirmRecording(s.bucket, other)).reason, /not in the private store/, "another attempt's recording does not count");
});

test("a store that is not bound or does not answer throws: it is neither a yes nor a no", async () => {
  await assert.rejects(confirmRecording(undefined, run), /no recording store/);
  await assert.rejects(confirmRecording({ get: async () => { throw new Error("R2 down"); } }, run), /R2 down/);
  assert.throws(() => recordingPrefix({ ...attempt, reservation_id: "../../x" }), /reservation/);
});

// --- The runner

test("only whole videos count: the driver must close the browser last", () => {
  const dir = temp();
  assert.match(readVideos(join(dir, "none"), CLOSE).problem, /recorded nothing/);
  writeFileSync(join(dir, "page@b.webm"), WEBM);
  assert.deepEqual(readVideos(dir, CLOSE), { videos: [WEBM], problem: null });
  assert.match(readVideos(dir, CLOSE.slice(0, 1)).problem, /did not close the browser/);
  assert.match(readVideos(dir, [...CLOSE, { tool: "mcp__playwright__browser_navigate" }]).problem, /did not close the browser/);
  assert.match(readVideos(dir, []).problem, /did not close the browser/);
  // What Playwright MCP leaves for a tab that was still open when it stopped.
  writeFileSync(join(dir, "page@a.webm"), "");
  assert.match(readVideos(dir, CLOSE).problem, /empty or not WebM/);
});

test("the browser gets the test credentials by name, never the store's keys, in a file only the runner can read", async () => {
  const env = {
    DOCS_WALKTHROUGH_USER_EMAIL: "tester@example.com", DOCS_WALKTHROUGH_GOOGLE_EMAIL: "", DOCS_WALKTHROUGH_R2_SECRET_ACCESS_KEY: "store-secret", PATH: "/bin"
  };
  const config = browserConfig({ dir: "/tmp/w", hosts: ["kinde.com", "accounts.google.com"], env });
  assert.deepEqual(config.secrets, { DOCS_WALKTHROUGH_USER_EMAIL: "tester@example.com" });
  assert.equal(config.browser.launchOptions.headless, true);
  assert.equal(config.browser.contextOptions.recordVideo.dir, "/tmp/w/video");
  assert.deepEqual(config.browser.launchOptions.args, [
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE kinde.com, EXCLUDE *.kinde.com, EXCLUDE accounts.google.com, EXCLUDE *.accounts.google.com"
  ]);
  const dir = temp();
  const [trusted, output] = [join(dir, "trusted.json"), join(dir, "output")];
  writeFileSync(trusted, JSON.stringify({ ...attempt, hosts: ["kinde.com"] }));
  assert.equal(await main(["browser", "--dir", dir, "--server", "/mcp/cli.js", "--trusted", trusted], { ...env, GITHUB_OUTPUT: output }), 0);
  assert.equal(readFileSync(output, "utf8"), "credentials=DOCS_WALKTHROUGH_USER_EMAIL\n", "only the names that exist");
  assert.equal(statSync(join(dir, "config.json")).mode & 0o777, 0o600);
  const mcp = readFileSync(join(dir, "mcp.json"), "utf8");
  // It runs in a folder of its own, so a file the driver names cannot replace main's scripts or the credentials.
  assert.deepEqual(JSON.parse(mcp).mcpServers.playwright.args.slice(2), [join(dir, "work"), "/mcp/cli.js", "--config", join(dir, "config.json")]);
  assert.equal(config.ignoreRoots, true);
  assert.doesNotMatch(mcp, /tester@example/, "Claude Code reads this file");
});

test("preflight stops the job before any credit is reserved", async () => {
  const good = { ...STORE, start: "https://docs-test.kinde.com/admin", hosts: ["kinde.com"], keys: true, debug: false };
  assert.equal(configProblem(good), null);
  for (const [bad, why] of [
    [{ debug: true }, /debug logging/], [{ endpoint: "https://s3.example.com" }, /ENDPOINT/], [{ bucket: "" }, /BUCKET/], [{ url: "" }, /RECORDINGS_URL/],
    [{ url: "http://recordings.example/" }, /RECORDINGS_URL/], [{ url: "https://pub-1.r2.dev/" }, /RECORDINGS_URL/], [{ url: `${STORE.url}?sig=1` }, /RECORDINGS_URL/],
    [{ start: undefined }, /START_URL/], [{ hosts: [] }, /HOSTS/], [{ hosts: ["notkinde.com", "e.com"] }, /HOSTS/], [{ keys: false }, /credential/]
  ]) assert.match(configProblem({ ...good, ...bad }), why);

  const trusted = join(temp(), "trusted.json");
  writeFileSync(trusted, JSON.stringify({ hosts: good.hosts }));
  const args = ["preflight", "--trusted", trusted, "--endpoint", STORE.endpoint, "--bucket", STORE.bucket, "--url", STORE.url, "--start", good.start, "--keys", "true"];
  assert.equal(await main(args, {}, { fetch: setup().fetch }), 0);
  assert.equal(await main(args, {}, { fetch: setup({ site: "public" }).fetch }), 1);
  assert.equal(await main(args, { RUNNER_DEBUG: "1" }, { fetch: setup().fetch }), 1);
});

test("the upload step always leaves a result, with no credential in it", async () => {
  const dir = temp();
  mkdirSync(join(dir, "video"));
  writeFileSync(join(dir, "video", "page@a.webm"), WEBM);
  writeFileSync(join(dir, "trusted.json"), JSON.stringify(attempt));
  const message = { type: "assistant", message: { content: CLOSE.map((c) => ({ type: "tool_use", name: c.tool, input: {} })) } };
  writeFileSync(join(dir, "execution.json"), JSON.stringify([message], null, 2));
  const go = async (s, env) => {
    const out = join(dir, "recording.json");
    const code = await main(
      ["upload", "--dir", join(dir, "video"), "--transcript", join(dir, "execution.json"), "--trusted", join(dir, "trusted.json"), "--reservation", RID,
        "--endpoint", STORE.endpoint, "--bucket", STORE.bucket, "--url", STORE.url, "--out", out],
      env, { fetch: s.fetch, now }
    );
    assert.equal(code, 0);
    return readFileSync(out, "utf8");
  };
  const keys = { DOCS_WALKTHROUGH_R2_ACCESS_KEY_ID: STORE.accessKeyId, DOCS_WALKTHROUGH_R2_SECRET_ACCESS_KEY: STORE.secretAccessKey };
  const stored = await go(setup(), keys);
  assert.equal(JSON.parse(stored).links.length, 1);
  const refused = await go(setup(), { ...keys, DOCS_WALKTHROUGH_R2_SECRET_ACCESS_KEY: "wrong-secret" });
  assert.deepEqual(JSON.parse(refused), { uploaded: false, reason: "the private store did not accept 1.webm (403)" });
  assert.doesNotMatch(stored + refused, /fake-upload|wrong-secret|Signature/);
});
