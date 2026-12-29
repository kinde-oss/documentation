// The live policy with the grade caps these suites do their sums in ($0.60 a
// run), so tuning the live grade caps never changes a ledger test.
import {readFileSync} from "node:fs";

const live = readFileSync(new URL("../../../../.github/docs-ai-policy.yml", import.meta.url), "utf8");
const caps = {usd: "0.60", input_tokens: 80000, cache_read_tokens: 400000, output_tokens: 6000, turns: 4, minutes: 5};
const block = Object.entries(caps).map(([k, v]) => `    ${k}: ${v}\n`).join("");
export const POLICY_TEXT = live.replace(/^  grade:\n(?:    .*\n)+/m, `  grade:\n${block}`);
if (!POLICY_TEXT.includes(`  grade:\n${block}`)) throw new Error("the policy has no grade job");
