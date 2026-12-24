// Static checks on docs-grade.yml (spec 01). Written, never run here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";

const text = readFileSync(new URL("../../../.github/workflows/docs-grade.yml", import.meta.url), "utf8");
const wf = yaml.load(text);
const { intent, grade, apply } = wf.jobs;
const stepText = (job) => job.steps.map((s) => JSON.stringify(s)).join("\n");
const claudeSteps = (job) => job.steps.filter((s) => s.uses?.startsWith("anthropics/claude-code-action@"));
const gate = (job, operation) => job.steps.find((s) => s.uses === "./.github/actions/docs-ai-gate" && s.with.operation === operation);

test("PR events record an intent; the ledger dispatches the grade with its queue ID", () => {
  assert.deepEqual(wf.on.pull_request_target, { branches: ["main"], types: ["opened", "synchronize", "reopened", "ready_for_review", "edited"] });
  assert.match(intent.if, /github\.event\.action != 'edited' \|\| github\.event\.changes\.base/, "an edited title or body is no reason to grade");
  assert.deepEqual(Object.keys(wf.on.workflow_dispatch.inputs).sort(), ["actor", "attempt", "pr", "queue_id", "request", "sha"]);
  assert.deepEqual(Object.keys(wf.jobs), ["intent", "grade", "apply"]);
  assert.match(intent.if, /github\.event_name == 'pull_request_target'/);
  assert.match(grade.if, /github\.event_name == 'workflow_dispatch'/);
  assert.equal(gate(intent, "intent").with["head-file"], "head.json");
  const reserve = gate(grade, "reserve");
  assert.equal(reserve.with.kind, "grade");
  for (const [input, value] of Object.entries({ pr: "pr", sha: "sha", request: "request", actor: "actor", attempt: "attempt", "queue-id": "queue_id" })) {
    assert.equal(reserve.with[input], `\${{ inputs.${value} }}`, input);
  }
});

test("never checks out or runs PR code, and keeps no credentials", () => {
  for (const job of Object.values(wf.jobs)) {
    for (const step of job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) {
      assert.equal(step.with.ref, "${{ github.event.repository.default_branch }}");
      assert.equal(step.with["persist-credentials"], false);
    }
  }
  assert.doesNotMatch(text, /pull_request\.head\.ref|github\.head_ref|ref: \$\{\{ inputs\.sha/);
  assert.match(stepText(grade), /\.claude\/skills\/docs-pr-label\/scripts\/pr-facts\.sh/);
});

test("the Claude step has no shell, writes only its output and goes through the guard", () => {
  assert.equal(claudeSteps(intent).length + claudeSteps(apply).length, 0);
  const [claude] = claudeSteps(grade);
  assert.ok(claude);
  assert.match(claude.if, /steps\.reserve\.outputs\.state == 'allowed'/);
  assert.match(claude.if, /steps\.reserve\.outputs\.model == 'claude-opus-5-5'/);
  const args = claude.with.claude_args;
  assert.match(args, /steps\.reserve\.outputs\.claude-args/);
  const allowed = /--allowedTools "([^"]+)"/.exec(args)[1].split(",");
  assert.deepEqual(allowed, ["Read(./grade-input/**)", "Read(./.claude/skills/**)", "Edit(./grade-raw.json)"]);
  assert.equal(claude.with.github_token, "${{ github.token }}", "the job's read-only token, not a Claude App token");
  assert.match(args, /--disallowedTools "Bash,/);
  assert.match(args, /--permission-mode default /);
  // The real key is only in the reserve step, for the guard. Claude gets a placeholder.
  assert.doesNotMatch(claude.with.anthropic_api_key, /secrets\./);
  assert.equal(gate(grade, "reserve").env.DOCS_AI_UPSTREAM_KEY, "${{ secrets.DOCS_AI_ANTHROPIC_API_KEY }}");
  assert.equal(text.match(/secrets\./g).length, 1, "the API key appears once");
  assert.match(gate(grade, "settle").if, /always\(\)/);
});

test("the model-calling job writes nothing; the apply job has no key and no model", () => {
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(intent.permissions, { contents: "read", "pull-requests": "read", "id-token": "write" });
  assert.deepEqual(grade.permissions, { contents: "read", "pull-requests": "read", "id-token": "write" });
  assert.deepEqual(apply.permissions, { contents: "read", "pull-requests": "write", issues: "write", "id-token": "write" });
  assert.doesNotMatch(stepText(grade), /-X (POST|PATCH|DELETE)|issues\/\$PR\/(labels|comments)/);
  assert.doesNotMatch(stepText(apply) + stepText(intent), /secrets\.|ANTHROPIC/);
  assert.deepEqual(apply.needs, "grade");
  assert.ok(gate(apply, "results"), "the apply job publishes through the ledger");
});

test("a failed read leaves a note, and a grade nobody asked for leaves none", () => {
  const run = (job, id) => job.steps.find((s) => s.id === id).run;
  const gather = run(grade, "gather");
  assert.match(gather, /^#.*\necho "reason=unreadable" >> "\$GITHUB_OUTPUT"/, "a reason is set before the first read");
  assert.match(gather, /if ! gh pr diff .*; then\n\s+echo "reason=no-diff"/);
  assert.match(gather, /echo "reason=" >> "\$GITHUB_OUTPUT"\s*$/, "cleared once everything is read");
  assert.match(grade.outputs.reason, /steps\.reserve\.outputs\.reason \|\| steps\.gather\.outputs\.reason/);

  // Run the script's own case for each state:reason:valid the grade job can end with.
  const script = /case "\$STATE:\$REASON:\$VALID" in[\s\S]*?esac/.exec(run(apply, "plan"))[0];
  const why = (STATE, REASON, VALID = "") => {
    const r = spawnSync("bash", ["-c", `set -eu\n${script}\nprintf '%s' "$why"`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, STATE, REASON, VALID, PUBLISHED: "", GITHUB_STEP_SUMMARY: "/dev/null" }
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.match(why("", "no-diff"), /over 20,000 lines/);
  assert.match(why("", "unreadable"), /could not be read/);
  assert.match(why("", ""), /did not finish/);
  assert.match(why("refused", "model"), /\/docs-ai regrade/);
  assert.match(why("refused", "pr-limit"), /refused it \(pr-limit\)/);
  assert.match(why("allowed", "", "false"), /did not validate/);
  for (const [state, reason] of [["refused", "not-trusted"], ["refused", "already-ran"], ["refused", "stale-commit"], ["queued", ""], ["stale", ""]]) {
    assert.equal(why(state, reason), "", `${state} ${reason}`);
  }
});

test("every third-party action is pinned to a full commit SHA", () => {
  for (const job of Object.values(wf.jobs)) {
    for (const ref of job.steps.map((s) => s.uses).filter((u) => u && !u.startsWith("./"))) {
      assert.match(ref, /@[0-9a-f]{40}$/, ref);
    }
  }
});
