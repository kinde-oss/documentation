// Path classification before any spending: the "Classify before spending"
// section of planning/docs-pr-automation/decision-matrix.md (steps 1 to 3 and
// the path floor in step 4). Pure: give it the PR's changed files in the
// GitHub pulls.listFiles shape ({ filename, status, previous_filename, patch })
// and whether that list is complete. It makes no GitHub calls and never reads
// labels, so a missing or removed label cannot change the result.

const CONTENT = "src/content/";
const DOCS = "src/content/docs/";
const SDK = "src/content/docs/developer-tools/sdks/";
const LEGAL = "src/content/docs/trust-center/";
const REDIRECTS = "astro.config.mjs";
const SIDEBAR = "src/data/sidebarData.ts";
const PAGE = /\.(md|mdx|mdoc)$/;
const MANIFEST = /(^|\/)package\.json$/;
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock)$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const REGISTRIES = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);
const STATUSES = new Set(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);
const MOVES = new Set(["renamed", "copied"]);

/**
 * @param {{ files: object[], complete: boolean }} input
 * @returns {{
 *   outcome: "hold" | "skip" | "evaluate", reasons: ("inputs" | "dependency")[], detail?: string,
 *   level: "site" | null, grade: boolean | null, floor: 4 | null, giant: boolean | null,
 *   legal: boolean | null, labels: string[],
 *   files: { content: string[], site: string[], exceptions: string[] } | null
 * }}
 * `level` is "site" for a site-only PR and null when the level comes from the grade.
 * `grade` says whether a paid grade is needed, `giant` whether a change outside
 * src/content needs a giant, `legal` whether the legal owner must approve.
 * `labels` are the path labels the labeler config projects, read from both
 * sides of renames.
 */
export function classify({ files, complete } = {}) {
  const problem = inputProblem(files, complete);
  if (problem) {
    return { outcome: "hold", reasons: ["inputs"], detail: problem, level: null, grade: null, floor: null, giant: null, legal: null, labels: [], files: null };
  }

  const paths = (f) => (MOVES.has(f.status) ? [f.previous_filename, f.filename] : [f.filename]);
  const touches = (prefix) => files.some((f) => paths(f).some((p) => p.startsWith(prefix)));
  const contentFiles = files.filter((f) => paths(f).some((p) => p.startsWith(CONTENT)));
  const siteFiles = files.filter((f) => paths(f).some((p) => !p.startsWith(CONTENT)));
  const floor = touches(SDK) ? 4 : null;
  const legal = touches(LEGAL);
  const labels = [floor && "lv4", floor && "sdk", legal && "security and privacy", siteFiles.length > 0 && "site"].filter(Boolean).sort();
  const names = (list) => list.map((f) => f.filename);

  if (files.every(isVersionOnly)) {
    return { outcome: "skip", reasons: ["dependency"], level: null, grade: false, floor, giant: false, legal, labels, files: { content: [], site: names(siteFiles), exceptions: [] } };
  }

  const pages = pageChanges(files);
  const exceptions = contentFiles.length ? siteFiles.filter((f) => isTiedException(f, pages)) : [];
  const siteOnly = contentFiles.length === 0;
  return {
    outcome: "evaluate",
    reasons: [],
    level: siteOnly ? "site" : null,
    grade: !siteOnly,
    floor,
    giant: siteFiles.length > exceptions.length,
    legal,
    labels,
    files: { content: names(contentFiles), site: names(siteFiles), exceptions: names(exceptions) }
  };
}

function inputProblem(files, complete) {
  if (complete !== true) return "the changed file list is incomplete or truncated";
  if (!Array.isArray(files) || files.length === 0) return "no changed files";
  for (const f of files) {
    if (!f || !validPath(f.filename)) return "a changed file has no readable path";
    if (!STATUSES.has(f.status)) return `unknown status for ${f.filename}`;
    if (MOVES.has(f.status) && !validPath(f.previous_filename)) return `no previous name for ${f.filename}`;
    if (f.patch !== undefined && typeof f.patch !== "string") return `unreadable diff for ${f.filename}`;
  }
  return null;
}

const validPath = (p) => typeof p === "string" && p !== "" && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");

// Diff parsing. A missing or malformed diff proves nothing, so callers fall
// back to the stricter rule. Lines are trimmed so the patterns below need no
// leading or trailing whitespace, which keeps them linear on long lines.

function hunks(patch) {
  if (typeof patch !== "string" || !patch.startsWith("@@")) return null;
  const out = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) out.push([]);
    else if (line !== "" && !line.startsWith("\\")) out.at(-1).push({ sign: line[0], text: line.slice(1).trim() });
  }
  return out;
}

// Step 2: dependency-only changes.

const VERSION = /^(?:[~^]|[<>]=?|=)?v?\d+(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ENTRY = /^"([^"]+)"\s*:\s*"([^"]*)",?$/;
const YARN_ENTRY = /^(version|resolved|integrity) "?([^"\s]+)"?$/;
const INTEGRITY = /^sha(1|256|384|512)-[A-Za-z0-9+/=]+$/;
const ACTION_REF = /^(?:-\s+)?uses:\s*["']?([\w.-]+\/[\w.-]+(?:\/[\w./-]+)?)@([\w./-]+)["']?(?:\s+(#.*))?$/;

function isVersionOnly(f) {
  const parse = LOCKFILE.test(f.filename) ? lockEntry : MANIFEST.test(f.filename) ? manifestEntry : WORKFLOW.test(f.filename) ? actionRef : null;
  if (!parse || f.status !== "modified") return false;
  const changed = hunks(f.patch)?.flat().filter((l) => l.sign !== " ");
  return changed?.length > 0 && paired(changed, parse);
}

// Every removed line pairs, in order, with an added line for the same key and a new value.
function paired(changed, parse) {
  const removed = changed.filter((l) => l.sign === "-").map((l) => parse(l.text));
  const added = changed.filter((l) => l.sign === "+").map((l) => parse(l.text));
  return (
    removed.length === added.length &&
    [...removed, ...added].every(Boolean) &&
    removed.every((r, i) => r.key === added[i].key && r.value !== added[i].value)
  );
}

function manifestEntry(text) {
  const m = text.match(ENTRY);
  return m && VERSION.test(m[2]) ? { key: m[1], value: m[2] } : null;
}

function actionRef(text) {
  const m = text.match(ACTION_REF);
  return m ? { key: m[1], value: `${m[2]} ${m[3] ?? ""}` } : null;
}

// Lockfile lines in package-lock.json or yarn.lock form: a package's version,
// its integrity hash, a dependency range, or a resolved tarball on the public
// npm registry for the same package. A new package or source does not pair.
function lockEntry(text) {
  const m = text.match(ENTRY) ?? text.match(YARN_ENTRY);
  if (!m) return null;
  const [, key, value] = m;
  if (key === "version") return VERSION.test(value) ? { key, value } : null;
  if (key === "integrity") return INTEGRITY.test(value) ? { key, value } : null;
  if (key === "resolved") {
    const pkg = registryPackage(value);
    return pkg ? { key: `resolved ${pkg}`, value } : null;
  }
  return manifestEntry(text);
}

function registryPackage(url) {
  try {
    const { protocol, hostname, pathname } = new URL(url);
    const [pkg, tarball] = decodeURIComponent(pathname).slice(1).split("/-/");
    return protocol === "https:" && REGISTRIES.has(hostname) && tarball?.endsWith(".tgz") ? pkg : null;
  } catch {
    return null;
  }
}

// Step 3 exceptions: a sidebar entry or redirect tied to a page added or moved
// in the same PR. Any other edit, or an ambiguous diff, needs a giant.

const norm = (ref) => ref.replace(/^\/+|\/+$/g, "");
const route = (p) => p.slice(DOCS.length).replace(PAGE, "").replace(/(^|\/)index$/, "");
const dir = (p) => p.slice(DOCS.length).split("/").slice(0, -1).join("/");
const isPage = (p) => p.startsWith(DOCS) && PAGE.test(p);

// Routes before (removed or moved from) and after (added, moved or copied to).
function pageChanges(files) {
  const before = new Set();
  const after = new Set();
  const afterDirs = new Set();
  for (const f of files) {
    if (f.status === "removed" && isPage(f.filename)) before.add(route(f.filename));
    if (f.status === "renamed" && isPage(f.previous_filename)) before.add(route(f.previous_filename));
    if ((f.status === "added" || MOVES.has(f.status)) && isPage(f.filename)) {
      after.add(route(f.filename));
      afterDirs.add(dir(f.filename));
    }
  }
  return { before, after, afterDirs };
}

function isTiedException(f, pages) {
  if (f.status !== "modified") return false;
  if (f.filename === REDIRECTS) return redirectsTied(f.patch, pages);
  if (f.filename === SIDEBAR) return sidebarTied(f.patch, pages);
  return false;
}

const QUOTED_ROUTE = `["'](\\/[^"']*)["']`;
const ONE_LINE = new RegExp(`^${QUOTED_ROUTE}\\s*:\\s*${QUOTED_ROUTE},?$`);
const KEY_ONLY = new RegExp(`^${QUOTED_ROUTE}\\s*:$`);
const VALUE_ONLY = new RegExp(`^${QUOTED_ROUTE},?$`);
const REDIRECT_FRAME = /^(redirects\s*:\s*\{|\},?|\/\/.*)?$/;

// Every hunk must sit inside the redirects object (context lines are only
// route mappings, comments or the object's braces) and every changed line
// must add one literal mapping from a moved page's old route to its new one.
function redirectsTied(patch, pages) {
  const all = hunks(patch);
  if (!all) return false;
  let tied = 0;
  for (const lines of all) {
    for (let i = 0; i < lines.length; i++) {
      const { sign, text } = lines[i];
      if (sign === " ") {
        if (![ONE_LINE, KEY_ONLY, VALUE_ONLY, REDIRECT_FRAME].some((re) => re.test(text))) return false;
        continue;
      }
      let from, to;
      const one = text.match(ONE_LINE);
      const key = !one && text.match(KEY_ONLY);
      const value = key && lines[i + 1]?.sign === sign && lines[i + 1].text.match(VALUE_ONLY);
      if (one) [, from, to] = one;
      else if (value) {
        [from, to] = [key[1], value[1]];
        i++;
      } else return false;
      if (sign !== "+" || !pages.before.has(norm(from)) || !pages.after.has(norm(to))) return false;
      tied++;
    }
  }
  return tied > 0;
}

const SIDEBAR_REF = /\b(link|slug|directory)\s*:\s*(["'])([^"']*)\2/g;
const SIDEBAR_FILLER = /label\s*:\s*"[^"]*"|label\s*:\s*'[^']*'|collapsed\s*:\s*(?:true|false)|autogenerate\s*:|[{},\s]/g;

// Each run of changed lines may hold only entry syntax (label, collapsed,
// braces) and page references, and must reference a page this PR adds or
// moves. Added lines may name its new route or directory. Every removed line
// must name the old route of a page it removes or moves: a directory group or
// a bare brace or label can still belong to other pages.
function sidebarTied(patch, pages) {
  const all = hunks(patch);
  if (!all) return false;
  let runs = 0;
  for (const lines of all) {
    let run = null;
    for (const { sign, text } of [...lines, { sign: " ", text: "" }]) {
      if (sign === " ") {
        if (run === false) return false;
        if (run) runs++;
        run = null;
        continue;
      }
      run ??= false;
      if (text.replace(SIDEBAR_REF, "").replace(SIDEBAR_FILLER, "") !== "") return false;
      if (sign === "-" && !text.match(SIDEBAR_REF)) return false;
      for (const [, kind, , ref] of text.matchAll(SIDEBAR_REF)) {
        const known = sign === "+" ? (kind === "directory" ? pages.afterDirs : pages.after) : kind === "directory" ? null : pages.before;
        if (!known?.has(norm(ref))) return false;
        run = true;
      }
    }
  }
  return runs > 0;
}
