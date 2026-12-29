// Walkthrough recordings (planning/docs-pr-automation/specs/14-walkthrough-agent.md,
// row D4). A recording shows a signed-in test business, so it goes to one place
// only: a private Cloudflare R2 bucket. Never a workflow artifact, a log or a
// PR comment: on a public repo anyone signed in to GitHub can read those.
//
// Page job (docs-walkthrough.yml runs these on main's code):
//   preflight  Before any credit is reserved: the store is configured, debug
//              logging is off, and the recordings site refuses an anonymous
//              request. A site that answers one is public, so nothing runs.
//   browser    The Playwright MCP configuration: headless Chromium, one video
//              per tab, and the test credentials by name. The driver types a
//              name and the server types the value, so Claude never sees one.
//   upload     After Claude ended: checks every video is whole, puts them under
//              the attempt's own prefix, then a manifest last, and checks the
//              links are refused without a sign-in.
//
// Ledger (worker/results.mjs):
//   confirmRecording  Reads the manifest and every video's metadata through the
//              Worker's own bucket binding, from a key it derives itself. A page
//              passes or fails only when they are all there. The page job's word
//              is not enough, and an unreachable store confirms nothing.
//
// Links are plain URLs on a domain behind Cloudflare Access. Never a presigned
// URL: whoever holds one can watch without signing in.

import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { RESERVATION_ID } from "../docs-ai-gate/worker/settle.mjs";
import { isObject, isPositive, readJson, readText, setOutput, SHA, write } from "./review.mjs";
import { PLAYWRIGHT, transcriptFrom } from "./walkthrough.mjs";

const MANIFEST = "manifest.json";
const VERSION = 1;
const VIDEO_NAME = /^[1-9]\d?\.webm$/;
// One video per tab the driver opened.
export const MAX_VIDEOS = 20;
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const R2_ENDPOINT = /^https:\/\/[0-9a-f]{32}(\.(eu|us|fedramp))?\.r2\.cloudflarestorage\.com$/;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const PUT_ATTEMPTS = 3;
const SIZE = { width: 1280, height: 720 };
const SECRET_PREFIX = "DOCS_WALKTHROUGH_";
const STORE_PREFIX = `${SECRET_PREFIX}R2_`;

/**
 * Where one page attempt's recording lives. The page job and the ledger both
 * derive it, so evidence can never point at another attempt's recording.
 * @param {{ pr: number, sha: string, reservation_id: string }} attempt
 */
export function recordingPrefix({ pr, sha, reservation_id }) {
  if (!isPositive(pr) || !SHA.test(sha ?? "") || !RESERVATION_ID.test(reservation_id ?? "")) {
    throw new Error("a recording needs a PR, a full commit SHA and a reservation");
  }
  return `walkthroughs/pr-${pr}/${sha}/${reservation_id}/`;
}

// --- The ledger's check

/**
 * Is this attempt's whole recording in the private store?
 * @param {{ get: Function, head: Function } | undefined} bucket the Worker's R2 binding
 * @param {{ pr: number, sha: string, reservation_id: string, started_at: string }} run
 * @returns {Promise<{ uploaded_at: string | null, reason: string }>} `uploaded_at`
 *   is the store's own time of the last upload, null when the recording is not
 *   all there. Throws when the store cannot answer: that is not a "no" either.
 */
export async function confirmRecording(bucket, run) {
  if (!bucket) throw new Error("no recording store is bound");
  const no = (reason) => ({ uploaded_at: null, reason });
  const prefix = recordingPrefix(run);
  const stored = await bucket.get(`${prefix}${MANIFEST}`);
  if (!stored) return no("the recording is not in the private store");
  const videos = parseManifest(await stored.text(), run.reservation_id);
  if (!videos) return no("the stored recording's manifest is unreadable");
  const objects = await Promise.all(videos.map(({ name }) => bucket.head(`${prefix}${name}`)));
  const lost = videos.find(({ bytes }, i) => objects[i]?.size !== bytes);
  if (lost) return no(`the stored recording is incomplete (${lost.name})`);
  const times = [stored, ...objects].map((o) => o.uploaded.getTime());
  if (!times.every((t) => t >= Date.parse(run.started_at))) return no("the stored recording is older than the attempt");
  return { uploaded_at: new Date(Math.max(...times)).toISOString(), reason: "" };
}

function parseManifest(text, reservationId) {
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  const ok =
    isObject(m) &&
    m.v === VERSION &&
    m.reservation_id === reservationId &&
    Array.isArray(m.videos) &&
    m.videos.length > 0 &&
    m.videos.length <= MAX_VIDEOS &&
    m.videos.every((v) => isObject(v) && VIDEO_NAME.test(v.name ?? "") && isPositive(v.bytes)) &&
    new Set(m.videos.map((v) => v.name)).size === m.videos.length;
  return ok ? m.videos : null;
}

// --- The page job

/**
 * Why the job must not start, or null.
 * @param {{ endpoint: string, bucket: string, url: string, start: string, hosts: string[], keys: boolean, debug: boolean }} config
 */
export function configProblem({ endpoint, bucket, url, start, hosts, keys, debug }) {
  // Debug logging makes the Claude action print every message, screenshots included, to the public log.
  if (debug) return "debug logging is on, and it would print the run to the public log";
  if (!R2_ENDPOINT.test(endpoint ?? "")) return "DOCS_RECORDINGS_ENDPOINT is not an R2 S3 endpoint";
  if (!BUCKET.test(bucket ?? "")) return "DOCS_RECORDINGS_BUCKET is not a bucket name";
  if (!siteBase(url)) return "DOCS_RECORDINGS_URL is not a plain https URL on the bucket's own domain";
  if (!siteBase(start)) return "DOCS_WALKTHROUGH_START_URL is not a plain https URL";
  const { hostname } = new URL(start);
  if (!hosts?.some((h) => hostname === h || hostname.endsWith(`.${h}`))) return "DOCS_WALKTHROUGH_HOSTS does not cover the start URL";
  if (!keys) return "a credential is missing from the docs-walkthrough environment";
  return null;
}

// An https URL with no credentials or query. r2.dev and the S3 endpoint cannot sit behind Access.
function siteBase(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  if (!plain || /(^|\.)(r2\.dev|r2\.cloudflarestorage\.com)$/.test(url.hostname)) return null;
  return url.href.replace(/\/*$/, "/");
}

/**
 * Check a URL on the recordings site sends a request with no sign-in to
 * Cloudflare Access. Any other answer means no sign-in is proven: a 404 came
 * from the bucket itself, and a 403 can be a bot challenge on a public site.
 * @returns {Promise<string | null>} the problem, or null when sent to sign in
 */
export async function publicProblem(url, fetch) {
  let res;
  try {
    res = await fetch(url, { method: "GET", redirect: "manual", credentials: "omit" });
  } catch {
    return "the recordings site did not answer";
  }
  await res.body?.cancel();
  if (res.status === 302) {
    try {
      const to = new URL(res.headers.get("location"));
      if (to.protocol === "https:" && to.hostname.endsWith(".cloudflareaccess.com")) return null;
    } catch {
      // No usable location: not the sign-in.
    }
  }
  return `the recordings site answered an anonymous request with ${res.status}`;
}

/**
 * The Playwright MCP server's configuration. The file holds the test
 * credentials, so it goes outside the workspace, readable by this user only.
 * Chromium resolves the allowed hosts and nothing else, so a link or a
 * redirect cannot take the driver, or a credential it types, to another site.
 * The checker still reads where it went.
 * @param {{ dir: string, hosts: string[], env: Record<string, string | undefined> }} o
 */
export function browserConfig({ dir, hosts, env }) {
  const secrets = Object.fromEntries(
    Object.entries(env).filter(([k, v]) => k.startsWith(SECRET_PREFIX) && !k.startsWith(STORE_PREFIX) && v)
  );
  const resolve = ["MAP * ~NOTFOUND", ...hosts.flatMap((h) => [`EXCLUDE ${h}`, `EXCLUDE *.${h}`])].join(", ");
  return {
    browser: {
      browserName: "chromium",
      isolated: true,
      launchOptions: { headless: true, channel: "chromium", args: [`--host-resolver-rules=${resolve}`] },
      contextOptions: { viewport: SIZE, recordVideo: { dir: join(dir, "video"), size: SIZE } }
    },
    // Snapshots and screenshots, never uploaded anywhere.
    outputDir: join(dir, "files"),
    // A file the driver names goes in the server's own folder, never over main's scripts.
    ignoreRoots: true,
    secrets
  };
}

/**
 * Read the finished videos. Playwright writes a video only when its tab
 * closes, so a driver that never closed the browser left a cut-short one.
 * @param {string} dir the video directory
 * @param {{ tool: string }[]} transcript
 * @returns {{ videos: Buffer[], problem: string | null }}
 */
export function readVideos(dir, transcript) {
  const no = (problem) => ({ videos: [], problem });
  const last = transcript.filter((c) => c.tool?.startsWith(PLAYWRIGHT)).at(-1);
  if (last?.tool !== `${PLAYWRIGHT}browser_close`) return no("the driver did not close the browser, so the recording was cut short");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".webm")) : [];
  if (!files.length) return no("the browser recorded nothing");
  if (files.length > MAX_VIDEOS) return no(`more than ${MAX_VIDEOS} tabs were recorded`);
  const opened = (f) => statSync(join(dir, f)).birthtimeMs;
  const videos = files.sort((a, b) => opened(a) - opened(b)).map((f) => readFileSync(join(dir, f)));
  if (!videos.every((v) => v.length > WEBM.length && v.subarray(0, WEBM.length).equals(WEBM))) return no("a video is empty or not WebM");
  return { videos, problem: null };
}

/**
 * Put one attempt's videos in the private bucket, the manifest last, and check
 * each link is refused without a sign-in.
 * @param {{
 *   videos: Buffer[], attempt: { pr: number, sha: string, reservation_id: string },
 *   store: { endpoint: string, bucket: string, url: string, accessKeyId: string, secretAccessKey: string }
 * }} input
 * @returns {Promise<{ uploaded: true, uploaded_at: string, links: string[] }>} throws when anything is not stored or not private
 */
export async function uploadRecording({ videos, attempt, store }, { fetch = globalThis.fetch, now = Date.now } = {}) {
  const prefix = recordingPrefix(attempt);
  const site = siteBase(store.url);
  if (!videos.length || !site) throw new Error("nothing to upload, or nowhere private to link to");
  const named = videos.map((body, i) => ({ name: `${i + 1}.webm`, body }));
  const manifest = { v: VERSION, reservation_id: attempt.reservation_id, videos: named.map((v) => ({ name: v.name, bytes: v.body.length })) };
  // Checked again here, not only in preflight: never upload to a site that is public now.
  const open = await publicProblem(`${site}${prefix}${MANIFEST}`, fetch);
  if (open) throw new Error(open);
  for (const { name, body } of named) await put(store, `${prefix}${name}`, body, "video/webm", { fetch, now });
  await put(store, `${prefix}${MANIFEST}`, Buffer.from(JSON.stringify(manifest)), "application/json", { fetch, now });
  const uploaded_at = new Date(now()).toISOString();
  const links = named.map(({ name }) => `${site}${prefix}${name}`);
  const problem = (await Promise.all(links.map((link) => publicProblem(link, fetch)))).find(Boolean);
  if (problem) throw new Error(problem);
  return { uploaded: true, uploaded_at, links };
}

async function put(store, key, body, type, { fetch, now }) {
  const url = `${store.endpoint}/${store.bucket}/${key}`;
  let why = "";
  for (let i = 0; i < PUT_ATTEMPTS; i++) {
    // Never overwrite: the recording a giant approved stays the one stored.
    const { accessKeyId, secretAccessKey } = store;
    const headers = signedHeaders({
      method: "PUT", url, body, headers: { "content-type": type, "if-none-match": "*" }, accessKeyId, secretAccessKey, now: now()
    });
    let res;
    try {
      res = await fetch(url, { method: "PUT", headers, body });
    } catch {
      why = "no answer";
      continue;
    }
    await res.body?.cancel();
    if (res.ok) return;
    // An earlier try without an answer may have stored it. The ledger checks the object either way.
    if (res.status === 412 && i > 0) return;
    why = String(res.status);
    if (res.status < 500) break;
  }
  throw new Error(`the private store did not accept ${key.split("/").at(-1)} (${why})`);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/**
 * AWS Signature Version 4 for one S3 request with no query, as R2 accepts it.
 * The body's hash is signed, so the store refuses altered bytes.
 */
export function signedHeaders({ method, url, headers = {}, body, accessKeyId, secretAccessKey, region = "auto", now }) {
  const { host, pathname } = new URL(url);
  const time = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const signed = { ...headers, host, "x-amz-content-sha256": sha256(body), "x-amz-date": time };
  const names = Object.keys(signed).sort();
  const canonical = [method, pathname, "", ...names.map((n) => `${n}:${signed[n].trim()}`), "", names.join(";"), signed["x-amz-content-sha256"]].join("\n");
  const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`;
  const key = [time.slice(0, 8), region, "s3", "aws4_request"].reduce(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n")).toString("hex");
  const { host: _, ...sent } = signed;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

// --- CLI, for docs-walkthrough.yml

const FLAGS = ["endpoint", "bucket", "url", "start", "keys", "dir", "server", "transcript", "trusted", "reservation", "out"];

export async function main(argv, env, { fetch = globalThis.fetch, now = Date.now } = {}) {
  const [command, ...rest] = argv;
  const a = parseArgs({ args: rest, options: Object.fromEntries(FLAGS.map((f) => [f, { type: "string" }])), strict: true }).values;
  const say = (text) => process.stdout.write(`docs-walkthrough ${command}: ${text}\n`);
  if (command === "preflight") {
    const debug = env.RUNNER_DEBUG === "1" || env.ACTIONS_STEP_DEBUG === "true";
    const problem = configProblem({ ...a, hosts: readJson(a.trusted)?.hosts, keys: a.keys === "true", debug }) ?? (await publicProblem(`${siteBase(a.url)}walkthroughs/`, fetch));
    say(problem ?? "ready");
    return problem ? 1 : 0;
  }
  if (command === "browser") {
    const config = join(a.dir, "config.json");
    const work = join(a.dir, "work");
    mkdirSync(work, { recursive: true });
    write(config, "");
    chmodSync(config, 0o600);
    const settings = browserConfig({ dir: a.dir, hosts: readJson(a.trusted).hosts, env });
    write(config, JSON.stringify(settings));
    const args = ["-c", 'cd "$0" && exec node "$@"', work, a.server, "--config", config];
    write(join(a.dir, "mcp.json"), JSON.stringify({ mcpServers: { playwright: { command: "sh", args } } }));
    // Only the ones that exist: the server would type the name of any other as text.
    setOutput(env, { credentials: Object.keys(settings.secrets).join(", ") });
    return 0;
  }
  if (command === "upload") {
    let recording;
    try {
      const { pr, sha } = readJson(a.trusted) ?? {};
      const { videos, problem } = readVideos(a.dir, transcriptFrom(readText(a.transcript)));
      if (problem) throw new Error(problem);
      const store = {
        endpoint: a.endpoint,
        bucket: a.bucket,
        url: a.url,
        accessKeyId: env[`${STORE_PREFIX}ACCESS_KEY_ID`],
        secretAccessKey: env[`${STORE_PREFIX}SECRET_ACCESS_KEY`]
      };
      recording = await uploadRecording({ videos, attempt: { pr, sha, reservation_id: a.reservation }, store }, { fetch, now });
    } catch (err) {
      // Not a failed step: the page is then built as not finished, with this reason.
      recording = { uploaded: false, reason: err.message };
    }
    write(a.out, JSON.stringify(recording));
    say(recording.uploaded ? `${recording.links.length} in the private store` : recording.reason);
    return 0;
  }
  process.stderr.write("usage: recordings.mjs preflight|browser|upload --option value ...\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => (process.exitCode = code),
    (err) => {
      process.stderr.write(`docs-walkthrough recordings: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
