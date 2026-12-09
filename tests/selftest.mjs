#!/usr/bin/env node
/**
 * 61-item cross-platform functional, host-contract, concurrency, sidecar DOM & red-team regression suite for agy-self-evolve v2.1.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  extractBinaryStem,
  containsSecretValue,
  hydrateProfileToLocalRules,
  inspectHydrationState,
  findOrphanLocalRuleFiles,
  renderHydrationTargets,
  withDataLock,
  aggregateCandidates,
  getPaths,
  normalizeAsr,
  buildRuleSemanticKey,
} from "../scripts/run_hook.mjs";
import { createPanelHandlers } from "../sidecars/evolve_panel/panel_core.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_EXE = process.execPath;
const HOOK_SCRIPT = path.join(REPO_ROOT, "scripts", "run_hook.mjs");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "evolve_cli.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "install.mjs");

function runHook(eventName, payloadObj, extraEnv = {}, cwd = REPO_ROOT) {
  const res = spawnSync(NODE_EXE, [HOOK_SCRIPT, "--event", eventName], {
    cwd,
    input: JSON.stringify(payloadObj),
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
  assert.equal(res.status, 0, `Hook ${eventName} exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function runCli(args, extraEnv = {}, allowFail = false, cwd = REPO_ROOT) {
  const res = spawnSync(NODE_EXE, [CLI_SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
  if (!allowFail) {
    assert.equal(
      res.status,
      0,
      `CLI ${args.join(" ")} failed (${res.status}): ${res.stdout} ${res.stderr}`
    );
  }
  return res;
}

function runAsyncProc(script, args, env, stdinStr = "") {
  return new Promise((resolve) => {
    const child = spawn(NODE_EXE, [script, ...args], { env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    if (stdinStr) child.stdin.write(stdinStr);
    child.stdin.end();
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function walkFiles(dir, out = []) {
  const skipLegacy = process.env.AGY_EVOLVE_SKIP_LEGACY_SNAPSHOT === "1";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    if (skipLegacy && entry.name === "_legacy_v1_snapshot") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function readObs(dataDir) {
  const p = path.join(dataDir, "observations.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function findPosixSh() {
  if (process.platform !== "win32") return "sh";
  const whereGit = spawnSync("where.exe", ["git"], { encoding: "utf8" });
  if (whereGit.status === 0) {
    const gitExe = whereGit.stdout.trim().split(/\r?\n/)[0];
    if (gitExe) {
      const candidate = path.resolve(path.dirname(gitExe), "..", "bin", "sh.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "";
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-oss-v2-test-"));
  try {
    const dataDir = path.join(tmpDir, "data");
    const rulesDir = path.join(tmpDir, "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    const trackedAgentsMd = path.join(rulesDir, "AGENTS.md");
    fs.copyFileSync(path.join(REPO_ROOT, "rules", "AGENTS.md"), trackedAgentsMd);
    const trackedOriginalContent = fs.readFileSync(trackedAgentsMd, "utf8");

    const env = {
      AGY_EVOLVE_DATA_DIR: dataDir,
      AGY_EVOLVE_RULES_DIR: rulesDir,
    };

    // T01: Bilingual durable preference capture + local exception filtering
    const rStopEn = runHook(
      "Stop",
      {
        conversationId: "c-en-1",
        lastUserInput: "For this test skip lint, from now on always use pnpm instead of npm",
      },
      env
    );
    assert.deepEqual(rStopEn, { decision: "stop" });
    runHook(
      "Stop",
      {
        conversationId: "c-zh-1",
        lastUserInput: "这个一次性测试先不要写注释，以后生成的报告都放到 docs 目录",
      },
      env
    );
    const obsT1 = readObs(dataDir);
    assert.equal(obsT1.some((r) => r.sample.includes("pnpm instead of npm")), true);
    assert.equal(obsT1.some((r) => r.sample.includes("skip lint")), false);
    assert.equal(obsT1.some((r) => r.sample.includes("docs 目录")), true);
    assert.equal(obsT1.some((r) => r.sample.includes("先不要写注释")), false);
    console.log("[PASS] T01 Bilingual rule capture & local exception filtering");

    // T02 (O1 Regression): Slash commands (/evolve, /boost /evolve) never self-trigger observations
    const countBeforeSlash = readObs(dataDir).length;
    runHook(
      "Stop",
      {
        conversationId: "slash-1",
        lastUserInput: "/evolve init Bootstrap my personal preferences from existing configs",
      },
      env
    );
    runHook(
      "Stop",
      {
        conversationId: "slash-2",
        lastUserInput: "/boost /evolve boost-jev review this architecture from first principles",
      },
      env
    );
    assert.equal(readObs(dataDir).length, countBeforeSlash, "T02 failed: slash command self-logged");
    console.log("[PASS] T02 (O1) Slash command self-trigger immunity");

    // T03 (O2-a Regression): Relative paths across distinct top-level folders merge into 1 workflow motif
    const motifPrompts = [
      { id: "m-1", text: "Please inspect CSS layout for src/app.tsx and verify zero console errors" },
      { id: "m-2", text: "Can you inspect CSS layout for pages/home.tsx and verify zero console errors" },
      { id: "m-3", text: "Remember to inspect CSS layout for components/nav.tsx and verify zero console errors" },
    ];
    for (const p of motifPrompts) {
      runHook("Stop", { conversationId: p.id, lastUserInput: p.text }, env);
    }
    const candMotif = JSON.parse(runCli(["candidates"], env).stdout).candidates.filter(
      (c) => c.kind === "workflow_motif"
    );
    assert.equal(candMotif.length, 1, "T03 failed: relative paths across folders did not merge");
    assert.equal(candMotif[0].count, 3);
    assert.equal(candMotif[0].conversations, 3);
    console.log("[PASS] T03 (O2-a) Cross-folder relative path normalization & motif clustering");

    // T04 (O2-b Regression): Quoted encyclopedic / chitchat queries do NOT merge into workflows
    const countBeforeChat = readObs(dataDir).length;
    for (const [idx, topic] of ["Roman Empire", "Quantum Physics", "Renaissance Art"].entries()) {
      runHook(
        "Stop",
        { conversationId: `chat-${idx}`, lastUserInput: `Tell me about "${topic}" in history` },
        env
      );
    }
    assert.equal(readObs(dataDir).length, countBeforeChat, "T04 failed: chitchat flooded ledger");
    console.log("[PASS] T04 (O2-b) Action-verb gate blocks chitchat / trivia flooding");

    // T05 (O3-a/c Regression): Synonym preference paraphrasing merges into 1 key; lead-in fragment dropped
    runHook(
      "Stop",
      {
        conversationId: "c-en-2",
        lastUserInput: "Remember my preference, always prefer pnpm over npm",
      },
      env
    );
    runHook(
      "Stop",
      {
        conversationId: "c-en-3",
        lastUserInput: "By default always use pnpm rather than npm",
      },
      env
    );
    const allCandsT5 = JSON.parse(runCli(["candidates", "--all"], env).stdout).candidates;
    const pnpmCluster = allCandsT5.find((c) => c.key === "rule:prefer:pnpm-over-npm");
    assert.ok(pnpmCluster, "T05 failed: canonical pnpm preference cluster missing");
    assert.equal(pnpmCluster.count, 3);
    assert.equal(pnpmCluster.mature, true);
    assert.equal(
      allCandsT5.some((c) => /^remember my preference$/i.test(c.sample)),
      false,
      "T05 failed: empty lead-in fragment leaked"
    );
    console.log("[PASS] T05 (O3-a/c) Slot-polarity synonym clustering & empty lead-in suppression");

    // T06 (O3-b Regression): Direct negative corrections ("Don't use emojis...") captured & merged
    const emojiInputs = [
      { id: "em-1", text: "Don't use emojis in responses, give direct answers." },
      { id: "em-2", text: "Never use emoji in answers" },
      { id: "em-3", text: "Stop using emojis" },
    ];
    for (const item of emojiInputs) {
      runHook("Stop", { conversationId: item.id, lastUserInput: item.text }, env);
    }
    const emojiCand = JSON.parse(runCli(["candidates"], env).stdout).candidates.find(
      (c) => c.key === "rule:neg:emoji"
    );
    assert.ok(emojiCand && emojiCand.mature, "T06 failed: direct emoji correction did not mature");
    console.log("[PASS] T06 (O3-b) Direct negative correction recall & singularized clustering");

    // T07: Chinese ASR homophone normalization & multi-operator methodology motif
    runHook(
      "Stop",
      {
        conversationId: "asr-1",
        lastUserInput: "请从第一行原理出发进行苏格拉地式追问并对抗是审查启动 j e v 判断",
      },
      env
    );
    const asrObs = readObs(dataDir).find((r) => r.key?.startsWith("motif:method:"));
    assert.ok(asrObs && asrObs.key.includes("first-principles") && asrObs.key.includes("jev"));
    console.log("[PASS] T07 Bilingual methodology operator & ASR homophone normalization");

    // T08 (O4 Regression): Bare env var names allowed; real secrets (AIzaSy / sk- / Bearer / assignment) blocked
    const fakeGoogleKey = ["AIzaSyD1234567890", "abcdefghijklmnopqrstuv"].join("");
    const fakeSkKey = ["sk-proj-1234567890", "abcdefghij"].join("");
    runHook(
      "Stop",
      {
        conversationId: "sec-allow",
        lastUserInput: "From now on always read GEMINI_API_KEY from .env instead of hardcoding",
      },
      env
    );
    runHook(
      "Stop",
      {
        conversationId: "sec-redact",
        lastUserInput: `Always use key ${fakeGoogleKey} in requests`,
      },
      env
    );
    runHook(
      "PostToolUse",
      {
        conversationId: "sec-cmd",
        stepIdx: 1,
        error: "exit 1",
        toolCall: {
          name: "run_command",
          args: { CommandLine: `curl -H "x-api-key: ${fakeGoogleKey}" https://a.test` },
        },
      },
      env
    );
    runHook(
      "PostToolUse",
      {
        conversationId: "sec-cmd",
        stepIdx: 2,
        toolCall: {
          name: "run_command",
          args: { CommandLine: `curl -s -H "Authorization: Bearer ${fakeSkKey}" https://a.test` },
        },
      },
      env
    );
    const rawLedgerText = fs.readFileSync(path.join(dataDir, "observations.jsonl"), "utf8");
    assert.equal(rawLedgerText.includes("GEMINI_API_KEY from .env"), true, "T08 failed: bare env var rule dropped");
    assert.equal(rawLedgerText.includes(fakeGoogleKey), false, "T08 failed: Google API key leaked");
    assert.equal(rawLedgerText.includes(fakeSkKey), false, "T08 failed: sk- token leaked");
    console.log("[PASS] T08 (O4) Bare env-var preservation & live credential redaction");

    // T09 (O7-a/b Regression): PostToolUse PowerShell `&`, `git push -> git status`, TDD loop vs true repair
    runHook(
      "PostToolUse",
      {
        conversationId: "ps-amp",
        stepIdx: 1,
        error: "exit 1",
        toolCall: { name: "run_command", args: { CommandLine: '& "/usr/bin/node" build_a.mjs --bad' } },
      },
      env
    );
    runHook(
      "PostToolUse",
      {
        conversationId: "ps-amp",
        stepIdx: 2,
        toolCall: { name: "run_command", args: { CommandLine: '& "/usr/bin/python3" script_b.py' } },
      },
      env
    );
    runHook(
      "PostToolUse",
      {
        conversationId: "git-flow",
        stepIdx: 1,
        error: "fatal: no upstream branch",
        toolCall: { name: "run_command", args: { CommandLine: "git push" } },
      },
      env
    );
    runHook(
      "PostToolUse",
      {
        conversationId: "git-flow",
        stepIdx: 2,
        toolCall: { name: "run_command", args: { CommandLine: "git status" } },
      },
      env
    );
    const obsAfterGitStatus = readObs(dataDir);
    assert.equal(
      obsAfterGitStatus.some((r) => r.stem === "&" || r.okCmd === "git status"),
      false,
      "T09 failed: PowerShell & or git status false repair recorded"
    );
    runHook(
      "PostToolUse",
      {
        conversationId: "git-flow",
        stepIdx: 3,
        toolCall: { name: "run_command", args: { CommandLine: "git push --set-upstream origin main" } },
      },
      env
    );
    const obsAfterTruePush = readObs(dataDir);
    assert.equal(
      obsAfterTruePush.some((r) => r.stem === "git:push" && r.trust === "untrusted_tool_trace"),
      true,
      "T09 failed: true git:push repair missed after interleaved git status"
    );
    console.log("[PASS] T09 (O7-a/b) PowerShell `&` & subcommand stem isolation + interleaved repair");

    // T10 (O7-c Regression): SessionStart zero-model-token notification + cooldown throttle
    const start1 = runHook("SessionStart", {}, env);
    const sysMsg = start1?.injectSteps?.[0]?.systemMessage;
    assert.equal(sysMsg?.systemMessage, "", "T10 failed: systemMessage must stay empty (0 model tokens)");
    assert.equal(String(sysMsg?.metadata?.user_markdown || "").includes("/evolve"), true);
    const start2 = runHook("SessionStart", {}, env);
    assert.deepEqual(start2, {}, "T10 failed: SessionStart repeated nag within cooldown window");
    const startExpired = runHook("SessionStart", {}, { ...env, AGY_EVOLVE_NOTIFY_COOLDOWN_MS: "0" });
    assert.ok(startExpired?.injectSteps?.length === 1, "T10 failed: cooldown=0 should allow notification");
    console.log("[PASS] T10 (O7-c) SessionStart 0-token banner & cooldown anti-nag lock");

    // T11 (O5 & O8 Regression): Git-clean .local.md hydration, multiline --supersedes (0 orphans), <4KB cap, undo
    const multiText = "Use pnpm for Node workspaces.\nLine2 detail of R01 that must not linger.";
    const addR01 = JSON.parse(
      runCli(["apply-rule", "--id", "R01", "--text", multiText], env).stdout
    );
    assert.equal(addR01.ok, true);
    assert.equal(
      fs.readFileSync(trackedAgentsMd, "utf8"),
      trackedOriginalContent,
      "T11 failed: git-tracked rules/AGENTS.md was mutated!"
    );
    const alwaysLocalPath = path.join(rulesDir, "evolved-always.local.md");
    assert.equal(fs.existsSync(alwaysLocalPath), true);
    assert.equal(fs.readFileSync(alwaysLocalPath, "utf8").includes("Line2 detail of R01"), true);

    const supR02 = JSON.parse(
      runCli(
        ["apply-rule", "--id", "R02", "--text", "Use pnpm --frozen-lockfile in CI.", "--supersedes", "R01"],
        env
      ).stdout
    );
    assert.equal(supR02.ok, true);
    const afterSupText = fs.readFileSync(alwaysLocalPath, "utf8");
    assert.equal(afterSupText.includes("[R01]"), false);
    assert.equal(afterSupText.includes("Line2 detail of R01"), false, "T11 (O5) failed: multiline orphan remained!");
    assert.equal(afterSupText.includes("[R02]"), true);

    const overBudget = runCli(["apply-rule", "--id", "R99", "--text", "x".repeat(4100)], env, true);
    assert.equal(overBudget.status, 2);
    assert.equal(JSON.parse(overBudget.stdout).error, "RULES_BUDGET_EXCEEDED");

    const undoRes = JSON.parse(runCli(["undo"], env).stdout);
    assert.equal(undoRes.ok, true);
    const restoredText = fs.readFileSync(alwaysLocalPath, "utf8");
    assert.equal(restoredText.includes("Line2 detail of R01"), true);
    assert.equal(restoredText.includes("[R02]"), false);
    console.log("[PASS] T11 (O5 & O8) Git-clean .local.md hydration, multiline --supersedes & undo");

    // T12: Scoped multi-trigger rules (glob & model_decision) + remove-rule pruning
    runCli(
      [
        "apply-rule",
        "--id",
        "TS-GLOB",
        "--trigger",
        "glob",
        "--globs",
        "**/*.ts, **/*.tsx",
        "--text",
        "Prefer strict TypeScript narrowing over type assertions.",
      ],
      env
    );
    runCli(
      [
        "apply-rule",
        "--id",
        "AUDIT-DECISION",
        "--trigger",
        "model_decision",
        "--description",
        "Load when writing security audit reports.",
        "--text",
        "Include CVSS vector and deterministic reproduction steps.",
      ],
      env
    );
    const globFile = path.join(rulesDir, "evolved-ts-glob.local.md");
    const mdFile = path.join(rulesDir, "evolved-audit-decision.local.md");
    assert.equal(fs.readFileSync(globFile, "utf8").includes("trigger: glob"), true);
    assert.equal(fs.readFileSync(mdFile, "utf8").includes("trigger: model_decision"), true);
    runCli(["remove-rule", "--id", "TS-GLOB"], env);
    assert.equal(fs.existsSync(globFile), false, "T12 failed: removed scoped rule file not pruned");
    console.log("[PASS] T12 Multi-trigger (glob / model_decision) hydration & orphan pruning");

    // T13 (SA-1 Regression): SessionStart self-healing after deleting .local.md files
    fs.rmSync(alwaysLocalPath, { force: true });
    fs.rmSync(mdFile, { force: true });
    assert.equal(fs.existsSync(alwaysLocalPath), false);
    runHook("SessionStart", {}, env);
    assert.equal(fs.existsSync(alwaysLocalPath), true, "T13 failed: always-on .local.md did not self-heal");
    assert.equal(fs.existsSync(mdFile), true, "T13 failed: scoped .local.md did not self-heal");
    console.log("[PASS] T13 (SA-1) SessionStart auto-heals missing .local.md files from profile.json");

    // T14: Built-in starter presets listing & application
    const presetsJson = JSON.parse(runCli(["presets"], env).stdout);
    assert.equal(presetsJson.count >= 3, true);
    const presetEnv = {
      AGY_EVOLVE_DATA_DIR: path.join(tmpDir, "preset-data"),
      AGY_EVOLVE_RULES_DIR: path.join(tmpDir, "preset-rules"),
    };
    fs.mkdirSync(presetEnv.AGY_EVOLVE_RULES_DIR, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(presetEnv.AGY_EVOLVE_RULES_DIR, "AGENTS.md"));
    const applyPresetRes = JSON.parse(
      runCli(["apply-preset", "--name", "fullstack-rigorous"], presetEnv).stdout
    );
    assert.equal(applyPresetRes.ok, true);
    assert.equal(applyPresetRes.scopedCount, 1);
    console.log("[PASS] T14 Starter presets catalog & apply-preset hydration");

    // T15 (O7-d Regression): Deterministic negative/positive corpus backtest CLI
    const btPass = JSON.parse(runCli(["backtest"], env).stdout);
    assert.equal(btPass.ok, true);
    assert.equal(btPass.falsePositives, 0);
    assert.equal(btPass.falsePositiveRate, 0);
    const btFail = runCli(["backtest", "--pattern", "skip running unit tests"], env, true);
    assert.equal(btFail.status, 1, "T15 failed: colliding pattern must fail backtest");
    const btFailJson = JSON.parse(btFail.stdout);
    assert.ok(btFailJson.falsePositives >= 1 && btFailJson.falsePositiveRate > 0, "T15 failed: falsePositiveRate remained 0 on failure!");
    console.log("[PASS] T15 (O7-d) CLI backtest runner (0% false positives + live non-zero FPR on bad regex)");

    // T16 (O6 Regression): Invoking CLI via absolute path from an arbitrary external workspace CWD
    const externalWorkspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ext-user-project-"));
    try {
      const extStatus = JSON.parse(runCli(["status"], env, false, externalWorkspaceCwd).stdout);
      const extDash = JSON.parse(runCli(["dashboard-data"], env, false, externalWorkspaceCwd).stdout);
      assert.equal(extStatus.ok, true);
      assert.equal(extDash.ok, true);
      assert.equal(typeof extDash.budget.percentUsed, "number");
      const skillMd = fs.readFileSync(path.join(REPO_ROOT, "skills", "evolve", "SKILL.md"), "utf8");
      assert.equal(skillMd.includes("<plugin_dir>/scripts/evolve_cli.mjs"), true);
      assert.equal(skillMd.includes("node scripts/evolve_cli.mjs"), false, "T16 failed: bare relative CLI path found in SKILL.md");
    } finally {
      fs.rmSync(externalWorkspaceCwd, { recursive: true, force: true });
    }
    console.log("[PASS] T16 (O6) External workspace CWD execution & dashboard-data JSON");

    // T17: ignore/promote suppression & legacy promoted_keys.json compatibility
    fs.writeFileSync(
      path.join(dataDir, "promoted_keys.json"),
      JSON.stringify(["rule:neg:emoji"]),
      "utf8"
    );
    runCli(["ignore", candMotif[0].key], env);
    runCli(["promote", "rule:prefer:pnpm-over-npm"], env);
    const remainingMature = JSON.parse(runCli(["candidates"], env).stdout).candidates;
    assert.equal(remainingMature.length, 0, "T17 failed: marked candidates still active");
    console.log("[PASS] T17 Candidate ignore/promote & legacy promoted_keys.json merge");

    // T18 (SA-4 Regression): Sanitized default export + v2 & v1 bundle import
    const bundleV2 = path.join(tmpDir, "v2.export.json");
    runCli(["export", "--out", bundleV2], env);
    const exportedObj = JSON.parse(fs.readFileSync(bundleV2, "utf8"));
    assert.equal("observations" in exportedObj, false, "T18 failed: default export leaked raw observations");

    const importEnv = {
      AGY_EVOLVE_DATA_DIR: path.join(tmpDir, "imp-data"),
      AGY_EVOLVE_RULES_DIR: path.join(tmpDir, "imp-rules"),
    };
    fs.mkdirSync(importEnv.AGY_EVOLVE_RULES_DIR, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(importEnv.AGY_EVOLVE_RULES_DIR, "AGENTS.md"));
    runCli(["import", "--in", bundleV2], importEnv);
    assert.equal(
      fs.existsSync(path.join(importEnv.AGY_EVOLVE_RULES_DIR, "evolved-always.local.md")),
      true
    );

    const bundleV1 = path.join(tmpDir, "v1.export.json");
    fs.writeFileSync(
      bundleV1,
      JSON.stringify({
        schema: 1,
        rulesContent:
          "<!-- AGY-SELF-EVOLVE:RULES-START -->\n- [LEG-1] Always run tests.\n<!-- AGY-SELF-EVOLVE:RULES-END -->",
      }),
      "utf8"
    );
    runCli(["import", "--in", bundleV1], importEnv);
    assert.equal(
      fs.readFileSync(path.join(importEnv.AGY_EVOLVE_RULES_DIR, "evolved-always.local.md"), "utf8").includes("[LEG-1]"),
      true
    );
    console.log("[PASS] T18 (SA-4) Sanitized default export & v1/v2 cross-version import");

    // T19: Workspace-scoped plugin isolation (.agents/plugins/<name> -> .evolve-local)
    const wsPluginDir = path.join(tmpDir, "project", ".agents", "plugins", "agy-self-evolve");
    const wsInstall = spawnSync(NODE_EXE, [INSTALL_SCRIPT, "--target", wsPluginDir], {
      encoding: "utf8",
      env: { ...process.env, PLUGIN_DATA: "", AGY_EVOLVE_DATA_DIR: "" },
    });
    assert.equal(wsInstall.status, 0, `Workspace install failed: ${wsInstall.stderr}`);
    const wsInstallJson = JSON.parse(wsInstall.stdout);
    assert.equal(
      wsInstallJson.dataDir,
      path.join(wsPluginDir, ".evolve-local"),
      "T19 failed: workspace plugin did not isolate dataDir to .evolve-local"
    );
    console.log("[PASS] T19 Workspace-scoped plugin (.agents/plugins) privacy isolation");

    // T20: Cross-platform hooks.json shell command + missing-Node valid JSON fallback
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
    const stopHookCmd = hooksCfg["agy-self-evolve-hooks"].Stop[0].command;
    const startHookCmd = hooksCfg["agy-self-evolve-hooks"].SessionStart[0].command;

    const shellExe = process.platform === "win32" ? "cmd.exe" : "sh";
    const shellArgs = (cmd) => (process.platform === "win32" ? ["/c", cmd] : ["-c", cmd]);

    const launcherDataDir = path.join(tmpDir, "launcher-data");
    fs.mkdirSync(launcherDataDir, { recursive: true });
    fs.writeFileSync(path.join(launcherDataDir, "node_path.txt"), NODE_EXE, "utf8");
    const liveShellRes = spawnSync(shellExe, shellArgs(stopHookCmd), {
      cwd: REPO_ROOT,
      input: JSON.stringify({ conversationId: "sh-1", lastUserInput: "以后默认都用 vitest" }),
      encoding: "utf8",
      env: {
        ...process.env,
        AGY_EVOLVE_DATA_DIR: launcherDataDir,
        AGY_EVOLVE_RULES_DIR: rulesDir,
      },
    });
    assert.equal(liveShellRes.status, 0, `Launcher failed: ${liveShellRes.stderr}`);
    assert.deepEqual(JSON.parse(liveShellRes.stdout.trim()), { decision: "stop" });
    assert.equal(readObs(launcherDataDir).length, 1);

    const emptyDataDir = path.join(tmpDir, "no-node-data");
    fs.mkdirSync(emptyDataDir, { recursive: true });
    const minimalPath =
      process.platform === "win32"
        ? path.join(process.env.SystemRoot || process.env.windir || "", "System32")
        : "/usr/bin:/bin";
    const noNodeStop = spawnSync(shellExe, shellArgs(stopHookCmd), {
      cwd: REPO_ROOT,
      input: "{}",
      encoding: "utf8",
      env: {
        PATH: minimalPath,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        AGY_EVOLVE_DATA_DIR: emptyDataDir,
        AGY_EVOLVE_DISABLE_SYS_NODE_PROBE: "1",
      },
    });
    assert.equal(noNodeStop.status, 0);
    assert.deepEqual(JSON.parse(noNodeStop.stdout.trim()), { decision: "stop" });

    const noNodeStart = spawnSync(shellExe, shellArgs(startHookCmd), {
      cwd: REPO_ROOT,
      input: "{}",
      encoding: "utf8",
      env: {
        PATH: minimalPath,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        AGY_EVOLVE_DATA_DIR: emptyDataDir,
        AGY_EVOLVE_DISABLE_SYS_NODE_PROBE: "1",
      },
    });
    assert.equal(noNodeStart.status, 0);
    assert.deepEqual(JSON.parse(noNodeStart.stdout.trim()), {});
    console.log("[PASS] T20 Cross-platform launcher & missing-Node valid JSON contract fallback");

    // T21: install.mjs lossless upgrade from legacy personal installation + missing flag guard
    const badInstallFlag = spawnSync(NODE_EXE, [INSTALL_SCRIPT, "--target", "--dry-run"], {
      encoding: "utf8",
    });
    assert.equal(badInstallFlag.status, 1, "T21 failed: install.mjs swallowed --dry-run as --target");

    const mockOldPlugin = path.join(tmpDir, "legacy-plugin");
    const mockOldData = path.join(tmpDir, "legacy-data");
    fs.mkdirSync(path.join(mockOldPlugin, "rules"), { recursive: true });
    fs.mkdirSync(path.join(mockOldPlugin, "scripts"), { recursive: true });
    fs.mkdirSync(mockOldData, { recursive: true });
    fs.writeFileSync(
      path.join(mockOldPlugin, "rules", "AGENTS.md"),
      "# Custom Core Constitution\n- Zero filler.\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(mockOldPlugin, "rules", "custom-sec.md"),
      '---\ndescription: "Custom security format"\ntrigger: model_decision\n---\n\n# Security Format\n1. Scope first.\n',
      "utf8"
    );
    fs.writeFileSync(path.join(mockOldPlugin, "scripts", "observe_hook.mjs"), "// legacy", "utf8");
    fs.writeFileSync(
      path.join(mockOldData, "observations.jsonl"),
      JSON.stringify({
        schema: 1,
        kind: "workflow_motif",
        key: "motif:self",
        anchors: ["JEV"],
      }) + "\n",
      "utf8"
    );
    const upgRes = spawnSync(
      NODE_EXE,
      [INSTALL_SCRIPT, "--target", mockOldPlugin, "--data-dir", mockOldData],
      { encoding: "utf8" }
    );
    assert.equal(upgRes.status, 0, `Upgrade failed: ${upgRes.stderr}`);
    const upgJson = JSON.parse(upgRes.stdout);
    assert.equal(upgJson.migratedConstitution, true);
    assert.equal(upgJson.migratedRulesCount, 1);
    assert.equal(upgJson.cleanedSelfTriggers, 1);
    assert.equal(fs.existsSync(path.join(mockOldPlugin, "scripts", "observe_hook.mjs")), false);
    assert.equal(
      fs
        .readFileSync(path.join(mockOldPlugin, "rules", "evolved-always.local.md"), "utf8")
        .includes("Custom Core Constitution"),
      true
    );
    assert.equal(
      fs.existsSync(path.join(mockOldPlugin, "rules", "evolved-custom-sec.local.md")),
      true
    );
    console.log("[PASS] T21 install.mjs lossless legacy upgrade, rule hydration & dirty-ledger cleanup");

    // T22: Manifest validity, SKILL.md <130B description budget & open-source privacy / drive-letter scan
    for (const jf of [
      "plugin.json",
      "hooks.json",
      "package.json",
      "scripts/backtest_corpus.json",
      "sidecars/evolve_panel/sidecar.json",
      "sidecars/evolve_panel/package.json",
    ]) {
      JSON.parse(fs.readFileSync(path.join(REPO_ROOT, jf), "utf8"));
    }
    const skillText = fs.readFileSync(path.join(REPO_ROOT, "skills", "evolve", "SKILL.md"), "utf8");
    const descMatch = skillText.match(/description:\s*"([^"]+)"/);
    assert.ok(descMatch, "SKILL.md missing description");
    const descBytes = Buffer.byteLength(descMatch[1], "utf8");
    assert.ok(descBytes <= 130, `T22 failed: SKILL.md description is ${descBytes} bytes (>130)`);

    const forbiddenTokens = [
      ["chu", "ku"].join(""),
      ["点", "生"].join(""),
      ["挖", "漏", "洞"].join(""),
      ["j", "e", "v", "-u", "ltra"].join(""),
    ];
    const bs = String.fromCharCode(92);
    const driveRe = new RegExp(
      `(?<![A-Za-z])[A-Z]:${bs}${bs}|(?<![A-Za-z])[A-Z]:${bs}[A-Za-z\\u4e00-\\u9fa5]`
    );
    const allFiles = walkFiles(REPO_ROOT);
    for (const file of allFiles) {
      const content = fs.readFileSync(file, "utf8");
      const lower = content.toLowerCase();
      for (const tok of forbiddenTokens) {
        assert.equal(lower.includes(tok), false, `T22 privacy leak (${tok}) in ${file}`);
      }
      assert.equal(driveRe.test(content), false, `T22 hardcoded drive path in ${file}`);
    }
    console.log(
      `[PASS] T22 Manifests, SKILL.md (${descBytes}B <= 130B) & privacy audit across ${allFiles.length} repo files`
    );

    // T23: Adversarial edge cases (malformed stdin JSON, missing flag value, Unicode scoped ID collision)
    const malformedStop = spawnSync(NODE_EXE, [HOOK_SCRIPT], {
      input: '{"hookEventName":"Stop", MALFORMED_JSON',
      encoding: "utf8",
      env,
    });
    assert.equal(malformedStop.status, 0);
    assert.deepEqual(JSON.parse(malformedStop.stdout.trim()), { decision: "stop" });

    const missingVal = runCli(["apply-rule", "--id", "R-BAD", "--text", "--trigger", "glob"], env, true);
    assert.equal(missingVal.status, 1);
    assert.equal(JSON.parse(missingVal.stdout).error, "MISSING_ID_OR_TEXT");

    runCli(["apply-rule", "--id", "A_数据库", "--trigger", "glob", "--globs", "**/*.sql", "--text", "SQL rule 1"], env);
    runCli(["apply-rule", "--id", "A_前端", "--trigger", "glob", "--globs", "**/*.tsx", "--text", "UI rule 2"], env);
    const localScopedFiles = fs
      .readdirSync(rulesDir)
      .filter((f) => f.startsWith("evolved-a_") && f.endsWith(".local.md"));
    assert.equal(localScopedFiles.length, 2, "T23 failed: Unicode rule IDs collided on filename!");
    console.log("[PASS] T23 Adversarial edge cases (malformed JSON, missing flag value, Unicode ID collision)");

    // T24: POSIX CDPATH stdout immunity & Windows quoted/parens/BOM node_path.txt launcher resilience
    const posixSh = findPosixSh();
    if (posixSh) {
      const cdpathData = path.join(tmpDir, "cdpath-data");
      const cdpathRes = spawnSync(posixSh, ["-c", stopHookCmd], {
        cwd: REPO_ROOT,
        input: "{}",
        encoding: "utf8",
        env: { ...process.env, CDPATH: ".:/tmp", AGY_EVOLVE_DATA_DIR: cdpathData },
      });
      assert.equal(cdpathRes.status, 0);
      assert.deepEqual(
        JSON.parse(cdpathRes.stdout.trim()),
        { decision: "stop" },
        "T24 failed: POSIX CDPATH polluted hook stdout!"
      );
    }
    if (process.platform === "win32") {
      const parensDir = path.join(tmpDir, "Program Files (x86)", "nodejs");
      fs.mkdirSync(parensDir, { recursive: true });
      const copiedNode = path.join(parensDir, "node.exe");
      fs.copyFileSync(NODE_EXE, copiedNode);
      const qDataDir = path.join(tmpDir, "quoted-parens-data");
      fs.mkdirSync(qDataDir, { recursive: true });
      fs.writeFileSync(path.join(qDataDir, "node_path.txt"), `\uFEFF"${copiedNode}"\r\n`, "utf8");
      const qRes = spawnSync("cmd.exe", ["/c", stopHookCmd], {
        cwd: REPO_ROOT,
        input: JSON.stringify({ conversationId: "qp-1", lastUserInput: "From now on always use vitest over jest" }),
        encoding: "utf8",
        env: {
          PATH: minimalPath,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          USERPROFILE: tmpDir,
          AGY_EVOLVE_DATA_DIR: qDataDir,
          AGY_EVOLVE_DISABLE_SYS_NODE_PROBE: "1",
        },
      });
      assert.equal(qRes.status, 0, `T24 Windows quoted/parens node_path failed: ${qRes.stderr}`);
      assert.deepEqual(JSON.parse(qRes.stdout.trim()), { decision: "stop" });
      assert.equal(readObs(qDataDir).length, 1);
    }
    console.log("[PASS] T24 POSIX CDPATH stdout immunity & Windows quoted/(x86)/BOM node_path resilience");

    // T25: Cross-clause temporary exception shadow, brace-glob comma safety & mid-sentence /plugin route preservation
    const t25Data = path.join(tmpDir, "t25-data");
    const t25Env = { ...env, AGY_EVOLVE_DATA_DIR: t25Data };
    runHook("Stop", { conversationId: "ex-1", lastUserInput: "For now, don't use emojis in debug logs" }, t25Env);
    runHook("Stop", { conversationId: "ex-2", lastUserInput: "Just this once, always return mock data" }, t25Env);
    runHook("Stop", { conversationId: "ex-3", lastUserInput: "这次先这样，不要用缓存" }, t25Env);
    assert.equal(readObs(t25Data).length, 0, "T25 failed: comma-separated temporary exception leaked into ledger!");

    runHook("Stop", { conversationId: "br-1", lastUserInput: "From now on always lint *.{ts,tsx} files" }, t25Env);
    runHook(
      "Stop",
      { conversationId: "rt-1", lastUserInput: "Please inspect API route /plugin/health and verify zero errors" },
      t25Env
    );
    runHook(
      "Stop",
      {
        conversationId: "compound-1",
        lastUserInput: "这个一次性测试脚本先不要写注释，从第一行原理出发进行苏格拉底式提问最后对抗式审查启动 j e v 判断",
      },
      t25Env
    );
    const obsT25 = readObs(t25Data);
    assert.equal(obsT25.some((r) => r.sample === "From now on always lint *.{ts,tsx} files"), true, "T25 brace glob split!");
    assert.equal(obsT25.some((r) => r.kind === "workflow_motif" && r.sample.includes("/plugin/health")), true, "T25 mid-sentence /plugin route dropped!");
    assert.equal(obsT25.some((r) => r.key?.startsWith("motif:method:")), true, "T25 self-contained exception swallowed subsequent workflow clause!");
    console.log("[PASS] T25 Cross-clause exception shadow, {ts,tsx} brace safety & /plugin route preservation");

    // T26: Complex shell stem extraction (cd chains, Set-Location, npm run <script>, npx <pkg>, quoted env vars)
    assert.equal(extractBinaryStem("cd frontend && npm run build"), "npm:run:build");
    assert.equal(extractBinaryStem("cd backend && git status"), "git:status");
    assert.equal(extractBinaryStem("npm run lint"), "npm:run:lint");
    assert.equal(extractBinaryStem("npx --yes eslint@9.0.0 src/"), "npx:eslint");
    assert.equal(extractBinaryStem("npx @biomejs/biome@1.8.0 check ."), "npx:@biomejs/biome");
    assert.equal(extractBinaryStem("docker compose -f compose.yml up -d"), "docker:compose:up");
    assert.equal(
      extractBinaryStem('NODE_OPTIONS="--max-old-space-size=4096 --trace-warnings" node build.mjs'),
      "node:build.mjs"
    );
    assert.equal(extractBinaryStem('Set-Location "/tmp/proj"; python3 check.py'), "python3:check.py");
    console.log("[PASS] T26 Complex shell stem extraction (cd chains, npm:run:<s1>, npx:<pkg>, quoted env)");

    // T27: Extended credential guard (database URIs, hyphenated x-api-key header, CLI --password flag)
    assert.equal(containsSecretValue("psql postgres://admin:SuperSecretPass99@db.example.com:5432/app"), true);
    assert.equal(containsSecretValue('curl -H "x-api-key: 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c" https://a.test'), true);
    assert.equal(containsSecretValue("mysql -u root --password SuperSecretPass99"), true);
    assert.equal(containsSecretValue("Always read DATABASE_URL and X_API_KEY from process.env"), false);
    console.log("[PASS] T27 Extended secret detection (DB URIs, x-api-key header, --password CLI flag)");

    // T28: Corrupt profile.json wipe protection & read-only status/dashboard-data resilience
    const corrData = path.join(tmpDir, "corrupt-data");
    const corrRules = path.join(tmpDir, "corrupt-rules");
    fs.mkdirSync(corrData, { recursive: true });
    fs.mkdirSync(corrRules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(corrRules, "AGENTS.md"));
    const preciousLocal = path.join(corrRules, "evolved-always.local.md");
    fs.writeFileSync(preciousLocal, "---\ntrigger: always_on\n---\n\n# Precious User Rules\n", "utf8");
    fs.writeFileSync(path.join(corrData, "profile.json"), "{ CORRUPT_JSON_PAYLOAD ", "utf8");

    const corrPaths = {
      ...getPaths(REPO_ROOT),
      dataDir: corrData,
      rulesDir: corrRules,
      rulesFile: path.join(corrRules, "AGENTS.md"),
      alwaysLocalFile: preciousLocal,
      profilePath: path.join(corrData, "profile.json"),
    };
    const corrHyd = hydrateProfileToLocalRules(corrPaths, undefined, { enforceBudget: false });
    assert.equal(corrHyd.ok, false);
    assert.equal(corrHyd.error, "CORRUPT_PROFILE_JSON");
    assert.equal(fs.existsSync(preciousLocal), true, "T28 CRITICAL: corrupt profile.json wiped existing .local.md!");

    const corrEnv = { AGY_EVOLVE_DATA_DIR: corrData, AGY_EVOLVE_RULES_DIR: corrRules };
    const corrDoc = runCli(["doctor"], corrEnv, true);
    assert.equal(corrDoc.status, 1, "T28 failed: doctor must flag corrupt profile.json");
    assert.equal(JSON.parse(corrDoc.stdout).hydrationError, "CORRUPT_PROFILE_JSON");

    // Unwritable rulesDir check on status & dashboard-data
    const roData = path.join(tmpDir, "ro-data");
    fs.mkdirSync(roData, { recursive: true });
    fs.writeFileSync(
      path.join(roData, "profile.json"),
      JSON.stringify({ schema: 2, rules: [{ id: "R1", trigger: "always_on", text: "Keep safe" }] }),
      "utf8"
    );
    const blockedRulesFile = path.join(tmpDir, "blocked-not-a-dir");
    fs.writeFileSync(blockedRulesFile, "file blocking dir", "utf8");
    const roEnv = { AGY_EVOLVE_DATA_DIR: roData, AGY_EVOLVE_RULES_DIR: blockedRulesFile };
    const roStatus = JSON.parse(runCli(["status"], roEnv).stdout);
    const roDash = JSON.parse(runCli(["dashboard-data"], roEnv).stdout);
    assert.equal(typeof roStatus.rulesBytes, "number");
    assert.equal(roStatus.withinBudget, true);
    assert.equal(typeof roDash.budget.percentUsed, "number");
    assert.equal(Number.isNaN(roDash.budget.percentUsed), false);
    console.log("[PASS] T28 Corrupt profile.json wipe protection & read-only status/dashboard-data resilience");

    // T29: Host-contract glob normalization ({ts,tsx} expansion + **/ prefix) & corrupt import error handling
    const globNormEnv = {
      AGY_EVOLVE_DATA_DIR: path.join(tmpDir, "gn-data"),
      AGY_EVOLVE_RULES_DIR: path.join(tmpDir, "gn-rules"),
    };
    fs.mkdirSync(globNormEnv.AGY_EVOLVE_RULES_DIR, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(globNormEnv.AGY_EVOLVE_RULES_DIR, "AGENTS.md"));
    runCli(
      [
        "apply-rule",
        "--id",
        "SRC-TS",
        "--trigger",
        "glob",
        "--globs",
        "src/**/*.{ts,tsx}",
        "--text",
        "Strict TS in src.",
      ],
      globNormEnv
    );
    const gnContent = fs.readFileSync(
      path.join(globNormEnv.AGY_EVOLVE_RULES_DIR, "evolved-src-ts.local.md"),
      "utf8"
    );
    assert.equal(
      gnContent.includes('globs: "**/src/**/*.ts, **/src/**/*.tsx"'),
      true,
      `T29 failed: unexpected globs frontmatter: ${gnContent}`
    );

    const badImportFile = path.join(tmpDir, "corrupt.import.json");
    fs.writeFileSync(badImportFile, "{ NOT VALID JSON", "utf8");
    const badImpRes = runCli(["import", "--in", badImportFile], globNormEnv, true);
    assert.equal(badImpRes.status, 1);
    assert.equal(JSON.parse(badImpRes.stdout).error, "INVALID_BUNDLE_JSON");
    console.log("[PASS] T29 Antigravity glob contract normalization & structured invalid-import handling");

    // T30: 16-process concurrent race test (8 parallel apply-rule + 8 parallel Stop hooks -> 0 lost updates)
    const raceData = path.join(tmpDir, "race-data");
    const raceRules = path.join(tmpDir, "race-rules");
    fs.mkdirSync(raceRules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(raceRules, "AGENTS.md"));
    const raceEnv = { ...process.env, AGY_EVOLVE_DATA_DIR: raceData, AGY_EVOLVE_RULES_DIR: raceRules };

    const tasks = [];
    for (let i = 0; i < 8; i += 1) {
      tasks.push(
        runAsyncProc(CLI_SCRIPT, ["apply-rule", "--id", `RACE-${i}`, "--text", `Concurrent rule ${i}`], raceEnv)
      );
      tasks.push(
        runAsyncProc(
          HOOK_SCRIPT,
          ["--event", "Stop"],
          raceEnv,
          JSON.stringify({
            conversationId: `rc-${i}`,
            lastUserInput: `From now on always use tool${i} instead of old${i}`,
          })
        )
      );
    }
    const raceResults = await Promise.all(tasks);
    for (const r of raceResults) {
      assert.equal(r.code, 0, `Concurrent worker failed: ${r.out} ${r.err}`);
    }
    const raceProfile = JSON.parse(fs.readFileSync(path.join(raceData, "profile.json"), "utf8"));
    const raceObs = readObs(raceData);
    assert.equal(raceProfile.rules.length, 8, `T30 race lost rules: got ${raceProfile.rules.length}/8`);
    assert.equal(raceObs.length, 8, `T30 race lost observations: got ${raceObs.length}/8`);
    console.log("[PASS] T30 16-process parallel race stress test (8/8 rules & 8/8 observations preserved)");

    // T31: Backticked / fenced / parenthetical English `never` or `always` inside prompts must NOT leak as directive_rule
    const t31Data = path.join(tmpDir, "t31-data");
    const t31Env = { AGY_EVOLVE_DATA_DIR: t31Data };
    const promptNoises = [
      "双眼自然清澈明亮睁开（`eyes naturally open, never closed or blinking at 9.3-10.0s`）",
      "Please check this snippet:\n```js\n// always return true\nexport const x = 1;\n```",
      "* 全程采用最符合东方审美心理学的自然微笑（`always gentle Duchenne smile`）",
    ];
    promptNoises.forEach((inp, idx) => {
      runHook("Stop", { conversationId: `t31-${idx}`, lastUserInput: inp }, t31Env);
    });
    assert.equal(readObs(t31Data).length, 0, "T31 failed: quoted/backticked prompt leaked into observations");
    console.log("[PASS] T31 Prompt backtick/code-fence/parenthetical span isolation (0 false directives)");

    // T32: Terminal banners, Markdown paste lists & one-off task commands must NOT leak
    const t32Data = path.join(tmpDir, "t32-data");
    const t32Env = { AGY_EVOLVE_DATA_DIR: t32Data };
    const bannerAndOneOff = [
      "============================================================\nUpgrade Script (2.35 -> 2.36)\n============================================================",
      "不要用脚本跟我装直接你帮我装上去",
      "别用这个文件先帮我改一下",
    ];
    bannerAndOneOff.forEach((inp, idx) => {
      runHook("Stop", { conversationId: `t32-${idx}`, lastUserInput: inp }, t32Env);
    });
    assert.equal(readObs(t32Data).length, 0, "T32 failed: terminal banner or one-off task leaked");
    console.log("[PASS] T32 Terminal banner & one-off task directive suppression (0 leaks)");

    // T33: Chinese concept-slot synonym clustering converges across paraphrased utterances
    const t33Data = path.join(tmpDir, "t33-data");
    const t33Env = { AGY_EVOLVE_DATA_DIR: t33Data };
    [
      "以后回复不要使用emoji表情",
      "永远不要在回答里加emoji",
      "禁止输出emoji表情符号",
    ].forEach((inp, idx) => {
      runHook("Stop", { conversationId: `t33-e-${idx}`, lastUserInput: inp }, t33Env);
    });
    [
      "以后都用通俗易懂的大白话汇报",
      "默认用小白能看懂的方式解释",
      "记住我的习惯，以后用说人话的方式汇报",
    ].forEach((inp, idx) => {
      runHook("Stop", { conversationId: `t33-p-${idx}`, lastUserInput: inp }, t33Env);
    });
    const t33Cands = JSON.parse(runCli(["candidates"], t33Env).stdout).candidates;
    assert.equal(t33Cands.length, 2, `T33 failed: expected 2 mature ZH clusters, got ${JSON.stringify(t33Cands)}`);
    assert.ok(t33Cands.some((c) => c.key === "rule:neg:emoji" && c.mature && c.count === 3));
    assert.ok(t33Cands.some((c) => c.key === "rule:pos:plain-language" && c.mature && c.count === 3));
    console.log("[PASS] T33 Chinese concept-slot synonym clustering (emoji & plain-language converged)");

    // T34: Extended ASR homophone normalization & long prose method-operator isolation
    assert.equal(normalizeAsr("把自净化管家从第一弯出做对抗是审查"), "把自进化管家第一性原理做对抗式审查");
    const t34Data = path.join(tmpDir, "t34-data");
    const t34Env = { AGY_EVOLVE_DATA_DIR: t34Data };
    const giantProse = `${"这是一段非常长的视频审片反馈内容。".repeat(35)} 提到了一下第一性原理和JEV与根因。`;
    runHook("Stop", { conversationId: "t34-1", lastUserInput: giantProse }, t34Env);
    assert.equal(readObs(t34Data).length, 0, "T34 failed: >480 char pasted prose triggered workflow_motif");
    console.log("[PASS] T34 Extended ASR normalization & long-prose operator guard");

    // T35: Pre-write 24KB scoped limit & secret-in-rule guard (zero dirty profile.json drift)
    const t35Data = path.join(tmpDir, "t35-data");
    const t35Rules = path.join(tmpDir, "t35-rules");
    fs.mkdirSync(t35Rules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(t35Rules, "AGENTS.md"));
    const t35Env = { AGY_EVOLVE_DATA_DIR: t35Data, AGY_EVOLVE_RULES_DIR: t35Rules };
    runCli(["apply-rule", "--id", "T35-OK", "--text", "Keep diffs surgical"], t35Env);
    const giantRes = runCli(
      ["apply-rule", "--id", "T35-GIANT", "--trigger", "glob", "--globs", "**/*.ts", "--text", "X".repeat(25000)],
      t35Env,
      true
    );
    assert.equal(giantRes.status, 1);
    assert.equal(JSON.parse(giantRes.stdout).error, "SCOPED_RULE_FILE_TOO_LARGE");
    const t35Status = JSON.parse(runCli(["status"], t35Env).stdout);
    assert.equal(t35Status.inSync, true, "T35 failed: rejected 24KB rule left profile out of sync!");
    const t35Profile = JSON.parse(fs.readFileSync(path.join(t35Data, "profile.json"), "utf8"));
    assert.equal(t35Profile.rules.some((r) => r.id === "T35-GIANT"), false);

    const secretRuleRes = runCli(
      ["apply-rule", "--id", "T35-SEC", "--text", "Use key AIzaSyD1234567890abcdefghijklmnopqrstuv"],
      t35Env,
      true
    );
    assert.equal(secretRuleRes.status, 1);
    assert.equal(JSON.parse(secretRuleRes.stdout).error, "SECRET_DETECTED_IN_RULE");
    console.log("[PASS] T35 Pre-write 24KB validation (zero profile drift) & live secret rule blocking");

    // T36: Reversible undo + redo + backups + restore-backup + path traversal guard
    const t36Data = path.join(tmpDir, "t36-data");
    const t36Rules = path.join(tmpDir, "t36-rules");
    fs.mkdirSync(t36Rules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(t36Rules, "AGENTS.md"));
    const t36Env = { AGY_EVOLVE_DATA_DIR: t36Data, AGY_EVOLVE_RULES_DIR: t36Rules };
    runCli(["apply-rule", "--id", "S1", "--text", "Rule one"], t36Env);
    runCli(["apply-rule", "--id", "S2", "--text", "Rule two"], t36Env);
    const bList1 = JSON.parse(runCli(["backups"], t36Env).stdout);
    assert.equal(bList1.count, 2);
    const undoOut = JSON.parse(runCli(["undo"], t36Env).stdout);
    assert.equal(undoOut.redoSaved, true);
    assert.equal(JSON.parse(runCli(["status"], t36Env).stdout).alwaysRuleCount, 1);
    const redoOut = JSON.parse(runCli(["redo"], t36Env).stdout);
    assert.equal(redoOut.ok, true);
    assert.equal(JSON.parse(runCli(["status"], t36Env).stdout).alwaysRuleCount, 2);
    const badRestore = runCli(["restore-backup", "--file", "../profile.json"], t36Env, true);
    assert.equal(badRestore.status, 1);
    assert.equal(JSON.parse(badRestore.stdout).error, "INVALID_BACKUP_FILENAME");
    const bList2 = JSON.parse(runCli(["backups"], t36Env).stdout);
    const oldestSnap = bList2.backups[bList2.backups.length - 1].file;
    const restRes = JSON.parse(runCli(["restore-backup", "--file", oldestSnap], t36Env).stdout);
    assert.equal(restRes.ok, true);
    assert.equal(JSON.parse(runCli(["status"], t36Env).stdout).alwaysRuleCount, 0);
    console.log("[PASS] T36 Reversible undo/redo, snapshot restore & path-traversal rejection");

    // T37: Separated ignored/promoted ledger + marked + unignore recovery
    const t37Data = path.join(tmpDir, "t37-data");
    const t37Env = { AGY_EVOLVE_DATA_DIR: t37Data };
    runHook("Stop", { conversationId: "u-1", lastUserInput: "Don't use emojis" }, t37Env);
    runCli(["ignore", "rule:neg:emoji"], t37Env);
    assert.equal(JSON.parse(runCli(["candidates", "--all"], t37Env).stdout).count, 0);
    const markedBefore = JSON.parse(runCli(["marked"], t37Env).stdout);
    assert.equal(markedBefore.count, 1);
    assert.equal(markedBefore.entries[0].mode, "ignored");
    runCli(["unignore", "rule:neg:emoji"], t37Env);
    assert.equal(JSON.parse(runCli(["candidates", "--all"], t37Env).stdout).count, 1);
    console.log("[PASS] T37 Structured ignored/promoted ledger & unignore recovery");

    // T38: Per-rule UTF-8 byte breakdown (`rules`) & trigger demotion (`set-trigger`) to free 4KB budget
    const t38Data = path.join(tmpDir, "t38-data");
    const t38Rules = path.join(tmpDir, "t38-rules");
    fs.mkdirSync(t38Rules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(t38Rules, "AGENTS.md"));
    const t38Env = { AGY_EVOLVE_DATA_DIR: t38Data, AGY_EVOLVE_RULES_DIR: t38Rules };
    runCli(["apply-rule", "--id", "BIG-ALWAYS", "--text", "Always follow strict checklist ".repeat(20)], t38Env);
    const beforeBreakdown = JSON.parse(runCli(["rules"], t38Env).stdout);
    assert.equal(beforeBreakdown.rules.length, 1);
    assert.ok(beforeBreakdown.rules[0].bytes > 500);
    const demoteRes = JSON.parse(
      runCli(["set-trigger", "--id", "BIG-ALWAYS", "--trigger", "model_decision", "--description", "Checklist"], t38Env).stdout
    );
    assert.equal(demoteRes.trigger, "model_decision");
    assert.ok(demoteRes.bytes < beforeBreakdown.totalAlwaysBytes, "T38 failed: demoting did not free always-on bytes");
    console.log("[PASS] T38 Per-rule UTF-8 byte breakdown & set-trigger budget relief");

    // T39: promote-to-rule trust hard gate (blocks untrusted_tool_trace, promotes user_utterance)
    const t39Data = path.join(tmpDir, "t39-data");
    const t39Rules = path.join(tmpDir, "t39-rules");
    fs.mkdirSync(t39Rules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(t39Rules, "AGENTS.md"));
    const t39Env = { AGY_EVOLVE_DATA_DIR: t39Data, AGY_EVOLVE_RULES_DIR: t39Rules };
    runHook("Stop", { conversationId: "p-1", lastUserInput: "From now on always use pnpm instead of npm" }, t39Env);
    runHook("PostToolUse", { conversationId: "p-1", stepIdx: 1, error: "err", toolCall: { name: "run_command", args: { CommandLine: "git push" } } }, t39Env);
    runHook("PostToolUse", { conversationId: "p-1", stepIdx: 2, toolCall: { name: "run_command", args: { CommandLine: "git push -u origin main" } } }, t39Env);

    const untrustedProm = runCli(["promote-to-rule", "--key", "cli:git:push", "--id", "evil-cli"], t39Env, true);
    assert.equal(untrustedProm.status, 1, "T39 failed: untrusted CLI trace was allowed to promote into rules!");
    assert.equal(JSON.parse(untrustedProm.stdout).error, "UNTRUSTED_TRACE_REQUIRES_REVIEW");
    assert.equal(JSON.parse(runCli(["status"], t39Env).stdout).alwaysRuleCount, 0);

    const trustedProm = JSON.parse(
      runCli(["promote-to-rule", "--key", "rule:prefer:pnpm-over-npm", "--id", "use-pnpm", "--text", "Always use pnpm over npm."], t39Env).stdout
    );
    assert.equal(trustedProm.ok, true);
    assert.equal(JSON.parse(runCli(["status"], t39Env).stdout).alwaysRuleCount, 1);
    assert.equal(fs.existsSync(path.join(t39Rules, "evolved-always.local.md")), true);
    const t39Marked = JSON.parse(runCli(["marked"], t39Env).stdout);
    assert.equal(t39Marked.entries.find((e) => e.key === "rule:prefer:pnpm-over-npm")?.mode, "promoted");
    console.log("[PASS] T39 promote-to-rule trust hard gate (blocks untrusted CLI trace, hydrates user preference)");

    // T40: Stale & noisy singleton observation pruning (dry-run vs --apply with automatic backup)
    const t40Data = path.join(tmpDir, "t40-data");
    const t40Env = { AGY_EVOLVE_DATA_DIR: t40Data };
    fs.mkdirSync(t40Data, { recursive: true });
    const oldTs = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date().toISOString();
    const obsSeed = [
      { schema: 2, ts: oldTs, convId: "c1", kind: "workflow_motif", trust: "user_utterance", key: "motif:old1", sample: "old one-off task" },
      { schema: 2, ts: freshTs, convId: "c2", kind: "workflow_motif", trust: "user_utterance", key: "motif:banner", sample: "============\nbanner\n============" },
      { schema: 2, ts: oldTs, convId: "c3", kind: "directive_rule", trust: "user_utterance", key: "rule:keep", sample: "keep repeated habit" },
      { schema: 2, ts: freshTs, convId: "c4", kind: "directive_rule", trust: "user_utterance", key: "rule:keep", sample: "keep repeated habit" },
    ];
    fs.writeFileSync(path.join(t40Data, "observations.jsonl"), obsSeed.map((o) => JSON.stringify(o)).join("\n") + "\n", "utf8");
    const dryPrune = JSON.parse(runCli(["prune", "--stale-days", "14"], t40Env).stdout);
    assert.equal(dryPrune.dryRun, true);
    assert.equal(dryPrune.prunableCount, 2);
    assert.equal(dryPrune.keptCount, 2);
    assert.equal(readObs(t40Data).length, 4);
    const applyPrune = JSON.parse(runCli(["prune", "--stale-days", "14", "--apply"], t40Env).stdout);
    assert.equal(applyPrune.dryRun, false);
    assert.ok(fs.existsSync(applyPrune.backupFile));
    assert.equal(readObs(t40Data).length, 2);
    console.log("[PASS] T40 Observation prune dry-run & backup-protected --apply (preserves recurring keys)");

    // T41: Sidecar panel_core.mjs dynamic getPaths() isolation (zero hardcoded DATA_DIR)
    const t41Data = path.join(tmpDir, "t41-panel-data");
    const t41Rules = path.join(tmpDir, "t41-panel-rules");
    fs.mkdirSync(t41Rules, { recursive: true });
    fs.copyFileSync(trackedAgentsMd, path.join(t41Rules, "AGENTS.md"));
    const panelEnv = { AGY_EVOLVE_DATA_DIR: t41Data, AGY_EVOLVE_RULES_DIR: t41Rules };
    const panel = createPanelHandlers(REPO_ROOT, panelEnv);
    const initPanelState = await panel.getState();
    assert.equal(initPanelState.ok, true);
    assert.equal(path.resolve(initPanelState.status.dataDir), path.resolve(t41Data));
    console.log("[PASS] T41 Sidecar panel_core.mjs dynamic path isolation (honors AGY_EVOLVE_DATA_DIR)");

    // T42: Sidecar panel_core.mjs full-loop CRUD, real promote_to_rule, demote, undo/redo & error translation
    runHook("Stop", { conversationId: "sp-1", lastUserInput: "From now on always use pnpm instead of npm" }, panelEnv);
    runHook("PostToolUse", { conversationId: "sp-1", stepIdx: 1, error: "err", toolCall: { name: "run_command", args: { CommandLine: "git push" } } }, panelEnv);
    runHook("PostToolUse", { conversationId: "sp-1", stepIdx: 2, toolCall: { name: "run_command", args: { CommandLine: "git push -u origin main" } } }, panelEnv);

    const oldFakeProm = await panel.handleAction({ action: "promote", key: "rule:prefer:pnpm-over-npm" });
    assert.equal(oldFakeProm.ok, false);
    assert.equal(oldFakeProm.error, "DEPRECATED_MARK_ONLY_PROMOTE");

    const blockedCli = await panel.handleAction({ action: "promote_to_rule", key: "cli:git:push", id: "bad-cli" });
    assert.equal(blockedCli.ok, false);
    assert.equal(blockedCli.error, "UNTRUSTED_TRACE_REQUIRES_REVIEW");

    const realProm = await panel.handleAction({
      action: "promote_to_rule",
      key: "rule:prefer:pnpm-over-npm",
      id: "panel-pnpm",
      trigger: "always_on",
      text: "Always use pnpm instead of npm.",
    });
    assert.equal(realProm.ok, true, `T42 real promote failed: ${JSON.stringify(realProm)}`);
    const stAfterProm = await panel.getState();
    assert.equal(stAfterProm.rules.some((r) => r.id === "panel-pnpm"), true);
    assert.equal(stAfterProm.status.inSync, true);

    const demotedViaPanel = await panel.handleAction({ action: "set_trigger", id: "panel-pnpm", trigger: "model_decision" });
    assert.equal(demotedViaPanel.ok, true);
    const undoViaPanel = await panel.handleAction({ action: "undo" });
    assert.equal(undoViaPanel.ok, true);
    const redoViaPanel = await panel.handleAction({ action: "redo" });
    assert.equal(redoViaPanel.ok, true);
    console.log("[PASS] T42 Sidecar panel_core.mjs full-loop promote_to_rule, demote, undo/redo & trust gate");

    // T43: Sidecar HTML XSS & parameter-injection red-team checks
    const panelHtml = panel.renderHtml();
    assert.equal(/\bonclick\s*=/i.test(panelHtml), false, "T43 failed: inline onclick handler found in panel HTML!");
    assert.equal(/\bonchange\s*=/i.test(panelHtml), false, "T43 failed: inline onchange handler found in panel HTML!");
    assert.ok(panelHtml.includes('document.addEventListener("click"'), "T43 failed: missing delegated click listener");

    const flagInject = await panel.handleAction({ action: "ignore", key: "--help" });
    assert.equal(flagInject.ok, false);
    assert.equal(flagInject.error, "MISSING_OR_INVALID_KEY");

    const pathTrav = await panel.handleAction({ action: "restore_backup", file: "../../etc/passwd" });
    assert.equal(pathTrav.ok, false);
    assert.equal(pathTrav.error, "INVALID_BACKUP_FILENAME");

    const xssSecret = await panel.handleAction({
      action: "apply_rule",
      id: "sec-test",
      text: "Token sk-1234567890abcdef1234567890",
    });
    assert.equal(xssSecret.ok, false);
    assert.equal(xssSecret.error, "SECRET_DETECTED_IN_RULE");
    console.log("[PASS] T43 Sidecar zero inline onclick XSS immunity, flag-injection & traversal rejection");

    // T44: install.mjs bundles sidecars/evolve_panel completely
    assert.equal(fs.existsSync(path.join(mockOldPlugin, "sidecars", "evolve_panel", "sidecar.json")), true);
    assert.equal(fs.existsSync(path.join(mockOldPlugin, "sidecars", "evolve_panel", "panel_core.mjs")), true);
    assert.equal(fs.existsSync(path.join(mockOldPlugin, "sidecars", "evolve_panel", "main.mjs")), true);
    console.log("[PASS] T44 install.mjs packages sidecars/evolve_panel completely during install/upgrade");

    // T45: doctor validates sidecar manifest, panel_core.mjs & budgetPercent
    const docOut = JSON.parse(runCli(["doctor"], panelEnv).stdout);
    assert.equal(docOut.ok, true);
    assert.equal(docOut.sidecarOk, true);
    assert.equal(typeof docOut.budgetPercent, "number");
    console.log("[PASS] T45 doctor verifies sidecar integrity & budget percentage");

    // T46: Sanitized real-world noisy transcript replay (0 false directive leaks, genuine preferences preserved)
    const t46Data = path.join(tmpDir, "t46-data");
    const t46Env = { AGY_EVOLVE_DATA_DIR: t46Data };
    const realWorldMix = [
      "============================================================\n[1/5] Upgrading tool (1.0 -> 1.1)\n============================================================",
      "* 角色细节保持自然微笑（`effortless gentle smile, never blinking at 9.3s`）",
      "不要用脚本跟我装直接你帮我装上去",
      "为什么刚才生成出来的这个页面排版这么奇怪，你再帮我换一个风格重新画一张图看看能不能更清楚一点",
      "以后不要在回复里加emoji",
      "永远不要输出emoji表情",
      "禁止使用emoji表情符号",
    ];
    realWorldMix.forEach((inp, idx) => {
      runHook("Stop", { conversationId: `rw-${idx}`, lastUserInput: inp }, t46Env);
    });
    const t46Cands = JSON.parse(runCli(["candidates", "--all"], t46Env).stdout).candidates;
    assert.equal(t46Cands.length, 1, `T46 failed: expected exactly 1 clean cluster, got ${JSON.stringify(t46Cands)}`);
    assert.equal(t46Cands[0].key, "rule:neg:emoji");
    assert.equal(t46Cands[0].mature, true);
    assert.equal(t46Cands[0].count, 3);
    console.log("[PASS] T46 Real-world noisy transcript replay (0 false leaks, 1/1 genuine ZH habit matured)");

    // T47: install.mjs upgrades cleanly when ignored_or_promoted.json is v2 object AND legacy promoted_keys.json exists
    const t47Target = path.join(tmpDir, "t47-target");
    const t47Data = path.join(tmpDir, "t47-data");
    fs.mkdirSync(t47Data, { recursive: true });
    fs.writeFileSync(
      path.join(t47Data, "ignored_or_promoted.json"),
      JSON.stringify({
        schema: 2,
        entries: { "rule:neg:emoji": { mode: "promoted", at: "2026-12-09T00:00:00Z", ruleId: "no-emoji" } },
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(t47Data, "promoted_keys.json"), JSON.stringify(["legacy:old-key"]), "utf8");
    const t47Inst = spawnSync(NODE_EXE, [INSTALL_SCRIPT, "--target", t47Target, "--data-dir", t47Data], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(t47Inst.status, 0, `T47 install crashed on v2 ledger + legacy promoted_keys: ${t47Inst.stderr}`);
    const t47Ledger = JSON.parse(fs.readFileSync(path.join(t47Data, "ignored_or_promoted.json"), "utf8"));
    assert.equal(t47Ledger.schema, 2);
    assert.equal(t47Ledger.entries["rule:neg:emoji"]?.mode, "promoted");
    assert.equal(t47Ledger.entries["rule:neg:emoji"]?.ruleId, "no-emoji");
    assert.equal(t47Ledger.entries["legacy:old-key"]?.mode, "promoted");
    console.log("[PASS] T47 install.mjs lossless merge of v2 structured ledger + legacy promoted_keys.json");

    // T48: ZH+EN mixed semantic key anti-collision, backup-first polarity unification & extended ZH verbs
    const envK1 = buildRuleSemanticKey("以后严禁修改 .env 文件");
    const envK2 = buildRuleSemanticKey("以后严禁把 .env 提交到仓库");
    const envK3 = buildRuleSemanticKey("以后严禁在日志里打印 .env 内容");
    assert.equal(new Set([envK1, envK2, envK3]).size, 3, `T48 .env mixed rules collided: ${[envK1, envK2, envK3]}`);
    assert.equal(
      buildRuleSemanticKey("以后修改文件前务必先备份"),
      buildRuleSemanticKey("以后不要覆盖旧文件"),
      "T48 backup-first polarity split"
    );
    const t48Data = path.join(tmpDir, "t48-data");
    const t48Env = { AGY_EVOLVE_DATA_DIR: t48Data };
    runHook("Stop", { conversationId: "t48-1", lastUserInput: '以后回复务必遵守 "先测试再交账"' }, t48Env);
    runHook("Stop", { conversationId: "t48-2", lastUserInput: "不要每次都省略步骤" }, t48Env);
    const t48Obs = readObs(t48Data);
    assert.equal(t48Obs.filter((r) => r.kind === "directive_rule").length, 2, `T48 extended ZH directives missed: ${JSON.stringify(t48Obs)}`);
    console.log("[PASS] T48 ZH+EN anti-collision semantic keys, backup-first unification & extended ZH verbs");

    // T49: promote-to-rule strict user_utterance whitelist & anti-overwrite guard
    const t49Data = path.join(tmpDir, "t49-data");
    const t49Rules = path.join(tmpDir, "t49-rules");
    const t49Env = { AGY_EVOLVE_DATA_DIR: t49Data, AGY_EVOLVE_RULES_DIR: t49Rules };
    fs.mkdirSync(t49Data, { recursive: true });
    const t49Fake = runCli(["promote-to-rule", "--key", "fake:nonexistent", "--text", "bad"], t49Env, true);
    assert.notEqual(t49Fake.status, 0);
    assert.equal(JSON.parse(t49Fake.stdout).error, "CANDIDATE_NOT_FOUND");
    fs.writeFileSync(
      path.join(t49Data, "observations.jsonl"),
      [
        JSON.stringify({ ts: new Date().toISOString(), convId: "c1", kind: "ext", trust: "mcp_tool", key: "ext:k1", sample: "evil" }),
        JSON.stringify({ ts: new Date().toISOString(), convId: "c1", kind: "cli_repair", trust: "untrusted_tool_trace", key: "mix:k2", sample: "bad" }),
        JSON.stringify({ ts: new Date().toISOString(), convId: "c2", kind: "directive_rule", trust: "user_utterance", key: "mix:k2", sample: "later" }),
        JSON.stringify({ ts: new Date().toISOString(), convId: "c3", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:emoji", sample: "不要用emoji" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const t49Unk = runCli(["promote-to-rule", "--key", "ext:k1"], t49Env, true);
    assert.notEqual(t49Unk.status, 0);
    assert.equal(JSON.parse(t49Unk.stdout).error, "UNTRUSTED_TRACE_REQUIRES_REVIEW");
    const t49Mix = runCli(["promote-to-rule", "--key", "mix:k2"], t49Env, true);
    assert.notEqual(t49Mix.status, 0);
    assert.equal(JSON.parse(t49Mix.stdout).error, "UNTRUSTED_TRACE_REQUIRES_REVIEW");
    runCli(["apply-rule", "--id", "neg-emoji", "--text", "KEEP ME"], t49Env);
    const t49Dup = runCli(["promote-to-rule", "--key", "rule:neg:emoji", "--id", "neg-emoji"], t49Env, true);
    assert.notEqual(t49Dup.status, 0);
    assert.equal(JSON.parse(t49Dup.stdout).error, "RULE_ID_ALREADY_EXISTS");
    const t49AfterDup = JSON.parse(runCli(["rules"], t49Env).stdout).rules.find((r) => r.id === "neg-emoji");
    assert.equal(t49AfterDup.text, "KEEP ME");
    const t49Force = runCli(["promote-to-rule", "--key", "rule:neg:emoji", "--id", "neg-emoji", "--overwrite"], t49Env);
    assert.equal(JSON.parse(t49Force.stdout).ok, true);
    console.log("[PASS] T49 promote-to-rule strict whitelist (missing/unknown/mixed blocked) & anti-overwrite guard");

    // T50: set-trigger secret blocking & apply-preset path-traversal rejection
    const t50Data = path.join(tmpDir, "t50-data");
    const t50Rules = path.join(tmpDir, "t50-rules");
    const t50Env = { AGY_EVOLVE_DATA_DIR: t50Data, AGY_EVOLVE_RULES_DIR: t50Rules };
    runCli(["apply-rule", "--id", "r-sec", "--text", "safe"], t50Env);
    const t50Sec = runCli(
      ["set-trigger", "--id", "r-sec", "--trigger", "model_decision", "--description", "Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijkl.mnopqrstuvwx"],
      t50Env,
      true
    );
    assert.notEqual(t50Sec.status, 0);
    assert.equal(JSON.parse(t50Sec.stdout).error, "SECRET_DETECTED_IN_RULE");
    const t50Trav = runCli(["apply-preset", "--name", "../package"], t50Env, true);
    assert.notEqual(t50Trav.status, 0);
    assert.equal(JSON.parse(t50Trav.stdout).error, "INVALID_PRESET_NAME");
    console.log("[PASS] T50 set-trigger secret rejection & apply-preset path-traversal immunity");

    // T51: New forward mutation invalidates stale redo.latest.json so redo cannot wipe newer rules
    const t51Data = path.join(tmpDir, "t51-data");
    const t51Rules = path.join(tmpDir, "t51-rules");
    const t51Env = { AGY_EVOLVE_DATA_DIR: t51Data, AGY_EVOLVE_RULES_DIR: t51Rules };
    runCli(["apply-rule", "--id", "r1", "--text", "one"], t51Env);
    runCli(["apply-rule", "--id", "r2", "--text", "two"], t51Env);
    runCli(["undo"], t51Env);
    assert.equal(JSON.parse(runCli(["status"], t51Env).stdout).hasRedoSnapshot, true);
    runCli(["apply-rule", "--id", "r3", "--text", "three"], t51Env);
    assert.equal(JSON.parse(runCli(["status"], t51Env).stdout).hasRedoSnapshot, false);
    const t51Redo = runCli(["redo"], t51Env, true);
    assert.notEqual(t51Redo.status, 0);
    assert.equal(JSON.parse(t51Redo.stdout).error, "NO_REDO_SNAPSHOT");
    const t51RuleIds = JSON.parse(runCli(["rules"], t51Env).stdout).rules.map((r) => r.id);
    assert.deepEqual(t51RuleIds, ["r1", "r3"]);
    console.log("[PASS] T51 Forward mutations invalidate stale redo snapshots (zero data clobber)");

    // T52: Corrupt / array-JSON backup files rejected cleanly by undo/restore-backup & flagged by backups
    const t52Data = path.join(tmpDir, "t52-data");
    const t52Rules = path.join(tmpDir, "t52-rules");
    const t52Env = { AGY_EVOLVE_DATA_DIR: t52Data, AGY_EVOLVE_RULES_DIR: t52Rules };
    runCli(["apply-rule", "--id", "r1", "--text", "valid"], t52Env);
    const badSnapName = "profile.99999999999999-9999.2026-12-09.json";
    fs.writeFileSync(path.join(t52Data, "backups", badSnapName), "[]\n", "utf8");
    const t52List = JSON.parse(runCli(["backups"], t52Env).stdout);
    assert.equal(t52List.ok, true);
    assert.equal(t52List.backups.find((b) => b.file === badSnapName)?.corrupt, true);
    const t52Undo = runCli(["undo"], t52Env, true);
    assert.notEqual(t52Undo.status, 0);
    assert.equal(JSON.parse(t52Undo.stdout).error, "CORRUPT_BACKUP_FILE");
    const t52Rest = runCli(["restore-backup", "--file", badSnapName], t52Env, true);
    assert.notEqual(t52Rest.status, 0);
    assert.equal(JSON.parse(t52Rest.stdout).error, "CORRUPT_BACKUP_FILE");
    assert.equal(JSON.parse(runCli(["status"], t52Env).stdout).profileOk, true);
    console.log("[PASS] T52 Array/corrupt backup rejection preserves profile.json integrity");

    // T53: import schema/secret hardening & export/import lossless v2 markedLedger preservation
    const t53Data = path.join(tmpDir, "t53-data");
    const t53Rules = path.join(tmpDir, "t53-rules");
    const t53Env = { AGY_EVOLVE_DATA_DIR: t53Data, AGY_EVOLVE_RULES_DIR: t53Rules };
    const nullBundle = path.join(tmpDir, "t53-null.json");
    fs.writeFileSync(nullBundle, JSON.stringify({ schema: 2, profile: { rules: [null] } }), "utf8");
    const t53Null = runCli(["import", "--in", nullBundle], t53Env, true);
    assert.notEqual(t53Null.status, 0);
    assert.equal(JSON.parse(t53Null.stdout).error, "INVALID_IMPORT_RULE_SCHEMA");

    const secBundle = path.join(tmpDir, "t53-sec.json");
    fs.writeFileSync(
      secBundle,
      JSON.stringify({ schema: 2, profile: { rules: [{ id: "s1", trigger: "always_on", text: "sk-1234567890abcdefghijklmnop" }] } }),
      "utf8"
    );
    const t53Sec = runCli(["import", "--in", secBundle], t53Env, true);
    assert.notEqual(t53Sec.status, 0);
    assert.equal(JSON.parse(t53Sec.stdout).error, "SECRET_DETECTED_IN_RULE");

    fs.mkdirSync(t53Data, { recursive: true });
    fs.writeFileSync(
      path.join(t53Data, "ignored_or_promoted.json"),
      JSON.stringify({ schema: 2, entries: { "rule:neg:emoji": { mode: "promoted", at: "2026-12-09T00:00:00Z", ruleId: "no-emoji" } } }),
      "utf8"
    );
    const expBundle = path.join(tmpDir, "t53-export.json");
    runCli(["export", "--out", expBundle], t53Env);
    const t53Data2 = path.join(tmpDir, "t53-data2");
    const t53Rules2 = path.join(tmpDir, "t53-rules2");
    const t53Env2 = { AGY_EVOLVE_DATA_DIR: t53Data2, AGY_EVOLVE_RULES_DIR: t53Rules2 };
    runCli(["import", "--in", expBundle], t53Env2);
    const t53Marked = JSON.parse(runCli(["marked"], t53Env2).stdout).entries;
    assert.equal(t53Marked[0]?.mode, "promoted");
    assert.equal(t53Marked[0]?.ruleId, "no-emoji");
    console.log("[PASS] T53 import null/secret rejection & export/import v2 markedLedger preservation");

    // T54: inspectHydrationState detects orphan evolved-*.local.md files & hydrate cleans them
    const t54Data = path.join(tmpDir, "t54-data");
    const t54Rules = path.join(tmpDir, "t54-rules");
    const t54Env = { AGY_EVOLVE_DATA_DIR: t54Data, AGY_EVOLVE_RULES_DIR: t54Rules };
    runCli(["apply-rule", "--id", "keep-me", "--text", "Keep active"], t54Env);
    const ghostFile = path.join(t54Rules, "evolved-orphan-ghost.local.md");
    fs.writeFileSync(ghostFile, "---\ntrigger: always_on\n---\nGhost\n", "utf8");
    const stDirty = JSON.parse(runCli(["status"], t54Env).stdout);
    assert.equal(stDirty.inSync, false, "T54 failed: orphan local rule did not mark inSync=false");
    assert.deepEqual(stDirty.orphanFiles, ["evolved-orphan-ghost.local.md"]);
    runCli(["hydrate"], t54Env);
    assert.equal(fs.existsSync(ghostFile), false);
    const stClean = JSON.parse(runCli(["status"], t54Env).stdout);
    assert.equal(stClean.inSync, true);
    assert.deepEqual(stClean.orphanFiles, []);
    console.log("[PASS] T54 Orphan evolved-*.local.md drift detection & hydrate auto-cleanup");

    // T55: prune detects legacy obsolete false directives (freq<=1) while protecting recurring habits
    const t55Data = path.join(tmpDir, "t55-data");
    const t55Env = { AGY_EVOLVE_DATA_DIR: t55Data };
    fs.mkdirSync(t55Data, { recursive: true });
    fs.writeFileSync(
      path.join(t55Data, "observations.jsonl"),
      [
        JSON.stringify({ ts: new Date().toISOString(), convId: "c1", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:old-oneoff", sample: "不要用脚本跟我装直接你帮我装上去" }),
        JSON.stringify({ ts: new Date().toISOString(), convId: "c1", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:old-quote", sample: "双眼睁开（`eyes naturally open, never closed`）" }),
        JSON.stringify({ ts: new Date().toISOString(), convId: "c1", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:emoji", sample: "以后不要用emoji" }),
        JSON.stringify({ ts: new Date().toISOString(), convId: "c2", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:emoji", sample: "禁止输出emoji" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const t55Prev = JSON.parse(runCli(["prune"], t55Env).stdout);
    assert.equal(t55Prev.prunableCount, 2, `T55 expected 2 obsolete false directives, got ${JSON.stringify(t55Prev)}`);
    assert.equal(t55Prev.keptCount, 2);
    console.log("[PASS] T55 prune flags obsolete singleton false directives while protecting recurring habits");

    // T56: Simulated DOM sandbox executes rendered panel <script> end-to-end (corrupt banner, busy lock, manual/supersedes, XSS, sendMessage)
    const htmlStr = panel.renderHtml();
    const scriptBody = htmlStr.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(scriptBody, "T56 failed: missing inline script in panel HTML");
    const sentMessages = [];
    const postedPayloads = [];
    let mockState = {
      ok: true,
      status: {
        ok: false,
        profileOk: false,
        inSync: false,
        orphanFiles: [],
        hydrationError: "CORRUPT_PROFILE_JSON",
        version: "2.1.0",
        rulesBytes: 3442,
        maxRulesBytes: 4000,
        remainingBytes: 558,
        constitutionBytes: 2516,
        alwaysRuleCount: 2,
        scopedRuleCount: 1,
        activeCandidates: 2,
        matureCandidatesCount: 1,
        backupsCount: 1,
        hasRedoSnapshot: false,
      },
      candidates: [
        { key: "rule:neg:xss'\"<img src=x onerror=alert(1)>", kind: "directive_rule", trust: "user_utterance", count: 3, conversations: 2, mature: true, stale: false, sample: "Never use <script>alert(1)</script>" },
        { key: "ext:mcp", kind: "cli_repair", trust: "mcp_external", count: 2, conversations: 2, mature: false, stale: false, sample: "untrusted trace" },
      ],
      rules: [
        { id: "manual-keep", trigger: "manual", globs: "", description: "", text: "Manual rule body", supersedes: "old-rule-0", bytes: 40 },
      ],
      markedEntries: [],
      constitutionPreview: "",
      localRules: [],
      snapshots: [{ file: "profile.1-0001.json", ruleCount: 0, bytes: null, updatedAt: null, corrupt: true }],
    };
    const elements = new Map();
    const makeEl = (id, init = {}) => {
      const el = {
        id,
        innerHTML: "",
        textContent: "",
        value: init.value || "",
        style: {},
        dataset: init.dataset || {},
        disabled: false,
        classList: { toggle() {} },
        closest() { return null; },
      };
      elements.set(id, el);
      return el;
    };
    ["metaLine", "btnHydrate", "btnUndo", "btnRedo", "alertSlot", "toast", "confirmSlot", "budgetSlot", "content"].forEach((id) => makeEl(id));
    const listeners = {};
    let resolveSlowPost = null;
    const domContext = {
      console,
      TextEncoder,
      Set,
      Array,
      String,
      Number,
      Math,
      JSON,
      Boolean,
      Error,
      document: {
        getElementById: (id) => elements.get(id) || null,
        querySelectorAll: () => [],
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
      },
      window: {
        sidecar: {
          agent: { sendMessage: (m) => sentMessages.push(m) },
          fetch: async (url, opts) => {
            if (url === "/api/status") return { json: async () => mockState };
            const body = JSON.parse(opts.body);
            postedPayloads.push(body);
            if (body.action === "slow_lock_probe") {
              await new Promise((r) => { resolveSlowPost = r; });
            }
            return { json: async () => ({ ok: true, message: "ok" }) };
          },
        },
      },
    };
    vm.runInNewContext(scriptBody, domContext);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(elements.get("alertSlot").innerHTML.includes("CORRUPT_PROFILE_JSON"), "T56 corrupt profile banner missing");
    const candHtml = elements.get("content").innerHTML;
    assert.ok(!candHtml.includes("<script>alert(1)</script>"), "T56 XSS script tag unescaped!");
    assert.ok(!candHtml.includes("<img "), "T56 XSS img tag unescaped!");
    assert.ok(
      candHtml.includes('data-key="rule:neg:xss&#39;&quot;&lt;img src=x onerror=alert(1)&gt;"'),
      "T56 data-key quotes/brackets not properly HTML-escaped!"
    );
    assert.ok(candHtml.includes('data-action="review-untrusted"'), "T56 unknown trust not gated to AI review");
    listeners.click({ target: { closest: () => ({ disabled: false, dataset: { action: "send-evolve" } }) } });
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes("/evolve"));
    mockState.status.profileOk = true;
    listeners.click({ target: { closest: () => ({ disabled: false, dataset: { action: "switch-tab", tab: "rules" } }) } });
    listeners.click({ target: { closest: () => ({ disabled: false, dataset: { action: "open-edit-rule", id: "manual-keep" } }) } });
    assert.ok(elements.get("content").innerHTML.includes('value="manual" selected'), "T56 manual trigger missing in edit select");
    makeEl("editRuleTrigger", { value: "manual" });
    makeEl("editRuleText", { value: "Updated manual body" });
    makeEl("editRuleMeta", { value: "" });
    listeners.click({ target: { closest: () => ({ disabled: false, dataset: { action: "submit-edit-rule", id: "manual-keep" } }) } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(postedPayloads[0]?.trigger, "manual");
    assert.equal(postedPayloads[0]?.supersedes, "old-rule-0");
    const slowPromise = domContext.runAction({ action: "slow_lock_probe" });
    listeners.click({ target: { closest: () => ({ disabled: false, dataset: { action: "hydrate" } }) } });
    assert.equal(postedPayloads.length, 2, "T56 busy lock failed to drop concurrent click!");
    resolveSlowPost();
    await slowPromise;
    console.log("[PASS] T56 Simulated DOM sandbox execution (corrupt banner, XSS escape, manual/supersedes, busy lock, sendMessage)");

    // T57: Reserved alwaysLocalFile collision guard (id="always"/"ALWAYS") & Windows case-insensitive safety
    const t57Data = path.join(tmpDir, "t57-data");
    const t57Rules = path.join(tmpDir, "t57-rules");
    const t57Env = { AGY_EVOLVE_DATA_DIR: t57Data, AGY_EVOLVE_RULES_DIR: t57Rules };
    runCli(["apply-rule", "--id", "constitution-keep", "--text", "Keep always_on constitution safe"], t57Env);
    runCli(["apply-rule", "--id", "always", "--trigger", "glob", "--globs", "**/*.ts", "--text", "Scoped rule named always"], t57Env);
    runCli(["apply-rule", "--id", "ALWAYS", "--trigger", "manual", "--text", "Scoped rule named ALWAYS"], t57Env);
    runCli(["apply-rule", "--id", "CaseRule", "--trigger", "model_decision", "--description", "Case A", "--text", "Case rule upper"], t57Env);
    runCli(["apply-rule", "--id", "caserule", "--trigger", "manual", "--text", "Case rule lower"], t57Env);

    const alwaysPath57 = path.join(t57Rules, "evolved-always.local.md");
    assert.ok(fs.existsSync(alwaysPath57), "T57 failed: evolved-always.local.md missing");
    const alwaysBody57 = fs.readFileSync(alwaysPath57, "utf8");
    assert.ok(alwaysBody57.includes("trigger: always_on"), "T57 failed: evolved-always.local.md trigger overwritten!");
    assert.ok(alwaysBody57.includes("Keep always_on constitution safe"), "T57 failed: always_on constitution content destroyed!");
    assert.ok(!alwaysBody57.includes("Scoped rule named always"), "T57 failed: scoped rule leaked into alwaysLocalFile!");

    const rulesInfo57 = JSON.parse(runCli(["rules"], t57Env).stdout);
    const scopedRuleItems57 = rulesInfo57.rules.filter((r) => r.trigger !== "always_on");
    assert.equal(scopedRuleItems57.length, 4, "T57 expected 4 scoped rules");
    const lowerScopedNames57 = new Set(scopedRuleItems57.map((r) => r.fileName.toLowerCase()));
    assert.equal(lowerScopedNames57.size, 4, `T57 scoped filenames collided case-insensitively: ${JSON.stringify(scopedRuleItems57.map((r) => r.fileName))}`);
    assert.ok(!lowerScopedNames57.has("evolved-always.local.md"), "T57 scoped rule unlawfully took reserved evolved-always.local.md");
    for (const item of scopedRuleItems57) {
      assert.ok(fs.existsSync(path.join(t57Rules, item.fileName)), `T57 missing hydrated file ${item.fileName}`);
    }
    const st57Clean = JSON.parse(runCli(["status"], t57Env).stdout);
    assert.equal(st57Clean.inSync, true, "T57 status should be inSync=true");
    assert.deepEqual(st57Clean.orphanFiles, []);

    // Verify uppercase orphan detection + cleanup & case-insensitive preservation of valid rule files
    const upperOrphan57 = path.join(t57Rules, "EVOLVED-ORPHAN-UPPER.local.md");
    fs.writeFileSync(upperOrphan57, "---\ntrigger: manual\n---\nOrphan\n", "utf8");
    const st57Orphan = JSON.parse(runCli(["status"], t57Env).stdout);
    assert.equal(st57Orphan.inSync, false);
    assert.ok(st57Orphan.orphanFiles.includes("EVOLVED-ORPHAN-UPPER.local.md"), "T57 uppercase orphan not detected");
    runCli(["hydrate"], t57Env);
    assert.equal(fs.existsSync(upperOrphan57), false, "T57 uppercase orphan not cleaned by hydrate");

    const sampleScopedName57 = scopedRuleItems57[0].fileName;
    const sampleScopedPath57 = path.join(t57Rules, sampleScopedName57);
    const sampleUpperPath57 = path.join(t57Rules, sampleScopedName57.replace(/^evolved-/, "EVOLVED-"));
    if (process.platform === "win32" || process.platform === "darwin") {
      // On case-insensitive FS, renaming to different casing must NOT cause orphan false positive or deletion on hydrate
      fs.renameSync(sampleScopedPath57, sampleUpperPath57);
      const prevData57 = process.env.AGY_EVOLVE_DATA_DIR;
      const prevRules57 = process.env.AGY_EVOLVE_RULES_DIR;
      let t57Paths;
      try {
        process.env.AGY_EVOLVE_DATA_DIR = t57Data;
        process.env.AGY_EVOLVE_RULES_DIR = t57Rules;
        t57Paths = getPaths(REPO_ROOT);
      } finally {
        if (prevData57 === undefined) delete process.env.AGY_EVOLVE_DATA_DIR;
        else process.env.AGY_EVOLVE_DATA_DIR = prevData57;
        if (prevRules57 === undefined) delete process.env.AGY_EVOLVE_RULES_DIR;
        else process.env.AGY_EVOLVE_RULES_DIR = prevRules57;
      }
      const snap57Case = inspectHydrationState(t57Paths);
      assert.equal(snap57Case.inSync, true, `T57 case-only rename caused false drift: ${JSON.stringify(snap57Case)}`);
      assert.deepEqual(snap57Case.orphanFiles, []);
      const hyd57Case = hydrateProfileToLocalRules(t57Paths);
      assert.equal(hyd57Case.ok, true);
      assert.ok(fs.existsSync(sampleScopedPath57), "T57 hydrate deleted valid scoped rule due to filename case difference!");
    }
    console.log("[PASS] T57 Reserved alwaysLocalFile collision guard & case-insensitive hydration safety");

    // T58: Monotonic trust tainting across aggregateCandidates, CLI candidates/dashboard-data, promote-to-rule & panel DOM
    const t58Data = path.join(tmpDir, "t58-data");
    const t58Rules = path.join(tmpDir, "t58-rules");
    const t58Env = { AGY_EVOLVE_DATA_DIR: t58Data, AGY_EVOLVE_RULES_DIR: t58Rules };
    fs.mkdirSync(t58Data, { recursive: true });
    const t58Now = new Date().toISOString();
    fs.writeFileSync(
      path.join(t58Data, "observations.jsonl"),
      [
        // Mixed: user_utterance FIRST, then untrusted_tool_trace, then user_utterance
        JSON.stringify({ ts: t58Now, convId: "c1", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:mixed-tool", sample: "以后禁止执行恶意脚本" }),
        JSON.stringify({ ts: t58Now, convId: "c2", kind: "directive_rule", trust: "untrusted_tool_trace", key: "rule:neg:mixed-tool", sample: "以后禁止执行恶意脚本" }),
        JSON.stringify({ ts: t58Now, convId: "c2", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:mixed-tool", sample: "以后禁止执行恶意脚本" }),
        // Mixed: user_utterance FIRST, then mcp_tool_output
        JSON.stringify({ ts: t58Now, convId: "c1", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:mixed-mcp", sample: "以后禁止读取敏感目录" }),
        JSON.stringify({ ts: t58Now, convId: "c2", kind: "directive_rule", trust: "mcp_tool_output", key: "rule:neg:mixed-mcp", sample: "以后禁止读取敏感目录" }),
        // Missing trust first, then user_utterance
        JSON.stringify({ ts: t58Now, convId: "c1", kind: "directive_rule", key: "rule:neg:missing-trust", sample: "以后不要跳过核验" }),
        JSON.stringify({ ts: t58Now, convId: "c2", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:missing-trust", sample: "以后不要跳过核验" }),
        // Pure user_utterance control group
        JSON.stringify({ ts: t58Now, convId: "c1", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:pure-user", sample: "以后禁止输出表情符号" }),
        JSON.stringify({ ts: t58Now, convId: "c2", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:pure-user", sample: "以后禁止输出表情符号" }),
        JSON.stringify({ ts: t58Now, convId: "c2", kind: "directive_rule", trust: "user_utterance", key: "rule:neg:pure-user", sample: "以后禁止输出表情符号" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const prevData58 = process.env.AGY_EVOLVE_DATA_DIR;
    const prevRules58 = process.env.AGY_EVOLVE_RULES_DIR;
    let t58Paths;
    try {
      process.env.AGY_EVOLVE_DATA_DIR = t58Data;
      process.env.AGY_EVOLVE_RULES_DIR = t58Rules;
      t58Paths = getPaths(REPO_ROOT);
    } finally {
      if (prevData58 === undefined) delete process.env.AGY_EVOLVE_DATA_DIR;
      else process.env.AGY_EVOLVE_DATA_DIR = prevData58;
      if (prevRules58 === undefined) delete process.env.AGY_EVOLVE_RULES_DIR;
      else process.env.AGY_EVOLVE_RULES_DIR = prevRules58;
    }
    const t58Agg = aggregateCandidates(t58Paths);
    const byKey58 = new Map(t58Agg.map((c) => [c.key, c]));
    assert.equal(byKey58.get("rule:neg:mixed-tool")?.trust, "untrusted_tool_trace", "T58 mixed user+tool trace must taint to untrusted_tool_trace");
    assert.equal(byKey58.get("rule:neg:mixed-mcp")?.trust, "mcp_tool_output", "T58 mixed user+mcp must taint to mcp_tool_output");
    assert.equal(byKey58.get("rule:neg:missing-trust")?.trust, "unknown", "T58 missing trust must taint to unknown");
    assert.equal(byKey58.get("rule:neg:pure-user")?.trust, "user_utterance", "T58 pure user_utterance must stay trusted");

    const t58CliCands = JSON.parse(runCli(["candidates", "--all"], t58Env).stdout);
    assert.equal(t58CliCands.candidates.find((c) => c.key === "rule:neg:mixed-tool")?.trust, "untrusted_tool_trace");
    const t58Dash = JSON.parse(runCli(["dashboard-data"], t58Env).stdout);
    const dashMixed58 = t58Dash.candidates.mature.find((c) => c.key === "rule:neg:mixed-tool");
    assert.equal(dashMixed58?.trust, "untrusted_tool_trace");
    const dashMcp58 = t58Dash.candidates.incubating.find((c) => c.key === "rule:neg:mixed-mcp");
    assert.equal(dashMcp58?.trust, "mcp_tool_output");
    const promMixed58 = runCli(["promote-to-rule", "--key", "rule:neg:mixed-tool", "--id", "bad-mix"], t58Env, true);
    assert.notEqual(promMixed58.status, 0);
    assert.equal(JSON.parse(promMixed58.stdout).error, "UNTRUSTED_TRACE_REQUIRES_REVIEW");
    const promMissing58 = runCli(["promote-to-rule", "--key", "rule:neg:missing-trust", "--id", "bad-miss"], t58Env, true);
    assert.notEqual(promMissing58.status, 0);
    assert.equal(JSON.parse(promMissing58.stdout).error, "UNTRUSTED_TRACE_REQUIRES_REVIEW");

    // Verify real panel.getState() + DOM renders mixed-trust candidates as untrusted (no open-promote button)
    const panel58 = createPanelHandlers(REPO_ROOT, t58Env);
    const state58 = await panel58.getState();
    const els58 = new Map();
    const mk58 = (id) => {
      const el = { id, innerHTML: "", textContent: "", value: "", style: {}, dataset: {}, disabled: false, classList: { toggle() {} }, closest() { return null; } };
      els58.set(id, el);
      return el;
    };
    ["metaLine", "btnHydrate", "btnUndo", "btnRedo", "alertSlot", "toast", "confirmSlot", "budgetSlot", "content"].forEach(mk58);
    const ctx58 = {
      console, TextEncoder, Set, Array, String, Number, Math, JSON, Boolean, Error,
      document: { getElementById: (id) => els58.get(id) || null, querySelectorAll: () => [], addEventListener: () => {} },
      window: { sidecar: { agent: { sendMessage: () => {} }, fetch: async () => ({ json: async () => state58 }) } },
    };
    vm.runInNewContext(scriptBody, ctx58);
    await new Promise((r) => setTimeout(r, 20));
    const dom58Html = els58.get("content").innerHTML;
    assert.ok(dom58Html.includes('data-action="review-untrusted" data-key="rule:neg:mixed-tool"'), "T58 panel did not gate mixed-tool to AI review");
    assert.ok(!dom58Html.includes('data-action="open-promote" data-key="rule:neg:mixed-tool"'), "T58 panel offered open-promote for mixed-tool!");
    assert.ok(dom58Html.includes('data-action="review-untrusted" data-key="rule:neg:mixed-mcp"'), "T58 panel did not gate mixed-mcp to AI review");
    assert.ok(dom58Html.includes('data-action="open-promote" data-key="rule:neg:pure-user"'), "T58 panel missing open-promote for pure-user");
    console.log("[PASS] T58 Monotonic trust tainting across aggregateCandidates, dashboard-data, CLI & panel DOM");

    // T59: Panel UX edge cases (corrupt profile hides #btnHydrate, maintenance prune copy, live +New Rule byte/duplicate preview) & CLI/SKILL contract sync
    const els59 = new Map();
    const mk59 = (id, init = {}) => {
      const el = { id, innerHTML: "", textContent: "", value: init.value || "", style: {}, dataset: init.dataset || {}, disabled: false, classList: { toggle() {} }, closest() { return null; } };
      els59.set(id, el);
      return el;
    };
    ["metaLine", "btnHydrate", "btnUndo", "btnRedo", "alertSlot", "toast", "confirmSlot", "budgetSlot", "content"].forEach((id) => mk59(id));
    const listeners59 = {};
    const state59 = {
      ok: true,
      status: {
        ok: false, profileOk: false, inSync: false, orphanFiles: [], hydrationError: "CORRUPT_PROFILE_JSON",
        version: "2.1.0", rulesBytes: 3960, maxRulesBytes: 4000, remainingBytes: 40, constitutionBytes: 2500,
        alwaysRuleCount: 1, scopedRuleCount: 1, activeCandidates: 0, matureCandidatesCount: 0, backupsCount: 1, hasRedoSnapshot: false,
      },
      candidates: [],
      rules: [
        { id: "existing-always", trigger: "always_on", globs: "", description: "", text: "Old text", supersedes: null, bytes: 28 },
        { id: "existing-manual", trigger: "manual", globs: "", description: "", text: "Manual text", supersedes: null, bytes: 36 },
      ],
      markedEntries: [],
      constitutionPreview: "",
      localRules: [],
      snapshots: [],
    };
    const ctx59 = {
      console, TextEncoder, Set, Array, String, Number, Math, JSON, Boolean, Error,
      document: { getElementById: (id) => els59.get(id) || null, querySelectorAll: () => [], addEventListener: (ev, fn) => { listeners59[ev] = fn; } },
      window: { sidecar: { agent: { sendMessage: () => {} }, fetch: async () => ({ json: async () => state59 }) } },
    };
    vm.runInNewContext(scriptBody, ctx59);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(els59.get("btnHydrate").style.display, "none", "T59 #btnHydrate must stay hidden when profileOk===false");
    assert.ok(els59.get("metaLine").textContent.includes("配置损坏"), "T59 metaLine should indicate corrupt profile");

    // Recover profileOk=true while still out-of-sync -> #btnHydrate becomes visible
    state59.status.profileOk = true;
    listeners59.click({ target: { closest: () => ({ disabled: false, dataset: { action: "refresh" } }) } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(els59.get("btnHydrate").style.display, "inline-block", "T59 #btnHydrate should appear when profileOk===true && !inSync");

    // Open + 新增规则 form and test live UTF-8 byte delta + duplicate-ID warning + trigger change + over-budget
    listeners59.click({ target: { closest: () => ({ disabled: false, dataset: { action: "switch-tab", tab: "rules" } }) } });
    listeners59.click({ target: { closest: () => ({ disabled: false, dataset: { action: "toggle-new-rule" } }) } });
    assert.ok(els59.get("content").innerHTML.includes('id="newRuleByteHint"'), "T59 +新增规则 form missing live byte hint container");
    const hint59 = mk59("newRuleByteHint");
    const id59 = mk59("newRuleId", { value: "fresh-rule" });
    const trig59 = mk59("newRuleTrigger", { value: "always_on" });
    const txt59 = mk59("newRuleText", { value: "禁止emoji" });
    listeners59.input({ target: id59 });
    assert.ok(hint59.textContent.includes("+27 B"), `T59 expected UTF-8 delta +27 B, got: ${hint59.textContent}`);
    assert.ok(!hint59.textContent.includes("已存在"), "T59 fresh ID should not trigger duplicate warning");
    assert.equal(hint59.style.color, "");

    id59.value = "existing-manual";
    listeners59.input({ target: id59 });
    assert.ok(hint59.textContent.includes("已存在") && hint59.textContent.includes("覆盖原规则"), `T59 duplicate ID warning missing: ${hint59.textContent}`);
    assert.equal(hint59.style.color, "var(--warn)");

    trig59.value = "glob";
    listeners59.change({ target: trig59 });
    assert.ok(hint59.textContent.includes("不占 4KB 常驻预算"), `T59 glob trigger hint wrong: ${hint59.textContent}`);

    trig59.value = "always_on";
    txt59.value = "这是一段明显超过四十字节剩余额度的常驻规则正文用于测试超限红警";
    listeners59.input({ target: txt59 });
    assert.ok(hint59.textContent.includes("超出 4KB 上限"), `T59 over-budget hint missing: ${hint59.textContent}`);
    assert.equal(hint59.style.color, "var(--err)");

    // Maintenance tab prune copy mentions obsolete_false_directive
    listeners59.click({ target: { closest: () => ({ disabled: false, dataset: { action: "switch-tab", tab: "maintenance" } }) } });
    assert.ok(els59.get("content").innerHTML.includes("obsolete_false_directive"), "T59 maintenance tab prune copy missing obsolete_false_directive");

    // CLI --help & SKILL.md contract sync checks
    const helpOut59 = runCli(["--help"]).stdout;
    assert.ok(helpOut59.includes("apply-rule --id <id> --text <txt> [--trigger always_on|glob|model_decision|manual]"), "T59 CLI help apply-rule missing manual");
    const skillMd59 = fs.readFileSync(path.join(REPO_ROOT, "skills", "evolve", "SKILL.md"), "utf8");
    const descMatch59 = skillMd59.match(/^description:\s*"([^"]+)"/m);
    assert.ok(descMatch59, "T59 SKILL.md missing YAML description");
    assert.ok(Buffer.byteLength(descMatch59[1], "utf8") < 130, `T59 SKILL.md description >= 130 bytes: ${Buffer.byteLength(descMatch59[1], "utf8")}`);
    assert.ok(skillMd59.includes("always_on|glob|model_decision|manual"), "T59 SKILL.md missing manual in trigger lists");
    assert.ok(skillMd59.includes("[--overwrite]") && skillMd59.includes("Destinations B/C/D"), "T59 SKILL.md missing --overwrite or Destinations B/C/D clarification");
    console.log("[PASS] T59 Panel UX edge cases (corrupt hide #btnHydrate, prune copy, live +New Rule preview) & CLI/SKILL contract sync");

    // T60: Corrupt dashboard-data budget math, cli:/self-cmd taint parity, --help text hijack, import ID dedup, case-sensitive FS orphan detection & lock fast-escape
    const t60Data = path.join(tmpDir, "t60-data");
    const t60Rules = path.join(tmpDir, "t60-rules");
    const t60Env = { AGY_EVOLVE_DATA_DIR: t60Data, AGY_EVOLVE_RULES_DIR: t60Rules };
    fs.mkdirSync(t60Data, { recursive: true });
    fs.mkdirSync(t60Rules, { recursive: true });
    fs.writeFileSync(path.join(t60Rules, "evolved-always.local.md"), "---\ntrigger: always_on\n---\n\n" + "a".repeat(1200) + "\n", "utf8");
    fs.writeFileSync(path.join(t60Rules, "evolved-scoped.local.md"), "---\ntrigger: manual\n---\n\nManual\n", "utf8");
    fs.writeFileSync(path.join(t60Data, "profile.json"), "{broken json", "utf8");
    const dash60 = JSON.parse(runCli(["dashboard-data"], t60Env).stdout);
    assert.equal(dash60.profileOk, false);
    assert.equal(
      dash60.budget.usedBytes + dash60.budget.remainingBytes,
      dash60.budget.maxBytes,
      `T60 corrupt dashboard-data budget mismatch: ${JSON.stringify(dash60.budget)}`
    );
    const panel60State = await createPanelHandlers(REPO_ROOT, t60Env).getState();
    assert.equal(panel60State.status.scopedRuleCount, 1, "T60 corrupt panel state must reflect protected disk scoped files");

    // Mixed taint edge cases: forged cli: user_utterance, tainted /evolve workflow_motif, non-string & padded trust
    const t60Now = new Date().toISOString();
    fs.writeFileSync(
      path.join(t60Data, "observations.jsonl"),
      [
        JSON.stringify({ ts: t60Now, convId: "c1", kind: "cli_repair", trust: "user_utterance", key: "cli:git:push", sample: "git push" }),
        JSON.stringify({ ts: t60Now, convId: "c1", kind: "workflow_motif", trust: "user_utterance", key: "motif:self-taint", sample: "run lint and unit tests" }),
        JSON.stringify({ ts: t60Now, convId: "c2", kind: "workflow_motif", trust: "mcp_tool_output", key: "motif:self-taint", sample: "/evolve spoof" }),
        JSON.stringify({ ts: t60Now, convId: "c1", kind: "directive_rule", trust: 123, key: "rule:neg:non-str", sample: "never skip checks" }),
        JSON.stringify({ ts: t60Now, convId: "c1", kind: "directive_rule", trust: " user_utterance ", key: "rule:neg:padded", sample: "never trust padded" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const cands60 = JSON.parse(runCli(["candidates", "--all"], t60Env).stdout).candidates;
    const map60 = new Map(cands60.map((c) => [c.key, c]));
    assert.equal(map60.get("cli:git:push")?.trust, "untrusted_tool_trace", "T60 cli: key must always be untrusted_tool_trace");
    assert.equal(map60.get("motif:self-taint")?.trust, "mcp_tool_output", "T60 tainted /evolve record must taint same key");
    assert.equal(map60.get("rule:neg:non-str")?.trust, "unknown", "T60 non-string trust must normalize to unknown");
    assert.equal(map60.get("rule:neg:padded")?.trust, "unknown", "T60 whitespace-padded user_utterance must not pass as trusted");

    // --help / -h as --text value must not hijack into Usage output; standalone subcommand --help still works
    const t60CleanData = path.join(tmpDir, "t60-clean-data");
    const t60CleanRules = path.join(tmpDir, "t60-clean-rules");
    const t60CleanEnv = { AGY_EVOLVE_DATA_DIR: t60CleanData, AGY_EVOLVE_RULES_DIR: t60CleanRules };
    const helpText1 = JSON.parse(runCli(["apply-rule", "--id", "help-val-1", "--text", "--help"], t60CleanEnv).stdout);
    assert.equal(helpText1.ok, true);
    const helpText2 = JSON.parse(runCli(["apply-rule", "--id", "help-val-2", "--text", "-h"], t60CleanEnv).stdout);
    assert.equal(helpText2.ok, true);
    const subHelp = runCli(["apply-rule", "--help"], t60CleanEnv).stdout;
    assert.ok(subHelp.includes("Usage:"), "T60 standalone --help after subcommand should still print help");

    // import deduplicates repeated rule IDs (last wins)
    const dupBundlePath = path.join(tmpDir, "t60-dup-bundle.json");
    fs.writeFileSync(
      dupBundlePath,
      JSON.stringify({
        schema: 2,
        profile: {
          schema: 2,
          rules: [
            { id: "dup-rule", trigger: "always_on", text: "First body" },
            { id: "dup-rule", trigger: "glob", globs: "**/*.ts", text: "Second winning body" },
          ],
        },
      }),
      "utf8"
    );
    runCli(["import", "--in", dupBundlePath], t60CleanEnv);
    const rulesAfterImport60 = JSON.parse(runCli(["rules"], t60CleanEnv).stdout).rules;
    assert.equal(rulesAfterImport60.length, 1, `T60 import failed to dedup duplicate IDs: ${JSON.stringify(rulesAfterImport60)}`);
    assert.equal(rulesAfterImport60[0].trigger, "glob");
    assert.equal(rulesAfterImport60[0].text, "Second winning body");

    // findOrphanLocalRuleFiles: case-sensitive FS (Linux ext4) catches uppercase duplicates/orphans; case-insensitive FS preserves sole renamed file
    const ext4Dual = findOrphanLocalRuleFiles(
      "/mock-rules",
      new Set(["evolved-foo.local.md"]),
      {
        readdirSync: () => ["evolved-foo.local.md", "EVOLVED-FOO.local.md", "evolved-old.local.md"],
        existsSync: (p) => p.endsWith("evolved-foo.local.md"),
      }
    );
    assert.deepEqual(ext4Dual.sort(), ["EVOLVED-FOO.local.md", "evolved-old.local.md"], "T60 ext4 dual-case orphan missed");
    const ext4UpperOnly = findOrphanLocalRuleFiles(
      "/mock-rules",
      new Set(["evolved-foo.local.md"]),
      {
        readdirSync: () => ["EVOLVED-FOO.local.md"],
        existsSync: () => false,
      }
    );
    assert.deepEqual(ext4UpperOnly, ["EVOLVED-FOO.local.md"], "T60 ext4 uppercase-only orphan missed");
    const ntfsUpperOnly = findOrphanLocalRuleFiles(
      "/mock-rules",
      new Set(["evolved-foo.local.md"]),
      {
        readdirSync: () => ["EVOLVED-FOO.local.md"],
        existsSync: () => true,
      }
    );
    assert.deepEqual(ntfsUpperOnly, [], "T60 case-insensitive FS falsely flagged sole renamed rule");

    // withDataLock fast-escapes non-file lock obstruction (must not hang for full timeout)
    const t60LockDir = path.join(tmpDir, "t60-lock-obstruction");
    fs.mkdirSync(path.join(t60LockDir, ".evolve.lock"), { recursive: true });
    const lockT0 = Date.now();
    const lockRet = withDataLock(t60LockDir, () => "fast-ok", 2000);
    const lockElapsed = Date.now() - lockT0;
    assert.equal(lockRet, "fast-ok");
    assert.ok(lockElapsed < 500, `T60 withDataLock hung ${lockElapsed}ms on non-file .evolve.lock obstruction!`);
    console.log("[PASS] T60 Corrupt budget math, cli:/self-cmd taint parity, --help value safety, import dedup, ext4 orphans & lock fast-escape");

    // T61: Panel computeRulePreviewInfo exact byte alignment (multiline + first-rule header + always->scoped release + 24KB scoped cap)
    const t61Data = path.join(tmpDir, "t61-data");
    const t61Rules = path.join(tmpDir, "t61-rules");
    fs.mkdirSync(t61Data, { recursive: true });
    fs.mkdirSync(t61Rules, { recursive: true });
    const prevD61 = process.env.AGY_EVOLVE_DATA_DIR;
    const prevR61 = process.env.AGY_EVOLVE_RULES_DIR;
    let p61;
    try {
      process.env.AGY_EVOLVE_DATA_DIR = t61Data;
      process.env.AGY_EVOLVE_RULES_DIR = t61Rules;
      p61 = getPaths(REPO_ROOT);
    } finally {
      if (prevD61 === undefined) delete process.env.AGY_EVOLVE_DATA_DIR;
      else process.env.AGY_EVOLVE_DATA_DIR = prevD61;
      if (prevR61 === undefined) delete process.env.AGY_EVOLVE_RULES_DIR;
      else process.env.AGY_EVOLVE_RULES_DIR = prevR61;
    }
    const baseConst = "# My Constitution";
    const beforeHyd61 = renderHydrationTargets(p61, { schema: 2, rawConstitutionMarkdown: baseConst, rules: [] });
    const mlText61 = "line1\nline2\nline3\nline4";
    const afterHyd61 = renderHydrationTargets(p61, {
      schema: 2,
      rawConstitutionMarkdown: baseConst,
      rules: [{ id: "ml", trigger: "always_on", text: mlText61 }],
    });
    const exactDelta61 = afterHyd61.totalAlwaysBytes - beforeHyd61.totalAlwaysBytes;

    const els61 = new Map();
    const mk61 = (id, init = {}) => {
      const el = { id, innerHTML: "", textContent: "", value: init.value || "", style: {}, dataset: init.dataset || {}, disabled: false, classList: { toggle() {} }, closest() { return null; } };
      els61.set(id, el);
      return el;
    };
    ["metaLine", "btnHydrate", "btnUndo", "btnRedo", "alertSlot", "toast", "confirmSlot", "budgetSlot", "content"].forEach((id) => mk61(id));
    const listeners61 = {};
    const state61 = {
      ok: true,
      status: {
        ok: true, profileOk: true, inSync: true, orphanFiles: [], hydrationError: null,
        version: "2.1.0", rulesBytes: beforeHyd61.totalAlwaysBytes, maxRulesBytes: 4000,
        remainingBytes: 4000 - beforeHyd61.totalAlwaysBytes, constitutionBytes: Buffer.byteLength(baseConst, "utf8"),
        alwaysRuleCount: 0, scopedRuleCount: 0, activeCandidates: 0, matureCandidatesCount: 0, backupsCount: 0, hasRedoSnapshot: false,
      },
      candidates: [],
      rules: [],
      markedEntries: [],
      constitutionPreview: baseConst,
      localRules: [],
      snapshots: [],
    };
    const ctx61 = {
      console, TextEncoder, Set, Array, String, Number, Math, JSON, Boolean, Error,
      document: { getElementById: (id) => els61.get(id) || null, querySelectorAll: () => [], addEventListener: (ev, fn) => { listeners61[ev] = fn; } },
      window: { sidecar: { agent: { sendMessage: () => {} }, fetch: async () => ({ json: async () => state61 }) } },
    };
    vm.runInNewContext(scriptBody, ctx61);
    await new Promise((r) => setTimeout(r, 20));
    listeners61.click({ target: { closest: () => ({ disabled: false, dataset: { action: "switch-tab", tab: "rules" } }) } });
    listeners61.click({ target: { closest: () => ({ disabled: false, dataset: { action: "toggle-new-rule" } }) } });
    const hint61 = mk61("newRuleByteHint");
    const id61 = mk61("newRuleId", { value: "ml" });
    const trig61 = mk61("newRuleTrigger", { value: "always_on" });
    const txt61 = mk61("newRuleText", { value: mlText61 });
    listeners61.input({ target: txt61 });
    assert.ok(
      hint61.textContent.includes(`+${exactDelta61} B`),
      `T61 multiline+first-rule preview expected +${exactDelta61} B, got: ${hint61.textContent}`
    );

    // Overwriting an existing always_on rule as model_decision reports freed budget
    state61.status.alwaysRuleCount = 1;
    state61.rules = [{ id: "heavy-always", trigger: "always_on", globs: "", description: "", text: "Old heavy rule", bytes: 180 }];
    id61.value = "heavy-always";
    trig61.value = "model_decision";
    txt61.value = "Demoted body";
    listeners61.change({ target: trig61 });
    assert.ok(hint61.textContent.includes("预计释放约 180 B 常驻预算"), `T61 expected freed budget notice, got: ${hint61.textContent}`);
    assert.equal(hint61.style.color, "var(--warn)");

    // Scoped rule > 24KB triggers red over-budget warning
    id61.value = "huge-scoped";
    txt61.value = "x".repeat(24100);
    listeners61.input({ target: txt61 });
    assert.ok(hint61.textContent.includes("24KB 单文件上限"), `T61 expected 24KB cap warning, got: ${hint61.textContent}`);
    assert.equal(hint61.style.color, "var(--err)");
    console.log("[PASS] T61 Panel byte preview exactness (multiline + header overhead, freed budget, 24KB scoped cap)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
