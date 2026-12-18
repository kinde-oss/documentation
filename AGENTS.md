# Agent guidelines for this repository

This file gives instructions to AI coding agents (Claude Code, Cursor, Codex
and others) working in this repo. Human contributors can ignore it.

## Agent commands and skills

- **`docs-pr-label`** chooses and applies the review-level label (`lv1` to
  `lv6`) on docs PRs, following the PR Review Levels in the Docs external
  writer handbook. The level measures risk, and a fresh `product-code-checked`
  or `sdk-code-checked` label lowers it, but only when a member of the allowed
  team added it (`giants-kinde` for product, `sdk-engineers` for SDK). Those
  two labels are applied by a companion skill in the kinde product repo, not
  here. Dependabot PRs are out
  of scope. When asked to label docs PRs or set review levels, follow
  `.claude/skills/docs-pr-label/SKILL.md`.
  - Claude Code: `/docs-pr-label`, from `.claude/skills/docs-pr-label/`
  - Cursor: `/docs-pr-label`, from `.cursor/commands/docs-pr-label.md`
  - Codex, Gemini CLI and other agents that read `.agents/skills/`:
    `.agents/skills/docs-pr-label` links to the Claude Code folder.
- **Edit both sides together.** The Claude Code skill and the Cursor command
  each carry a `<!-- Keep in sync with ... -->` comment pointing at the other.
  Their bodies match apart from the YAML frontmatter and the `## Usage` block.
