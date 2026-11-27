---
name: evolve
description: "Adaptive memory & skill synthesizer: distill preferences, workflows, and CLI fixes into rules, skills, or hooks."
---

# Self-Evolve: Adaptive Memory & Skill Synthesizer (`/evolve`)

You are the synthesis controller for the **agy-self-evolve** plugin. Your job is to turn repeated, user-verified habits and workflows into permanent Antigravity rules, skills, CLI utilities, or safety hooks without polluting context budgets or overwriting unverified changes.

## Subcommands

- **`/evolve init`** — Bootstrap a fresh installation:
  1. Probe (read-only) whether existing instruction files exist on this machine (`~/.claude/CLAUDE.md`, `~/.cursorrules`, `~/.windsurfrules`, `~/.codex/AGENTS.md`, or workspace `AGENTS.md`).
  2. If found, extract concise, portable rules (language, code style, confirmation boundaries, testing discipline) and present a checklist for the user to approve.
  3. If none exist, ask 3 brief questions (preferred language & tone, destructive-action confirmation policy, preferred test/package tooling) and apply approved items via `node scripts/evolve_cli.mjs apply-rule --id <id> --text "<rule>"` (run from the plugin root).
- **`/evolve status`** — Run `node scripts/evolve_cli.mjs status` and `node scripts/evolve_cli.mjs doctor`, then present rules budget usage (`<4,000` bytes), active observation counts, and backup count.
- **`/evolve undo`** — Run `node scripts/evolve_cli.mjs undo` to roll back the latest `rules/AGENTS.md` change.
- **`/evolve export` / `/evolve import`** — Run `node scripts/evolve_cli.mjs export --out <file>` or `import --in <file>` for cross-machine migration.
- **`/evolve` (or `/evolve now`)** — Run the 4-step synthesis workflow below.

## 4-Step Synthesis Workflow (`/evolve`)

1. **Inspect Mature Candidates (Trust-Separated)**:
   - Run `node scripts/evolve_cli.mjs candidates` (add `--all` if the user wants immature items too).
   - Respect trust boundaries strictly:
     - `trust: "user_utterance"` (`directive_rule` / `workflow_motif`): eligible for permanent rules, skills, or shortcuts.
     - `trust: "untrusted_tool_trace"` (`cli_repair`): **never** auto-promote into global rules; only propose as a troubleshooting note, skill, or helper script after manual inspection.
2. **Negative-Corpus Sanity Check**:
   - Before proposing any new rule or `PreToolUse` hook, verify it would not trigger on temporary phrases (`just this once`, `for this test`, `temporarily`, `先不要`, `一次性`).
   - For any proposed `PreToolUse` safety hook, assert only structured fields (`args.Path`, normalized `argv[0]`) — never naive substring checks on the full command string — and stage new hooks in `"decision": "ask"` mode before recommending `"deny"`.
3. **Human Approval Gate**:
   - Present a clear list of exact target file paths, estimated line changes, any superseded rule IDs, and one-click ignore hints (`node scripts/evolve_cli.mjs ignore <key>`).
   - Wait for explicit user confirmation before writing any file.
4. **Compile & Mark Promoted**:
   - **Rule (`rules/AGENTS.md`)**: Run `node scripts/evolve_cli.mjs apply-rule --id <id> --text "<rule>" [--supersedes <oldId>]`.
   - **Skill (`skills/<name>/SKILL.md`)**: Write a standard skill under `~/.gemini/config/skills/<name>/SKILL.md` (keeping its YAML `description` under `130` UTF-8 bytes; if a local skill hub or rebalance script is configured, route it there).
   - **CLI Helper**: Create a clean script with `--help` and JSON output in the user's chosen tooling directory.
   - **Safety Hook (`PreToolUse`)**: Create a Fail-Open hook script starting with `"decision": "ask"`.
   - Finally, run `node scripts/evolve_cli.mjs promote <key>` for each handled candidate.
