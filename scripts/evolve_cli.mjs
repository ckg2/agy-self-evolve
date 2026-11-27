#!/usr/bin/env node
/**
 * Deterministic management CLI for agy-self-evolve v2.0.
 * Manages git-clean profile hydration (always_on / glob / model_decision), cross-process locking,
 * atomic backups, undo, presets, negative-corpus backtesting, dashboard JSON, sanitized export/import, and doctor.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  MAX_RULES_BYTES,
  LOCAL_EXCEPTION_RE,
  getPaths,
  writeFileAtomicSync,
  withDataLock,
  readJsonSafe,
  writeJsonSafe,
  readMarkedKeys,
  createEmptyProfile,
  readProfile,
  readProfileChecked,
  normalizeAntigravityGlobs,
  renderHydrationTargets,
  inspectHydrationState,
  hydrateProfileToLocalRules,
  redactSecrets,
  handleStop,
  handlePostToolUse,
  aggregateCandidates,
} from "./run_hook.mjs";

const VALID_TRIGGERS = new Set(["always_on", "glob", "model_decision", "manual"]);

function printHelp() {
  console.log(`agy-self-evolve CLI v2.0

Usage:
  node "<plugin_dir>/scripts/evolve_cli.mjs" <command> [options]

Commands:
  --help                                         Show this help text
  status                                         Print read-only budget, hydration, ledger, and adapter status as JSON
  candidates [--all]                             List mature (or all) candidate patterns as JSON
  apply-rule --id <id> --text <txt> [--trigger always_on|glob|model_decision] [--globs <g>] [--description <d>] [--supersedes <oldId>]
                                                 Atomically add or replace a rule in profile.json & hydrate .local.md
  remove-rule --id <id>                          Remove a rule by ID and prune its hydrated file
  presets                                        List built-in starter rule presets as JSON
  apply-preset --name <preset> [--merge]         Apply a built-in starter preset and hydrate .local.md
  hydrate                                        Force re-hydration of rules/*.local.md from profile.json
  backtest [--pattern "<regex>"]                 Run deterministic negative/positive corpus backtest
  dashboard-data                                 Emit read-only JSON payload for /evolve dashboard Generative UI
  undo                                           Restore the most recent profile.json snapshot and re-hydrate
  ignore <key>                                   Suppress a candidate key from future prompts
  promote <key>                                  Mark a candidate key as promoted
  export --out <file> [--include-observations]   Export sanitized profile & marked keys to a JSON bundle
  import --in <file>                             Import v1 or v2 JSON bundle into profile.json & hydrate
  reset --confirm                                Clear learned state and remove hydrated .local.md files
  doctor [--cache-node]                          Verify Node >=18.18, launchers, manifests, budgets, and dataDir
`);
}

const KNOWN_FLAGS = new Set([
  "--id",
  "--text",
  "--trigger",
  "--globs",
  "--description",
  "--supersedes",
  "--name",
  "--merge",
  "--pattern",
  "--out",
  "--in",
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
  if (KNOWN_FLAGS.has(val)) return "";
  return val;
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
    .filter((n) => n.startsWith("profile.") && n.endsWith(".json"))
    .sort();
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

function cmdStatus(paths) {
  const snap = inspectHydrationState(paths);
  const profile = snap.profile || createEmptyProfile();
  const config = readJsonSafe(paths.configPath, {});
  const obsLines = fs.existsSync(paths.obsPath)
    ? fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean).length
    : 0;
  const allCandidates = aggregateCandidates(paths);
  const matureCount = allCandidates.filter((c) => c.mature).length;
  const markedCount = readMarkedKeys(paths).size;
  const backupsCount = listBackupFiles(paths).length;
  const alwaysRuleCount = profile.rules.filter((r) => !r.trigger || r.trigger === "always_on").length;
  const scopedRuleCount = profile.rules.filter((r) => r.trigger && r.trigger !== "always_on").length;

  console.log(
    JSON.stringify(
      {
        ok: snap.profileOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        hydrationError: snap.error,
        version: "2.0.0",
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
        ignoredOrPromotedCount: markedCount,
        backupsCount,
        localAdapters: config.localAdapters || null,
      },
      null,
      2
    )
  );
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
    if (preview.totalAlwaysBytes > MAX_RULES_BYTES) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "RULES_BUDGET_EXCEEDED",
          bytes: preview.totalAlwaysBytes,
          limit: MAX_RULES_BYTES,
        })
      );
      process.exit(2);
    }

    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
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
    console.log(JSON.stringify({ ok: true, removed: id, bytes: hyd.totalAlwaysBytes, backupFile }));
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
  const presetFile = path.join(paths.presetsDir, `${name}.json`);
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
    if (preview.totalAlwaysBytes > MAX_RULES_BYTES) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "RULES_BUDGET_EXCEEDED",
          bytes: preview.totalAlwaysBytes,
          limit: MAX_RULES_BYTES,
        })
      );
      process.exit(2);
    }

    const backupFile = backupProfile(paths, profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }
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

  console.log(
    JSON.stringify(
      {
        ok: snap.profileOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        hydrationError: snap.error,
        generatedAt: new Date().toISOString(),
        budget: {
          usedBytes: snap.totalAlwaysBytes,
          maxBytes: MAX_RULES_BYTES,
          percentUsed: Number(((snap.totalAlwaysBytes / MAX_RULES_BYTES) * 100).toFixed(1)),
          withinBudget: snap.totalAlwaysBytes <= MAX_RULES_BYTES,
          baseTrackedBytes: snap.baseTrackedBytes,
          alwaysLocalBytes: snap.alwaysLocalBytes,
        },
        profileSummary: {
          preset: profile.preset,
          updatedAt: profile.updatedAt,
          hasConstitution: Boolean(profile.rawConstitutionMarkdown.trim()),
          alwaysOnRules: profile.rules.filter((r) => !r.trigger || r.trigger === "always_on"),
          scopedRules: profile.rules.filter((r) => r.trigger && r.trigger !== "always_on"),
        },
        candidates: {
          mature: candidates.filter((c) => c.mature),
          incubating: candidates.filter((c) => !c.mature),
        },
        backups,
        localAdapters: config.localAdapters ? Object.keys(config.localAdapters) : [],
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
    if (!restoredProfile || typeof restoredProfile !== "object") {
      console.log(JSON.stringify({ ok: false, error: "CORRUPT_BACKUP_FILE", file: latest }));
      process.exit(1);
    }
    writeJsonSafe(paths.profilePath, restoredProfile);
    const hyd = hydrateProfileToLocalRules(paths, restoredProfile, { enforceBudget: false });
    fs.rmSync(latestPath, { force: true });
    console.log(
      JSON.stringify({
        ok: hyd.ok,
        restoredFrom: latest,
        bytes: hyd.totalAlwaysBytes,
        scopedCount: hyd.scopedCount,
      })
    );
    if (!hyd.ok) process.exit(1);
  });
}

function cmdMarkKey(paths, key, mode) {
  if (!key) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_KEY" }));
    process.exit(1);
  }
  withDataLock(paths.dataDir, () => {
    const merged = Array.from(readMarkedKeys(paths));
    if (!merged.includes(key)) merged.push(key);
    writeJsonSafe(paths.ignoredPath, merged);
    if (fs.existsSync(paths.notifyStatePath)) {
      fs.rmSync(paths.notifyStatePath, { force: true });
    }
    console.log(JSON.stringify({ ok: true, mode, key, totalMarked: merged.length }));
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
  const bundle = {
    schema: 2,
    exportedAt: new Date().toISOString(),
    profile: sanitizeProfileForExport(profile),
    ignoredOrPromoted: Array.from(readMarkedKeys(paths)),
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
    if (bundle.profile && typeof bundle.profile === "object") {
      const normalizedRules = Array.isArray(bundle.profile.rules)
        ? bundle.profile.rules.map((r) =>
            r && r.trigger === "glob"
              ? { ...r, globs: normalizeAntigravityGlobs(r.globs || "**/*") }
              : r
          )
        : [];
      nextProfile = {
        schema: 2,
        updatedAt: new Date().toISOString(),
        preset: bundle.profile.preset || null,
        rawConstitutionMarkdown: String(bundle.profile.rawConstitutionMarkdown || ""),
        rules: normalizedRules,
      };
    } else if (typeof bundle.rulesContent === "string") {
      nextProfile = {
        schema: 2,
        updatedAt: new Date().toISOString(),
        preset: null,
        rawConstitutionMarkdown: "",
        rules: parseLegacyRulesMarkdown(bundle.rulesContent),
      };
    }

    const preview = renderHydrationTargets(paths, nextProfile);
    if (preview.totalAlwaysBytes > MAX_RULES_BYTES) {
      console.log(
        JSON.stringify({
          ok: false,
          error: "IMPORT_RULES_EXCEED_BUDGET",
          bytes: preview.totalAlwaysBytes,
          limit: MAX_RULES_BYTES,
        })
      );
      process.exit(2);
    }

    if (currentChecked.ok) backupProfile(paths, currentChecked.profile);
    writeJsonSafe(paths.profilePath, nextProfile);
    const hyd = hydrateProfileToLocalRules(paths, nextProfile, { enforceBudget: true });
    if (!hyd.ok) {
      console.log(JSON.stringify(hyd));
      process.exit(1);
    }

    if (Array.isArray(bundle.ignoredOrPromoted)) {
      const merged = Array.from(new Set([...readMarkedKeys(paths), ...bundle.ignoredOrPromoted]));
      writeJsonSafe(paths.ignoredPath, merged);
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

  const healthy =
    nodeOk &&
    snap.profileOk &&
    Boolean(pluginJson) &&
    Boolean(hooksJson) &&
    launchersOk &&
    rulesBytes <= MAX_RULES_BYTES &&
    skillDescBytes > 0 &&
    skillDescBytes <= 130 &&
    dataDirWritable;

  console.log(
    JSON.stringify(
      {
        ok: healthy,
        version: pluginJson?.version || "2.0.0",
        nodeVersion,
        nodeOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        hydrationError: snap.error,
        execPath: process.execPath,
        cachedNodePath,
        launchersOk,
        pluginManifestOk: Boolean(pluginJson),
        hooksManifestOk: Boolean(hooksJson),
        rulesBytes,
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
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  const cmd = argv[0];
  const rest = argv.slice(1);
  const paths = getPaths();

  if (cmd === "status") cmdStatus(paths);
  else if (cmd === "candidates") cmdCandidates(paths, rest);
  else if (cmd === "apply-rule") cmdApplyRule(paths, rest);
  else if (cmd === "remove-rule") cmdRemoveRule(paths, rest);
  else if (cmd === "presets") cmdPresets(paths);
  else if (cmd === "apply-preset") cmdApplyPreset(paths, rest);
  else if (cmd === "hydrate") cmdHydrate(paths);
  else if (cmd === "backtest") cmdBacktest(paths, rest);
  else if (cmd === "dashboard-data") cmdDashboardData(paths);
  else if (cmd === "undo") cmdUndo(paths);
  else if (cmd === "ignore") cmdMarkKey(paths, rest[0], "ignore");
  else if (cmd === "promote") cmdMarkKey(paths, rest[0], "promote");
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
