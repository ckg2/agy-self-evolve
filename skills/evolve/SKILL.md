---
name: evolve
description: "S09 Adaptive memory & skill synthesizer (/evolve): distill habits into rules, skills, tools, hooks, or JEV reviews."
---

# Self-Evolve: Adaptive Memory & Skill Synthesizer (`/evolve`)

You are the synthesis controller for the **agy-self-evolve** plugin. Turn repeated, user-verified preferences and workflows into permanent Antigravity rules, skills, CLI utilities, or staged safety hooks without exceeding context budgets or dirtying git-tracked files.

## Path Resolution Rule (Critical)

`run_command` executes in the user's active workspace CWD, **not** inside the plugin directory. Always resolve `<plugin_dir>` as two directories above this `SKILL.md` file (`<plugin_dir>/skills/evolve/SKILL.md`) and invoke the CLI via its quoted absolute path:

```bash
node "<plugin_dir>/scripts/evolve_cli.mjs" <subcommand> [options]
```

*(If bare `node` is not on the workspace shell `PATH`, inspect `~/.gemini/antigravity/plugin_data/<dir>/node_path.txt` or use the host's configured Node binary.)*

## Subcommands

- **`/evolve init`** — Bootstrap preferences on a fresh or existing setup:
  1. Probe (read-only) existing instruction files (`~/.claude/CLAUDE.md`, `~/.cursorrules`, `~/.windsurfrules`, `~/.codex/AGENTS.md`, or workspace `AGENTS.md`).
  2. Run `node "<plugin_dir>/scripts/evolve_cli.mjs" presets` to list starter presets (`minimal-concise`, `fullstack-rigorous`, `security-auditor`), or offer a blank-slate 3-question quick Q&A.
  3. After user confirmation, apply via `apply-preset --name <preset>` or `apply-rule --id <id> --text "<rule>" [--trigger always_on|glob|model_decision|manual]`.
- **`/evolve status`** — Run `status` and `doctor` (if `status.localAdapters.skillHubBudgetCheck` is present, run it too) and report the `<4,000` byte always-on budget, hydrated `.local.md` counts, candidate counts, and backup health.
- **`/evolve dashboard`** — Render an inline interactive status widget:
  1. Run `node "<plugin_dir>/scripts/evolve_cli.mjs" dashboard-data` to obtain pure JSON.
  2. Follow the built-in `generative_ui` skill contract: use your native `write_file` tool (never a shell script) with `ArtifactMetadata` (`UserFacing: true`, `RequestFeedback: false`) to create a compact (`<= 420px` tall) self-contained `.html` file in the conversation artifact directory using `<script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>` and semantic theme tokens (`var(--foreground)`, `var(--muted-foreground)`, `var(--card-border)`, `var(--primary)` on a `bg-transparent` body).
  3. Embed it inline in your reply via `<agent-embed src="file:///<artifact_path>/evolve_dashboard.html"></agent-embed>`.
- **`/evolve boost-jev`** — One-command First-Principles + Socratic + Adversarial / JEV Review:
  1. Decompose the user's target problem from first principles, labeling every claim `[measured]`, `[contract]`, `[Jev judgment]`, or `[unknown]`.
  2. Pose multi-perspective Socratic challenges against hidden assumptions.
  3. If the `jev-decision-review` skill is available (or `status.localAdapters.jevJudgeCmd` is configured), read `jev-decision-review` and run calibrated blind evaluation + code-side composition; otherwise evaluate candidates across explicit weighted criteria with hard gates.
  4. Red-team your own recommendation and deliver a clear 3-part summary (model scores are narrow inputs, never execution authorization).
- **`/evolve undo`** — Run `node "<plugin_dir>/scripts/evolve_cli.mjs" undo` to restore the latest `profile.json` snapshot (automatically saving `redo.latest.json` so `redo` can reverse accidental rollbacks) and re-hydrate `rules/*.local.md`. Also supports `backups` and `restore-backup --file <name>`.
- **`/evolve prune`** — Run `node "<plugin_dir>/scripts/evolve_cli.mjs" prune` (dry-run by default) to inspect stale singletons, noisy banners, or obsolete single-shot false `directive_rule` entries; pass `--apply` only after user confirmation (backs up `observations.jsonl` automatically).
- **`/evolve rules`** — Run `rules` for per-rule UTF-8 byte breakdown, `set-trigger --id <id> --trigger model_decision|glob|always_on|manual` to free `<4,000` byte budget, or `marked` / `unignore <key>` to recover suppressed candidates.
- **`/evolve export` / `/evolve import`** — Run `export --out <file>` (sanitized by default) or `import --in <file>`.
- **`/evolve` (or `/evolve now`)** — Execute the 4-step synthesis workflow below.

## 4-Step Synthesis Workflow (`/evolve`)

1. **Inspect Candidates (Strict Trust Separation)**:
   - Run `node "<plugin_dir>/scripts/evolve_cli.mjs" candidates` (pass `--all` when inspecting incubating items; for `/evolve now`, you may also inspect the current session's `transcript.jsonl` read-only).
   - Enforce trust boundaries:
     - `trust: "user_utterance"` (`directive_rule` / `workflow_motif`): eligible for `always_on`, `glob`, `model_decision`, or `manual` rules, skills, or shortcuts.
     - `trust: "untrusted_tool_trace"` (`cli_repair`): **never** promote directly into global rules; propose only as a CLI wrapper script or troubleshooting skill after human code inspection.
2. **Deterministic Negative-Corpus Backtest**:
   - Run `node "<plugin_dir>/scripts/evolve_cli.mjs" backtest` (and `--pattern "<regex>"` when proposing any new matcher) to verify `0` false positives against temporary exception phrases (`just this once`, `for now`, `一次性`, `先不要`).
   - For any `PreToolUse` safety hook, match only structured arguments (`args.Path` prefix or normalized `argv[0]`) — never substring checks on raw command strings — and start in `"decision": "ask"` staging mode for 7 days before recommending `"deny"`.
3. **Human Approval Gate**:
   - List exact target file paths, estimated line delta, superseded rule IDs, and ignore commands (`ignore <key>`). Wait for explicit user approval before writing.
4. **Four Synthesis Destinations & Promotion**:
   - **Destination A — Rules (`profile.json` -> `rules/*.local.md`)**: Run `apply-rule --id <id> --text "<rule>" [--trigger always_on|glob|model_decision|manual] [--globs "<globs>"] [--description "<desc>"] [--supersedes <oldId>]` or `promote-to-rule --key <key> [--id <id>] [--text "<rule>"] [--trigger always_on|glob|model_decision|manual] [--globs "<globs>"] [--description "<desc>"] [--overwrite]` (keeps git-tracked `rules/AGENTS.md` clean, enforces strict pure-`user_utterance` allowlist and duplicate-ID conflict guard unless `--overwrite` is passed, blocks concrete secrets, and validates `<4,000` byte always-on and `<24,000` byte scoped limits before writing; if `localAdapters.userTraitsMirror` is configured, sync the preference note there too).
   - **Destination B — Domain Skill (`SKILL.md`)**: Author a `SKILL.md` with YAML `description` `< 130` UTF-8 bytes (if `localAdapters.skillHubSync` is configured, stage and run it to sink specialized skills into the vault with zero hot-layer bloat; otherwise place under `~/.gemini/config/skills/<name>/SKILL.md`).
   - **Destination C — CLI Tool**: Package repeated ad-hoc scripts into a standalone CLI with `--help` and pure JSON output (archive and register in `localAdapters.programsDir` when configured).
   - **Destination D — Standalone Plugin**: When bundling an MCP server + hooks + subagents as one toggleable unit, follow the built-in `plugin` skill under `~/.gemini/config/plugins/<name>/` and return `[<name>](customization://<dir>)`.
   - Finally, for candidates synthesized via Destinations B/C/D (or manual `apply-rule`), run `node "<plugin_dir>/scripts/evolve_cli.mjs" promote <key>` to record them in the ledger (`promote-to-rule` already records `mode: "promoted"` with `ruleId` atomically).
