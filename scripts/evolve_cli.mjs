#!/usr/bin/env node
/**
 * Deterministic management CLI for agy-self-evolve.
 * Provides atomic rule updates, backup/undo, ignore/promote, export/import, reset, and doctor.
 */
import fs from "node:fs";
import path from "node:path";
import {
  MAX_RULES_BYTES,
  getPaths,
  readJsonSafe,
  writeJsonSafe,
  aggregateCandidates,
} from "./run_hook.mjs";

const START_MARKER = "<!-- AGY-SELF-EVOLVE:RULES-START -->";
const END_MARKER = "<!-- AGY-SELF-EVOLVE:RULES-END -->";
const BLANK_RULES_TEMPLATE = `# Personal Preferences & Engineering Guidelines (Managed by agy-self-evolve)

${START_MARKER}
<!-- Blank slate on fresh install. Run \`/evolve init\` to bootstrap, or just use Antigravity normally — mature preferences confirmed via \`/evolve\` will be maintained here within a strict <4KB budget. -->
${END_MARKER}
`;

function printHelp() {
  console.log(`agy-self-evolve CLI

Usage:
  node scripts/evolve_cli.mjs <command> [options]

Commands:
  --help                                         Show this help text
  status                                         Print budget, ledger, and backup status as JSON
  candidates [--all]                             List mature (or all) candidate patterns as JSON
  apply-rule --id <id> --text <txt> [--supersedes <oldId>]
                                                 Atomically add or replace a rule (enforces <4KB cap)
  undo                                           Restore the most recent rules/AGENTS.md backup
  ignore <key>                                   Suppress a candidate key from future prompts
  promote <key>                                  Mark a candidate key as promoted
  export --out <file>                            Export rules and learned state to a JSON bundle
  import --in <file>                             Import rules and learned state from a JSON bundle
  reset --confirm                                Restore blank-slate rules and clear local state
  doctor [--fix-node]                            Verify Node, manifests, SKILL.md budget, and dataDir
`);
}

function getFlag(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : "";
}

function backupRules(paths) {
  if (!fs.existsSync(paths.rulesFile)) return null;
  fs.mkdirSync(paths.backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(paths.backupsDir, `AGENTS.${stamp}.${process.pid}.md`);
  fs.copyFileSync(paths.rulesFile, backupPath);
  const existing = fs
    .readdirSync(paths.backupsDir)
    .filter((n) => n.startsWith("AGENTS.") && n.endsWith(".md"))
    .sort();
  while (existing.length > 20) {
    const oldest = existing.shift();
    fs.rmSync(path.join(paths.backupsDir, oldest), { force: true });
  }
  return backupPath;
}

function cmdStatus(paths) {
  const rulesBytes = fs.existsSync(paths.rulesFile) ? fs.statSync(paths.rulesFile).size : 0;
  const obsLines = fs.existsSync(paths.obsPath)
    ? fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean).length
    : 0;
  const allCandidates = aggregateCandidates(paths);
  const matureCount = allCandidates.filter((c) => c.mature).length;
  const ignoredCount = readJsonSafe(paths.ignoredPath, []).length;
  const backupsCount = fs.existsSync(paths.backupsDir)
    ? fs.readdirSync(paths.backupsDir).filter((n) => n.endsWith(".md")).length
    : 0;

  console.log(
    JSON.stringify(
      {
        ok: true,
        rulesFile: paths.rulesFile,
        rulesBytes,
        maxRulesBytes: MAX_RULES_BYTES,
        withinBudget: rulesBytes <= MAX_RULES_BYTES,
        totalObservations: obsLines,
        activeCandidates: allCandidates.length,
        matureCandidatesCount: matureCount,
        ignoredOrPromotedCount: ignoredCount,
        backupsCount,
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
  if (!id || !text) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_ID_OR_TEXT" }));
    process.exit(1);
  }

  const current = fs.existsSync(paths.rulesFile)
    ? fs.readFileSync(paths.rulesFile, "utf8")
    : BLANK_RULES_TEMPLATE;
  const startIdx = current.indexOf(START_MARKER);
  const endIdx = current.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_RULE_MARKERS" }));
    process.exit(1);
  }

  const before = current.slice(0, startIdx + START_MARKER.length);
  const body = current.slice(startIdx + START_MARKER.length, endIdx);
  const after = current.slice(endIdx);

  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !l.includes("Blank slate on fresh install."))
    .filter((l) => !l.startsWith(`- [${id}] `))
    .filter((l) => !supersedes || !l.startsWith(`- [${supersedes}] `));

  const suffix = supersedes ? ` (supersedes ${supersedes})` : "";
  lines.push(`- [${id}] ${text}${suffix}`);

  const nextContent = `${before}\n${lines.join("\n")}\n${after}`;
  const nextBytes = Buffer.byteLength(nextContent, "utf8");
  if (nextBytes > MAX_RULES_BYTES) {
    console.log(
      JSON.stringify({
        ok: false,
        error: "RULES_BUDGET_EXCEEDED",
        bytes: nextBytes,
        limit: MAX_RULES_BYTES,
      })
    );
    process.exit(2);
  }

  const backupFile = backupRules(paths);
  fs.mkdirSync(path.dirname(paths.rulesFile), { recursive: true });
  fs.writeFileSync(paths.rulesFile, nextContent, "utf8");
  console.log(JSON.stringify({ ok: true, id, supersedes: supersedes || null, bytes: nextBytes, backupFile }));
}

function cmdUndo(paths) {
  if (!fs.existsSync(paths.backupsDir)) {
    console.log(JSON.stringify({ ok: false, error: "NO_BACKUPS_FOUND" }));
    process.exit(1);
  }
  const files = fs
    .readdirSync(paths.backupsDir)
    .filter((n) => n.startsWith("AGENTS.") && n.endsWith(".md"))
    .sort();
  if (files.length === 0) {
    console.log(JSON.stringify({ ok: false, error: "NO_BACKUPS_FOUND" }));
    process.exit(1);
  }
  const latest = files[files.length - 1];
  const latestPath = path.join(paths.backupsDir, latest);
  const content = fs.readFileSync(latestPath, "utf8");
  fs.writeFileSync(paths.rulesFile, content, "utf8");
  fs.rmSync(latestPath, { force: true });
  console.log(
    JSON.stringify({
      ok: true,
      restoredFrom: latest,
      bytes: Buffer.byteLength(content, "utf8"),
    })
  );
}

function cmdMarkKey(paths, key, mode) {
  if (!key) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_KEY" }));
    process.exit(1);
  }
  const arr = readJsonSafe(paths.ignoredPath, []);
  if (!arr.includes(key)) arr.push(key);
  writeJsonSafe(paths.ignoredPath, arr);
  console.log(JSON.stringify({ ok: true, mode, key, totalMarked: arr.length }));
}

function cmdExport(paths, args) {
  const outFile = getFlag(args, "--out");
  if (!outFile) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OUT_PATH" }));
    process.exit(1);
  }
  const bundle = {
    schema: 1,
    exportedAt: new Date().toISOString(),
    rulesContent: fs.existsSync(paths.rulesFile)
      ? fs.readFileSync(paths.rulesFile, "utf8")
      : BLANK_RULES_TEMPLATE,
    ignoredOrPromoted: readJsonSafe(paths.ignoredPath, []),
    observations: fs.existsSync(paths.obsPath)
      ? fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean)
      : [],
  };
  writeJsonSafe(path.resolve(outFile), bundle);
  console.log(JSON.stringify({ ok: true, outFile: path.resolve(outFile), observations: bundle.observations.length }));
}

function cmdImport(paths, args) {
  const inFile = getFlag(args, "--in");
  if (!inFile || !fs.existsSync(path.resolve(inFile))) {
    console.log(JSON.stringify({ ok: false, error: "MISSING_OR_INVALID_IN_FILE" }));
    process.exit(1);
  }
  const bundle = JSON.parse(fs.readFileSync(path.resolve(inFile), "utf8"));
  if (typeof bundle.rulesContent === "string") {
    const bytes = Buffer.byteLength(bundle.rulesContent, "utf8");
    if (bytes > MAX_RULES_BYTES) {
      console.log(JSON.stringify({ ok: false, error: "IMPORT_RULES_EXCEED_BUDGET", bytes, limit: MAX_RULES_BYTES }));
      process.exit(2);
    }
    backupRules(paths);
    fs.mkdirSync(path.dirname(paths.rulesFile), { recursive: true });
    fs.writeFileSync(paths.rulesFile, bundle.rulesContent, "utf8");
  }
  if (Array.isArray(bundle.ignoredOrPromoted)) {
    const merged = Array.from(new Set([...readJsonSafe(paths.ignoredPath, []), ...bundle.ignoredOrPromoted]));
    writeJsonSafe(paths.ignoredPath, merged);
  }
  if (Array.isArray(bundle.observations) && bundle.observations.length > 0) {
    fs.mkdirSync(path.dirname(paths.obsPath), { recursive: true });
    fs.appendFileSync(paths.obsPath, bundle.observations.join("\n") + "\n", "utf8");
  }
  console.log(JSON.stringify({ ok: true, importedFrom: path.resolve(inFile) }));
}

function cmdReset(paths, args) {
  if (!args.includes("--confirm")) {
    console.log(JSON.stringify({ ok: false, error: "CONFIRM_REQUIRED", hint: "Pass --confirm to reset" }));
    process.exit(1);
  }
  backupRules(paths);
  fs.mkdirSync(path.dirname(paths.rulesFile), { recursive: true });
  fs.writeFileSync(paths.rulesFile, BLANK_RULES_TEMPLATE, "utf8");
  for (const f of [paths.obsPath, paths.pendingPath, paths.seenPath, paths.ignoredPath]) {
    if (fs.existsSync(f)) fs.rmSync(f, { force: true });
  }
  console.log(JSON.stringify({ ok: true, reset: "blank-slate" }));
}

function cmdDoctor(paths, args) {
  const fixNode = args.includes("--fix-node");
  const nodeVersion = process.versions.node;
  const [major, minor] = nodeVersion.split(".").map(Number);
  const nodeOk = major > 18 || (major === 18 && minor >= 18);

  const pluginJson = readJsonSafe(paths.pluginManifest, null);
  const hooksJson = readJsonSafe(paths.hooksFile, null);
  let fixedNodePath = false;

  if (fixNode && hooksJson) {
    const quotedNode = `"${process.execPath}"`;
    const patchHandlers = (list) => {
      for (const h of list || []) {
        if (typeof h.command === "string" && h.command.startsWith("node ")) {
          h.command = `${quotedNode} ${h.command.slice(5)}`;
          fixedNodePath = true;
        }
      }
    };
    const rootHook = hooksJson["agy-self-evolve-hooks"];
    if (rootHook) {
      patchHandlers(rootHook.SessionStart);
      patchHandlers(rootHook.Stop);
      for (const grp of rootHook.PostToolUse || []) patchHandlers(grp.hooks);
    }
    if (fixedNodePath) writeJsonSafe(paths.hooksFile, hooksJson);
  }

  let skillDescBytes = 0;
  if (fs.existsSync(paths.skillFile)) {
    const m = fs.readFileSync(paths.skillFile, "utf8").match(/description:\s*"([^"]+)"/);
    if (m) skillDescBytes = Buffer.byteLength(m[1], "utf8");
  }
  const rulesBytes = fs.existsSync(paths.rulesFile) ? fs.statSync(paths.rulesFile).size : 0;

  let dataDirWritable = false;
  try {
    fs.mkdirSync(paths.dataDir, { recursive: true });
    const probe = path.join(paths.dataDir, `.doctor-${process.pid}`);
    fs.writeFileSync(probe, "1", "utf8");
    fs.rmSync(probe, { force: true });
    dataDirWritable = true;
  } catch {
    dataDirWritable = false;
  }

  const healthy =
    nodeOk && !!pluginJson && !!hooksJson && rulesBytes <= MAX_RULES_BYTES && skillDescBytes <= 145 && dataDirWritable;

  console.log(
    JSON.stringify(
      {
        ok: healthy,
        nodeVersion,
        nodeOk,
        execPath: process.execPath,
        fixedNodePath,
        pluginManifestOk: !!pluginJson,
        hooksManifestOk: !!hooksJson,
        rulesBytes,
        skillDescBytes,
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

main();
