---
name: docs-pr-label
description: Choose and apply labels on Kinde documentation PRs (kinde-oss/documentation), following the PR Review Levels in the Docs external writer handbook. It makes two separate calls for each PR. One is the review level (lv1 to lv5). The other is `product-code-checked`, meaning the PR references the Kinde product code and that code backs up the doc change, spot-checked against the local kinde repo. It proposes both with reasons, applies them once the user confirms, and asks about `urgent` rather than guessing. Use when asked to "label the docs PRs", "set review levels", "which docs PRs are missing a level", "what level is PR 890", "add lv labels", "was this checked against the product code", "add product-code-checked", "triage docs PRs by review effort", or when a docs PR has no lv label or more than one. Not for reviewing the content of a PR.
---

<!-- Keep in sync with .cursor/commands/docs-pr-label.md (minus YAML frontmatter and the Usage block). -->

# Docs PR review-level labels

Every docs PR in `kinde-oss/documentation` should carry exactly one review-level
label, so reviewers spend the right effort on it. Separately, a PR whose content
was checked against the Kinde product code carries `product-code-checked`. Then
reviewers know the technical content is verified and can focus on language.
This skill makes both calls for each PR from its diff and description, shows
the user, and applies them once they confirm.

The rules come from the **PR Review Levels** section of the Docs external writer
handbook in Notion
(https://app.notion.com/p/kinde/Docs-external-writer-handbook-2a0d97b0d2058063b1f3c41e977c38a1).
If the user says the levels have changed, fetch that page and follow it over
the table below. The `giant-review-queue` skill, where installed, reads the
same labels to sort the review queue, so labels set here show up there.

## Usage

**Invoke:** `/docs-pr-label`, optionally with PR numbers (`/docs-pr-label 890 891`),
or ask to label the docs PRs.

**Needs:** `gh` signed in with access to kinde-oss/documentation, `jq`, and a
local clone of the kinde product repo for the product-code check.

**Cursor equivalent:** `/docs-pr-label` in `.cursor/commands/docs-pr-label.md`. Keep
both files in sync when editing.

## 1. Gather the facts

Run the facts script from the repo root:

```bash
.claude/skills/docs-pr-label/scripts/pr-facts.sh [--repo owner/repo] [--all] [PR ...]
```

It needs `gh` (signed in, with access to the repo), `jq` and `git`.

- **No PR numbers:** every open, non-draft PR that has no lv label or more than one.
- **PR numbers** (`890 891` or `#890`): exactly those PRs, whatever their labels.
- `--all`: with no numbers, also include PRs that already have one level, to audit them.
- `--repo`: defaults to `kinde-oss/documentation`.

Set `R` to the repo the facts came from, `kinde-oss/documentation` unless you
passed `--repo`, and use it for every later command: the diff, the label
changes and the final check. Never mix reports from two repos in one proposal.

The script only reads. For each PR it prints the head commit, the files (status, +/- lines), the
number of doc pages, new pages, SDK pages, heading, step, image and link lines
changed, third-party products mentioned, the current labels, the start of the
PR body and a **starting point** level. The starting point is a mechanical hint.
Decide the level yourself using the rules below.

It also prints a **product code evidence** block for each PR. See step 3 for
how to read it. The block checks against `origin/master` in a local clone of
the kinde product repo. The script uses the first of these that exists:

1. `KINDE_REPO`, if set
2. the kinde clone the script itself sits in, or the one you run it from
3. a `kinde` folder next to the documentation clone (or next to the repo you
   run it from)
4. `~/Kinde-codebases/kinde`

The header names the clone and commit it used. Call that folder `$KINDE_REPO`
below. Don't fetch it yourself. If the clone is more than a few days old, or
cited commits are missing from it, tell the user to run
`git -C "$KINDE_REPO" fetch origin` and re-run the script. With no kinde clone,
the block lists the references without checking them, and the label can't be
proposed.

Read the diff (`gh pr diff N --repo "$R"`) whenever the facts
alone don't settle it. Usually that means lv1 vs lv2, lv1 vs lv3, or whether a
third-party product mention means the reader has to follow that product's own
console. Skip the full diff for PRs over ~500 lines and judge from the facts,
the body and the headings.

## 2. Pick the level

| Level | What it covers | Review needed |
|---|---|---|
| `lv1` | Small, low-risk changes | Quick check of language and voice |
| `lv2` | More significant changes to a single doc | Read through to make sure it's logical |
| `lv3` | Several linked changes across docs | Check all changes are consistent and in sync |
| `lv4` | SDK changes | Review by an SDK engineer |
| `lv5` | New, complex or externally dependent docs | Full human walkthrough in the product |

**If a PR fits more than one level, use the higher one.** The handbook prefers
over-review to under-review.

Work down this list. The first rule that matches gives the level:

1. **lv5**: the PR adds a new doc page (`starting point: lv5 (new doc page)`) for
   a feature or flow. It also gets lv5 when readers must follow steps in a
   third-party product's console or docs: Google Cloud OAuth setup, Entra or
   Okta SAML, Apple Developer, a Cloudflare or Vercel deploy guide, or a
   tutorial pinned to another tool's version. Large rewrites that need a fresh
   baseline also count. Mentioning Stripe or another product in passing doesn't
   count. The test is whether the reader works in that product.
2. **lv4**: the PR changes SDK pages (`src/content/docs/developer-tools/sdks/`)
   or code samples, methods or setup steps for an SDK anywhere. A typo, broken
   link or formatting fix that changes nothing about what the code or steps say
   can drop to lv1. Anything that changes a technical claim stays lv4, even a
   one-line edit.
3. **lv3**: several doc pages change together and must stay in sync. Examples:
   renaming a feature or concept, changing which plan includes a feature across
   pages, restructuring a section where pages move or merge, an overhaul of one
   area (all the SMTP pages). Several pages that each get the same mechanical
   fix (typo, broken link, screenshot swap) are lv1, not lv3.
4. **lv2**: one doc page changes in a way that affects its logic. That covers
   reordered headings or sections, rewritten or changed steps, or a new section.
5. **lv1**: nothing about the process or instructions changed. Typical lv1
   changes are new screenshots after a UI change, an updated label or button
   name, typos, broken links, and layout or formatting fixes.

Files outside the docs pages (CI, config, site components, package files)
aren't covered by the handbook. Propose lv1 for a small tooling change and say
the handbook doesn't cover it. Propose lv2 or higher when a change alters how
pages render or navigate, and explain why.

### How `product-code-checked` affects the level

The handbook says a PR checked against the product code usually becomes lv1,
because only its language needs review. That applies only when step 3 finds
the label supported: it reads **keep** or **add**. An existing label that the
evidence doesn't support (**remove?**) never lowers the level. Pick the level
as if the label weren't there, whether or not the user keeps it. When the label
is supported:

- **Changes to existing pages about the Kinde product:** propose lv1, and say
  the label is why.
- **lv4 stays lv4.** SDK code isn't the product code.
- **lv5 stays lv5** for new pages and third-party steps. The product code
  doesn't verify another product's console, and a new page still needs a
  walkthrough.
- **lv3 stays lv3** when several pages must stay in sync. The label verifies
  the facts, not whether the pages agree with each other.

### `urgent`

Only the user knows whether a PR is time-sensitive (a sales opportunity or a
customer blocker). Never add it from the diff. If the body mentions a customer,
a deal or a deadline, point that out when you ask.

## 3. Decide `product-code-checked`

This is a separate label from the level. It says the doc change references the
Kinde product code and that code backs it up. Decide it for every PR, whether
or not it already has the label, from the evidence block:

```
product code evidence:
  claim in body: product code yes, SDK source no
  cited files: 7/7 found in kinde
  cited commits: 2/2 found
  bold UI terms in added lines found in kinde app/: 11/12; not found: "Business settings"
```

- **claim in body:** whether the description says the content was checked or
  verified against the Kinde product code or repo. "SDK source" is tracked
  separately because SDK code isn't the product code.
- **cited files / commits:** the kinde repo paths and commit SHAs the
  description quotes, and how many exist in the local clone. A path cited
  without its full folder can only be matched by name. The script lists it as
  **matched by name only**: open it and check it's the file the PR means.
- **bold UI terms:** the bold button, menu, page and setting names the PR adds,
  split into steps for paths like "Settings > Billing". It also counts how many
  appear in the kinde `app/` code, including translation strings in
  `app/schema`. Terms the PR adds but the product doesn't have are the best
  sign of a doc that isn't checked, or that describes an unreleased feature.

Propose **`product-code-checked`** only when all three hold:

1. The PR references the product code: the description cites kinde files or
   commits, or names the exact product behaviour it checked. A general "I
   checked this" without references isn't enough.
2. The references hold up: the cited files and commits exist (missing ones only
   because the clone is stale don't count against it), and they relate to what
   the doc page changes.
3. The doc agrees with the code: nearly all the bold UI terms are found. Look
   up any that aren't (`git -C "$KINDE_REPO" grep -n -F "<term>"
   origin/master -- app`, or a near spelling). Read the cited files for the one
   or two claims that matter most, such as a step, a default value or a plan
   gate, and confirm the code says the same.

When evidence is partial, don't propose the label. Say what's missing ("cites
no product code", "3 of 12 UI terms not in the product, maybe unreleased") so
the author can add references or fix the page. Also flag a PR that **has** the
label but whose evidence doesn't support it. Propose removing the label only if
the user agrees.

Wording checked against the **SDK** source is good evidence for an lv4 PR, but
it doesn't earn this label. Mention it in the reason.

Who may apply this label is still being decided, so always confirm it with the
user, even when the evidence is clear.

## 4. Confirm with the user

Present a table, one row per PR:

| PR | Title | Level now → proposed | Why | Product code checked | Evidence |
|---|---|---|---|---|---|
| [#892](url) | View your Kinde plan | none → `lv1` | One page; lv2 lowered by product-code-checked | add | 7/7 files, 2/2 commits, 11/12 UI terms; spot-checked plan_details/index.roast |
| [#898](url) | Sign-in payment for unpaid invoices | none → `lv3` | 5 linked billing pages | no | No code cited; 8/12 UI terms not in product |

Keep each reason to one line and tie it to a rule ("one page, steps rewritten",
"16 pages change plan wording together"). The product-code column reads
**add**, **keep**, **no**, or **remove?** (it has the label but the evidence
doesn't support it). Under the table, list in one place:

- PRs where the call was close, and the other level considered
- PRs whose level depends on the product-code label (lv2 → lv1 if it is added)
- PRs whose description suggests `urgent`, and the evidence
- PRs that already have a level you would change, with the reason

Then ask for confirmation, with the question tool if your agent has one and
in chat otherwise. Never apply labels before the user confirms. For one PR, offer **Apply
`lvN` (Recommended)**, the neighbouring level, and **Skip**. For several PRs,
offer **Apply all as proposed (Recommended)**, **Let me change some first** and
**Cancel**. If the user picks a change, take their edits as free text ("891 lv1,
898 lv5, 879 urgent, 892 no product-code") and show the final list once more
before applying. If they decline a product-code label that the level depended
on, or it ends up off for any reason, put the level back up (usually lv2).
Recompute the level from the final label decisions before applying.

Leave a PR that already has exactly one level alone unless the user named it or
asked for an audit (`--all`). Even then, change the level only when they confirm.

## 5. Apply

The user confirmed labels for the PR as it was when the script ran. Before
writing anything, check that it hasn't changed since:

```bash
gh pr view "$N" --repo "$R" --json headRefOid,labels \
  --jq '{head: .headRefOid, labels: [.labels[].name]}'
```

If the head commit differs from the `head:` line in the facts, new commits
arrived after the assessment. Skip that PR, re-run the script for it, and ask
again. If its labels changed (someone else set a level or the product-code
label), skip it and show the user the new labels before doing anything else.

For each PR that still matches, write in this order:

1. If the user agreed to remove `product-code-checked`, remove it first. An
   unsupported verification claim is the worst label to leave behind if the
   run stops partway, and the level never depends on it (step 2).
2. Add all the new labels in **one** call, so a level that depends on
   `product-code-checked` is never written without it. The response lists the
   PR's labels. Check that every label you added is in it.
3. Only then remove any other lv label, so the PR ends with exactly one.

```bash
# R is the repo from step 1.
# 1. Only when the user agreed to remove it:
gh api -X DELETE "repos/$R/issues/$N/labels/product-code-checked" --silent
# 2. Every confirmed label together, for example:
gh api -X POST "repos/$R/issues/$N/labels" \
  -f 'labels[]=lv1' -f 'labels[]=product-code-checked' --jq '[.[].name]'
# 3. For each other lv label on the PR, and only those:
gh api -X DELETE "repos/$R/issues/$N/labels/lv2" --silent
```

If the add fails, or its response is missing a label you added (for example
the repo has no such label), stop: leave the old level in place, change
nothing else on that PR and report it. Remove `product-code-checked` only when
the user agreed to. Add `urgent` only
when the user said so. Use the REST calls rather than `gh pr edit --add-label`, which can fail
on repos with classic project boards. Don't remove labels that aren't lv
labels, and don't comment on the PR, review it, request reviewers or ping
anyone.

Afterwards, re-read the head commit and labels with the same `gh pr view`
call as the check above, and report what was applied, linking each PR. If the
head commit moved while you were writing, say so: the labels landed on a newer
revision than the one assessed, so `product-code-checked` and the level need a
fresh look. Mention any PR that still has no level or more
than one, any PR where you held back `product-code-checked` and what it would
need, and any call that failed, with its error.

## Where this skill lives

The same skill is kept in three places. Change all three together:

- `.claude/skills/docs-pr-label/` in the documentation repo (kinde-oss/documentation)
- `.claude/skills/docs-pr-label/` in the kinde product repo (kinde/kinde)
- `~/.agents/skills/docs-pr-label/`, a personal install

In both repos, `.agents/skills/docs-pr-label` links to the `.claude` folder for
Codex, Gemini CLI and other agents that read `.agents/skills`, and
`.cursor/commands/docs-pr-label.md` is the Cursor command with the same steps.
