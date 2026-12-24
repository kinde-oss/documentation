// Rules every workflow in .github/workflows must meet (spec 00, repository
// hardening). The files are read from disk, so a new workflow is covered as soon
// as it is added. Workflows are read here, never run.
import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import yaml from "js-yaml";
import {minimatch} from "minimatch";
import {PINNED_MODEL} from "../policy.mjs";
import {ACTIONS_WORKFLOWS, KIND_WORKFLOWS, dispatchInputs} from "../worker/routes.mjs";
import {ROUND_KINDS} from "../worker/reserve.mjs";
import {PLAYWRIGHT, UI_TOOLS} from "../../docs-gate/walkthrough.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const parse = (name, text) => ({name, text, wf: yaml.load(text)});
const loadAll = (dir) =>
  readdirSync(root + dir, {recursive: true})
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => parse(name, readFileSync(`${root}${dir}/${name}`, "utf8")));
const WORKFLOWS = loadAll(".github/workflows");
const ACTIONS = loadAll(".github/actions");

// Later checks the ledger already knows but this repository does not run yet. The
// ledger refuses or gives up on their jobs until each file is added. Take a file
// off this list in the pull request that adds it.
const NOT_YET = ["docs-gate.yml", "docs-review.yml", "docs-sdk-snippets.yml", "docs-walkthrough.yml"];
const installed = (name) => existsSync(`${root}.github/workflows/${name}`);

// Rule, then file, then why it does not apply. An entry that no longer excuses
// anything fails the test, so this list only holds live exceptions.
const EXCEPTIONS = {
  dispatch: !installed("docs-gate.yml") ? {} : {
    "docs-gate.yml":
      "The App dispatches it for a PR, not for a requester or a queue entry. It is free, never queued and reserves nothing."
  }
};

const GATE_ACTION = "./.github/actions/docs-ai-gate";
const KEY = "${{ secrets.DOCS_AI_ANTHROPIC_API_KEY }}";
const ALLOWED = `steps.reserve.outputs.state == 'allowed' && steps.reserve.outputs.model == '${PINNED_MODEL}'`;
const MODEL_INPUTS = ["anthropic_api_key", "github_token", "allowed_bots", "prompt", "claude_args"];
const jobsOf = ({wf}) => Object.entries(wf.jobs ?? {});
const stepsOf = (job) => job.steps ?? [];
const label = (step) => step.name ?? step.id ?? step.uses ?? "unnamed step";
const isReserve = (step) => step.uses === GATE_ACTION && step.with?.operation === "reserve";
// A step that can call a model: an Anthropic action, the Claude CLI or the API.
const isModel = (step) =>
  /^anthropics\//.test(step.uses ?? "") ||
  /@anthropic-ai\/|api\.anthropic\.com|(^|[\s;&|(])claude\s/m.test(step.run ?? "");

// The one workflow that drives a browser (row D4). It alone may start an MCP
// server, only from the runner's temp folder, and use the tools the walkthrough
// checker accepts: none that runs code or reads the network.
const BROWSER = "docs-walkthrough.yml";
const BROWSER_ARGS = ' --mcp-config ${{ runner.temp }}/walkthrough/mcp.json --strict-mcp-config --tools "Read,Write"';
const BROWSER_TOOLS = UI_TOOLS.map((t) => `${PLAYWRIGHT}${t}`);

// The reservation's own arguments, then one list of allowed and one of refused
// tools, and nothing else: no settings or second model. The permission mode is
// always written out: the action's own choice depends on its other inputs.
function toolProblems(args, name) {
  const browser = name === BROWSER;
  if (browser) args = args.replace(BROWSER_ARGS, "");
  // The grader needs no other tool, and each one it is told about costs input.
  if (name === "docs-grade.yml") args = args.replace(' --tools "Read,Write"', "");
  const shape = /^\$\{\{ steps\.reserve\.outputs\.claude-args \}\} --permission-mode default --allowedTools "([^"]+)" --disallowedTools "([^"]+)"$/.exec(args.trim());
  if (!shape) return ["has claude_args other than the reservation's, --permission-mode default and one list each of allowed and refused tools"];
  const [allowed, refused] = shape.slice(1).map((list) => list.split(",").map((t) => t.trim()));
  const problems = [];
  // A bare file tool reaches outside the checkout, including the call guard's
  // environment, which holds the real key. Write(path) rules match nothing in
  // Claude Code: Edit(path) covers every tool that writes.
  const files = allowed.filter((t) => !(browser && BROWSER_TOOLS.includes(t)));
  const open = files.filter((t) => !/^(Read|Edit)\(\.\/[^()]+\)$/.test(t) || t.includes(".."));
  if (open.length) problems.push(`has tools not scoped to a path: ${open.join(", ")}`);
  for (const t of ["Bash", "WebFetch", "WebSearch", "Task"]) if (!refused.includes(t)) problems.push(`does not refuse ${t}`);
  if (refused.some((t) => /^(Edit|Write)$/.test(t))) problems.push("refuses the tool that writes its output");
  return problems;
}

const RULES = {
  // Third-party actions and reusable workflows run at a reviewed commit, with
  // the exact version beside it for people and Dependabot.
  pins({text, wf}) {
    const steps = [...jobsOf({wf}).flatMap(([, job]) => [job, ...stepsOf(job)]), ...(wf.runs?.steps ?? [])];
    const refs = steps.map((s) => s.uses).filter((ref) => ref && !ref.startsWith("./"));
    const problems = [];
    for (const ref of new Set(refs)) {
      if (!/^[\w.-]+(\/[\w.-]+)+@[0-9a-f]{40}$/.test(ref)) {
        problems.push(`${ref} is not pinned to a full commit SHA`);
        continue;
      }
      const versioned = text.split("\n").filter((line) => line.includes(ref) && /["']? # v\d+\.\d+\.\d+$/.test(line));
      if (versioned.length !== refs.filter((r) => r === ref).length) problems.push(`${ref} has no exact version comment`);
    }
    return problems;
  },

  // Nothing by default, then each job names its own scopes.
  permissions({wf, name}) {
    const problems = [];
    if (JSON.stringify(wf.permissions) !== "{}") problems.push("the top-level permissions are not {}");
    for (const [id, job] of jobsOf({wf})) {
      const p = job.permissions;
      if (p === null || typeof p !== "object") {
        problems.push(`${id} has no permissions block of its own`);
        continue;
      }
      for (const [scope, access] of Object.entries(p)) {
        if (!["read", "write", "none"].includes(access)) problems.push(`${id} has ${scope}: ${access}`);
      }
      const steps = stepsOf(job);
      if (steps.some((s) => s.uses?.startsWith("actions/checkout@")) && !p.contents) {
        problems.push(`${id} checks out code without contents: read`);
      }
      if (p["id-token"] === "write" && !Object.hasOwn(ACTIONS_WORKFLOWS, name)) {
        problems.push(`${id} can mint an OIDC token, but the ledger does not accept ${name}`);
      }
    }
    return problems;
  },

  // A job that runs a model can write nothing, and its model step gets a
  // placeholder key, no secret and the job's own read-only token.
  model({wf, name}) {
    const problems = [];
    for (const [id, job] of jobsOf({wf})) {
      const steps = stepsOf(job);
      if (!steps.some(isModel)) continue;
      for (const [scope, access] of Object.entries(job.permissions ?? {})) {
        if (access === "write" && scope !== "id-token") problems.push(`${id} runs a model with ${scope}: write`);
      }
      if (!steps.some(isReserve)) problems.push(`${id} runs a model without reserving`);
      if (!steps.some((s) => s.uses === GATE_ACTION && s.with.operation === "settle" && s.if === "always() && steps.reserve.outputs.state == 'allowed'")) {
        problems.push(`${id} runs a model without always settling`);
      }
      if (/secrets\b/.test(JSON.stringify([wf.env, job.env]))) problems.push(`${id} puts a secret in the model step's environment`);
      for (const step of steps.filter(isModel)) {
        const at = `${id}, "${label(step)}"`;
        if (/secrets\b/.test(JSON.stringify(step))) problems.push(`${at} receives a secret`);
        if (step.if !== ALLOWED) problems.push(`${at} can start without an allowed reservation`);
        const extra = Object.keys(step.with ?? {}).filter((k) => !MODEL_INPUTS.includes(k));
        if (extra.length) problems.push(`${at} sets ${extra.join(", ")}`);
        // Without a token, claude-code-action trades the job's OIDC token for a
        // Claude App token that can write contents, issues and pull requests.
        if (step.with?.github_token !== "${{ github.token }}") problems.push(`${at} does not use the job's read-only token`);
        // The App dispatches the work, and the action refuses a bot it is not told of.
        if (step.with?.allowed_bots !== "${{ vars.DOCS_GATE_APP_SLUG }}") problems.push(`${at} does not allow exactly the App`);
        problems.push(...toolProblems(step.with?.claude_args ?? "", name).map((p) => `${at} ${p}`));
      }
    }
    return problems;
  },

  // The real key goes to the reserve step, for the call guard, and nowhere else.
  // It comes from the docs-ai environment, which only main can use: a repository
  // secret is readable by a workflow on any branch. Its name is its own, so an
  // organization's ANTHROPIC_API_KEY can't stand in for it.
  key({wf}) {
    const reserves = jobsOf({wf}).flatMap(([, job]) => stepsOf(job).filter(isReserve));
    const guarded = reserves.filter((s) => s.env?.DOCS_AI_UPSTREAM_KEY === KEY);
    const all = JSON.stringify(wf);
    const problems = [];
    // Secret names are not case-sensitive.
    if ((all.match(/secrets\.\w*anthropic_api_key/gi) ?? []).length !== guarded.length) problems.push("an Anthropic key is used outside a reserve step's DOCS_AI_UPSTREAM_KEY");
    for (const [id, job] of jobsOf({wf})) {
      if (!/secrets\.\w*anthropic_api_key/i.test(JSON.stringify(job))) continue;
      if (job.environment?.name !== "docs-ai") problems.push(`${id} uses the key outside the docs-ai environment`);
    }
    if (reserves.length !== guarded.length) problems.push("a reserve step does not give the call guard its key");
    if (/"secrets":"inherit"|secrets\s*\[|toJSON\(\s*secrets/i.test(all)) problems.push("secrets are passed on without naming them");
    return problems;
  },

  // A job that calls the ledger can prove who it is and knows where it is.
  ledger({wf}) {
    const problems = [];
    for (const [id, job] of jobsOf({wf})) {
      const calls = stepsOf(job).filter((s) => s.uses === GATE_ACTION);
      const oidc = job.permissions?.["id-token"] === "write";
      if (calls.length && !oidc) problems.push(`${id} calls the ledger without id-token: write`);
      const url = [wf.env, job.env, ...stepsOf(job).map((s) => s.env)].some((e) => e?.DOCS_AI_LEDGER_URL === "${{ vars.DOCS_AI_LEDGER_URL }}");
      if ((calls.length || oidc) && !url) problems.push(`${id} calls the ledger without DOCS_AI_LEDGER_URL`);
    }
    return problems;
  },

  // Dispatched work names who asked and the queue entry it redeems. GitHub
  // rejects a dispatch carrying an undeclared input, so the entry would stay
  // queued for good. A workflow run only by hand takes no PR and is not covered.
  dispatch({name, wf}) {
    const inputs = wf.on?.workflow_dispatch?.inputs;
    const kinds = Object.keys(KIND_WORKFLOWS).filter((k) => KIND_WORKFLOWS[k] === name);
    if (!inputs?.pr && !kinds.length) return [];
    const problems = [];
    // Everything the Worker can send for a kind this workflow runs.
    const sent = kinds.flatMap((kind) =>
      Object.keys(dispatchInputs({
        kind, pr: 1, sha: "a", request: "comment:1", queue_id: "q", actor: "1", attempt: 2, level: 1,
        round: ROUND_KINDS.includes(kind) ? 1 : null,
        unit: kind === "walkthrough" ? "page" : "pr"
      }))
    );
    const expected = new Set(["actor", "queue_id", ...sent]);
    for (const input of expected) if (!inputs?.[input]) problems.push(`has no ${input} input`);
    // Not every dispatch has a requester, a queue entry or a second attempt.
    for (const input of ["actor", "queue_id", "attempt"]) {
      if (inputs?.[input]?.required) problems.push(`requires ${input}`);
    }
    for (const [id, job] of jobsOf({wf})) {
      for (const step of stepsOf(job).filter(isReserve)) {
        const passed = {actor: "actor", attempt: "attempt", queue_id: "queue-id"};
        if (ROUND_KINDS.includes(step.with.kind)) passed.round = "round";
        for (const [input, key] of Object.entries(passed)) {
          if (!String(step.with[key]).includes(`inputs.${input}`)) problems.push(`${id} does not pass ${input} to the ledger`);
        }
      }
    }
    return problems;
  }
};

for (const [rule, check] of Object.entries(RULES)) {
  test(`every workflow meets the ${rule} rule`, () => {
    const excused = EXCEPTIONS[rule] ?? {};
    const problems = [];
    for (const file of WORKFLOWS) {
      const found = check(file);
      if (Object.hasOwn(excused, file.name)) assert.ok(found.length, `${file.name} no longer needs its ${rule} exception`);
      else problems.push(...found.map((p) => `${file.name}: ${p}`));
    }
    assert.deepEqual(problems, []);
    for (const name of Object.keys(excused)) assert.ok(WORKFLOWS.some((f) => f.name === name), `${name} is excepted but missing`);
  });
}

test("composite actions are pinned too, and none runs a model out of sight of these rules", () => {
  assert.ok(ACTIONS.length > 0);
  assert.deepEqual(ACTIONS.filter((a) => a.wf.runs.steps.some(isModel)).map((a) => a.name), []);
  assert.deepEqual(ACTIONS.flatMap((a) => RULES.pins(a)), []);
});

test("only a run that records a grade intent can cancel another one", () => {
  const {if: when, concurrency} = WORKFLOWS.find((f) => f.name === "docs-grade.yml").wf.jobs.intent;
  assert.equal(concurrency.group, `docs-grade-intent-\${{ ${when} && github.event.pull_request.number || github.run_id }}`);
});

test("every workflow the queue dispatches exists", () => {
  const missing = [...new Set(Object.values(KIND_WORKFLOWS))].filter((f) => !WORKFLOWS.some((w) => w.name === f));
  assert.deepEqual(missing.filter((f) => !NOT_YET.includes(f)), []);
  assert.deepEqual(NOT_YET.filter(installed), [], "installed, so take it off NOT_YET");
});

// Each rule must notice the mistake it exists for: break a good workflow and look.
test("the rules catch the mistakes they are for", () => {
  const good = WORKFLOWS.find((f) => f.name === "docs-grade.yml");
  const broken = (rule, from, to, expected) => {
    const text = good.text.replace(from, to);
    assert.notEqual(text, good.text, `nothing replaced for: ${expected}`);
    assert.match(RULES[rule](parse(good.name, text)).join("\n"), expected);
  };
  broken("pins", /checkout@[0-9a-f]{40}/, "checkout@v7", /checkout@v7 is not pinned/);
  broken("pins", / # v7\.0\.1/, "", /no exact version comment/);
  broken("permissions", "permissions: {}", "permissions: read-all", /top-level permissions/);
  broken("permissions", /(  intent:[\s\S]*?)    permissions:\n(?:      .*\n)+/, "$1", /intent has no permissions block/);
  broken("model", /(\n  grade:\n[\s\S]*?permissions:\n)/, "$1      issues: write\n", /runs a model with issues: write/);
  broken("model", /anthropic_api_key: \S+/, `anthropic_api_key: ${KEY}`, /receives a secret/);
  broken("model", / +github_token: .*\n/, "", /read-only token/);
  broken("model", / +allowed_bots: .*\n/, "", /does not allow exactly the App/);
  broken("model", '"Read(./grade-input/**)', '"Read', /not scoped to a path: Read$/m);
  broken("model", "Read(./grade-input/**)", "Read(./../../**)", /not scoped to a path/);
  broken("model", "Edit(./grade-raw.json)", "Write(./grade-raw.json)", /not scoped to a path: Write/);
  broken("model", "Edit(./grade-raw.json)", "Edit(./grade-raw.json),WebFetch", /not scoped to a path: WebFetch/);
  broken("model", '--disallowedTools "Bash,', '--disallowedTools "Bash(git:*),', /does not refuse Bash/);
  broken("model", "WebSearch,Task\"", "WebSearch,Task\" --permission-mode bypassPermissions", /claude_args other than/);
  broken("model", "WebSearch,Task\"", "WebSearch,Task\" --model other", /claude_args other than/);
  broken("model", / +--permission-mode default\n/, "", /claude_args other than/);
  broken("model", "--permission-mode default", "--permission-mode auto", /claude_args other than/);
  broken("key", "name: docs-ai\n", "name: other\n", /grade uses the key outside the docs-ai environment/);
  broken("key", / {4}environment:\n(?: {6}.*\n)+/, "", /grade uses the key outside the docs-ai environment/);
  broken("model", / +anthropic_api_key: /, "          settings: '{}'\n$&", /sets settings/);
  broken("model", /if: steps\.reserve\.outputs\.state == 'allowed' && .*/, "if: always()", /without an allowed reservation/);
  broken("model", /if: always\(\) && steps\.reserve/, "if: always() && false && steps.reserve", /without always settling/);
  broken("key", /anthropic_api_key: \S+/, `anthropic_api_key: ${KEY}`, /outside a reserve step/);
  broken("key", / {4}env:\n {6}PR: /, "    env:\n      K: ${{ secrets.anthropic_api_key }}\n      PR: ", /outside a reserve step/);
  broken("key", /DOCS_AI_UPSTREAM_KEY: .*/, "OTHER: x", /does not give the call guard its key/);
  broken("key", /secrets\.DOCS_AI_ANTHROPIC_API_KEY/, "secrets.ANTHROPIC_API_KEY", /does not give the call guard its key/);
  broken("ledger", /DOCS_AI_LEDGER_URL: .*/, "OTHER: x", /without DOCS_AI_LEDGER_URL/);
  broken("dispatch", / +queue_id:\n(?: {8}.*\n)+/, "", /has no queue_id input/);
  broken("dispatch", / +actor:\n(?: {8}.*\n)+/, "", /has no actor input/);
  broken("dispatch", /queue-id: .*/, 'queue-id: ""', /does not pass queue_id/);
  // Only the walkthrough has a browser, and only its reviewed server and tools.
  broken("model", ' --allowedTools', `${BROWSER_ARGS} --allowedTools`, /claude_args other than/);
  broken("model", "Read(./grade-input/**)", BROWSER_TOOLS[0], /not scoped to a path: mcp__playwright__browser_navigate/);
  if (installed(BROWSER)) {
    const walk = WORKFLOWS.find((f) => f.name === BROWSER);
    const other = (from, to) => RULES.model(parse(BROWSER, walk.text.replace(from, to))).join("\n");
    assert.match(other("browser_hover", "browser_evaluate"), /not scoped to a path: mcp__playwright__browser_evaluate/);
    assert.match(other("${{ runner.temp }}/walkthrough/mcp.json", "./mcp.json"), /claude_args other than/);
  }
  const flow = parse("x.yml", "jobs:\n  a:\n    steps:\n      - {uses: evil/action@v1}\n");
  assert.match(RULES.pins(flow).join("\n"), /evil\/action@v1 is not pinned/);
  // A shell step that runs Claude counts as a model step.
  const shell = parse("x.yml", "jobs:\n  a:\n    permissions: {contents: write}\n    steps:\n      - run: claude -p hi\n");
  assert.match(RULES.model(shell).join("\n"), /runs a model with contents: write/);
});

test("policy CI runs every suite, read-only, on every change the policy depends on", () => {
  const {wf, text} = WORKFLOWS.find((f) => f.name === "docs-ai-policy-tests.yml") ?? assert.fail("docs-ai-policy-tests.yml is missing");
  assert.deepEqual(Object.keys(wf.on).sort(), ["pull_request", "push"]);
  assert.deepEqual(wf.on.push.branches, ["main"]);
  assert.deepEqual(wf.on.push.paths, wf.on.pull_request.paths);
  const [job, ...others] = Object.values(wf.jobs);
  assert.deepEqual(others, []);
  assert.deepEqual(job.permissions, {contents: "read"});
  assert.doesNotMatch(text, /secrets\./);

  const triggers = (path) => wf.on.pull_request.paths.some((p) => minimatch(path, p, {dot: true}));
  const suites = job.steps.flatMap((s) => [...(s.run ?? "").matchAll(/node --test (\S+)/g)].map((m) => m[1]));
  const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {cwd: root, encoding: "utf8", maxBuffer: 1e8}).split("\n");
  for (const path of tracked.filter((p) => /\.test\.mjs$/.test(p))) {
    assert.ok(suites.some((s) => minimatch(path, s)), `policy CI does not run ${path}`);
    assert.ok(triggers(path), `a change to ${path} does not start policy CI`);
  }
  for (const path of [
    ".github/workflows/labeler.yml",
    ".github/actions/docs-ai-gate/action.yml",
    ".github/docs-ai-policy.yml",
    ".github/labeler.yml",
    ".claude/skills/docs-pr-label/SKILL.md",
    "scripts/docs-ai-gate/worker/schema.sql",
    "CODEOWNERS",
    "package-lock.json"
  ]) {
    assert.ok(tracked.includes(path), path);
    assert.ok(triggers(path), `a change to ${path} does not start policy CI`);
  }
});
