// A fake walkthrough driver and model for tests: no browser, no network, no
// Claude. It follows a page's steps against a fake product (what each screen
// shows) and returns what Claude Code would leave behind: the skill's
// walkthrough-output.json text and the transcript of Playwright MCP calls.

export const HOST = "docs-walkthrough-test.kinde.com";
export const HOSTS = ["kinde.com", "accounts.google.com", "console.cloud.google.com"];
const PW = "mcp__playwright__";

/**
 * @param {{
 *   page: string,
 *   steps: { instruction: string, expect: string }[],   what the doc says
 *   product: string[],                                   what each step's screen shows
 *   end?: { expect: string, shows: string },
 *   via?: "ui" | "api" | "evaluate" | "api-url" | "silent",  how the driver reaches the product
 *   stopAfter?: number | null,                           steps done before it gives up
 * }} o
 */
export function fakeDriver({ page, steps, product, end = { expect: "done", shows: "done" }, via = "ui", stopAfter = null }) {
  const transcript = [{ tool: "Read", input: { file_path: "walkthrough-input/page.md" } }];
  const call = (tool, input = {}) => transcript.push({ tool, input }) - 1;
  const out = steps.map((s, i) => {
    const n = i + 1;
    if (stopAfter !== null && i >= stopAfter) return { n, instruction: s.instruction, status: "not-run", observed: "", actions: [] };
    let actions;
    if (via === "api") actions = [call("Bash", { command: `curl -s https://${HOST}/api/v1/applications` })];
    else if (via === "evaluate") actions = [call(`${PW}browser_evaluate`, { function: "() => fetch('/api/v1/applications')" })];
    else if (via === "silent") actions = [];
    else {
      const url = via === "api-url" ? `https://${HOST}/api/v1/connections` : `https://${HOST}/admin`;
      actions = i === 0 ? [call(`${PW}browser_navigate`, { url })] : [];
      actions.push(call(`${PW}browser_click`, { element: s.instruction, ref: `e${n}` }), call(`${PW}browser_snapshot`));
    }
    const observed = product[i];
    return { n, instruction: s.instruction, status: observed === s.expect ? "matched" : "mismatch", observed, actions };
  });
  if (via !== "ui" && via !== "api-url" && !transcript.some((c) => c.tool === `${PW}browser_navigate`)) {
    // A driver that skipped the UI may still open a page to look busy.
    call(`${PW}browser_navigate`, { url: `https://${HOST}/admin` });
  }
  const finished = stopAfter === null || stopAfter >= steps.length;
  const end_state = finished
    ? { status: end.shows === end.expect ? "matched" : "mismatch", observed: end.shows }
    : { status: "not-run", observed: "" };
  call("Write", { file_path: "walkthrough-output.json" });
  return { output: JSON.stringify({ v: 1, page, finished, steps: out, end_state }), transcript };
}

/** The guard's attempt record for a settled page attempt. */
export function attemptFor(reservationId, { outcome = "succeeded", model = "claude-opus-5-5", used = 2_100_000 } = {}) {
  return {
    reservation_id: reservationId,
    prompt_revision: `sha256:${"ab".repeat(32)}`,
    settlement: {
      reservation_id: reservationId,
      used_usd_micros: used,
      calls: [{ model_id: model, input: 200000, cache_write_5m: 0, cache_read: 1000000, output: 20000 }],
      outcome
    }
  };
}

// A page of the #860 kind: Google social sign-in in the Kinde test business.
export const GOOGLE_PAGE = "src/content/docs/authenticate/social-sign-in/google.mdx";
export const GOOGLE_STEPS = [
  { instruction: "Go to Settings > Authentication.", expect: "Authentication page with Social connections" },
  { instruction: "Select Add connection, then choose Google.", expect: "Google connection form" },
  { instruction: "In Google Cloud, create an OAuth client and copy the client ID and secret.", expect: "OAuth client created" },
  { instruction: "Paste the client ID and secret, then select Save.", expect: "Google connection saved" }
];
export const GOOGLE_PRODUCT = GOOGLE_STEPS.map((s) => s.expect);
