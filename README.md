# agy-self-evolve

English | [简体中文](README.zh-CN.md)

A **blank-slate, zero-daemon, self-evolving memory and skill synthesizer** plugin for **Google Antigravity**.

Unlike static `AGENTS.md` / `CLAUDE.md` files that go stale—or heavy background auto-memories that suffer from context rot and prompt-injection drift—`agy-self-evolve` starts completely blank for every user, passively learns your real coding style, recurring workflows, and CLI troubleshooting repairs as you work, and compiles mature patterns (with your approval) into compact rules, reusable `SKILL.md` skills, deterministic CLI tools, or staged safety hooks.

---

## Why `agy-self-evolve`?

| Pain Point in Existing Solutions | How `agy-self-evolve` Solves It |
|---|---|
| Static `AGENTS.md` starts empty or bloats endlessly | Ships a **blank slate** with `/evolve init` bootstrap and enforces a hard **`4,000-byte` cap** via `evolve_cli.mjs`. |
| Auto-memory turns one-off instructions into permanent rules | Splits bilingual clauses and filters temporary exceptions (`just this once`, `for now`, `一次性`, `先不要`). |
| Passive MCP memory is forgotten by the model on routine turns | Compact high-frequency habits stay in `rules/AGENTS.md`; notifications use `metadata.user_markdown` (**0 model tokens**). |
| External web pages can poison naive memory hooks | Strictly isolates `trust: "user_utterance"` from `trust: "untrusted_tool_trace"` and strips piped remote installs / API keys. |
| SQLite memory plugins fail inside restricted agent sandboxes | Uses pure lock-free UTF-8 JSONL + JSON + Markdown with **zero external npm or Python dependencies**. |
| Hard to learn each person's unique workflow | Dynamically normalizes user prompts into workflow skeletons across sessions—no hardcoded persona assumptions. |

---

## Quick Install

Requirements: **Node.js >= 18.18.0** and **Google Antigravity**.

### macOS / Linux

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git ~/.gemini/config/plugins/agy-self-evolve
```

### Windows (PowerShell)

```powershell
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git "$env:USERPROFILE\.gemini\config\plugins\agy-self-evolve"
```

### Verify Installation (Optional)

Run the built-in health check and automated test suite inside the cloned plugin directory:

```bash
node scripts/evolve_cli.mjs doctor
npm test
```

> **Using `nvm`, `fnm`, or Volta on Windows/macOS?** If GUI Antigravity cannot find `node` on its default `PATH`, run `node scripts/evolve_cli.mjs doctor --fix-node` once inside the installed folder to bind your exact Node binary path into `hooks.json` locally (do not commit that local path back to git).

---

## Slash Commands & CLI Tools

| Command | Purpose |
|---|---|
| `/evolve init` | Optional quick setup: scan existing `~/.claude/CLAUDE.md`, `~/.cursorrules`, or answer 3 short questions. |
| `/evolve` | Review habits observed `>= 3` times across `>= 2` sessions and synthesize rules, skills, scripts, or hooks. |
| `/evolve status` | Inspect `rules/AGENTS.md` byte budget, observation counts, and backup snapshots. |
| `/evolve undo` | Roll back the latest change to `rules/AGENTS.md` from automatic backups. |
| `/evolve export` / `import` | Export your learned rules and state to JSON for migrating to another machine. |

You can also invoke the deterministic CLI directly:

```bash
node scripts/evolve_cli.mjs --help
node scripts/evolve_cli.mjs status
node scripts/evolve_cli.mjs candidates
node scripts/evolve_cli.mjs ignore <key>
node scripts/evolve_cli.mjs reset --confirm
```

---

## How It Works (Architecture)

1. **`Stop` Hook (`scripts/run_hook.mjs`)**: Reads `lastUserInput` only (never web/tool outputs), splits bilingual clauses, drops local one-off exceptions, captures explicit durable preferences (`directive_rule`), and extracts normalized workflow skeletons (`workflow_motif`).
2. **`PostToolUse[run_command]` Hook (`scripts/run_hook.mjs`)**: Tracks failed command stems and pairs them only when the **same binary/script** succeeds within 8 steps with **mutated arguments** (automatically ignoring identical-command TDD test loops and stripping secrets or piped `curl | sh` commands).
3. **`SessionStart` Hook (`scripts/run_hook.mjs`)**: Checks the `<4KB` rule budget and emits a zero-model-token `metadata.user_markdown` banner once a pattern matures (`>= 3` hits across `>= 2` conversations).
4. **`/evolve` Skill + `scripts/evolve_cli.mjs`**: Presents candidates for human sign-off, enforces atomic backups, supports `--supersedes` rule replacement, and stages any synthesized `PreToolUse` hook in `"ask"` mode first.

---

## Privacy & Local Data

All observations, backups, and promoted keys stay strictly on your local disk under:

- `~/.gemini/antigravity/plugin_data/agy-self-evolve/` (or `$PLUGIN_DATA` when set by Antigravity).
- Nothing is transmitted to external servers.

---

## License

[MIT](LICENSE)
