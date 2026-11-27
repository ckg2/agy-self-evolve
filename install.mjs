#!/usr/bin/env node
/**
 * Cross-platform installer & lossless v1/personal-edition upgrader for agy-self-evolve v2.0.
 * Usage:
 *   node install.mjs [--target <pluginDir>] [--data-dir <dataDir>] [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  getPaths,
  writeFileAtomicSync,
  withDataLock,
  readJsonSafe,
  writeJsonSafe,
  createEmptyProfile,
  normalizeAntigravityGlobs,
  hydrateProfileToLocalRules,
} from "./scripts/run_hook.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

const RUNTIME_ITEMS = [
  "plugin.json",
  "hooks.json",
  "package.json",
  "install.mjs",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  ".gitignore",
  ".gitattributes",
  "assets",
  "presets",
  "scripts",
  "skills",
];

const KNOWN_INSTALL_FLAGS = new Set(["--target", "--data-dir", "--dry-run", "--help", "-h"]);

function getFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return "";
  const val = args[idx + 1];
  if (KNOWN_INSTALL_FLAGS.has(val) || val.startsWith("--")) return "";
  return val;
}

function copyRecursiveSync(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursiveSync(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function ensureExecutableMode(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o755);
  } catch {
    // Ignore on filesystems without POSIX mode bits
  }
}

function parseFrontmatterMarkdown(content) {
  const m = String(content || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(content || "").trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return { meta, body: m[2].trim() };
}

function extractLegacyV1Rules(markdown) {
  const startMarker = "<!-- AGY-SELF-EVOLVE:RULES-START -->";
  const endMarker = "<!-- AGY-SELF-EVOLVE:RULES-END -->";
  const sIdx = markdown.indexOf(startMarker);
  const eIdx = markdown.indexOf(endMarker);
  if (sIdx === -1 || eIdx === -1 || eIdx < sIdx) return null;
  const body = markdown.slice(sIdx + startMarker.length, eIdx);
  const rules = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("<!--")) continue;
    const m = trimmed.match(/^-\s+\[([^\]]+)\]\s+(.*)$/);
    if (m) {
      rules.push({
        id: m[1].trim(),
        trigger: "always_on",
        text: m[2].trim(),
        supersedes: null,
        updatedAt: new Date().toISOString(),
      });
    }
  }
  return rules;
}

function isBlankOrPointerAgentsMd(content) {
  const s = String(content || "").trim();
  if (!s) return true;
  if (s.includes("Blank slate on fresh install.")) return true;
  if (s.includes("Keep this git-tracked file unmodified")) return true;
  return false;
}

function cleanSelfTriggeredObservations(obsPath, backupDir) {
  if (!fs.existsSync(obsPath)) return 0;
  const raw = fs.readFileSync(obsPath, "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return 0;

  const kept = [];
  let removed = 0;
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      const sample = String(rec.sample || rec.clause || "");
      const skeleton = String(rec.skeleton || "");
      const isSlashSelfTrigger =
        /^(?:\s*\/[A-Za-z0-9_-]+)*\s*\/(?:evolve|evole|plugin)(?=\s|$)/i.test(sample) ||
        /^<path>\s+(?:init|status|undo|export|import|dashboard|boost-jev)\b/i.test(skeleton);
      const isLegacyAnchorOnlySelfTrigger =
        rec.schema === 1 && !rec.sample && !rec.clause && Array.isArray(rec.anchors);
      if (isSlashSelfTrigger || isLegacyAnchorOnlySelfTrigger) {
        removed += 1;
        continue;
      }
      kept.push(line);
    } catch {
      kept.push(line);
    }
  }

  if (removed > 0) {
    fs.mkdirSync(backupDir, { recursive: true });
    writeFileAtomicSync(path.join(backupDir, "observations.before-clean.jsonl"), raw);
    writeFileAtomicSync(obsPath, kept.length > 0 ? kept.join("\n") + "\n" : "");
  }
  return removed;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: node install.mjs [--target <pluginDir>] [--data-dir <dataDir>] [--dry-run]"
    );
    process.exit(0);
  }

  const rawTargetFlag = args.includes("--target") ? getFlag(args, "--target") : null;
  if (args.includes("--target") && !rawTargetFlag) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_TARGET_VALUE" }));
    process.exit(1);
  }
  const rawDataFlag = args.includes("--data-dir") ? getFlag(args, "--data-dir") : null;
  if (args.includes("--data-dir") && !rawDataFlag) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_DATA_DIR_VALUE" }));
    process.exit(1);
  }

  const dryRun = args.includes("--dry-run");
  const targetDir = path.resolve(
    rawTargetFlag ||
      path.join(os.homedir(), ".gemini", "config", "plugins", "agy-self-evolve")
  );
  if (rawDataFlag) {
    process.env.AGY_EVOLVE_DATA_DIR = path.resolve(rawDataFlag);
  }

  const targetPaths = getPaths(targetDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const upgradeBackupDir = path.join(targetPaths.backupsDir, `upgrade-${stamp}`);

  const targetExists = fs.existsSync(targetDir);
  let migratedConstitution = false;
  let migratedRulesCount = 0;

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          sourceRepo: REPO_ROOT,
          targetDir,
          dataDir: targetPaths.dataDir,
          existingInstallDetected: targetExists,
          nodePathToCache: process.execPath,
        },
        null,
        2
      )
    );
    process.exit(0);
  }

  fs.mkdirSync(targetPaths.dataDir, { recursive: true });

  withDataLock(targetPaths.dataDir, () => {
    // 1. Snapshot existing plugin installation & migrate custom rules into profile.json losslessly
    const migratedScopedSourceFiles = [];
    if (targetExists && path.resolve(targetDir) !== REPO_ROOT) {
      copyRecursiveSync(targetDir, path.join(upgradeBackupDir, "plugin_snapshot"));

      if (!fs.existsSync(targetPaths.profilePath)) {
        const nextProfile = createEmptyProfile();
        nextProfile.updatedAt = new Date().toISOString();

        const oldAgentsPath = path.join(targetDir, "rules", "AGENTS.md");
        if (fs.existsSync(oldAgentsPath)) {
          const oldAgentsText = fs.readFileSync(oldAgentsPath, "utf8");
          const v1Rules = extractLegacyV1Rules(oldAgentsText);
          if (v1Rules && v1Rules.length > 0) {
            nextProfile.rules.push(...v1Rules);
            migratedRulesCount += v1Rules.length;
          } else if (!isBlankOrPointerAgentsMd(oldAgentsText)) {
            nextProfile.rawConstitutionMarkdown = oldAgentsText.trim();
            migratedConstitution = true;
          }
        }

        const oldRulesDir = path.join(targetDir, "rules");
        if (fs.existsSync(oldRulesDir)) {
          for (const f of fs.readdirSync(oldRulesDir)) {
            if (
              f.toLowerCase() === "agents.md" ||
              f.toLowerCase().endsWith(".local.md") ||
              !f.toLowerCase().endsWith(".md")
            ) {
              continue;
            }
            const full = path.join(oldRulesDir, f);
            if (!fs.statSync(full).isFile()) continue;
            const parsed = parseFrontmatterMarkdown(fs.readFileSync(full, "utf8"));
            const ruleId = path.basename(f, path.extname(f));
            const trig = parsed.meta.trigger || "model_decision";
            nextProfile.rules.push({
              id: ruleId,
              trigger: trig,
              globs: trig === "glob" ? normalizeAntigravityGlobs(parsed.meta.globs || "**/*") : "",
              description: parsed.meta.description || ruleId,
              text: parsed.body,
              supersedes: null,
              updatedAt: new Date().toISOString(),
            });
            migratedRulesCount += 1;
            migratedScopedSourceFiles.push(full);
          }
        }

        if (migratedConstitution || migratedRulesCount > 0) {
          writeJsonSafe(targetPaths.profilePath, nextProfile);
        }
      }
    }

    // 2. Copy v2.0 runtime bundle
    if (path.resolve(targetDir) !== REPO_ROOT) {
      fs.mkdirSync(targetDir, { recursive: true });
      for (const item of RUNTIME_ITEMS) {
        const src = path.join(REPO_ROOT, item);
        if (fs.existsSync(src)) {
          copyRecursiveSync(src, path.join(targetDir, item));
        }
      }
      fs.mkdirSync(path.join(targetDir, "rules"), { recursive: true });
      fs.copyFileSync(
        path.join(REPO_ROOT, "rules", "AGENTS.md"),
        path.join(targetDir, "rules", "AGENTS.md")
      );

      for (const exeRel of [
        path.join("scripts", "hook_entry.sh"),
        path.join("scripts", "run_hook.mjs"),
        path.join("scripts", "evolve_cli.mjs"),
        "install.mjs",
      ]) {
        ensureExecutableMode(path.join(targetDir, exeRel));
      }

      // Remove obsolete v1/personal hook file or migrated non-local rule files to avoid duplicate loading
      const legacyHook = path.join(targetDir, "scripts", "observe_hook.mjs");
      if (fs.existsSync(legacyHook)) fs.rmSync(legacyHook, { force: true });
      for (const oldFile of migratedScopedSourceFiles) {
        if (fs.existsSync(oldFile)) fs.rmSync(oldFile, { force: true });
      }
    }

    // 3. Merge legacy promoted_keys.json & scrub self-triggered observation noise
    if (fs.existsSync(targetPaths.legacyPromotedPath)) {
      const oldKeys = readJsonSafe(targetPaths.legacyPromotedPath, []);
      const curKeys = readJsonSafe(targetPaths.ignoredPath, []);
      const merged = Array.from(new Set([...curKeys, ...oldKeys]));
      writeJsonSafe(targetPaths.ignoredPath, merged);
    }
    const cleanedSelfTriggers = cleanSelfTriggeredObservations(
      targetPaths.obsPath,
      upgradeBackupDir
    );

    // 4. Cache resolved Node binary path (git-clean, inside dataDir) & hydrate rules/*.local.md
    writeFileAtomicSync(targetPaths.nodePathFile, process.execPath.trim());
    const hydration = hydrateProfileToLocalRules(targetPaths, undefined, { enforceBudget: false });

    const dirSlug = path.basename(targetDir);
    console.log(
      JSON.stringify(
        {
          ok: hydration.ok,
          installedTo: targetDir,
          dataDir: targetPaths.dataDir,
          cachedNodePath: process.execPath,
          backupDir: targetExists ? upgradeBackupDir : null,
          migratedConstitution,
          migratedRulesCount,
          cleanedSelfTriggers,
          hydration,
          customizationLink: `customization://${dirSlug}`,
        },
        null,
        2
      )
    );
    if (!hydration.ok) process.exit(1);
  });
}

main();
