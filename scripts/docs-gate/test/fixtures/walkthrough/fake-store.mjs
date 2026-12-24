// A fake private R2 bucket for tests: no network, no Cloudflare. It has the
// three doors the real one has.
//   fetch   The S3 endpoint (signed requests only, per token) and the custom
//           domain behind Cloudflare Access (a sign-in, then the giants policy).
//   bucket  The Worker's binding, as confirmRecording reads it.
// `site: "public"` is the misconfiguration the job must catch: a custom domain
// connected with no Access application in front of it.

import { signedHeaders } from "../../../recordings.mjs";

export const STORE = {
  endpoint: `https://${"0a".repeat(16)}.r2.cloudflarestorage.com`,
  bucket: "docs-walkthroughs",
  url: "https://recordings.kinde-docs.example/",
  accessKeyId: "fake-upload-key",
  secretAccessKey: "fake-upload-secret"
};
const LOGIN = "https://kinde-docs.cloudflareaccess.com/cdn-cgi/access/login";
export const WEBM = Buffer.from("1a45dfa3fakevideo", "latin1").fill(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), 0, 4);

export function fakeStore({ now = Date.now, site = "access" } = {}) {
  const objects = new Map();
  const requests = [];
  // R2 has no write-only token: read-write or read-only, per bucket.
  const tokens = {
    [STORE.accessKeyId]: { secret: STORE.secretAccessKey, write: true, bucket: STORE.bucket },
    "read-only-key": { secret: "read-only-secret", write: false, bucket: STORE.bucket },
    "other-bucket-key": { secret: "other-bucket-secret", write: true, bucket: "another-bucket" }
  };
  const state = { site, putStatus: null };

  function s3(method, url, headers, body) {
    const id = /Credential=([^/]+)\//.exec(headers.authorization ?? "")?.[1];
    const token = tokens[id];
    if (!token) return 403;
    const names = /SignedHeaders=([^,]+)/.exec(headers.authorization)[1].split(";").filter((n) => n !== "host" && !n.startsWith("x-amz-"));
    const time = headers["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
    const expected = signedHeaders({
      method, url, body, headers: Object.fromEntries(names.map((n) => [n, headers[n]])), accessKeyId: id, secretAccessKey: token.secret, now: Date.parse(time)
    });
    if (expected.authorization !== headers.authorization) return 403;
    const [bucket, ...rest] = new URL(url).pathname.slice(1).split("/");
    if (bucket !== token.bucket || method !== "PUT" || !token.write) return 403;
    if (state.putStatus) return state.putStatus;
    const key = rest.join("/");
    if (headers["if-none-match"] === "*" && objects.has(key)) return 412;
    objects.set(key, { body: Buffer.from(body), type: headers["content-type"], uploaded: new Date(now()) });
    return 200;
  }

  // Who the Access sign-in says the visitor is: null, "writer" or "giant".
  function domain(url, visitor) {
    const found = objects.get(new URL(url).pathname.slice(1));
    const answer = found ? new Response(found.body, { status: 200 }) : new Response(null, { status: 404 });
    if (state.site === "public") return answer;
    if (!visitor) return new Response(null, { status: 302, headers: { location: `${LOGIN}/recordings` } });
    return visitor === "giant" ? answer : new Response(null, { status: 403 });
  }

  async function fetch(url, { method = "GET", headers = {}, body, visitor = null } = {}) {
    requests.push({ method, url: String(url), headers });
    if (String(url).startsWith(STORE.endpoint)) return new Response(null, { status: s3(method, String(url), headers, body) });
    if (String(url).startsWith(STORE.url)) return domain(url, visitor);
    throw new Error(`unexpected request to ${url}`);
  }

  const meta = (key, o) => ({ key, size: o.body.length, uploaded: o.uploaded });
  const bucket = {
    head: async (key) => (objects.has(key) ? meta(key, objects.get(key)) : null),
    get: async (key) => {
      const o = objects.get(key);
      return o ? { ...meta(key, o), text: async () => o.body.toString("utf8") } : null;
    }
  };
  return { objects, requests, state, fetch, bucket, puts: () => requests.filter((r) => r.method === "PUT") };
}
