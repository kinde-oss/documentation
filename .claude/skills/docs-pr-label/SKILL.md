---
name: docs-pr-label
description: Choose and apply the review-level label (lv1 to lv6) on Kinde documentation PRs (kinde-oss/documentation), following the PR Review Levels in the Docs external writer handbook. The level measures risk. It starts from the diff (pages, steps, changes that could lock people out, expose data or cost money, plan and visibility changes, sibling PRs that must agree) and drops when a fresh `product-code-checked` or `sdk-code-checked` label, added by someone on the allowed team, shows the claims were verified against the code. It reports whether those labels are fresh, stale (the PR changed after the check) or unknown and who added them, flags internal product references in the public description or commit messages, skips Dependabot PRs, proposes levels with reasons, applies them once the user confirms, and asks about `urgent` rather than guessing. Use when asked to "label the docs PRs", "set review levels", "which docs PRs are missing a level", "what level is PR 890", "add lv labels", "is this label still right", "triage docs PRs by review effort", or when a docs PR has no lv label or more than one. The code-checked labels themselves come from a separate check, not from this skill. Not for reviewing the content of a PR.
---

<!-- Keep in sync with .cursor/commands/docs-pr-label.md (minus YAML frontmatter and the Usage block). -->

# Docs PR review-level labels

Every docs PR in `kinde-oss/documentation` should carry exactly one review-level
label, so reviewers spend the right effort on it. **The level is a measure of
risk**: how likely the PR is to tell a customer something wrong, and how much
it would cost them. A PR whose claims were verified against the code is less
risky, so it gets a lower level:

- **`product-code-checked`**: every claim the PR makes about Kinde product
  behaviour was checked against the Kinde product code at the PR's current
  head, and held up.
- **`sdk-code-checked`**: every claim about an SDK (code samples, methods,
  options, setup steps) was checked against that SDK's source at the version
  the page targets, and held up.

This skill doesn't add either label. A separate code check, run by the team
outside this repo, applies them after going through the PR claim by claim. This
skill reads them, checks they still describe the current revision and were added
by someone allowed to vouch for them, and sets the level from the diff and the
labels together.

**Only people on the allowed list can vouch for a code check.** GitHub lets
anyone with triage access add any label, so a label alone proves nothing. A
code-checked label counts only when the account that last added it is an
active member of the matching org team:

| Label | Allowed team |
|---|---|
| `product-code-checked` | `kinde-oss/giants-kinde` |
| `sdk-code-checked` | `kinde-oss/sdk-engineers` |

The script reads who added each label from the PR's timeline and checks the
team. `PRODUCT_CHECKERS_TEAM` and `SDK_CHECKERS_TEAM` override the team names.

The rules come from the **PR Review Levels** section of the Docs external writer
handbook in Notion
(https://app.notion.com/p/kinde/Docs-external-writer-handbook-2a0d97b0d2058063b1f3c41e977c38a1).
If the user says the levels have changed, fetch that page and follow it over
the table below. The `giant-review-queue` skill, where installed, reads the
same labels to sort the review queue, so labels set here show up there.

**Dependabot PRs are out of scope.** They're handled elsewhere. The script
skips them, and you shouldn't propose a level for one even if the user names it.
Say it was skipped.

## Usage

**Invoke:** `/docs-pr-label`, optionally with PR numbers (`/docs-pr-label 890 891`),
or ask to label the docs PRs.

**Needs:** `gh` signed in with access to kinde-oss/documentation, `jq`, and a
local clone of the product repo for the UI-term hint and the
internal-reference check.

**Cursor equivalent:** `/docs-pr-label` in `.cursor/commands/docs-pr-label.md`. Keep
both files in sync when editing.

## 1. Gather the facts

Run the facts script in this skill's `scripts` folder. In the documentation
repo that's, from the repo root:

```bash
.claude/skills/docs-pr-label/scripts/pr-facts.sh [--repo owner/repo] [--all] [PR ...]
```

It needs `gh` (signed in, with access to the repo), `jq` and `git`.

- **No PR numbers:** every open, non-draft PR that has no lv label or more than one.
- **PR numbers** (`890 891` or `#890`): exactly those PRs, whatever their labels.
- `--all`: with no numbers, also include PRs that already have one level, to audit them.
- `--repo`: defaults to `kinde-oss/documentation`.
- Dependabot PRs are always skipped.

Set `R` to the repo the facts came from, `kinde-oss/documentation` unless you
passed `--repo`, and use it for every later command: the diff, the label
changes and the final check. Never mix reports from two repos in one proposal.

The script only reads. For each PR it prints:

- the head commit, the labels, when the current level was set, and the
  **level history**: each lv label added (+) or removed (-), when and by whom
- **code-checked labels**: `product-code-checked` and `sdk-code-checked`, when
  each was added and at which commit, whether the PR changed after it
  (**fresh**, **STALE** or **UNKNOWN**), and who added it and whether they're
  on the allowed list
- the files (status, +/- lines), doc pages, new pages, SDK pages, and heading,
  step, image and link lines changed
- **risk wording**: changed doc lines about money (charges, refunds, credits,
  proration, invoices, trials), permissions (roles, who can view or edit) and
  irreversible actions (delete, can't be undone)
- **access features**: SSO, SAML, SCIM, directory sync, provisioning, MFA,
  passkeys, enterprise connections, passwords, sessions, tokens, API keys,
  secrets, custom domains and data regions in changed doc lines, plus wording
  about losing access
- third-party products mentioned
- **related PRs**: the same author's PRs from 14 days either side that change
  pages in the same doc folder, and PRs the description references
- a **starting point** level, which is only a mechanical hint
- a **public-repo check**: internal product references in the description or
  commit messages, and how many bold UI terms the PR adds exist in the product

The public-repo check uses the default branch of a local clone of the product
repo. Set `KINDE_REPO` to that clone's path. The script reads what counts as
internal from the clone, so nothing about the product code is written in this
repo. Keep it that way when you edit this skill. If `KINDE_REPO` isn't set, the
header says so, UI terms aren't checked and only commit hashes named as such are
flagged.

The header names the clone and commit it used. Don't fetch it yourself. If it's
more than a few days old, tell the user to run
`git -C "$KINDE_REPO" fetch origin` and re-run the script.

Read the diff (`gh pr diff N --repo "$R"`) whenever the facts alone don't settle
it. Usually that means lv1 vs lv2, lv1 vs lv3, whether it's a
risky change (rule 2) or a plan or visibility change (rule 4), or whether a
third-party product mention means the reader has to follow that product's own
console. Skip the full diff for PRs over ~500 lines and judge from the facts,
the body and the headings.

## 2. Pick the base level from the diff

| Level | What it covers | Review needed |
|---|---|---|
| `lv1` | Small, low-risk changes | Quick check of language and voice |
| `lv2` | More significant changes to a single doc | Read through to make sure it's logical |
| `lv3` | Several linked changes across docs, and any change to what a plan includes, a plan limit or who can see something | Check all changes are consistent and in sync |
| `lv4` | SDK changes | Review by an SDK engineer |
| `lv5` | New docs, docs that depend on another product, and changes where a mistake could lock people out, expose data or cost money | Recorded walkthrough in the product, reviewed by a giant |
| `lv6` | Very complex changes, and risky ones that can't be tried in a test business | A named person verifies every step by hand |

**Grade what the PR changes, not how easy it is to check.** A big change that's
easy to check is still a big change. Pick the base level as if neither
code-checked label existed. Step 3 lowers it.

**If a PR clearly fits more than one level, use the higher one.** If you're
unsure between two levels from lv1 to lv4, use the higher one. Don't use lv5 or
lv6 just because you're unsure: lv5 for risk needs a harm you can name (rule 2),
and between lv5 and lv6 use lv5. Name the other level as the close call.

Work down this list. The first rule that matches gives the level:

1. **lv6**: a recording isn't enough, and one named person has to verify every
   step by hand. Any of these puts a PR here:
   - It's a **risky change** (rule 2), and the main thing it changes can't be
     tried safely in a test Kinde business. Being hard to undo, or needing a
     paid plan, isn't enough on its own.
   - The steps need something a walkthrough in a test Kinde business can't do:
     a physical device, a native app build, an enterprise identity provider
     tenant (Entra ID, Okta) or a real payment. #865 is the reference case: it
     changes two pages, enabling a SCIM directory removes access from every
     member the identity provider hasn't provisioned, and checking it needs an
     Entra ID or Okta tenant.
   - A new feature or flow is documented across many pages at once.
   - Someone raised the PR to lv6: the `level history` line shows lv6 added
     after a lower level, as on #865.
2. **lv5**: any of these puts a PR here:
   - **It's a risky change**, however small the diff: it adds or changes a step,
     setting, default, warning or consequence, and a reader who follows the page
     as written would be locked out (or lock others out), expose data, lose data
     or be charged money if the page is wrong. The harm must follow directly from
     that mistake. Name it in the reason. If you can't, use rules 3 to 6.

     Being about sign-in, access, security, data or money isn't enough on its
     own. These take their normal level even on those topics:
     - a renamed button, a new screenshot or a new menu path
     - a description of what a page, log or report shows
     - which plan includes a feature, or a plan limit (at least lv3, rule 4)
     - who can see or open something, when no step grants or removes access (at
       least lv3, rule 4)
     - a clearer explanation of behaviour that no step or setting depends on

     Two kinds of statement are always risky changes, even with no step: how
     something is priced, counted for billing, charged or refunded, and what
     cancelling, deleting or suspending does to a customer's data, access or
     bill. Steps that grant access or handle secrets usually are too. Judge the
     words that changed, not the page's title.

     An SDK change is rule 3 (lv4) even when it's about sign-in or tokens,
     because an SDK engineer is the right reviewer. That includes the usual Kinde
     setup the SDK needs: creating the application, copying its keys, adding
     callback and logout URLs, and turning on a sign-in method. The PR gets lv5
     or lv6 only when it also makes a risky change that isn't part of setting up
     that SDK.

     The `risk wording` and `access features` lines list some of the terms
     found, and an `lv5?` or `lv6?` starting point is a hint. They miss some
     topics, so read the changed lines.
   - The PR adds a new doc page (`starting point: lv5 (new doc page)`) for a
     feature or flow.
   - Readers must set something up in a third-party product for the steps to
     work: Google Cloud OAuth setup, Apple Developer, a Cloudflare or Vercel
     deploy guide, or a tutorial pinned to another tool's version. Entra and
     Okta setup is lv6, because it needs a tenant. The test is whether the
     reader configures that product as part of the steps. Mentioning Stripe or
     another product in passing doesn't count. Nor does sending readers to
     another company's help page, status page, report form or support, for
     example to ask Google to review a domain it flags as dangerous. Grade
     those changes by the other rules, as you would any other link.
   - It's a large rewrite that needs a fresh baseline. A large rewrite of an SDK
     page is rule 3 (lv4).
3. **lv4**: the PR changes SDK pages (`src/content/docs/developer-tools/sdks/`)
   or code samples, methods or setup steps for an SDK anywhere. A typo, broken
   link or formatting fix that changes nothing about what the code or steps say
   can drop to lv1. Anything that changes a technical claim stays lv4, even a
   one-line edit.
4. **lv3**: several doc pages change together and must stay in sync. Examples:
   renaming a feature or concept, restructuring a section where pages move or
   merge, an overhaul of one area (all the SMTP pages). Two linked pages are
   enough. Several pages that each get the same mechanical
   fix (typo, broken link, screenshot swap) are lv1, not lv3.
   **One overhaul split across PRs is still lv3.** When the related PRs line
   shows sibling PRs refreshing the same area (for example one PR per page in
   a folder), the pages still have to agree. Propose lv3 for each PR in the set
   whose change isn't mechanical, and name the siblings in the reason, so the
   reviewer checks it against them.
   **A plan or visibility change is at least lv3**, even one line on one page:
   the PR changes what the docs say about which plan includes a feature, a plan
   limit, or who can see or open something. A person always reads these, because
   a wrong one can lead a customer to buy the wrong plan or share something they
   didn't mean to. A renamed plan or button, or a typo fix that leaves the
   meaning the same, doesn't count.
5. **lv2**: one doc page changes in a way that affects its logic. That covers
   reordered headings or sections, rewritten or changed steps, or a new section.
   A risky change is rule 2 (lv5), and a plan or visibility change is rule 4
   (lv3), even when it's one line.
6. **lv1**: nothing about the process, instructions or claims changed. Typical
   lv1 changes are new screenshots after a UI change, an updated label or button
   name, typos, broken links, and layout or formatting fixes, on any topic.

Files outside the docs pages (CI, config, site components, package files)
aren't covered by the handbook. Propose lv1 for a small tooling change and say
the handbook doesn't cover it. Propose lv2 or higher when a change alters how
pages render or navigate, and explain why.

### `urgent`

Only the user knows whether a PR is time-sensitive (a sales opportunity or a
customer blocker). Never add it from the diff. If the body mentions a customer,
a deal or a deadline, point that out when you ask.

## 3. Lower the level for fresh code checks

A code-checked label lowers the level only when both of these hold:

- **It's fresh.** The `code-checked labels` line says `fresh`: the PR hasn't
  changed since the commit that was its head when the label was added. The
  script reads that commit from GitHub's push log, so a commit made before the
  check but pushed after it counts as a change. Merges from the base branch
  don't, unless they change the PR's own lines. Commits after a check are
  often exactly the corrections a reviewer needs to look at.
- **Someone allowed added it.** The line says `allowed (kinde-oss/<team>)`.

A **STALE** label lowers nothing. Propose **re-check** (run the code check
again) and, if the user agrees, removing the label so the PR doesn't advertise a
check it no longer has.

**Freshness UNKNOWN** lowers nothing in this run: the script couldn't tell
which revision was checked, and the line says why. Propose **re-check**, but
don't propose removing the label. When the push log couldn't be read or a merge
couldn't be compared, re-run the script first.

A label marked **NOT ALLOWED** lowers nothing either. Whoever added it isn't
on the team for that label, so nobody on the list vouched for the claims.
Propose removing it and running the code check, which a team member has to
confirm.

When the line says **allowed: unknown**, the signed-in account can't read the
team, for example because it's outside the org. The label lowers nothing in
this run. Say so, and ask the user to re-run as an org member. Don't propose
removing it.

With fresh labels, lower the base level like this:

| Base level | Fresh `product-code-checked` | Fresh `sdk-code-checked` |
|---|---|---|
| `lv1` | `lv1` | `lv1` |
| `lv2` | `lv1` | no change (it covers SDK claims only) |
| `lv3` | `lv2`, but only when every related PR in the set is also freshly checked, or there are none. Otherwise `lv3` | no change |
| `lv4` | no change (product code doesn't verify an SDK) | the level the PR would get under rules 4 to 6 if it weren't an SDK change (`lv1`, `lv2` or `lv3`) |
| `lv5` | `lv5` | `lv5` |
| `lv6` | `lv6` | `lv6` |

- **lv5 and lv6 don't move.** Code doesn't verify another product's console, a
  new page still needs someone to walk through it in the product, and a
  high-risk change still needs a person to follow every step.
- **Plan and visibility changes never drop below lv3** (rule 4), whatever the
  labels say, so a person always reads them.
- **Both labels can apply.** An SDK page that also describes product behaviour
  (for example a dashboard setting the SDK reads) drops from lv4 with
  `sdk-code-checked`, then one more step with `product-code-checked`. With only
  one of the two, apply only that row.
- **One step at most per label.** A check verifies facts. It doesn't make a
  rewritten procedure easy to follow, so lv2 never drops below lv1 and lv3
  never below lv2.

Say in the reason which label lowered the level ("lv2 → lv1: fresh
product-code-checked").

### Public-repo check

The docs repo is public, so a PR must never cite product code. File paths,
function, variable, table and setting names, product commit hashes, links to the
product repo and code comments in a description or commit message expose how the
product is built, and GitHub keeps them in edit history and old commits. When
the facts show **INTERNAL REFERENCES**, or you see internal identifiers in the
body that the script can't detect, report the PR as **needs redaction**, with
what to remove. Redacting means editing the description, deleting old revisions
from its edit history and rewriting commit messages, so it's the user's call. On
a merged PR, rewriting the main branch is rarely worth it for a short hash: say
what's there and let the user decide. Never ask an author to add code references
as evidence. The code check's report stays private for this reason.

The **bold UI terms** count is a hint only. Terms the PR adds that the product
doesn't have suggest the page wasn't checked or describes an unreleased
feature. Mention it when several are missing, especially on a PR with a fresh
`product-code-checked`. Terms listed **in pieces** were found only in part:
the product builds them from a template and a value, so they usually exist.
Don't count them as missing.

## 4. Confirm with the user

Present a table, one row per PR:

| PR | Title | Level now → proposed | Why | Code checks | Public repo |
|---|---|---|---|---|---|
| [#1001](url) | Change your Kinde plan | none → `lv5` | One page, cancel steps changed, which is billing, so at least lv5 and product-code-checked lowers nothing | fresh product | clean |
| [#1002](url) | React SDK: refresh tokens | none → `lv2` | SDK sample changed (lv4); fresh sdk-code-checked, one page | fresh SDK | clean |

Keep each reason to one line and tie it to a rule ("one page, steps rewritten",
"16 pages rename a feature together", "lowered by fresh product-code-checked").
The code-checks column reads **fresh product**, **fresh SDK**, **fresh both**,
**stale: re-check, remove?**, **freshness unknown: re-check**, **not allowed:
added by @login, remove?**, **allowed unknown: re-run as an org member**, or
**none: needs a code check** when the level would drop if a check passed. Under
the table, list in one place:

- PRs that need redaction, with what to remove
- PRs whose code-checked label is stale or of unknown freshness, and what the
  script says came after it
- PRs whose code-checked label was added by someone not on the allowed list,
  and who added it
- PRs proposed as lv6, with the condition that put them there. Remind the user
  that a named verifier has to be assigned on each, and don't assign anyone
  yourself
- PRs that would drop a level if a code check passed
- sets of related PRs proposed as lv3, and the siblings. If the related PRs
  line says **INCOMPLETE**, say so and don't treat the PR as having no siblings
- PRs where the call was close, and the other level considered
- PRs whose description suggests `urgent`, and the evidence
- PRs that already have a level you would change, with the reason
- Dependabot PRs that were skipped

Then ask for confirmation, with the question tool if your agent has one and
in chat otherwise. Never apply labels before the user confirms. For one PR, offer **Apply
`lvN` (Recommended)**, the neighbouring level, and **Skip**. For several PRs,
offer **Apply all as proposed (Recommended)**, **Let me change some first** and
**Cancel**. If the user picks a change, take their edits as free text ("891 lv1,
898 lv5, 879 urgent, 892 keep product-code") and show the final list once more
before applying. If a code-checked label ends up removed, recompute the level
without it before applying.

Never propose lowering a level that someone raised. When the `level history`
line shows a higher lv label added after a lower one, keep the raised level
and name yours as the close call. A level the author set when opening the PR
can still go either way.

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
arrived after the assessment, and a code-checked label may now be stale.
Skip that PR, re-run the script for it, and ask again. If its labels changed
(someone else set a level or a code-checked label), skip it and show the user
the new labels before doing anything else.

For each PR that still matches, write in this order:

1. If the user agreed to remove a stale or not-allowed `product-code-checked`
   or `sdk-code-checked`, remove it first. An unsupported verification claim is
   the worst label to leave behind if the run stops partway.
2. Add the new level (and `urgent`, if the user said so) in **one** call. The
   response lists the PR's labels. Check that every label you added is in it.
3. Only then remove any other lv label, so the PR ends with exactly one.

```bash
# R is the repo from step 1.
# 1. Only when the user agreed to remove a stale or not-allowed check label:
gh api -X DELETE "repos/$R/issues/$N/labels/product-code-checked" --silent
# 2. The confirmed level, for example:
gh api -X POST "repos/$R/issues/$N/labels" -f 'labels[]=lv2' --jq '[.[].name]'
# 3. For each other lv label on the PR, and only those:
gh api -X DELETE "repos/$R/issues/$N/labels/lv1" --silent
```

If the add fails, or its response is missing a label you added, stop: leave
the old level in place, change nothing else on that PR and report it. Never
add `product-code-checked` or `sdk-code-checked` here: the code check does
that when it passes. Use the REST calls rather than `gh pr edit --add-label`,
which can fail on repos with classic project boards. Don't remove labels that
aren't lv labels or a stale or not-allowed code-checked label the user agreed
to remove, and
don't comment on the PR, review it, request reviewers or ping anyone.

Afterwards, re-read the head commit and labels with the same `gh pr view`
call as the check above, and report what was applied, linking each PR. If the
head commit moved while you were writing, say so: the labels landed on a newer
revision than the one assessed, so the level needs a fresh look. Mention any
PR that still has no level or more than one, any PR that needs redaction or a
re-check, and any call that failed, with its error.

## Where this skill lives

- `.claude/skills/docs-pr-label/` in the documentation repo (kinde-oss/documentation)
- `~/.agents/skills/docs-pr-label/`, a personal install. Keep it identical.

In the documentation repo, `.agents/skills/docs-pr-label` links to the `.claude`
folder for Codex, Gemini CLI and other agents that read `.agents/skills`, and
`.cursor/commands/docs-pr-label.md` is the Cursor command with the same steps.
The code check that applies the code-checked labels isn't in this repo.
