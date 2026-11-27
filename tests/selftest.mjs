#!/usr/bin/env node
/**
 * 30-item cross-platform functional, host-contract, concurrency, and red-team regression suite for agy-self-evolve v2.0.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  extractBinaryStem,
  containsSecretValue,
  hydrateProfileToLocalRules,
  getPaths,
} from "../scripts/run_hook.mjs";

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
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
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
    for (const jf of ["plugin.json", "hooks.json", "package.json", "scripts/backtest_corpus.json"]) {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
