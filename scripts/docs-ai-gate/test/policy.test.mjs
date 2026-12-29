import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import yaml from "js-yaml";
import {
  PINNED_MODEL,
  JOB_KINDS,
  PolicyError,
  loadPolicy,
  validatePolicy,
  checkModel,
  checkClaudeArgs,
  worstCaseMicros
} from "../policy.mjs";

const POLICY_PATH = new URL("../../../.github/docs-ai-policy.yml", import.meta.url);
const text = readFileSync(POLICY_PATH, "utf8");
const raw = () => yaml.load(text);

// Mutate a fresh copy of the reviewed policy and expect validation to fail.
function rejects(mutate, pattern) {
  const obj = raw();
  mutate(obj);
  assert.throws(
    () => validatePolicy(obj),
    (err) => {
      assert.ok(err instanceof PolicyError, `expected PolicyError, got ${err}`);
      assert.match(err.message, pattern);
      return true;
    }
  );
}

const M = 1_000_000;

test("the reviewed policy file loads with the starting values", () => {
  const p = loadPolicy(text);
  assert.equal(p.version, 1);
  assert.equal(p.model, "claude-opus-5-5");
  assert.equal(PINNED_MODEL, "claude-opus-5-5");
  assert.match(p.revision, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(p.limits, {
    pr_usd_micros: 20 * M,
    day_usd_micros: 30 * M,
    month_usd_micros: 350 * M,
    outside_before_approval_usd_micros: 0,
    concurrent_jobs: 3,
    automatic_retries: 1,
    quiet_period_minutes: 10,
    automatic_grades_per_pr: 5,
    approved_writer_review_rounds: 3,
    walkthroughs_per_request: 1
  });
  assert.deepEqual(p.pricing, {
    mode: "standard",
    cache_writes: "5m",
    reserve_micros_per_mtok: {input: 5 * M, cache_read: 200_000, output: 20 * M},
    meter_micros_per_mtok: {
      input: 4 * M,
      cache_write_5m: 5 * M,
      cache_read: 200_000,
      output: 20 * M
    }
  });
});

test("every active job has the spec 00 caps", () => {
  const {jobs} = loadPolicy(text);
  assert.deepEqual(Object.keys(jobs).sort(), [...JOB_KINDS].sort());
  const expected = {
    grade: [1, 168, 300, 5, 8, 5],
    "sdk-method-check": [0.96, 120, 800, 10, 6, 10],
    review: [1.44, 160, 1200, 20, 8, 10],
    challenge: [1.44, 160, 1200, 20, 8, 10],
    consistency: [2.46, 300, 2400, 24, 10, 15],
    "product-check": [2.9, 300, 4000, 30, 15, 20],
    walkthrough: [5.1, 500, 8000, 50, 40, 30]
  };
  for (const [kind, [usd, input, read, out, turns, minutes]] of Object.entries(expected)) {
    assert.deepEqual(
      jobs[kind],
      {
        max_usd_micros: Math.round(usd * M),
        input_tokens: input * 1000,
        cache_read_tokens: read * 1000,
        output_tokens: out * 1000,
        turns,
        minutes
      },
      kind
    );
  }
});

test("each job cap is about twice the estimated run cost: exactly its token worst case", () => {
  const p = loadPolicy(text);
  for (const [kind, job] of Object.entries(p.jobs)) {
    assert.equal(worstCaseMicros(p.pricing, job), job.max_usd_micros, kind);
  }
});

test("the loaded policy is deeply frozen", () => {
  const p = loadPolicy(text);
  assert.ok(Object.isFrozen(p));
  assert.ok(Object.isFrozen(p.limits));
  assert.ok(Object.isFrozen(p.pricing.reserve_micros_per_mtok));
  assert.ok(Object.isFrozen(p.jobs.grade));
  assert.throws(() => {
    p.model = "other";
  }, TypeError);
  assert.throws(() => {
    p.jobs.grade.max_usd_micros = 1;
  }, TypeError);
});

test("revision ignores comments and key order but changes with any value", () => {
  const a = loadPolicy(text).revision;
  assert.equal(loadPolicy(`# extra comment\n${text}`).revision, a);
  const reordered = raw();
  const swapped = {jobs: reordered.jobs, limits: reordered.limits, ...reordered};
  assert.equal(validatePolicy(swapped).revision, a);
  const changed = raw();
  changed.limits.quiet_period_minutes = 11;
  assert.notEqual(validatePolicy(changed).revision, a);
});

// G31 (A1 part): a missing or different model is rejected before dispatch.

test("G31: policy without a model is rejected", () => {
  rejects((o) => {
    delete o.model;
  }, /model: required/);
  rejects((o) => {
    o.model = null;
  }, /model/);
  rejects((o) => {
    o.model = "";
  }, /model/);
});

test("G31: aliases and other model IDs are rejected", () => {
  for (const id of [
    "opus",
    "claude-opus-latest",
    "claude-opus-5-5-latest",
    "claude-opus-5",
    "claude-opus-4-7",
    "claude-sonnet-5",
    "Claude-Opus-5-5",
    " claude-opus-5-5",
    "claude-opus-5-5 ",
    "anthropic/claude-opus-5-5",
    "claude-opus-5-5[1m]"
  ]) {
    rejects((o) => {
      o.model = id;
    }, /model: must be exactly claude-opus-5-5/);
  }
});

test("G31: a model list or fallback chain is rejected", () => {
  rejects((o) => {
    o.model = ["claude-opus-5-5"];
  }, /model: must be exactly/);
  rejects((o) => {
    o.model = ["claude-opus-5-5", "claude-sonnet-5"];
  }, /model/);
  rejects((o) => {
    o.fallback_model = "claude-sonnet-5";
  }, /fallback_model: unknown field/);
  rejects((o) => {
    o.fallbacks = ["claude-sonnet-5"];
  }, /fallbacks: unknown field/);
  rejects((o) => {
    o.models = ["claude-opus-5-5"];
  }, /models: unknown field/);
});

test("G31: a per-job model override, even the pinned one, is rejected", () => {
  rejects((o) => {
    o.jobs.review.model = "claude-sonnet-5";
  }, /jobs\.review\.model: unknown field/);
  rejects((o) => {
    o.jobs.grade.model = "claude-opus-5-5";
  }, /jobs\.grade\.model: unknown field/);
  rejects((o) => {
    o.jobs.walkthrough.fallback_model = "claude-haiku-5";
  }, /unknown field/);
});

test("G31: checkModel allows only the exact pinned ID", () => {
  const p = loadPolicy(text);
  assert.deepEqual(checkModel(p, "claude-opus-5-5"), {ok: true});
  for (const id of [
    undefined,
    null,
    "",
    "opus",
    "claude-opus-latest",
    "claude-opus-4-7",
    "CLAUDE-OPUS-5-5",
    "claude-opus-5-5 ",
    42,
    ["claude-opus-5-5"]
  ]) {
    const r = checkModel(p, id);
    assert.equal(r.ok, false, String(id));
    assert.equal(r.reason, "model");
    assert.match(r.message, /claude-opus-5-5/);
  }
});

test("G31: checkModel also rejects an unknown or different returned model", () => {
  const p = loadPolicy(text);
  assert.equal(checkModel(p, null).ok, false);
  assert.equal(checkModel(p, "claude-opus-5-5-20261201").ok, false);
});

test("G31: checkModel refuses a policy object that was not validated", () => {
  const r = checkModel({model: "claude-sonnet-5"}, "claude-sonnet-5");
  assert.equal(r.ok, false);
  assert.equal(r.reason, "model");
});

test("G31: claude_args must pass exactly --model claude-opus-5-5 and no fallback", () => {
  const p = loadPolicy(text);
  assert.deepEqual(checkClaudeArgs(p, ["--model", "claude-opus-5-5"]), {ok: true});
  assert.deepEqual(checkClaudeArgs(p, "--max-turns 4 --model claude-opus-5-5"), {ok: true});
  assert.deepEqual(checkClaudeArgs(p, ["--model=claude-opus-5-5"]), {ok: true});
  const bad = [
    [],
    "",
    "--max-turns 4",
    "--model",
    "--model opus",
    "--model claude-opus-4-7",
    "--model=claude-sonnet-5",
    "--model claude-opus-5-5 --model claude-opus-5-5",
    "--model claude-opus-5-5 --fallback-model claude-sonnet-5",
    "--model claude-opus-5-5 --fallback-model=claude-sonnet-5",
    ["--model", "claude-opus-5-5", "--fallback-model", "claude-opus-5-5"]
  ];
  for (const args of bad) {
    const r = checkClaudeArgs(p, args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.reason, "model");
  }
});

// Jobs.

test("a missing job is rejected", () => {
  for (const kind of JOB_KINDS) {
    rejects(
      (o) => {
        delete o.jobs[kind];
      },
      new RegExp(`jobs\\.${kind}: required`)
    );
  }
});

test("an unknown or parked job kind is rejected", () => {
  rejects((o) => {
    o.jobs.shepherd = {...o.jobs.grade};
  }, /jobs\.shepherd: unknown job/);
  rejects((o) => {
    o.jobs["drift-scan"] = {...o.jobs.grade};
  }, /jobs\.drift-scan: unknown job/);
  rejects((o) => {
    o.jobs.Grade = {...o.jobs.grade};
  }, /jobs\.Grade: unknown job/);
});

test("every job cap field is required and must be a positive integer", () => {
  for (const field of ["input_tokens", "cache_read_tokens", "output_tokens", "turns", "minutes"]) {
    rejects(
      (o) => {
        delete o.jobs.grade[field];
      },
      new RegExp(`jobs\\.grade\\.${field}: required`)
    );
    rejects(
      (o) => {
        o.jobs.grade[field] = 0;
      },
      new RegExp(`jobs\\.grade\\.${field}: must be a positive integer`)
    );
    rejects(
      (o) => {
        o.jobs.grade[field] = -1;
      },
      new RegExp(`jobs\\.grade\\.${field}`)
    );
    rejects(
      (o) => {
        o.jobs.grade[field] = 1.5;
      },
      new RegExp(`jobs\\.grade\\.${field}`)
    );
    rejects(
      (o) => {
        o.jobs.grade[field] = "4";
      },
      new RegExp(`jobs\\.grade\\.${field}`)
    );
  }
  rejects((o) => {
    delete o.jobs.grade.usd;
  }, /jobs\.grade\.usd: required/);
  rejects((o) => {
    o.jobs.grade.usd = 0;
  }, /jobs\.grade\.usd: must be a positive/);
  rejects((o) => {
    o.jobs.grade.usd = "0.60";
  }, /jobs\.grade\.usd/);
});

test("a job dollar cap must equal the worst case of its token caps", () => {
  rejects((o) => {
    o.jobs.grade.usd = 0.59;
  }, /jobs\.grade\.usd: must equal the token worst case \$1\.000000/);
  rejects((o) => {
    o.jobs.review.usd = 2;
  }, /jobs\.review\.usd/);
  rejects((o) => {
    o.jobs.walkthrough.output_tokens = 60000;
  }, /jobs\.walkthrough\.usd/);
});

test("dollar amounts finer than a microdollar are rejected", () => {
  rejects((o) => {
    o.limits.pr_usd = 20.0000001;
  }, /limits\.pr_usd: at most 6 decimal places/);
});

test("a job cap above the PR or day limit is rejected", () => {
  // $20 new input + $0.002 cache reads + $1.998 output = $22, above the $20 PR limit.
  rejects((o) => {
    o.jobs.walkthrough = {
      usd: 22,
      input_tokens: 4_000_000,
      cache_read_tokens: 10_000,
      output_tokens: 99_900,
      turns: 40,
      minutes: 30
    };
  }, /jobs\.walkthrough\.usd: must not exceed limits\.pr_usd/);
});

// Pricing.

test("unpriced or unsupported price modes are rejected", () => {
  for (const mode of ["batch", "priority", "regional", "fast", "Standard", "", null]) {
    rejects((o) => {
      o.pricing.mode = mode;
    }, /pricing\.mode: must be standard/);
  }
  for (const ttl of ["1h", "60m", "", null]) {
    rejects((o) => {
      o.pricing.cache_writes = ttl;
    }, /pricing\.cache_writes: must be 5m/);
  }
  rejects((o) => {
    o.pricing.cache_write_1h = 10;
  }, /pricing\.cache_write_1h: unknown field/);
  rejects((o) => {
    o.pricing.meter_usd_per_million.cache_write_1h = 10;
  }, /unknown field/);
});

test("every price is required and positive", () => {
  for (const field of ["input", "cache_read", "output"]) {
    rejects(
      (o) => {
        delete o.pricing.reserve_usd_per_million[field];
      },
      new RegExp(`reserve_usd_per_million\\.${field}: required`)
    );
    rejects(
      (o) => {
        o.pricing.reserve_usd_per_million[field] = 0;
      },
      new RegExp(`reserve_usd_per_million\\.${field}`)
    );
  }
  for (const field of ["input", "cache_write_5m", "cache_read", "output"]) {
    rejects(
      (o) => {
        delete o.pricing.meter_usd_per_million[field];
      },
      new RegExp(`meter_usd_per_million\\.${field}: required`)
    );
  }
});

test("reserve prices must cover metered prices", () => {
  rejects((o) => {
    o.pricing.reserve_usd_per_million.input = 4.5;
  }, /reserve_usd_per_million\.input: must be at least/);
  rejects((o) => {
    o.pricing.meter_usd_per_million.output = 25;
  }, /reserve_usd_per_million\.output: must be at least/);
  rejects((o) => {
    o.pricing.meter_usd_per_million.cache_read = 0.3;
  }, /reserve_usd_per_million\.cache_read: must be at least/);
});

// Limits.

test("every limit is required", () => {
  for (const field of Object.keys(raw().limits)) {
    rejects(
      (o) => {
        delete o.limits[field];
      },
      new RegExp(`limits\\.${field}: required`)
    );
  }
});

test("limit values are range checked", () => {
  rejects((o) => {
    o.limits.outside_contributor_before_approval_usd = 1;
  }, /must be 0/);
  rejects((o) => {
    o.limits.automatic_retries = 2;
  }, /limits\.automatic_retries: must be 0 or 1/);
  rejects((o) => {
    o.limits.concurrent_jobs = 0;
  }, /limits\.concurrent_jobs: must be a positive integer/);
  rejects((o) => {
    o.limits.concurrent_jobs = 2.5;
  }, /limits\.concurrent_jobs/);
  rejects((o) => {
    o.limits.quiet_period_minutes = -1;
  }, /limits\.quiet_period_minutes/);
  rejects((o) => {
    o.limits.automatic_grades_per_pr = 0;
  }, /limits\.automatic_grades_per_pr/);
  rejects((o) => {
    o.limits.pr_usd = -5;
  }, /limits\.pr_usd/);
  rejects((o) => {
    o.limits.day_usd = 400;
  }, /limits\.day_usd: must not exceed limits\.month_usd/);
  rejects((o) => {
    o.limits.pr_usd = 31;
  }, /limits\.pr_usd: must not exceed limits\.day_usd/);
  rejects((o) => {
    o.limits.extra = 1;
  }, /limits\.extra: unknown field/);
});

// Shape.

test("unknown versions and top-level fields are rejected", () => {
  rejects((o) => {
    o.version = 2;
  }, /version: must be 1/);
  rejects((o) => {
    delete o.version;
  }, /version: required/);
  rejects((o) => {
    o.enabled = true;
  }, /enabled: unknown field/);
});

test("all problems are reported together", () => {
  rejects((o) => {
    o.model = "opus";
    o.version = 2;
    delete o.jobs.grade;
  }, /version[\s\S]*model[\s\S]*jobs\.grade/);
});

test("loadPolicy rejects text that is not a policy", () => {
  for (const bad of ["", "null", "- a\n- b", "not: [valid", "model: a\nmodel: b\n"]) {
    assert.throws(() => loadPolicy(bad), PolicyError, JSON.stringify(bad));
  }
  assert.throws(() => loadPolicy(42), PolicyError);
});

test("validatePolicy rejects non-objects", () => {
  for (const bad of [null, undefined, [], "x", 1]) {
    assert.throws(() => validatePolicy(bad), PolicyError);
  }
});

test("the policy uses plain YAML only", () => {
  // A timestamp or other non-core tag must not sneak in as a value type.
  assert.throws(
    () => loadPolicy(text.replace("version: 1", 'version: !!js/undefined ""')),
    PolicyError
  );
});
