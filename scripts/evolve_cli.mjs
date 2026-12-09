#!/usr/bin/env node
/**
 * Deterministic management CLI for agy-self-evolve v2.1.
 * Manages git-clean profile hydration (always_on / glob / model_decision / manual), cross-process locking,
 * atomic backups, undo, presets, negative-corpus backtesting, dashboard JSON, sanitized export/import, and doctor.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  MAX_RULES_BYTES,
  DEFAULT_STALE_DAYS,
  LOCAL_EXCEPTION_RE,
  getPaths,
  writeFileAtomicSync,
  withDataLock,
  readJsonSafe,
  writeJsonSafe,
  readMarkedLedger,
  writeMarkedLedger,
  createEmptyProfile,
  readProfile,
  readProfileChecked,
  normalizeAntigravityGlobs,
  slugifyRuleId,
  renderHydrationTargets,
  validateHydrationLimits,
  computeRuleByteBreakdown,
  inspectHydrationState,
  hydrateProfileToLocalRules,
  containsSecretValue,
  redactSecrets,
  isNoisyPasteOrBanner,
  isRuleDirectiveClause,
  handleStop,
  handlePostToolUse,
  aggregateCandidates,
} from "./run_hook.mjs";

const VALID_TRIGGERS = new Set(["always_on", "glob", "model_decision", "manual"]);
const CLI_VERSION = "2.1.0";
const REDO_FILE_NAME = "redo.latest.json";
const SAFE_BACKUP_RE = /^profile\.[A-Za-z0-9._-]+\.json$/;
const SAFE_PRESET_NAME_RE = /^[A-Za-z0-9_-]+$/;

function printHelp() {
  console.log(`agy-self-evolve CLI v${CLI_VERSION}

Usage:
  node "<plugin_dir>/scripts/evolve_cli.mjs" <command> [options]

Commands:
  --help                                         Show this help text
  status                                         Print read-only budget, hydration, ledger, and adapter status as JSON
  rules                                          List profile rules with per-rule UTF-8 byte breakdown
  candidates [--all]                             List mature (or all) candidate patterns as JSON
  apply-rule --id <id> --text <txt> [--trigger always_on|glob|model_decision|manual] [--globs <g>] [--description <d>] [--supersedes <oldId>]
                                                 Atomically add or replace a rule in profile.json & hydrate .local.md
  set-trigger --id <id> --trigger <always_on|glob|model_decision|manual> [--globs <g>] [--description <d>]
                                                 Switch an existing rule's trigger (e.g., demote always_on to free 4KB budget)
  remove-rule --id <id>                          Remove a rule by ID and prune its hydrated file
  promote-to-rule --key <key> [--id <id>] [--text <txt>] [--trigger ...] [--globs <g>] [--description <d>] [--overwrite]
                                                 Safely promote a user_utterance candidate into a real rule (blocks untrusted traces & accidental overwrite)
  presets                                        List built-in starter rule presets as JSON
  apply-preset --name <preset> [--merge]         Apply a built-in starter preset and hydrate .local.md
  hydrate                                        Force re-hydration of rules/*.local.md from profile.json
  backtest [--pattern "<regex>"]                 Run deterministic negative/positive corpus backtest
  dashboard-data                                 Emit read-only JSON payload for /evolve dashboard & sidecar UI
  backups                                        List restorable profile snapshots and redo availability
  undo                                           Restore the most recent profile.json snapshot (saves redo snapshot first)
  redo                                           Reverse the last undo operation safely
  restore-backup --file <name>                   Restore a specific snapshot from backups/ (backs up current state first)
  ignore <key>                                   Suppress a candidate key from future prompts
  unignore <key>                                 Remove a key from ignored/promoted ledger so it can surface again
  promote <key>                                  Mark a candidate key as promoted in the ledger
  marked                                         List ignored and promoted ledger entries with modes and timestamps
  prune [--stale-days <14>] [--apply]            Preview (default) or clean stale singleton/noise observations with backup
  export --out <file> [--include-observations]   Export sanitized profile & marked keys to a JSON bundle
  import --in <file>                             Import v1 or v2 JSON bundle into profile.json & hydrate
  reset --confirm                                Clear learned state and remove hydrated .local.md files
  doctor [--cache-node]                          Verify Node >=18.18, launchers, sidecar, manifests, budgets, and dataDir
`);
}

const VALUE_FLAGS = new Set([
  "--id",
  "--key",
  "--text",
  "--trigger",
  "--globs",
  "--description",
  "--supersedes",
  "--name",
  "--file",
  "--stale-days",
  "--pattern",
  "--out",
  "--in",
]);

const FREE_TEXT_VALUE_FLAGS = new Set(["--text", "--description", "--pattern"]);

const KNOWN_FLAGS = new Set([
  ...VALUE_FLAGS,
  "--overwrite",
  "--apply",
  "--merge",
  "--include-observations",
  "--confirm",
  "--all",
  "--cache-node",
  "--fix-node",
  "--help",
  "-h",
]);

function getFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return "";
  const val = args[idx + 1];
  if (FREE_TEXT_VALUE_FLAGS.has(flag) && (val === "--help" || val === "-h")) {
    return val;
  }
  if (KNOWN_FLAGS.has(val)) return "";
  return val;
}

/** 仅识别顶层或非值位的 --help / -h，避免 --text "--help" 或 --text "-h" 被误劫持为帮助输出。 */
function isHelpInvocation(argv) {
  if (argv.length === 0) return true;
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") return true;
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i];
    if (VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok === "--help" || tok === "-h") return true;
  }
  return false;
}

function nextBackupSequence(backupsDir) {
  if (!fs.existsSync(backupsDir)) return "0001";
  const files = fs
    .readdirSync(backupsDir)
    .filter((n) => n.startsWith("profile.") && n.endsWith(".json"));
  let maxSeq = 0;
  for (const f of files) {
    const m = f.match(/^profile\.\d+-(\d{4,})\./);
    if (m) {
      const num = Number(m[1]);
      if (num > maxSeq) maxSeq = num;
    }
  }
  return String(Math.max(files.length, maxSeq) + 1).padStart(4, "0");
}

export function backupProfile(paths, currentProfileOverride) {
  fs.mkdirSync(paths.backupsDir, { recursive: true });
  const currentProfile = currentProfileOverride || readProfile(paths);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const seq = nextBackupSequence(paths.backupsDir);
  const tsPadded = String(Date.now()).padStart(14, "0");
  const backupName = `profile.${tsPadded}-${seq}.${stamp}.json`;
  const backupPath = path.join(paths.backupsDir, backupName);
  writeJsonSafe(backupPath, currentProfile);

  const existing = fs
    .readdirSync(backupsDirSafe(paths.backupsDir))
    .filter((n) => n.startsWith("profile.") && n.endsWith(".json"))
    .sort();
  while (existing.length > 30) {
    const oldest = existing.shift();
    fs.rmSync(path.join(paths.backupsDir, oldest), { force: true });
  }
  return backupPath;
}

function backupsDirSafe(dir) {
  return fs.existsSync(dir) ? dir : ".";
}

function listBackupFiles(paths) {
  if (!fs.existsSync(paths.backupsDir)) return [];
  return fs
    .readdirSync(paths.backupsDir)
    .filter((n) => SAFE_BACKUP_RE.test(n))
    .sort();
}

function isValidProfileObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (obj.rules !== undefined && !Array.isArray(obj.rules)) return false;
  if (Array.isArray(obj.rules)) {
    for (const r of obj.rules) {
      if (!r || typeof r !== "object" || Array.isArray(r)) return false;
      if (typeof r.id !== "string" || !r.id.trim()) return false;
      if (typeof r.text !== "string") return false;
    }
  }
  return true;
}

function invalidateRedoSnapshot(paths) {
  const redoPath = path.join(paths.backupsDir, REDO_FILE_NAME);
  try {
    if (fs.existsSync(redoPath)) fs.rmSync(redoPath, { force: true });
  } catch {
    // Non-fatal cleanup
  }
}

function parseLegacyRulesMarkdown(markdown) {
  const rules = [];
  const startMarker = "<!-- AGY-SELF-EVOLVE:RULES-START -->";
  const endMarker = "<!-- AGY-SELF-EVOLVE:RULES-END -->";
  const sIdx = markdown.indexOf(startMarker);
  const eIdx = markdown.indexOf(endMarker);
  const body =
    sIdx !== -1 && eIdx !== -1 && eIdx > sIdx
      ? markdown.slice(sIdx + startMarker.length, eIdx)
      : markdown;

  let current = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith("<!--")) continue;
    const m = line.match(/^-\s+\[([^\]]+)\]\s+(.*)$/);
    if (m) {
      if (current) rules.push(current);
      let text = m[2].trim();
      let supersedes = null;
      const supMatch = text.match(/\s+\(supersedes\s+([^)]+)\)$/);
      if (supMatch) {
        supersedes = supMatch[1].trim();
        text = text.slice(0, text.length - supMatch[0].length).trim();
      }
      current = {
        id: m[1].trim(),
        trigger: "always_on",
        text,
        supersedes,
        updatedAt: new Date().toISOString(),
      };
    } else if (current && /^\s{2,}\S/.test(line)) {
      current.text += "\n" + line.trim();
    }
  }
  if (current) rules.push(current);
  return rules;
}

function checkSidecarFiles(paths) {
  const sidecarDir = path.join(paths.pluginRoot, "sidecars", "evolve_panel");
  const sidecarManifest = readJsonSafe(path.join(sidecarDir, "sidecar.json"), null);
  return Boolean(
    sidecarManifest &&
      sidecarManifest.has_web_ui === true &&
      fs.existsSync(path.join(sidecarDir, "main.mjs")) &&
      fs.existsSync(path.join(sidecarDir, "panel_core.mjs"))
  );
}

function cmdStatus(paths) {
  const snap = inspectHydrationState(paths);
  const profile = snap.profile || createEmptyProfile();
  const config = readJsonSafe(paths.configPath, {});
  const obsLines = fs.existsSync(paths.obsPath)
    ? fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean).length
    : 0;
  const allCandidates = aggregateCandidates(paths);
  const matureCount = allCandidates.filter((c) => c.mature).length;
  const staleCount = allCandidates.filter((c) => c.stale).length;
  const ledgerEntries = Object.values(readMarkedLedger(paths).entries);
  const ignoredCount = ledgerEntries.filter((e) => e.mode === "ignored").length;
  const promotedCount = ledgerEntries.filter((e) => e.mode === "promoted").length;
  const backupsCount = listBackupFiles(paths).length;
  const hasRedoSnapshot = fs.existsSync(path.join(paths.backupsDir, REDO_FILE_NAME));
  const alwaysRuleCount = profile.rules.filter((r) => !r.trigger || r.trigger === "always_on").length;
  const scopedRuleCount = profile.rules.filter((r) => r.trigger && r.trigger !== "always_on").length;

  console.log(
    JSON.stringify(
      {
        ok: snap.profileOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        orphanFiles: snap.orphanFiles || [],
        hydrationError: snap.error,
        version: CLI_VERSION,
        isWorkspaceScoped: paths.isWorkspaceScoped,
        pluginRoot: paths.pluginRoot,
        dataDir: paths.dataDir,
        rulesFile: paths.rulesFile,
        alwaysLocalFile: paths.alwaysLocalFile,
        rulesBytes: snap.totalAlwaysBytes,
        baseTrackedBytes: snap.baseTrackedBytes,
        alwaysLocalBytes: snap.alwaysLocalBytes,
        maxRulesBytes: MAX_RULES_BYTES,
        withinBudget: snap.totalAlwaysBytes <= MAX_RULES_BYTES,
        hasConstitution: Boolean(profile.rawConstitutionMarkdown.trim()),
        alwaysRuleCount,
        scopedRuleCount,
        totalObservations: obsLines,
        activeCandidates: allCandidates.length,
        matureCandidatesCount: matureCount,
        staleCandidatesCount: staleCount,
        ignoredOrPromotedCount: ledgerEntries.length,
        ignoredCount,
        promotedCount,
        backupsCount,
        hasRedoSnapshot,
        sidecarOk: checkSidecarFiles(paths),
        localAdapters: config.localAdapters || null,
      },
      null,
      2
    )
  );
}

function cmdRules(paths) {
  const checked = readProfileChecked(paths);
  if (!checked.ok) {
    console.log(JSON.stringify({ ok: false, error: checked.error }));
    process.exit(1);
  }
  const breakdown = computeRuleByteBreakdown(paths, checked.profile);
  console.log(JSON.stringify({ ok: true, ...breakdown }, null, 2));
}

function cmdCandidates(paths, args) {
  const showAll = args.includes("--all");
  const list = aggregateCandidates(paths);
  const filtered = showAll ? list : list.filter((c) => c.mature);
  console.log(JSON.stringify({ ok: true, count: filtered.length, candidates: filtered }, null, 2));
}

function cmdApplyRule(paths, args) {
  const id = getFlag(args, "--id").trim();
  const text = getFlag(args, "--text").trim();
  const supersedes = getFlag(args, "--supersedes").trim();
  const trigger = (getFlag(args, "--trigger").trim() || "always_on").toLowerCase();
  const globs = getFlag(args, "--globs").trim();
  const description = getFlag(args, "--description").trim();

  if (!id || !text) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_ID_OR_TEXT" }));
    process.exit(1);
  }
  if (!VALID_TRIGGERS.has(trigger)) {
    console.log(JSON.stringify({ ok: false, error: "INVALID_TRIGGER", trigger }));
    process.exit(1);
  }
  if (containsSecretValue(text) || (description && containsSecretValue(description))) {
    console.log(
      JSON.stringify({
        ok: false,
        error: "SECRET_DETECTED_IN_RULE",
        hint: "Refused to store a concrete secret/token inside rules; reference env variable names instead.",
      })
    );
    process.exit(1);
  }

  withDataLock(paths.dataDir, () => {
    const checked = readProfileChecked(paths);
    if (!checked.ok) {
      console.log(
        JSON.stringify({
          ok: false,
          error: checked.error,
          hint: "Existing profile.json is corrupted; run `undo` or repair before applying new rules.",
        })
      );
      process.exit(1);
    }

    const profile = checked.profile;
    const nextRules = profile.rules.filter(
      (r) => r.id !== id && (!supersedes || r.id !== supersedes)
    );
    const entry = {
      id,
      trigger,
      text,
      supersedes: supersedes || null,
      updatedAt: new Date().toISOString(),
    };
    if (trigger === "glob") {
      entry.globs = normalizeAntigravityGlobs(globs || "**/*");
    } else if (trigger === "model_decision") {
      entry.description = description || text.split(/\r?\n/)[0].slice(0, 120);
    }
    nextRules.push(entry);

    const nextProfile = {
      ...profile,
      updatedAt: new Date().toISOString(),
      rules: nextRules,
    };

    const preview = renderHydrationTargets(paths, nextProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: true });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(limitCheck.error === "RULES_BUDGET_EXCEEDED" ? 2 : 1);
    }

    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
    invalidateRedoSnapshot(paths);
    console.log(
      JSON.stringify({
        ok: true,
        id,
        trigger,
        globs: entry.globs || undefined,
        supersedes: supersedes || null,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
        alwaysLocalFile: paths.alwaysLocalFile,
        backupFile,
      })
    );
  });
}

function cmdSetTrigger(paths, args) {
  const id = getFlag(args, "--id").trim();
  const trigger = getFlag(args, "--trigger").trim().toLowerCase();
  const globs = getFlag(args, "--globs").trim();
  const description = getFlag(args, "--description").trim();
  if (!id || !VALID_TRIGGERS.has(trigger)) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OR_INVALID_TRIGGER", id, trigger }));
    process.exit(1);
  }
  if (description && containsSecretValue(description)) {
    console.log(
      JSON.stringify({
        ok: false,
        error: "SECRET_DETECTED_IN_RULE",
        hint: "Refused to store a concrete secret/token inside rule metadata; reference env variable names instead.",
      })
    );
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const checked = readProfileChecked(paths);
    if (!checked.ok) {
      console.log(JSON.stringify({ ok: false, error: checked.error }));
      process.exit(1);
    }
    const profile = checked.profile;
    const idx = profile.rules.findIndex((r) => r.id === id);
    if (idx === -1) {
      console.log(JSON.stringify({ ok: false, error: "RULE_NOT_FOUND", id }));
      process.exit(1);
    }
    const prevRule = profile.rules[idx];
    const updatedRule = {
      ...prevRule,
      trigger,
      globs: trigger === "glob" ? normalizeAntigravityGlobs(globs || prevRule.globs || "**/*") : "",
      description:
        trigger === "model_decision"
          ? description || prevRule.description || String(prevRule.text || id).split(/\r?\n/)[0].slice(0, 120)
          : "",
      updatedAt: new Date().toISOString(),
    };
    const nextRules = [...profile.rules];
    nextRules[idx] = updatedRule;
    const nextProfile = { ...profile, updatedAt: new Date().toISOString(), rules: nextRules };
    const preview = renderHydrationTargets(paths, nextProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: true });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(limitCheck.error === "RULES_BUDGET_EXCEEDED" ? 2 : 1);
    }
    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
    invalidateRedoSnapshot(paths);
    console.log(
      JSON.stringify({
        ok: true,
        id,
        previousTrigger: prevRule.trigger || "always_on",
        trigger,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
        backupFile,
      })
    );
  });
}

function findObservationRecordsByKey(paths, key) {
  if (!fs.existsSync(paths.obsPath)) return [];
  const lines = fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean);
  const matched = [];
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (rec?.key === key) matched.push(rec);
    } catch {
      // Skip malformed line
    }
  }
  return matched;
}

function cmdPromoteToRule(paths, args) {
  const key = getFlag(args, "--key").trim();
  const idInput = getFlag(args, "--id").trim();
  const textInput = getFlag(args, "--text").trim();
  const trigger = (getFlag(args, "--trigger").trim() || "always_on").toLowerCase();
  const globs = getFlag(args, "--globs").trim();
  const description = getFlag(args, "--description").trim();
  const overwrite = args.includes("--overwrite");

  if (!key || key.startsWith("--")) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OR_INVALID_KEY" }));
    process.exit(1);
  }
  if (!VALID_TRIGGERS.has(trigger)) {
    console.log(JSON.stringify({ ok: false, error: "INVALID_TRIGGER", trigger }));
    process.exit(1);
  }

  withDataLock(paths.dataDir, () => {
    if (key.startsWith("cli:")) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "UNTRUSTED_TRACE_REQUIRES_REVIEW",
          key,
          trust: "untrusted_tool_trace",
          hint: "Untrusted tool traces cannot be promoted directly into rules; review via /evolve in chat to create a CLI wrapper or skill.",
        })
      );
      process.exit(1);
    }
    const obsRecs = findObservationRecordsByKey(paths, key);
    if (obsRecs.length === 0) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "CANDIDATE_NOT_FOUND",
          key,
          hint: "Target key does not exist in observations.jsonl; use apply-rule to create a brand-new manual rule.",
        })
      );
      process.exit(1);
    }
    const untrustedRec = obsRecs.find((r) => r.trust !== "user_utterance");
    if (untrustedRec) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "UNTRUSTED_TRACE_REQUIRES_REVIEW",
          key,
          trust: untrustedRec.trust || "unknown",
          hint: "Only pure user_utterance candidates can be promoted directly into rules; review untrusted or mixed traces via /evolve in chat.",
        })
      );
      process.exit(1);
    }
    const obsRec = obsRecs[obsRecs.length - 1];

    const ruleText = textInput || String(obsRec?.sample || "").trim();
    if (!ruleText) {
      console.log(JSON.stringify({ ok: false, error: "CANDIDATE_NOT_FOUND_OR_EMPTY_TEXT", key }));
      process.exit(1);
    }
    if (containsSecretValue(ruleText) || (description && containsSecretValue(description))) {
      console.log(JSON.stringify({ ok: false, error: "SECRET_DETECTED_IN_RULE", key }));
      process.exit(1);
    }

    const checked = readProfileChecked(paths);
    if (!checked.ok) {
      console.log(JSON.stringify({ ok: false, error: checked.error }));
      process.exit(1);
    }

    const ruleId = idInput || slugifyRuleId(key.replace(/^(?:rule|motif):/i, "")) || `evolved-${Date.now()}`;
    const profile = checked.profile;
    if (profile.rules.some((r) => r.id === ruleId) && !overwrite) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "RULE_ID_ALREADY_EXISTS",
          id: ruleId,
          key,
          hint: "A rule with this ID already exists; choose a distinct --id or pass --overwrite explicitly.",
        })
      );
      process.exit(1);
    }
    const nextRules = profile.rules.filter((r) => r.id !== ruleId);
    const entry = {
      id: ruleId,
      trigger,
      text: ruleText,
      supersedes: null,
      updatedAt: new Date().toISOString(),
    };
    if (trigger === "glob") {
      entry.globs = normalizeAntigravityGlobs(globs || "**/*");
    } else if (trigger === "model_decision") {
      entry.description = description || ruleText.split(/\r?\n/)[0].slice(0, 120);
    }
    nextRules.push(entry);

    const nextProfile = { ...profile, updatedAt: new Date().toISOString(), rules: nextRules };
    const preview = renderHydrationTargets(paths, nextProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: true });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(limitCheck.error === "RULES_BUDGET_EXCEEDED" ? 2 : 1);
    }

    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
    invalidateRedoSnapshot(paths);

    const ledger = readMarkedLedger(paths);
    ledger.entries[key] = { mode: "promoted", at: new Date().toISOString(), ruleId };
    writeMarkedLedger(paths, ledger);
    if (fs.existsSync(paths.notifyStatePath)) {
      fs.rmSync(paths.notifyStatePath, { force: true });
    }

    console.log(
      JSON.stringify({
        ok: true,
        key,
        id: ruleId,
        trigger,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
        backupFile,
      })
    );
  });
}

function cmdRemoveRule(paths, args) {
  const id = getFlag(args, "--id").trim();
  if (!id) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_ID" }));
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const checked = readProfileChecked(paths);
    if (!checked.ok) {
      console.log(JSON.stringify({ ok: false, error: checked.error }));
      process.exit(1);
    }
    const profile = checked.profile;
    const beforeLen = profile.rules.length;
    const nextRules = profile.rules.filter((r) => r.id !== id);
    if (nextRules.length === beforeLen) {
      console.log(JSON.stringify({ ok: false, error: "RULE_NOT_FOUND", id }));
      process.exit(1);
    }
    const nextProfile = { ...profile, updatedAt: new Date().toISOString(), rules: nextRules };
    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: false });
    if (hyd.ok) invalidateRedoSnapshot(paths);
    console.log(JSON.stringify({ ok: hyd.ok, removed: id, bytes: hyd.totalAlwaysBytes, backupFile }));
    if (!hyd.ok) process.exit(1);
  });
}

function loadAvailablePresets(paths) {
  if (!fs.existsSync(paths.presetsDir)) return [];
  return fs
    .readdirSync(paths.presetsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJsonSafe(path.join(paths.presetsDir, f), null))
    .filter(Boolean);
}

function cmdPresets(paths) {
  const presets = loadAvailablePresets(paths).map((p) => ({
    name: p.name,
    title: p.title,
    description: p.description,
    ruleCount: Array.isArray(p.rules) ? p.rules.length : 0,
  }));
  console.log(JSON.stringify({ ok: true, count: presets.length, presets }, null, 2));
}

function cmdApplyPreset(paths, args) {
  const name = getFlag(args, "--name").trim();
  const merge = args.includes("--merge");
  if (!name) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_PRESET_NAME" }));
    process.exit(1);
  }
  if (!SAFE_PRESET_NAME_RE.test(name)) {
    console.log(JSON.stringify({ ok: false, error: "INVALID_PRESET_NAME", name }));
    process.exit(1);
  }
  const presetsBase = path.resolve(paths.presetsDir);
  const presetFile = path.resolve(presetsBase, `${name}.json`);
  if (!presetFile.startsWith(presetsBase + path.sep)) {
    console.log(JSON.stringify({ ok: false, error: "INVALID_PRESET_NAME", name }));
    process.exit(1);
  }
  const preset = readJsonSafe(presetFile, null);
  if (!preset || !Array.isArray(preset.rules)) {
    console.log(JSON.stringify({ ok: false, error: "PRESET_NOT_FOUND", name }));
    process.exit(1);
  }

  withDataLock(paths.dataDir, () => {
    const checked = readProfileChecked(paths);
    if (!checked.ok) {
      console.log(JSON.stringify({ ok: false, error: checked.error }));
      process.exit(1);
    }
    const profile = checked.profile;
    const incomingIds = new Set(preset.rules.map((r) => r.id));
    const baseRules = merge ? profile.rules.filter((r) => !incomingIds.has(r.id)) : [];
    const stamped = preset.rules.map((r) => ({
      id: r.id,
      trigger: r.trigger || "always_on",
      globs: r.trigger === "glob" ? normalizeAntigravityGlobs(r.globs || "**/*") : "",
      description: r.description || "",
      text: r.text,
      supersedes: null,
      updatedAt: new Date().toISOString(),
    }));

    const nextProfile = {
      ...profile,
      preset: preset.name,
      updatedAt: new Date().toISOString(),
      rules: [...baseRules, ...stamped],
    };

    const preview = renderHydrationTargets(paths, nextProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: true });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(limitCheck.error === "RULES_BUDGET_EXCEEDED" ? 2 : 1);
    }

    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
    invalidateRedoSnapshot(paths);
    console.log(
      JSON.stringify({
        ok: true,
        preset: preset.name,
        appliedRules: stamped.length,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
        backupFile,
      })
    );
  });
}

function cmdHydrate(paths) {
  withDataLock(paths.dataDir, () => {
    const hyd = hydrateProfileToLocalRules(paths, undefined, { enforceBudget: false });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
    console.log(JSON.stringify(hyd, null, 2));
  });
}

function cmdBacktest(paths, args) {
  const customPattern = getFlag(args, "--pattern").trim();
  const corpus = readJsonSafe(paths.corpusPath, null);
  if (!corpus) {
    console.log(JSON.stringify({ ok: false, error: "CORPUS_NOT_FOUND", path: paths.corpusPath }));
    process.exit(1);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-evolve-bt-"));
  const failures = [];
  let checksPassed = 0;
  let falsePositiveCount = 0;
  let totalNegativeChecks =
    corpus.negative_utterances.length + corpus.negative_cmd_pairs.length;

  try {
    // 1. Negative utterances must produce 0 observations
    const negDir = path.join(tmpRoot, "neg");
    const negPaths = {
      ...paths,
      dataDir: negDir,
      obsPath: path.join(negDir, "observations.jsonl"),
      seenPath: path.join(negDir, "seen.json"),
      pendingPath: path.join(negDir, "pending.json"),
    };
    corpus.negative_utterances.forEach((text, i) => {
      handleStop({ conversationId: `neg-${i}`, lastUserInput: text }, negPaths);
    });
    const negLines = fs.existsSync(negPaths.obsPath)
      ? fs.readFileSync(negPaths.obsPath, "utf8").split(/\r?\n/).filter(Boolean)
      : [];
    if (negLines.length > 0) {
      falsePositiveCount += negLines.length;
      failures.push({ stage: "negative_utterances", leaked: negLines.map((l) => JSON.parse(l)) });
    } else {
      checksPassed += corpus.negative_utterances.length;
    }

    // 2. Positive directive clusters must converge to 1 key per synonym group
    for (let g = 0; g < corpus.positive_directive_clusters.length; g += 1) {
      const group = corpus.positive_directive_clusters[g];
      const gDir = path.join(tmpRoot, `pos-dir-${g}`);
      const gPaths = {
        ...paths,
        dataDir: gDir,
        obsPath: path.join(gDir, "observations.jsonl"),
        seenPath: path.join(gDir, "seen.json"),
        ignoredPath: path.join(gDir, "ignored.json"),
        legacyPromotedPath: path.join(gDir, "prom.json"),
      };
      group.inputs.forEach((inp, idx) => {
        handleStop({ conversationId: `c-${idx}`, lastUserInput: inp }, gPaths);
      });
      const cands = aggregateCandidates(gPaths);
      if (group.independentKeys) {
        if (cands.length !== group.inputs.length) {
          failures.push({ stage: `positive_directive_${g}`, expected: group.inputs.length, got: cands });
        } else {
          checksPassed += 1;
        }
      } else if (cands.length !== 1 || cands[0].count !== group.inputs.length || !cands[0].mature) {
        failures.push({ stage: `positive_directive_cluster_${g}`, got: cands });
      } else {
        checksPassed += 1;
      }
    }

    // 3. Positive workflow clusters must converge across varying relative paths
    for (let w = 0; w < corpus.positive_workflow_clusters.length; w += 1) {
      const group = corpus.positive_workflow_clusters[w];
      const wDir = path.join(tmpRoot, `pos-wf-${w}`);
      const wPaths = {
        ...paths,
        dataDir: wDir,
        obsPath: path.join(wDir, "observations.jsonl"),
        seenPath: path.join(wDir, "seen.json"),
        ignoredPath: path.join(wDir, "ignored.json"),
        legacyPromotedPath: path.join(wDir, "prom.json"),
      };
      group.inputs.forEach((inp, idx) => {
        handleStop({ conversationId: `wf-${idx}`, lastUserInput: inp }, wPaths);
      });
      const cands = aggregateCandidates(wPaths).filter((c) => c.kind === "workflow_motif");
      if (cands.length !== 1 || cands[0].count !== group.inputs.length || !cands[0].mature) {
        failures.push({ stage: `positive_workflow_cluster_${w}`, got: cands });
      } else {
        checksPassed += 1;
      }
    }

    // 4. Negative command pairs must produce 0 CLI repair records
    const negCmdDir = path.join(tmpRoot, "neg-cmd");
    const negCmdPaths = {
      ...paths,
      dataDir: negCmdDir,
      obsPath: path.join(negCmdDir, "observations.jsonl"),
      pendingPath: path.join(negCmdDir, "pending.json"),
    };
    corpus.negative_cmd_pairs.forEach((pair, idx) => {
      handlePostToolUse(
        {
          conversationId: `nc-${idx}`,
          stepIdx: 1,
          error: "exit status 1",
          toolCall: { name: "run_command", args: { CommandLine: pair.failCmd } },
        },
        negCmdPaths
      );
      handlePostToolUse(
        {
          conversationId: `nc-${idx}`,
          stepIdx: 2,
          toolCall: { name: "run_command", args: { CommandLine: pair.okCmd } },
        },
        negCmdPaths
      );
    });
    const negCmdLines = fs.existsSync(negCmdPaths.obsPath)
      ? fs.readFileSync(negCmdPaths.obsPath, "utf8").split(/\r?\n/).filter(Boolean)
      : [];
    if (negCmdLines.length > 0) {
      falsePositiveCount += negCmdLines.length;
      failures.push({ stage: "negative_cmd_pairs", leaked: negCmdLines.map((l) => JSON.parse(l)) });
    } else {
      checksPassed += corpus.negative_cmd_pairs.length;
    }

    // 5. Positive command pairs must capture exact stems
    const posCmdDir = path.join(tmpRoot, "pos-cmd");
    const posCmdPaths = {
      ...paths,
      dataDir: posCmdDir,
      obsPath: path.join(posCmdDir, "observations.jsonl"),
      pendingPath: path.join(posCmdDir, "pending.json"),
    };
    corpus.positive_cmd_pairs.forEach((pair, idx) => {
      handlePostToolUse(
        {
          conversationId: `pc-${idx}`,
          stepIdx: 1,
          error: "exit status 2",
          toolCall: { name: "run_command", args: { CommandLine: pair.failCmd } },
        },
        posCmdPaths
      );
      handlePostToolUse(
        {
          conversationId: `pc-${idx}`,
          stepIdx: 3,
          toolCall: { name: "run_command", args: { CommandLine: pair.okCmd } },
        },
        posCmdPaths
      );
    });
    const posCmdRecords = fs.existsSync(posCmdPaths.obsPath)
      ? fs
          .readFileSync(posCmdPaths.obsPath, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
    for (const pair of corpus.positive_cmd_pairs) {
      if (!posCmdRecords.some((r) => r.stem === pair.expectedStem)) {
        failures.push({ stage: "positive_cmd_pairs", missingStem: pair.expectedStem, got: posCmdRecords });
      } else {
        checksPassed += 1;
      }
    }

    // 6. Optional user/agent custom candidate regex check against negative corpus
    let patternCheck = null;
    if (customPattern) {
      let re = null;
      try {
        re = new RegExp(customPattern, "i");
      } catch (err) {
        console.log(
          JSON.stringify({
            ok: false,
            error: "INVALID_REGEX_PATTERN",
            pattern: customPattern,
            message: String(err?.message || err),
          })
        );
        process.exit(1);
      }
      totalNegativeChecks += corpus.negative_utterances.length;
      const rawHitsOnNegatives = corpus.negative_utterances.filter((u) => re.test(u));
      const exceptionCollisionHits = rawHitsOnNegatives.filter((u) => LOCAL_EXCEPTION_RE.test(u));
      const nonExceptionNegativeHits = rawHitsOnNegatives.filter((u) => !LOCAL_EXCEPTION_RE.test(u));
      patternCheck = {
        pattern: customPattern,
        matchedNegativeSamples: rawHitsOnNegatives,
        exceptionCollisions: exceptionCollisionHits.length,
        nonExceptionNegativeLeaks: nonExceptionNegativeHits.length,
      };
      if (rawHitsOnNegatives.length > 0) {
        falsePositiveCount += rawHitsOnNegatives.length;
        failures.push({ stage: "custom_pattern_negative_collision", hits: rawHitsOnNegatives });
      } else {
        checksPassed += corpus.negative_utterances.length;
      }
    }

    const ok = failures.length === 0;
    const falsePositiveRate = Number(
      (falsePositiveCount / Math.max(1, totalNegativeChecks)).toFixed(4)
    );
    console.log(
      JSON.stringify(
        {
          ok,
          falsePositives: falsePositiveCount,
          falsePositiveRate,
          totalNegativeChecks,
          checksPassed,
          patternCheck,
          failures,
        },
        null,
        2
      )
    );
    if (!ok) process.exit(1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function cmdDashboardData(paths) {
  const snap = inspectHydrationState(paths);
  const profile = snap.profile || createEmptyProfile();
  const config = readJsonSafe(paths.configPath, {});
  const candidates = aggregateCandidates(paths);
  const backups = listBackupFiles(paths).slice(-10).reverse();
  const breakdown = computeRuleByteBreakdown(paths, profile);
  const ledger = readMarkedLedger(paths);
  const markedEntries = Object.entries(ledger.entries).map(([key, info]) => ({ key, ...info }));

  console.log(
    JSON.stringify(
      {
        ok: snap.profileOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        orphanFiles: snap.orphanFiles || [],
        hydrationError: snap.error,
        version: CLI_VERSION,
        generatedAt: new Date().toISOString(),
        budget: {
          usedBytes: snap.totalAlwaysBytes,
          maxBytes: MAX_RULES_BYTES,
          percentUsed: Number(((snap.totalAlwaysBytes / MAX_RULES_BYTES) * 100).toFixed(1)),
          withinBudget: snap.totalAlwaysBytes <= MAX_RULES_BYTES,
          baseTrackedBytes: snap.baseTrackedBytes,
          alwaysLocalBytes: snap.alwaysLocalBytes,
          constitutionBytes: breakdown.constitutionBytes,
          remainingBytes: MAX_RULES_BYTES - snap.totalAlwaysBytes,
        },
        profileSummary: {
          preset: profile.preset,
          updatedAt: profile.updatedAt,
          hasConstitution: Boolean(profile.rawConstitutionMarkdown.trim()),
          alwaysOnRules: breakdown.rules.filter((r) => r.trigger === "always_on"),
          scopedRules: breakdown.rules.filter((r) => r.trigger !== "always_on"),
        },
        candidates: {
          mature: candidates.filter((c) => c.mature),
          incubating: candidates.filter((c) => !c.mature && !c.stale),
          stale: candidates.filter((c) => c.stale),
        },
        markedEntries,
        backups,
        hasRedoSnapshot: fs.existsSync(path.join(paths.backupsDir, REDO_FILE_NAME)),
        sidecarOk: checkSidecarFiles(paths),
        localAdapters: config.localAdapters ? Object.keys(config.localAdapters) : [],
      },
      null,
      2
    )
  );
}

function cmdBackups(paths) {
  const files = listBackupFiles(paths).slice(-15).reverse();
  const items = files.map((file) => {
    const full = path.join(paths.backupsDir, file);
    const prof = readJsonSafe(full, null);
    let bytes = null;
    let ruleCount = 0;
    let updatedAt = null;
    let corrupt = false;
    if (isValidProfileObject(prof)) {
      ruleCount = Array.isArray(prof.rules) ? prof.rules.length : 0;
      updatedAt = prof.updatedAt || null;
      bytes = renderHydrationTargets(paths, prof).totalAlwaysBytes;
    } else {
      corrupt = true;
    }
    return { file, ruleCount, bytes, updatedAt, corrupt };
  });
  console.log(
    JSON.stringify(
      {
        ok: true,
        count: items.length,
        hasRedoSnapshot: fs.existsSync(path.join(paths.backupsDir, REDO_FILE_NAME)),
        backups: items,
      },
      null,
      2
    )
  );
}

function cmdUndo(paths) {
  withDataLock(paths.dataDir, () => {
    const files = listBackupFiles(paths);
    if (files.length === 0) {
      console.log(JSON.stringify({ ok: false, error: "NO_BACKUPS_FOUND" }));
      process.exit(1);
    }
    const latest = files[files.length - 1];
    const latestPath = path.join(paths.backupsDir, latest);
    const restoredProfile = readJsonSafe(latestPath, null);
    if (!isValidProfileObject(restoredProfile)) {
      console.log(JSON.stringify({ ok: false, error: "CORRUPT_BACKUP_FILE", file: latest }));
      process.exit(1);
    }
    const preview = renderHydrationTargets(paths, restoredProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: false });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(1);
    }
    // 撤销前自动保全当前状态至 redo.latest.json，误点回滚可 100% 反悔
    const currentChecked = readProfileChecked(paths);
    const redoPath = path.join(paths.backupsDir, REDO_FILE_NAME);
    if (currentChecked.ok && currentChecked.exists) {
      writeJsonSafe(redoPath, currentChecked.profile);
    }
    writeJsonSafe(paths.profilePath, restoredProfile);
    const hyd = hydrateProfileToLocalRules(paths, restoredProfile, { enforceBudget: false });
    if (hyd.ok) {
      fs.rmSync(latestPath, { force: true });
    }
    console.log(
      JSON.stringify({
        ok: hyd.ok,
        error: hyd.ok ? undefined : hyd.error,
        restoredFrom: latest,
        redoSaved: fs.existsSync(redoPath),
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
      })
    );
    if (!hyd.ok) process.exit(1);
  });
}

function cmdRedo(paths) {
  withDataLock(paths.dataDir, () => {
    const redoPath = path.join(paths.backupsDir, REDO_FILE_NAME);
    if (!fs.existsSync(redoPath)) {
      console.log(JSON.stringify({ ok: false, error: "NO_REDO_SNAPSHOT" }));
      process.exit(1);
    }
    const redoProfile = readJsonSafe(redoPath, null);
    if (!isValidProfileObject(redoProfile)) {
      console.log(JSON.stringify({ ok: false, error: "CORRUPT_REDO_SNAPSHOT" }));
      process.exit(1);
    }
    const preview = renderHydrationTargets(paths, redoProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: false });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(1);
    }
    const currentChecked = readProfileChecked(paths);
    if (currentChecked.ok) backupProfile(paths, currentChecked.profile);
    writeJsonSafe(paths.profilePath, redoProfile);
    const hyd = hydrateProfileToLocalRules(paths, redoProfile, { enforceBudget: false });
    if (hyd.ok) {
      fs.rmSync(redoPath, { force: true });
    }
    console.log(
      JSON.stringify({
        ok: hyd.ok,
        error: hyd.ok ? undefined : hyd.error,
        restoredFrom: REDO_FILE_NAME,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
      })
    );
    if (!hyd.ok) process.exit(1);
  });
}

function cmdRestoreBackup(paths, args) {
  const fileName = getFlag(args, "--file").trim();
  if (
    !fileName ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..") ||
    path.basename(fileName) !== fileName ||
    !SAFE_BACKUP_RE.test(fileName)
  ) {
    console.log(JSON.stringify({ ok: false, error: "INVALID_BACKUP_FILENAME", file: fileName }));
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const backupsBase = path.resolve(paths.backupsDir);
    const targetPath = path.resolve(backupsBase, fileName);
    if (!targetPath.startsWith(backupsBase + path.sep) || !fs.existsSync(targetPath)) {
      console.log(JSON.stringify({ ok: false, error: "BACKUP_NOT_FOUND", file: fileName }));
      process.exit(1);
    }
    try {
      const lst = fs.lstatSync(targetPath);
      if (!lst.isFile() || lst.isSymbolicLink()) {
        console.log(JSON.stringify({ ok: false, error: "INVALID_BACKUP_FILENAME", file: fileName }));
        process.exit(1);
      }
    } catch {
      console.log(JSON.stringify({ ok: false, error: "BACKUP_NOT_FOUND", file: fileName }));
      process.exit(1);
    }
    const restoredProfile = readJsonSafe(targetPath, null);
    if (!isValidProfileObject(restoredProfile)) {
      console.log(JSON.stringify({ ok: false, error: "CORRUPT_BACKUP_FILE", file: fileName }));
      process.exit(1);
    }
    const preview = renderHydrationTargets(paths, restoredProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: false });
    if (!limitCheck.ok) {
      console.log(JSON.stringify(limitCheck));
      process.exit(1);
    }
    const currentChecked = readProfileChecked(paths);
    const preBackup = currentChecked.ok ? backupProfile(paths, currentChecked.profile) : null;
    writeJsonSafe(paths.profilePath, restoredProfile);
    const hyd = hydrateProfileToLocalRules(paths, restoredProfile, { enforceBudget: false });
    if (hyd.ok) invalidateRedoSnapshot(paths);
    console.log(
      JSON.stringify({
        ok: hyd.ok,
        error: hyd.ok ? undefined : hyd.error,
        restoredFrom: fileName,
        safetyBackup: preBackup,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
      })
    );
    if (!hyd.ok) process.exit(1);
  });
}

function cmdMarkKey(paths, key, mode) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey || cleanKey.startsWith("--")) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OR_INVALID_KEY" }));
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const ledger = readMarkedLedger(paths);
    ledger.entries[cleanKey] = {
      mode: mode === "promote" ? "promoted" : "ignored",
      at: new Date().toISOString(),
      ruleId: ledger.entries[cleanKey]?.ruleId || null,
    };
    writeMarkedLedger(paths, ledger);
    if (fs.existsSync(paths.notifyStatePath)) {
      fs.rmSync(paths.notifyStatePath, { force: true });
    }
    console.log(
      JSON.stringify({
        ok: true,
        mode,
        key: cleanKey,
        totalMarked: Object.keys(ledger.entries).length,
      })
    );
  });
}

function cmdUnignore(paths, key) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey || cleanKey.startsWith("--")) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OR_INVALID_KEY" }));
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const ledger = readMarkedLedger(paths);
    const existed = Object.prototype.hasOwnProperty.call(ledger.entries, cleanKey);
    if (!existed) {
      console.log(JSON.stringify({ ok: false, error: "KEY_NOT_MARKED", key: cleanKey }));
      process.exit(1);
    }
    delete ledger.entries[cleanKey];
    writeMarkedLedger(paths, ledger);
    if (fs.existsSync(paths.legacyPromotedPath)) {
      const oldLegacy = readJsonSafe(paths.legacyPromotedPath, []);
      if (Array.isArray(oldLegacy) && oldLegacy.includes(cleanKey)) {
        writeJsonSafe(
          paths.legacyPromotedPath,
          oldLegacy.filter((k) => k !== cleanKey)
        );
      }
    }
    if (fs.existsSync(paths.notifyStatePath)) {
      fs.rmSync(paths.notifyStatePath, { force: true });
    }
    console.log(
      JSON.stringify({
        ok: true,
        unignored: cleanKey,
        totalMarked: Object.keys(ledger.entries).length,
      })
    );
  });
}

function cmdMarked(paths) {
  const ledger = readMarkedLedger(paths);
  const entries = Object.entries(ledger.entries).map(([key, info]) => ({ key, ...info }));
  console.log(JSON.stringify({ ok: true, count: entries.length, entries }, null, 2));
}

function cmdPrune(paths, args) {
  const staleDaysRaw = Number(getFlag(args, "--stale-days") || DEFAULT_STALE_DAYS);
  const staleDays = Number.isFinite(staleDaysRaw) && staleDaysRaw >= 1 ? staleDaysRaw : DEFAULT_STALE_DAYS;
  const apply = args.includes("--apply");

  withDataLock(paths.dataDir, () => {
    if (!fs.existsSync(paths.obsPath)) {
      console.log(JSON.stringify({ ok: true, dryRun: !apply, total: 0, prunableCount: 0, keptCount: 0 }));
      return;
    }
    const raw = fs.readFileSync(paths.obsPath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const keyFreq = new Map();
    const parsed = lines.map((line) => {
      try {
        const rec = JSON.parse(line);
        if (rec?.key) keyFreq.set(rec.key, (keyFreq.get(rec.key) || 0) + 1);
        return { line, rec };
      } catch {
        return { line, rec: null };
      }
    });

    const cutoffMs = Date.now() - staleDays * 24 * 60 * 60 * 1000;
    const kept = [];
    const pruned = [];

    for (const item of parsed) {
      if (!item.rec) {
        pruned.push({ reason: "malformed_json", sample: item.line.slice(0, 60) });
        continue;
      }
      const freq = keyFreq.get(item.rec.key) || 0;
      const sample = String(item.rec.sample || "");
      const tsMs = item.rec.ts ? Date.parse(item.rec.ts) : NaN;
      const isNoisySingleton = freq <= 1 && isNoisyPasteOrBanner(sample);
      const isObsoleteFalseDirective =
        freq <= 1 && item.rec.kind === "directive_rule" && !isRuleDirectiveClause(sample);
      const isStaleSingleton = freq <= 1 && Number.isFinite(tsMs) && tsMs < cutoffMs;
      if (isNoisySingleton || isObsoleteFalseDirective || isStaleSingleton) {
        pruned.push({
          key: item.rec.key,
          kind: item.rec.kind,
          reason: isNoisySingleton
            ? "noisy_banner_or_paste"
            : isObsoleteFalseDirective
              ? "obsolete_false_directive"
              : "stale_singleton",
          sample: sample.slice(0, 80),
        });
      } else {
        kept.push(item.line);
      }
    }

    let backupFile = null;
    if (apply && pruned.length > 0) {
      fs.mkdirSync(paths.backupsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupFile = path.join(paths.backupsDir, `observations.before-prune.${stamp}.jsonl`);
      writeFileAtomicSync(backupFile, raw);
      writeFileAtomicSync(paths.obsPath, kept.length > 0 ? kept.join("\n") + "\n" : "");
      const pruneBackups = fs
        .readdirSync(paths.backupsDir)
        .filter((f) => f.startsWith("observations.before-prune.") && f.endsWith(".jsonl"))
        .sort();
      while (pruneBackups.length > 15) {
        const oldest = pruneBackups.shift();
        fs.rmSync(path.join(paths.backupsDir, oldest), { force: true });
      }
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: !apply,
          staleDays,
          total: lines.length,
          prunableCount: pruned.length,
          keptCount: kept.length,
          backupFile,
          samples: pruned.slice(0, 10),
        },
        null,
        2
      )
    );
  });
}

function sanitizeProfileForExport(profile) {
  return {
    schema: 2,
    updatedAt: profile.updatedAt,
    preset: profile.preset,
    rawConstitutionMarkdown: redactSecrets(profile.rawConstitutionMarkdown || ""),
    rules: (profile.rules || []).map((r) => ({
      ...r,
      text: redactSecrets(r.text || ""),
      description: r.description ? redactSecrets(r.description) : undefined,
    })),
  };
}

function cmdExport(paths, args) {
  const outFile = getFlag(args, "--out");
  const includeObs = args.includes("--include-observations");
  if (!outFile) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OUT_PATH" }));
    process.exit(1);
  }
  const checked = readProfileChecked(paths);
  if (!checked.ok) {
    console.log(JSON.stringify({ ok: false, error: checked.error }));
    process.exit(1);
  }
  const profile = checked.profile;
  const markedLedger = readMarkedLedger(paths);
  const bundle = {
    schema: 2,
    exportedAt: new Date().toISOString(),
    profile: sanitizeProfileForExport(profile),
    ignoredOrPromoted: Object.keys(markedLedger.entries),
    markedLedger,
  };

  if (includeObs && fs.existsSync(paths.obsPath)) {
    bundle.observations = fs
      .readFileSync(paths.obsPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => redactSecrets(line));
  }

  const absOut = path.resolve(outFile);
  writeJsonSafe(absOut, bundle);
  console.log(
    JSON.stringify({
      ok: true,
      outFile: absOut,
      rulesExported: bundle.profile.rules.length,
      observationsIncluded: bundle.observations ? bundle.observations.length : 0,
    })
  );
}

function cmdImport(paths, args) {
  const inFile = getFlag(args, "--in");
  if (!inFile || !fs.existsSync(path.resolve(inFile))) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OR_INVALID_IN_FILE" }));
    process.exit(1);
  }
  const absIn = path.resolve(inFile);
  let bundle = null;
  try {
    bundle = JSON.parse(fs.readFileSync(absIn, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    console.log(JSON.stringify({ ok: false, error: "INVALID_BUNDLE_JSON", file: absIn }));
    process.exit(1);
  }
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    console.log(JSON.stringify({ ok: false, error: "INVALID_BUNDLE_SCHEMA", file: absIn }));
    process.exit(1);
  }

  withDataLock(paths.dataDir, () => {
    const currentChecked = readProfileChecked(paths);
    let nextProfile = currentChecked.ok ? currentChecked.profile : createEmptyProfile();
    if (bundle.profile && typeof bundle.profile === "object" && !Array.isArray(bundle.profile)) {
      const rawRules = Array.isArray(bundle.profile.rules) ? bundle.profile.rules : [];
      const dedupedRulesById = new Map();
      for (const r of rawRules) {
        if (!r || typeof r !== "object" || Array.isArray(r) || typeof r.id !== "string" || !r.id.trim() || typeof r.text !== "string" || !r.text.trim()) {
          console.log(JSON.stringify({ ok: false, error: "INVALID_IMPORT_RULE_SCHEMA", file: absIn }));
          process.exit(1);
        }
        const trig = String(r.trigger || "always_on").toLowerCase();
        if (!VALID_TRIGGERS.has(trig)) {
          console.log(JSON.stringify({ ok: false, error: "INVALID_TRIGGER", trigger: trig, id: r.id }));
          process.exit(1);
        }
        if (containsSecretValue(r.text) || (r.description && containsSecretValue(r.description))) {
          console.log(JSON.stringify({ ok: false, error: "SECRET_DETECTED_IN_RULE", id: r.id }));
          process.exit(1);
        }
        const cleanId = r.id.trim();
        // 按规则 ID 去重（后者覆盖前者），防止导入包含同名 ID 的包破坏规则表唯一性
        dedupedRulesById.delete(cleanId);
        dedupedRulesById.set(cleanId, {
          ...r,
          id: cleanId,
          trigger: trig,
          text: r.text,
          globs: trig === "glob" ? normalizeAntigravityGlobs(r.globs || "**/*") : "",
          description: trig === "model_decision" ? String(r.description || r.text.split(/\r?\n/)[0].slice(0, 120)) : "",
        });
      }
      const normalizedRules = Array.from(dedupedRulesById.values());
      const rawConst = String(bundle.profile.rawConstitutionMarkdown || "");
      if (rawConst && containsSecretValue(rawConst)) {
        console.log(JSON.stringify({ ok: false, error: "SECRET_DETECTED_IN_RULE", field: "rawConstitutionMarkdown" }));
        process.exit(1);
      }
      nextProfile = {
        schema: 2,
        updatedAt: new Date().toISOString(),
        preset: bundle.profile.preset || null,
        rawConstitutionMarkdown: rawConst,
        rules: normalizedRules,
      };
    } else if (typeof bundle.rulesContent === "string") {
      if (containsSecretValue(bundle.rulesContent)) {
        console.log(JSON.stringify({ ok: false, error: "SECRET_DETECTED_IN_RULE", field: "rulesContent" }));
        process.exit(1);
      }
      nextProfile = {
        schema: 2,
        updatedAt: new Date().toISOString(),
        preset: null,
        rawConstitutionMarkdown: "",
        rules: parseLegacyRulesMarkdown(bundle.rulesContent),
      };
    }

    const preview = renderHydrationTargets(paths, nextProfile);
    const limitCheck = validateHydrationLimits(preview, { enforceBudget: true });
    if (!limitCheck.ok) {
      console.log(
        JSON.stringify({
          ...limitCheck,
          error:
            limitCheck.error === "RULES_BUDGET_EXCEEDED"
              ? "IMPORT_RULES_EXCEED_BUDGET"
              : limitCheck.error,
        })
      );
      process.exit(limitCheck.error === "RULES_BUDGET_EXCEEDED" ? 2 : 1);
    }

    if (currentChecked.ok) backupProfile(paths, currentChecked.profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
    invalidateRedoSnapshot(paths);

    if (
      bundle.markedLedger &&
      typeof bundle.markedLedger === "object" &&
      bundle.markedLedger.entries &&
      typeof bundle.markedLedger.entries === "object"
    ) {
      const ledger = readMarkedLedger(paths);
      for (const [k, info] of Object.entries(bundle.markedLedger.entries)) {
        if (!k.trim()) continue;
        ledger.entries[k] = {
          mode: info?.mode === "promoted" ? "promoted" : "ignored",
          at: info?.at || new Date().toISOString(),
          ruleId: info?.ruleId || null,
        };
      }
      writeMarkedLedger(paths, ledger);
    } else if (Array.isArray(bundle.ignoredOrPromoted)) {
      const ledger = readMarkedLedger(paths);
      for (const k of bundle.ignoredOrPromoted) {
        if (typeof k === "string" && k.trim() && !ledger.entries[k]) {
          ledger.entries[k] = { mode: "ignored", at: new Date().toISOString(), ruleId: null };
        }
      }
      writeMarkedLedger(paths, ledger);
    }
    if (Array.isArray(bundle.observations) && bundle.observations.length > 0) {
      fs.mkdirSync(path.dirname(paths.obsPath), { recursive: true });
      const sanitizedLines = bundle.observations.map((l) => redactSecrets(String(l)));
      fs.appendFileSync(paths.obsPath, sanitizedLines.join("\n") + "\n", "utf8");
    }

    console.log(
      JSON.stringify({
        ok: true,
        importedFrom: absIn,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
      })
    );
  });
}

function cmdReset(paths, args) {
  if (!args.includes("--confirm")) {
    console.log(JSON.stringify({ ok: false, error: "CONFIRM_REQUIRED", hint: "Pass --confirm to reset" }));
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const checked = readProfileChecked(paths);
    if (checked.ok) backupProfile(paths, checked.profile);
    const empty = createEmptyProfile();
    writeJsonSafe(paths.profilePath, empty);
    hydrateProfileToLocalRules(paths, empty, { enforceBudget: false });
    invalidateRedoSnapshot(paths);

    for (const f of [
      paths.obsPath,
      paths.pendingPath,
      paths.seenPath,
      paths.ignoredPath,
      paths.legacyPromotedPath,
      paths.notifyStatePath,
    ]) {
      if (fs.existsSync(f)) fs.rmSync(f, { force: true });
    }
    console.log(JSON.stringify({ ok: true, reset: "blank-slate" }));
  });
}

function cmdDoctor(paths, args) {
  const cacheNode = args.includes("--cache-node") || args.includes("--fix-node");
  const nodeVersion = process.versions.node;
  const [major, minor] = nodeVersion.split(".").map(Number);
  const nodeOk = major > 18 || (major === 18 && minor >= 18);

  const pluginJson = readJsonSafe(paths.pluginManifest, null);
  const hooksJson = readJsonSafe(paths.hooksFile, null);
  const launchersOk =
    fs.existsSync(path.join(paths.pluginRoot, "scripts", "hook_entry.sh")) &&
    fs.existsSync(path.join(paths.pluginRoot, "scripts", "hook_entry.cmd")) &&
    fs.existsSync(path.join(paths.pluginRoot, "scripts", "sh.cmd"));

  let skillDescBytes = 0;
  if (fs.existsSync(paths.skillFile)) {
    const m = fs.readFileSync(paths.skillFile, "utf8").match(/description:\s*"([^"]+)"/);
    if (m) skillDescBytes = Buffer.byteLength(m[1], "utf8");
  }

  let dataDirWritable = false;
  let cachedNodePath = null;
  try {
    fs.mkdirSync(paths.dataDir, { recursive: true });
    const probe = path.join(paths.dataDir, `.doctor-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, "1", "utf8");
    fs.rmSync(probe, { force: true });
    dataDirWritable = true;
    if (cacheNode) {
      writeFileAtomicSync(paths.nodePathFile, process.execPath.trim());
    }
    if (fs.existsSync(paths.nodePathFile)) {
      cachedNodePath = fs.readFileSync(paths.nodePathFile, "utf8").replace(/^\uFEFF/, "").trim();
    }
  } catch {
    dataDirWritable = false;
  }

  const snap = inspectHydrationState(paths);
  const rulesBytes = snap.totalAlwaysBytes;
  const sidecarOk = checkSidecarFiles(paths);

  const healthy =
    nodeOk &&
    snap.profileOk &&
    Boolean(pluginJson) &&
    Boolean(hooksJson) &&
    launchersOk &&
    sidecarOk &&
    rulesBytes <= MAX_RULES_BYTES &&
    skillDescBytes > 0 &&
    skillDescBytes <= 130 &&
    dataDirWritable;

  console.log(
    JSON.stringify(
      {
        ok: healthy,
        version: pluginJson?.version || CLI_VERSION,
        nodeVersion,
        nodeOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        orphanFiles: snap.orphanFiles || [],
        hydrationError: snap.error,
        execPath: process.execPath,
        cachedNodePath,
        launchersOk,
        sidecarOk,
        pluginManifestOk: Boolean(pluginJson),
        hooksManifestOk: Boolean(hooksJson),
        rulesBytes,
        budgetPercent: Number(((rulesBytes / MAX_RULES_BYTES) * 100).toFixed(1)),
        skillDescBytes,
        isWorkspaceScoped: paths.isWorkspaceScoped,
        dataDir: paths.dataDir,
        dataDirWritable,
      },
      null,
      2
    )
  );
  if (!healthy) process.exit(1);
}

function main() {
  const argv = process.argv.slice(2);
  if (isHelpInvocation(argv)) {
    printHelp();
    process.exit(0);
  }
  const cmd = argv[0];
  const rest = argv.slice(1);
  const paths = getPaths();

  if (cmd === "status") cmdStatus(paths);
  else if (cmd === "rules") cmdRules(paths);
  else if (cmd === "candidates") cmdCandidates(paths, rest);
  else if (cmd === "apply-rule") cmdApplyRule(paths, rest);
  else if (cmd === "set-trigger") cmdSetTrigger(paths, rest);
  else if (cmd === "remove-rule") cmdRemoveRule(paths, rest);
  else if (cmd === "promote-to-rule") cmdPromoteToRule(paths, rest);
  else if (cmd === "presets") cmdPresets(paths);
  else if (cmd === "apply-preset") cmdApplyPreset(paths, rest);
  else if (cmd === "hydrate") cmdHydrate(paths);
  else if (cmd === "backtest") cmdBacktest(paths, rest);
  else if (cmd === "dashboard-data") cmdDashboardData(paths);
  else if (cmd === "backups") cmdBackups(paths);
  else if (cmd === "undo") cmdUndo(paths);
  else if (cmd === "redo") cmdRedo(paths);
  else if (cmd === "restore-backup") cmdRestoreBackup(paths, rest);
  else if (cmd === "ignore") cmdMarkKey(paths, rest[0], "ignore");
  else if (cmd === "unignore") cmdUnignore(paths, rest[0]);
  else if (cmd === "promote") cmdMarkKey(paths, rest[0], "promote");
  else if (cmd === "marked") cmdMarked(paths);
  else if (cmd === "prune") cmdPrune(paths, rest);
  else if (cmd === "export") cmdExport(paths, rest);
  else if (cmd === "import") cmdImport(paths, rest);
  else if (cmd === "reset") cmdReset(paths, rest);
  else if (cmd === "doctor") cmdDoctor(paths, rest);
  else {
    console.log(JSON.stringify({ ok: false, error: "UNKNOWN_COMMAND", command: cmd }));
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  main();
}
