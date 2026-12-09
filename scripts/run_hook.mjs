#!/usr/bin/env node
/**
 * Cross-platform, zero-dependency lifecycle hook & hydration engine for agy-self-evolve v2.1.
 * Events: SessionStart | PostToolUse (run_command) | Stop
 * Safety: Fail-Open on all unexpected errors; cross-process file lock & atomic tmp+rename writes;
 * corrupt-profile wipe protection; strict separation of user_utterance vs untrusted_tool_trace;
 * git-clean rule hydration from ${PLUGIN_DATA}/profile.json into gitignored rules/*.local.md.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const MAX_RULES_BYTES = 4000;
export const MAX_SINGLE_RULE_FILE_BYTES = 24000;
export const DEFAULT_NOTIFY_COOLDOWN_MS = 12 * 60 * 60 * 1000;

const CALL_PREFIX_TOKENS = new Set([
  "&",
  ".",
  "sudo",
  "env",
  "time",
  "command",
  "nohup",
  "call",
]);

const DIR_CHANGE_VERBS = new Set([
  "cd",
  "chdir",
  "pushd",
  "popd",
  "set-location",
  "sl",
]);

const INTERPRETERS = new Set([
  "node",
  "node.exe",
  "python",
  "python.exe",
  "python3",
  "python3.exe",
  "deno",
  "deno.exe",
  "bun",
  "bun.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "cmd",
  "cmd.exe",
  "bash",
  "sh",
  "zsh",
]);

const INTERP_VALUE_FLAGS = new Set([
  "-c",
  "-e",
  "--eval",
  "-command",
  "-encodedcommand",
]);

const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx", "dlx"]);
const PKG_RUNNER_VALUE_FLAGS = new Set(["-p", "--package"]);

const SUBCOMMAND_TOOLS = new Set([
  "git",
  "docker",
  "kubectl",
  "helm",
  "terraform",
  "cargo",
  "go",
  "npm",
  "pnpm",
  "yarn",
  "pip",
  "pip3",
  "uv",
  "gh",
  "az",
  "gcloud",
  "aws",
]);

const SCRIPT_MULTIPLEX_PARENTS = new Set(["npm", "pnpm", "yarn", "uv", "cargo"]);
const NESTED_SUBCMD_PARENTS = new Map([
  ["docker", new Set(["compose", "container", "image", "volume", "network", "buildx"])],
  ["kubectl", new Set(["rollout", "config"])],
]);

const SUBCMD_GLOBAL_VALUE_FLAGS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "-n",
  "--context",
  "--profile",
  "--project",
  "--prefix",
  "--cwd",
  "--dir",
  "-f",
  "--file",
  "--env-file",
]);

const SCRIPT_EXT_RE = /\.(mjs|js|cjs|ts|tsx|jsx|py|ps1|sh|cmd|bat|rb|pl)$/i;
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const DANGEROUS_PIPE_RE =
  /(curl|wget|Invoke-WebRequest|iwr|irm)\b.*(\|\s*(sh|bash|zsh|pwsh|powershell|iex)|Invoke-Expression)/i;

/**
 * Matches concrete secret values, URI credentials, headers, and CLI flags without false-firing
 * on bare environment variable names like `GEMINI_API_KEY` in security rules.
 */
const SECRET_VALUE_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bwhsec_[A-Za-z0-9]{16,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g,
  /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+/gi,
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:https?|ftp|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql):\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\b(?:[A-Za-z0-9_-]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key|credential|auth[-_]?key)[A-Za-z0-9_-]*)\s*[:=]\s*["']?(?!\$|\$\{|your[_-]|<|placeholder|example|none\b|null\b|true\b|false\b|process\.env\b|os\.environ\b)[A-Za-z0-9._~+/=!@#$%^&*-]{8,}["']?/gi,
  /(?:^|\s)--(?:password|passwd|token|api[-_]?key|secret|client[-_]?secret|access[-_]?token|auth[-_]?token)\s+["']?(?!-|\$|\$\{|your[_-]|<|placeholder|example)[A-Za-z0-9._~+/=!@#$%^&*-]{6,}["']?/gi,
];

const SELF_SKILL_CMD_RE = /^(?:\s*\/[A-Za-z0-9_-]+)*\s*\/(?:evolve|evole|plugin)(?=\s|$)/i;
const LEADING_SLASH_CMDS_RE = /^(?:\/[A-Za-z0-9_-]+\s*)+/;

export const LOCAL_EXCEPTION_RE =
  /(一次性|这次先|这回先|暂时先|临时先|先不要|先别|仅本次|\b(?:just this once|for this test|temporarily|for now|one-off|quick hack)\b|\bskip\b.*\bfor now\b)/i;

const PURE_TEMP_PREFIX_RE =
  /^(?:please\s+)?(?:for\s+now|just\s+this\s+once|only\s+this\s+once|(?:for|in)\s+this\s+(?:one\s+)?(?:test|run|session|case|file|script|debug)|temporarily|as\s+a\s+one-off|one-off|quick\s+hack|(?:这个|本次|这次)(?:一次性)?(?:测试|脚本|调试)?|(?:这次|这回|暂时|临时)(?:先(?:这样)?)?|一次性(?:测试|脚本)?|仅本次|先这样)[.!]*$/i;

const EXPLICIT_FUTURE_ANCHOR_RE =
  /(以后|今后|永远|长期|\b(?:from now on|in all (?:future )?(?:responses|sessions|chats)|going forward|permanently)\b)/i;

const META_LEADIN_ONLY_RE =
  /^(?:please\s+)?(?:remember\s+(?:my\s+)?(?:preferences?|habits?|rules?|this)|make\s+it\s+a\s+rule|note\s+this\s+preference|from\s+now\s+on|by\s+default|记住(?:我的)?(?:习惯|偏好|规矩|规则)?|记一下|立个规矩)[.!]?$/i;

const DURABLE_RULE_RE =
  /(以后.*(?:都|一律|默认|必须|务必|遵守|先|只|保持|生成|放|存|改|写|用|按|别|不要|禁止|严禁)|记住.*(?:习惯|偏好|规矩|规则|路径|格式)|永远(?:不要|别|都)|严禁再|默认(?:都)?(?:用|放|存|按|把|写|读|保留|先|保持|遵守|开启|关闭)|\b(?:from now on|always\s+\w+|never\s+\w+|do not ever|by default(?:\s+always)?|in all (?:future )?responses|make it a rule)\b)/i;

const DIRECT_PREF_RE =
  /(?:^(?:please\s+)?(?:don't|do not|stop|avoid)\s+(?:use|using|add|adding|include|including|output|outputting|skip|skipping|omit|omitting|hardcode|hardcoding)\b|^(?:请)?(?:不要|别|禁止|严禁)(?:再|每次(?:都)?|总是)?(?:使用|用|加|带|输出|省略|跳过|编造|猜测|覆盖|写死|硬编码))/i;

const ONE_OFF_TASK_ACTION_RE =
  /(?:跟我装|帮我装|给我装|直接你帮我|你帮我装|帮我把这|把这个|这一版|上一版|这个视频|这段提示词|先帮我|这回帮我|别到时候|让我看看)/i;

const TERMINAL_BANNER_OR_LOG_RE =
  /(?:={6,}|-{10,}|#{6,}|^\[\d+\/\d+\]|^(?:traceback|error:|exception:|exit code|command exited)\b)/im;

const MARKDOWN_BULLET_PASTE_RE = /^(?:\*\s+|\-\s+\*\*|\d+\.\s+\*\*)/;

const SINGLE_FILE_PATH_RE =
  /(?:[A-Za-z0-9_.-]+[\/\\][A-Za-z0-9_.-]+|\b[A-Za-z0-9_-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|vue|css|html|json|ya?ml|toml|sql|sh|ps1)\b)/;

const ZH_CONCEPT_SLOTS = [
  { slot: "emoji", re: /emoji|表情符号|表情包|表情/i },
  { slot: "plain-language", re: /通俗易懂|大白话|小白能?看懂|说人话/i },
  { slot: "filler-words", re: /客套话?|垫话|废话|寒暄/i },
  { slot: "zh-cn", re: /简体中文|中文回复|中文回答|用中文/i },
  { slot: "unit-tests", re: /单元测试|单测|自动化测试/i },
  { slot: "comments", re: /写注释|加注释|中文注释|注释/i },
  { slot: "hardcoding", re: /硬编码|写死/i },
  { slot: "backup-first", re: /先备份|保留旧版|不要覆盖|不覆盖/i, canonicalPolarity: "pos" },
  { slot: "verify-first", re: /实测|跑测试|先验证/i },
  { slot: "docs", re: /文档|docs/i },
];

export const DEFAULT_STALE_DAYS = 14;

const POLITE_PREFIX_RE =
  /^(?:please|can you|could you|would you|remember to|make sure to|don't forget to|请|帮我|麻烦|记得|务必)\s+/i;

const CHITCHAT_QUERY_RE =
  /^(?:what\s+(?:is|are|was|were)|who\s+(?:is|was|are)|tell\s+me\s+about|explain\s+(?:what|why|how)|give\s+me\s+a\s+(?:history|summary|joke|story)|history\s+of|什么是|谁是|介绍一下|给我讲讲|科普一下|为什么|你确定|你看能不能|这个不行|你的.{0,12}不够|那我想|登[录陆]好了|上一版|v\d+\.\d+\s*在)/i;

const WORKFLOW_ACTION_RE =
  /\b(?:inspect|verify|check|test|run|build|deploy|refactor|lint|audit|fix|debug|analyze|review|generate|export|render|benchmark|migrate|scan|extract|compile|format|validate|compare|profile|trace|reproduce)\b|(?:检查|排查|验证|测试|构建|运行|重构|审计|审查|修复|分析|生成|导出|渲染|对比|核对|提取|编译|部署|扫描|拆解|追问|复现|回测)/i;

const METHOD_OPERATORS = [
  { id: "first-principles", re: /第一性原理|\bfirst[- ]principles?\b/i },
  { id: "socratic", re: /苏格拉底|\bsocratic\b/i },
  { id: "adversarial-review", re: /对抗式审查|红队|\badversarial\b|\bred[- ]team\b/i },
  { id: "jev", re: /\bjev\b/i },
  { id: "root-cause", re: /根因|\broot[- ]cause\b/i },
  { id: "tdd", re: /\btdd\b|测试驱动/i },
  { id: "benchmark", re: /基准测试|\bbenchmark(?:ing)?\b/i },
];

const RULE_STOPWORDS = new Set([
  "from",
  "now",
  "on",
  "always",
  "never",
  "please",
  "remember",
  "my",
  "preference",
  "preferences",
  "habit",
  "rule",
  "by",
  "default",
  "make",
  "it",
  "a",
  "an",
  "the",
  "to",
  "in",
  "on",
  "at",
  "for",
  "of",
  "with",
  "do",
  "not",
  "dont",
  "doesnt",
  "didnt",
  "wont",
  "cant",
  "shouldnt",
  "wouldnt",
  "ever",
  "stop",
  "avoid",
  "use",
  "using",
  "prefer",
  "add",
  "adding",
  "include",
  "including",
  "give",
  "write",
  "writing",
  "response",
  "responses",
  "answer",
  "answers",
  "reply",
  "replies",
  "output",
  "outputs",
  "chat",
  "all",
  "future",
]);

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback spin only if SharedArrayBuffer wait is unavailable
    }
  }
}

export function containsSecretValue(text) {
  const s = String(text || "");
  if (!s) return false;
  return SECRET_VALUE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

export function redactSecrets(text) {
  let out = String(text || "");
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, "<REDACTED_SECRET>");
  }
  return out;
}

/** Resolve plugin runtime, workspace scope, data directory, and rule hydration paths. */
export function getPaths(pluginRootOverride) {
  const pluginRoot = path.resolve(
    pluginRootOverride ||
      process.env.PLUGIN_ROOT ||
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  );
  const normRoot = pluginRoot.replace(/\\/g, "/");
  const isWorkspaceScoped = /\/(?:\.agents?|_agents?)\/plugins\//i.test(normRoot);
  const pluginDirName = path.basename(pluginRoot) || "agy-self-evolve";

  const dataDir = path.resolve(
    process.env.AGY_EVOLVE_DATA_DIR ||
      process.env.PLUGIN_DATA ||
      (isWorkspaceScoped
        ? path.join(pluginRoot, ".evolve-local")
        : path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", pluginDirName))
  );

  const customRulesFile = process.env.AGY_EVOLVE_RULES_FILE
    ? path.resolve(process.env.AGY_EVOLVE_RULES_FILE)
    : "";
  const rulesDir = process.env.AGY_EVOLVE_RULES_DIR
    ? path.resolve(process.env.AGY_EVOLVE_RULES_DIR)
    : customRulesFile
      ? path.dirname(customRulesFile)
      : path.join(pluginRoot, "rules");
  const rulesFile = customRulesFile || path.join(rulesDir, "AGENTS.md");

  return {
    pluginRoot,
    pluginDirName,
    isWorkspaceScoped,
    dataDir,
    rulesDir,
    rulesFile,
    alwaysLocalFile: path.join(rulesDir, "evolved-always.local.md"),
    hooksFile: path.join(pluginRoot, "hooks.json"),
    pluginManifest: path.join(pluginRoot, "plugin.json"),
    skillFile: path.join(pluginRoot, "skills", "evolve", "SKILL.md"),
    presetsDir: path.join(pluginRoot, "presets"),
    corpusPath: path.join(pluginRoot, "scripts", "backtest_corpus.json"),
    profilePath: path.join(dataDir, "profile.json"),
    configPath: path.join(dataDir, "config.json"),
    nodePathFile: path.join(dataDir, "node_path.txt"),
    obsPath: path.join(dataDir, "observations.jsonl"),
    pendingPath: path.join(dataDir, "pending_cmd_failures.json"),
    seenPath: path.join(dataDir, "last_seen_input.json"),
    ignoredPath: path.join(dataDir, "ignored_or_promoted.json"),
    legacyPromotedPath: path.join(dataDir, "promoted_keys.json"),
    notifyStatePath: path.join(dataDir, "session_notify_state.json"),
    backupsDir: path.join(dataDir, "backups"),
    lockPath: path.join(dataDir, ".evolve.lock"),
  };
}

/**
 * Atomic file write via temp-file + rename with Windows transient-lock retry.
 * Prevents half-written 0-byte or truncated files under concurrent readers.
 */
export function writeFileAtomicSync(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = path.join(dir, `.tmp.${path.basename(filePath)}.${process.pid}.${rand}`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === "EPERM" || err.code === "EACCES" || err.code === "EBUSY")) {
          sleepSyncMs(12 * (attempt + 1));
          continue;
        }
        break;
      }
    }
    // Fallback direct write only if rename failed persistently (e.g. restricted FS)
    fs.writeFileSync(filePath, content, "utf8");
    if (lastErr && !fs.existsSync(filePath)) throw lastErr;
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup race
      }
    }
  }
}

/**
 * Cross-process advisory lock using kernel-atomic O_CREAT | O_EXCL (`"wx"`).
 * Auto-evicts stale locks (>10s) and fails open if lock dir is unwritable.
 */
export function withDataLock(dataDir, fn, timeoutMs = 8000) {
  const lockPath = path.join(dataDir, ".evolve.lock");
  const isWin = process.platform === "win32";
  let acquired = false;
  let fd = null;
  let transientErrCount = 0;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      try {
        fd = fs.openSync(lockPath, "wx");
        fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
        fs.closeSync(fd);
        fd = null;
        acquired = true;
        break;
      } catch (err) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore
          }
          fd = null;
        }
        const code = err?.code;
        const isTransient =
          code === "EBUSY" || (isWin && (code === "EPERM" || code === "EACCES"));
        if (isTransient) {
          // Windows NTFS 上并发删除（DELETE_PENDING）或句柄瞬时争用会报 EPERM/EACCES/EBUSY；
          // 仅做有界退避重试，同时拦截非文件占位（如只读目录）或永久只读锁文件导致的 8 秒挂死
          transientErrCount += 1;
          let lockExists = false;
          try {
            const st = fs.lstatSync(lockPath);
            lockExists = true;
            if (!st.isFile()) {
              break;
            }
            if (Date.now() - st.mtimeMs > 10000) {
              try {
                fs.rmSync(lockPath, { force: true });
              } catch {
                // Ignore immutable stale lock removal failure
              }
            }
          } catch {
            lockExists = false;
          }
          if ((!lockExists && transientErrCount > 6) || transientErrCount > 25) {
            break;
          }
          sleepSyncMs(12 + Math.floor(Math.random() * 10));
          continue;
        }
        if (code !== "EEXIST") {
          break;
        }
        transientErrCount = 0;
        try {
          const st = fs.lstatSync(lockPath);
          if (!st.isFile()) {
            break;
          }
          if (Date.now() - st.mtimeMs > 10000) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        sleepSyncMs(12 + Math.floor(Math.random() * 8));
      }
    }
  } catch {
    // Fail-open if dataDir cannot be created yet
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // Ignore
      }
    }
  }
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonSafe(filePath, obj) {
  writeFileAtomicSync(filePath, JSON.stringify(obj, null, 2) + "\n");
}

/**
 * 读取标记台账（兼容旧版纯字符串数组与 v2 结构化 { schema: 2, entries } 对象），
 * 同时合并历史 promoted_keys.json。
 */
export function readMarkedLedger(paths) {
  const rawMain = readJsonSafe(paths.ignoredPath, null);
  const rawLegacy = readJsonSafe(paths.legacyPromotedPath, []);
  const entries = {};

  if (Array.isArray(rawMain)) {
    for (const k of rawMain) {
      if (typeof k === "string" && k.trim()) {
        entries[k] = { mode: "ignored", at: null, ruleId: null };
      }
    }
  } else if (rawMain && typeof rawMain === "object" && rawMain.entries && typeof rawMain.entries === "object") {
    for (const [k, v] of Object.entries(rawMain.entries)) {
      if (!k.trim()) continue;
      if (v && typeof v === "object") {
        entries[k] = {
          mode: v.mode === "promoted" ? "promoted" : "ignored",
          at: v.at || null,
          ruleId: v.ruleId || null,
        };
      } else {
        entries[k] = { mode: "ignored", at: null, ruleId: null };
      }
    }
  }

  if (Array.isArray(rawLegacy)) {
    for (const k of rawLegacy) {
      if (typeof k === "string" && k.trim() && !entries[k]) {
        entries[k] = { mode: "promoted", at: null, ruleId: null };
      }
    }
  }

  return { schema: 2, entries };
}

export function writeMarkedLedger(paths, ledger) {
  const safeEntries = {};
  for (const [k, v] of Object.entries(ledger?.entries || {})) {
    if (!k.trim()) continue;
    safeEntries[k] = {
      mode: v?.mode === "promoted" ? "promoted" : "ignored",
      at: v?.at || new Date().toISOString(),
      ruleId: v?.ruleId || null,
    };
  }
  writeJsonSafe(paths.ignoredPath, { schema: 2, entries: safeEntries });
}

export function readMarkedKeys(paths) {
  const ledger = readMarkedLedger(paths);
  return new Set(Object.keys(ledger.entries));
}

export function createEmptyProfile() {
  return {
    schema: 2,
    updatedAt: null,
    preset: null,
    rawConstitutionMarkdown: "",
    rules: [],
  };
}

/**
 * Distinguishes an absent/blank profile from a corrupted profile.json so hydration
 * never wipes existing rules/*.local.md when profile.json fails JSON parsing.
 */
export function readProfileChecked(paths) {
  if (!fs.existsSync(paths.profilePath)) {
    return { ok: true, exists: false, profile: createEmptyProfile() };
  }
  let rawText = "";
  try {
    rawText = fs.readFileSync(paths.profilePath, "utf8").replace(/^\uFEFF/, "").trim();
  } catch (err) {
    return {
      ok: false,
      exists: true,
      error: err?.code || "PROFILE_READ_ERROR",
      profile: createEmptyProfile(),
    };
  }
  if (!rawText) {
    return { ok: true, exists: false, profile: createEmptyProfile() };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, exists: true, error: "CORRUPT_PROFILE_JSON", profile: createEmptyProfile() };
    }
    return {
      ok: true,
      exists: true,
      profile: {
        schema: 2,
        updatedAt: parsed.updatedAt || null,
        preset: parsed.preset || null,
        rawConstitutionMarkdown: String(parsed.rawConstitutionMarkdown || ""),
        rules: Array.isArray(parsed.rules) ? parsed.rules : [],
      },
    };
  } catch {
    return { ok: false, exists: true, error: "CORRUPT_PROFILE_JSON", profile: createEmptyProfile() };
  }
}

export function readProfile(paths) {
  return readProfileChecked(paths).profile;
}

function escapeYamlDoubleQuoted(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, " ")
    .trim();
}

function splitTopLevelComma(str) {
  const out = [];
  let cur = "";
  let depth = 0;
  for (const ch of String(str || "")) {
    if (ch === "{") depth += 1;
    else if (ch === "}" && depth > 0) depth -= 1;
    if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function expandBracePattern(pattern) {
  const m = pattern.match(/\{([^{}]+)\}/);
  if (!m) return [pattern];
  const prefix = pattern.slice(0, m.index);
  const suffix = pattern.slice(m.index + m[0].length);
  const parts = m[1].split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return [pattern];
  const expanded = [];
  for (const part of parts) {
    expanded.push(...expandBracePattern(`${prefix}${part}${suffix}`));
  }
  return expanded;
}

/**
 * Normalize glob patterns per Antigravity rule contract (migrate-agent-settings/SKILL.md:176-180):
 * flatten lists, expand `{a,b}` braces, and prefix workspace-relative directory paths with `**\/`.
 */
export function normalizeAntigravityGlobs(globsInput) {
  const rawList = Array.isArray(globsInput)
    ? globsInput.flatMap((g) => splitTopLevelComma(g))
    : splitTopLevelComma(globsInput || "**/*");
  const normalized = [];
  for (const item of rawList) {
    const slashNorm = item.replace(/\\/g, "/").trim();
    if (!slashNorm) continue;
    for (const exp of expandBracePattern(slashNorm)) {
      let pat = exp.trim();
      if (!pat) continue;
      if (pat.startsWith("./")) pat = pat.slice(2);
      if (pat.includes("/") && !pat.startsWith("**/") && !pat.startsWith("/")) {
        pat = `**/${pat}`;
      }
      if (!normalized.includes(pat)) normalized.push(pat);
    }
  }
  return normalized.length > 0 ? normalized.join(", ") : "**/*";
}

export function slugifyRuleId(id) {
  const raw = String(id || "").trim();
  const isPureSafeAscii = /^[A-Za-z0-9_-]+$/.test(raw) && raw === raw.toLowerCase();
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) return shortHash(raw || "rule");
  if (!isPureSafeAscii && /[^A-Za-z0-9_-]/.test(raw)) {
    return `${slug}-${shortHash(raw).slice(0, 6)}`;
  }
  return slug;
}

function formatRuleBullet(rule) {
  const suffix = rule.supersedes ? ` (supersedes ${rule.supersedes})` : "";
  const lines = String(rule.text || "")
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trimEnd());
  if (lines.length <= 1) {
    return `- [${rule.id}] ${lines[0] || ""}${suffix}`;
  }
  const rest = lines.slice(1).map((l) => `  ${l}`).join("\n");
  return `- [${rule.id}] ${lines[0]}${suffix}\n${rest}`;
}

function safeFileSize(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile()
      ? fs.statSync(filePath).size
      : 0;
  } catch {
    return 0;
  }
}

export function renderHydrationTargets(paths, profileInput) {
  const profile = profileInput || readProfile(paths);
  const rawConst = String(profile.rawConstitutionMarkdown || "").trim();
  const allRules = Array.isArray(profile.rules)
    ? profile.rules.filter((r) => r && typeof r === "object" && !Array.isArray(r))
    : [];
  const alwaysRules = allRules.filter((r) => !r.trigger || r.trigger === "always_on");
  const scopedRules = allRules.filter((r) => r.trigger && r.trigger !== "always_on");

  let alwaysContent = "";
  if (rawConst || alwaysRules.length > 0) {
    const sections = ["---\ntrigger: always_on\n---"];
    if (rawConst) {
      sections.push(rawConst);
    } else {
      sections.push("# Personal Preferences & Engineering Guidelines");
    }
    if (alwaysRules.length > 0) {
      if (rawConst) sections.push("## Evolved Rules");
      sections.push(alwaysRules.map(formatRuleBullet).join("\n"));
    }
    alwaysContent = sections.join("\n\n") + "\n";
  }

  const baseTrackedBytes = safeFileSize(paths.rulesFile);
  const alwaysLocalBytes = alwaysContent ? Buffer.byteLength(alwaysContent, "utf8") : 0;
  const totalAlwaysBytes = baseTrackedBytes + alwaysLocalBytes;

  const scopedFiles = new Map();
  // 预留 alwaysLocalFile（小写）防止 id="always"/"ALWAYS" 等作用域规则覆写个人常驻宪章，同时规避 Windows NTFS 大小写碰撞
  const usedLowerNames = new Set([path.basename(paths.alwaysLocalFile).toLowerCase()]);
  for (const r of scopedRules) {
    const baseSlug = slugifyRuleId(r.id);
    let slug = baseSlug;
    let fileName = `evolved-${slug}.local.md`;
    if (usedLowerNames.has(fileName.toLowerCase())) {
      const hash = shortHash(r.id).slice(0, 6);
      slug = `${baseSlug}-${hash}`;
      fileName = `evolved-${slug}.local.md`;
      let suffix = 2;
      while (usedLowerNames.has(fileName.toLowerCase())) {
        slug = `${baseSlug}-${hash}-${suffix}`;
        fileName = `evolved-${slug}.local.md`;
        suffix += 1;
      }
    }
    usedLowerNames.add(fileName.toLowerCase());
    const fm = ["---"];
    if (r.trigger === "glob") {
      fm.push("trigger: glob");
      fm.push(`globs: "${escapeYamlDoubleQuoted(normalizeAntigravityGlobs(r.globs))}"`);
    } else if (r.trigger === "model_decision") {
      fm.push(`description: "${escapeYamlDoubleQuoted(r.description || r.id)}"`);
      fm.push("trigger: model_decision");
    } else {
      fm.push("trigger: manual");
    }
    fm.push("---");
    const content = `${fm.join("\n")}\n\n${String(r.text || "").trim()}\n`;
    scopedFiles.set(fileName, {
      id: r.id,
      trigger: r.trigger,
      filePath: path.join(paths.rulesDir, fileName),
      content,
      bytes: Buffer.byteLength(content, "utf8"),
    });
  }

  return {
    alwaysContent,
    baseTrackedBytes,
    alwaysLocalBytes,
    totalAlwaysBytes,
    scopedFiles,
  };
}

/**
 * 统一前置校验常驻规则 4,000B 预算与单条作用域规则 24,000B 上限，
 * 必须在写入 profile.json 之前调用以杜绝脏写失步。
 */
export function validateHydrationLimits(rendered, { enforceBudget = true } = {}) {
  if (enforceBudget && rendered.totalAlwaysBytes > MAX_RULES_BYTES) {
    return {
      ok: false,
      error: "RULES_BUDGET_EXCEEDED",
      bytes: rendered.totalAlwaysBytes,
      totalAlwaysBytes: rendered.totalAlwaysBytes,
      baseTrackedBytes: rendered.baseTrackedBytes,
      alwaysLocalBytes: rendered.alwaysLocalBytes,
      scopedCount: rendered.scopedFiles.size,
      limit: MAX_RULES_BYTES,
    };
  }
  for (const item of rendered.scopedFiles.values()) {
    if (item.bytes > MAX_SINGLE_RULE_FILE_BYTES) {
      return {
        ok: false,
        error: "SCOPED_RULE_FILE_TOO_LARGE",
        id: item.id,
        bytes: item.bytes,
        totalAlwaysBytes: rendered.totalAlwaysBytes,
        baseTrackedBytes: rendered.baseTrackedBytes,
        alwaysLocalBytes: rendered.alwaysLocalBytes,
        scopedCount: rendered.scopedFiles.size,
        limit: MAX_SINGLE_RULE_FILE_BYTES,
      };
    }
  }
  return { ok: true };
}

/**
 * 计算每条规则与个人宪章的独立 UTF-8 字节占用明细，供 CLI 与侧栏预算瘦身使用。
 */
export function computeRuleByteBreakdown(paths, profileInput) {
  const profile = profileInput || readProfile(paths);
  const rendered = renderHydrationTargets(paths, profile);
  const rawConst = String(profile.rawConstitutionMarkdown || "").trim();
  const constitutionBytes = rawConst ? Buffer.byteLength(rawConst, "utf8") : 0;
  const allRules = Array.isArray(profile.rules) ? profile.rules : [];

  const rules = allRules.map((r) => {
    const trig = r.trigger || "always_on";
    let bytes = 0;
    let fileName = path.basename(paths.alwaysLocalFile);
    if (trig === "always_on") {
      bytes = Buffer.byteLength(formatRuleBullet(r) + "\n", "utf8");
    } else {
      for (const [fName, item] of rendered.scopedFiles.entries()) {
        if (item.id === r.id) {
          bytes = item.bytes;
          fileName = fName;
          break;
        }
      }
    }
    return {
      id: r.id,
      trigger: trig,
      globs: r.globs || "",
      description: r.description || "",
      text: r.text || "",
      supersedes: r.supersedes || null,
      updatedAt: r.updatedAt || null,
      bytes,
      fileName,
    };
  });

  return {
    baseTrackedBytes: rendered.baseTrackedBytes,
    constitutionBytes,
    alwaysLocalBytes: rendered.alwaysLocalBytes,
    totalAlwaysBytes: rendered.totalAlwaysBytes,
    maxRulesBytes: MAX_RULES_BYTES,
    remainingBytes: MAX_RULES_BYTES - rendered.totalAlwaysBytes,
    rules,
  };
}

/**
 * 精准识别孤立的 `evolved-*.local.md` 文件，同时兼容 Windows/macOS（大小写不敏感）与 Linux ext4（大小写敏感）：
 * - 磁盘条目与预期名精确匹配 -> 合法保留；
 * - 小写名不在预期集合中 -> 必为孤立文件；
 * - 小写名在预期集合中但大小写不同：若精确预期文件也并存于目录，或按精确预期名探测不存在（大小写敏感 FS），
 *   则判定为多余/孤立文件；仅当目录为大小写不敏感 FS 且指向同一文件时豁免，防止误删唯一有效规则。
 */
export function findOrphanLocalRuleFiles(
  rulesDir,
  expectedExactNames,
  { readdirSync = fs.readdirSync, existsSync = fs.existsSync } = {}
) {
  const expectedExact = new Set(expectedExactNames);
  const expectedLowerToExact = new Map();
  for (const name of expectedExact) {
    expectedLowerToExact.set(name.toLowerCase(), name);
  }
  const diskEntries = readdirSync(rulesDir);
  const diskExactSet = new Set(diskEntries);
  const orphans = [];
  for (const entry of diskEntries) {
    if (!/^evolved-.*\.local\.md$/i.test(entry)) continue;
    if (expectedExact.has(entry)) continue;
    const canonical = expectedLowerToExact.get(entry.toLowerCase());
    if (!canonical) {
      orphans.push(entry);
      continue;
    }
    if (diskExactSet.has(canonical)) {
      orphans.push(entry);
      continue;
    }
    if (!existsSync(path.join(rulesDir, canonical))) {
      orphans.push(entry);
    }
  }
  return orphans;
}

/**
 * Pure read-only inspection of profile health, budget metrics, and .local.md sync status.
 * Never mutates or deletes files on disk (safe for status, dashboard-data, doctor, and read-only FS).
 */
export function inspectHydrationState(paths) {
  const checked = readProfileChecked(paths);
  if (!checked.ok) {
    const baseTrackedBytes = safeFileSize(paths.rulesFile);
    const alwaysLocalBytes = safeFileSize(paths.alwaysLocalFile);
    let existingScopedCount = 0;
    try {
      if (fs.existsSync(paths.rulesDir) && fs.statSync(paths.rulesDir).isDirectory()) {
        existingScopedCount = fs
          .readdirSync(paths.rulesDir)
          .filter(
            (f) =>
              /^evolved-.*\.local\.md$/i.test(f) &&
              f.toLowerCase() !== path.basename(paths.alwaysLocalFile).toLowerCase()
          ).length;
      }
    } catch {
      existingScopedCount = 0;
    }
    return {
      ok: false,
      profileOk: false,
      inSync: false,
      orphanFiles: [],
      error: checked.error,
      totalAlwaysBytes: baseTrackedBytes + alwaysLocalBytes,
      baseTrackedBytes,
      alwaysLocalBytes,
      scopedCount: existingScopedCount,
    };
  }

  const rendered = renderHydrationTargets(paths, checked.profile);
  const expectedExactNames = new Set(rendered.scopedFiles.keys());
  if (rendered.alwaysContent) {
    expectedExactNames.add(path.basename(paths.alwaysLocalFile));
  }
  const orphanFiles = [];
  let inSync = true;
  try {
    if (rendered.alwaysContent) {
      const diskAlways = fs.existsSync(paths.alwaysLocalFile)
        ? fs.readFileSync(paths.alwaysLocalFile, "utf8")
        : null;
      if (diskAlways !== rendered.alwaysContent) inSync = false;
    } else if (fs.existsSync(paths.alwaysLocalFile)) {
      inSync = false;
    }
    for (const [name, item] of rendered.scopedFiles.entries()) {
      const target = path.join(paths.rulesDir, name);
      const diskScoped = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
      if (diskScoped !== item.content) inSync = false;
    }
    if (fs.existsSync(paths.rulesDir) && fs.statSync(paths.rulesDir).isDirectory()) {
      for (const orphan of findOrphanLocalRuleFiles(paths.rulesDir, expectedExactNames)) {
        orphanFiles.push(orphan);
        inSync = false;
      }
    }
  } catch {
    inSync = false;
  }

  return {
    ok: true,
    profileOk: true,
    inSync,
    orphanFiles,
    error: null,
    totalAlwaysBytes: rendered.totalAlwaysBytes,
    baseTrackedBytes: rendered.baseTrackedBytes,
    alwaysLocalBytes: rendered.alwaysLocalBytes,
    scopedCount: rendered.scopedFiles.size,
    profile: checked.profile,
  };
}

/**
 * Hydrate ${PLUGIN_DATA}/profile.json into gitignored rules/*.local.md.
 * Refuses to delete existing .local.md files if profile.json is corrupted.
 */
export function hydrateProfileToLocalRules(paths, profileInput, { enforceBudget = true } = {}) {
  let activeProfile = profileInput;
  if (!activeProfile) {
    const checked = readProfileChecked(paths);
    if (!checked.ok) {
      const snap = inspectHydrationState(paths);
      return {
        ok: false,
        error: checked.error,
        bytes: snap.totalAlwaysBytes,
        totalAlwaysBytes: snap.totalAlwaysBytes,
        baseTrackedBytes: snap.baseTrackedBytes,
        alwaysLocalBytes: snap.alwaysLocalBytes,
        scopedCount: snap.scopedCount,
      };
    }
    activeProfile = checked.profile;
  }

  const rendered = renderHydrationTargets(paths, activeProfile);
  const limitCheck = validateHydrationLimits(rendered, { enforceBudget });
  if (!limitCheck.ok) {
    return limitCheck;
  }

  try {
    fs.mkdirSync(paths.rulesDir, { recursive: true });
    let writes = 0;

    if (rendered.alwaysContent) {
      const existing = fs.existsSync(paths.alwaysLocalFile)
        ? fs.readFileSync(paths.alwaysLocalFile, "utf8")
        : null;
      if (existing !== rendered.alwaysContent) {
        writeFileAtomicSync(paths.alwaysLocalFile, rendered.alwaysContent);
        writes += 1;
      }
    } else if (fs.existsSync(paths.alwaysLocalFile)) {
      fs.rmSync(paths.alwaysLocalFile, { force: true });
      writes += 1;
    }

    const expectedExactNames = new Set(rendered.scopedFiles.keys());
    if (rendered.alwaysContent) {
      expectedExactNames.add(path.basename(paths.alwaysLocalFile));
    }

    for (const [name, item] of rendered.scopedFiles.entries()) {
      const target = path.join(paths.rulesDir, name);
      const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
      if (existing !== item.content) {
        writeFileAtomicSync(target, item.content);
        writes += 1;
      }
    }

    for (const orphan of findOrphanLocalRuleFiles(paths.rulesDir, expectedExactNames)) {
      fs.rmSync(path.join(paths.rulesDir, orphan), { force: true });
      writes += 1;
    }

    return {
      ok: true,
      writes,
      bytes: rendered.totalAlwaysBytes,
      totalAlwaysBytes: rendered.totalAlwaysBytes,
      alwaysLocalBytes: rendered.alwaysLocalBytes,
      baseTrackedBytes: rendered.baseTrackedBytes,
      scopedCount: rendered.scopedFiles.size,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.code || "HYDRATION_WRITE_ERROR",
      message: String(err?.message || err),
      bytes: rendered.totalAlwaysBytes,
      totalAlwaysBytes: rendered.totalAlwaysBytes,
      alwaysLocalBytes: rendered.alwaysLocalBytes,
      baseTrackedBytes: rendered.baseTrackedBytes,
      scopedCount: rendered.scopedFiles.size,
    };
  }
}

const MAX_OBS_FILE_BYTES = 1024 * 1024;

function appendObs(obsPath, record) {
  fs.mkdirSync(path.dirname(obsPath), { recursive: true });
  try {
    if (fs.existsSync(obsPath) && fs.statSync(obsPath).size > MAX_OBS_FILE_BYTES) {
      const lines = fs.readFileSync(obsPath, "utf8").split(/\r?\n/).filter(Boolean);
      const archivePath = path.join(path.dirname(obsPath), "observations.archive.jsonl");
      const oldChunk = lines.slice(0, Math.max(0, lines.length - 1500));
      const keepChunk = lines.slice(-1500);
      if (oldChunk.length > 0) {
        fs.appendFileSync(archivePath, oldChunk.join("\n") + "\n", "utf8");
      }
      writeFileAtomicSync(obsPath, keepChunk.join("\n") + "\n");
    }
  } catch {
    // Non-fatal rotation skip
  }
  fs.appendFileSync(obsPath, JSON.stringify(record) + "\n", "utf8");
}

function unwrapEnvelope(payload) {
  const env = payload?.toolHookArgs || payload?.preToolHookArgs || payload || {};
  const toolCall = env?.toolCall || {};
  const rawArgs =
    toolCall?.args ?? env?.toolArgs ?? env?.toolInput ?? env?.tool_input ?? env?.input ?? {};
  let args = {};
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      args = {};
    }
  } else if (rawArgs && typeof rawArgs === "object") {
    args = rawArgs;
  }
  return {
    toolName: toolCall?.name || env?.toolName || env?.tool_name || "",
    args,
    error: env?.error ?? payload?.error ?? "",
    stepIdx: Number(env?.stepIdx ?? payload?.stepIdx ?? 0),
    convId: String(payload?.conversationId || env?.conversationId || "default"),
  };
}

function splitShellSegments(cmdLine) {
  const s = String(cmdLine || "");
  const segments = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < s.length) {
        cur += ch + s[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && s[i + 1] === "&") || (ch === "|" && s[i + 1] === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = "";
  let quote = "";
  const s = String(segment || "").trim();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < s.length) {
        cur += s[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = "";
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "|" && s[i + 1] !== "|") {
      break;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function normalizePackageSpecifier(spec) {
  const s = String(spec || "").trim();
  if (!s) return "";
  if (s.startsWith("@")) {
    const slashIdx = s.indexOf("/");
    if (slashIdx !== -1) {
      const verIdx = s.indexOf("@", slashIdx + 1);
      return (verIdx !== -1 ? s.slice(0, verIdx) : s).toLowerCase();
    }
    return s.toLowerCase();
  }
  const verIdx = s.indexOf("@");
  return (verIdx !== -1 ? s.slice(0, verIdx) : s).toLowerCase();
}

function extractStemFromTokens(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const cur = tokens[idx];
    if (CALL_PREFIX_TOKENS.has(cur.toLowerCase()) || ENV_ASSIGN_TOKEN_RE.test(cur)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return { isDirOnly: false, stem: "" };

  const headRaw = tokens[idx];
  const headBase = path.win32.basename(headRaw.replace(/\//g, "\\")).toLowerCase();
  const stemBase = headBase.replace(/\.(?:exe|cmd|bat)$/i, "");

  if (DIR_CHANGE_VERBS.has(stemBase)) {
    return { isDirOnly: true, stem: "" };
  }

  if (PACKAGE_RUNNERS.has(stemBase)) {
    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const low = tok.toLowerCase();
      if (low === "-c" || low === "--call") return { isDirOnly: false, stem: "" };
      if (PKG_RUNNER_VALUE_FLAGS.has(low)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;
      const pkg = normalizePackageSpecifier(tok);
      return { isDirOnly: false, stem: pkg ? `${stemBase}:${pkg}` : stemBase };
    }
    return { isDirOnly: false, stem: stemBase };
  }

  if (INTERPRETERS.has(headBase) || INTERPRETERS.has(stemBase)) {
    // Handle `bun run <script>` or `bun x <pkg>`
    if (stemBase === "bun" && idx + 1 < tokens.length) {
      const nextLow = tokens[idx + 1].toLowerCase();
      if (nextLow === "run" && idx + 2 < tokens.length && !tokens[idx + 2].startsWith("-")) {
        return { isDirOnly: false, stem: `bun:run:${tokens[idx + 2].toLowerCase()}` };
      }
      if (nextLow === "test" || nextLow === "install" || nextLow === "build") {
        return { isDirOnly: false, stem: `bun:${nextLow}` };
      }
    }
    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const low = tok.toLowerCase();
      if (INTERP_VALUE_FLAGS.has(low)) {
        return { isDirOnly: false, stem: "" };
      }
      if (low === "-m" && i + 1 < tokens.length) {
        return { isDirOnly: false, stem: `${stemBase}:-m:${tokens[i + 1].toLowerCase()}` };
      }
      if (low === "-file" && i + 1 < tokens.length) {
        const sc = path.win32.basename(tokens[i + 1].replace(/\//g, "\\")).toLowerCase();
        return { isDirOnly: false, stem: `${stemBase}:${sc}` };
      }
      if (tok.startsWith("-")) continue;
      if (SCRIPT_EXT_RE.test(tok)) {
        const sc = path.win32.basename(tok.replace(/\//g, "\\")).toLowerCase();
        return { isDirOnly: false, stem: `${stemBase}:${sc}` };
      }
    }
    return { isDirOnly: false, stem: stemBase };
  }

  if (SUBCOMMAND_TOOLS.has(stemBase)) {
    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (SUBCMD_GLOBAL_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (/^[A-Za-z0-9_:-]+$/.test(tok)) {
        const sub1 = tok.toLowerCase();
        if (
          (SCRIPT_MULTIPLEX_PARENTS.has(stemBase) && (sub1 === "run" || sub1 === "exec")) ||
          NESTED_SUBCMD_PARENTS.get(stemBase)?.has(sub1)
        ) {
          for (let j = i + 1; j < tokens.length; j += 1) {
            const t2 = tokens[j];
            if (SUBCMD_GLOBAL_VALUE_FLAGS.has(t2)) {
              j += 1;
              continue;
            }
            if (t2.startsWith("-")) continue;
            if (/^[A-Za-z0-9_.:@-]+$/.test(t2)) {
              return { isDirOnly: false, stem: `${stemBase}:${sub1}:${t2.toLowerCase()}` };
            }
            break;
          }
        }
        return { isDirOnly: false, stem: `${stemBase}:${sub1}` };
      }
      break;
    }
  }

  return { isDirOnly: false, stem: stemBase };
}

export function extractBinaryStem(cmdLine) {
  const segments = splitShellSegments(cmdLine);
  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg);
    if (tokens.length === 0) continue;
    const { isDirOnly, stem } = extractStemFromTokens(tokens);
    if (isDirOnly) continue;
    return stem;
  }
  return "";
}

export function normalizeAsr(text) {
  return String(text || "")
    .replace(/第一[行型星性弯]原理|从第一弯出|[dD]型原理/g, "第一性原理")
    .replace(/自净化管家/g, "自进化管家")
    .replace(/苏格拉[底地弟]/g, "苏格拉底")
    .replace(/对抗[式是事]审查/g, "对抗式审查")
    .replace(/\bj\s*e\s*v\b/gi, "JEV");
}

/**
 * 剥离代码块、反引号、括号内英文引文与书名号内容，避免粘贴提示词或代码片段中的
 * `never` / `always` 词汇触发 directive_rule 误报。
 */
export function stripQuotedAndCodeSpans(text) {
  let s = String(text || "");
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/`[^`]*`/g, " ");
  s = s.replace(/[（(][^()（）]{0,260}[)）]/g, (m) => (/[A-Za-z]{3,}/.test(m) ? " " : m));
  s = s.replace(/《[^》]*》/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

export function isNoisyPasteOrBanner(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  if (TERMINAL_BANNER_OR_LOG_RE.test(s)) return true;
  if (MARKDOWN_BULLET_PASTE_RE.test(s)) return true;
  if (s.includes("```")) return true;
  return false;
}

export function shortHash(text) {
  return crypto.createHash("sha1").update(String(text || "")).digest("hex").slice(0, 8);
}

function singularizeWord(w) {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("js") && !w.endsWith("ts")) {
    return w.slice(0, -1);
  }
  return w;
}

/**
 * Canonicalize paraphrased preference clauses into slot+polarity keys so
 * synonyms (e.g., 3 variants of "use pnpm instead of npm" or "don't use emojis") merge cleanly.
 */
export function buildRuleSemanticKey(clause) {
  const clean = String(clause || "").trim();
  const enSwap = clean.match(
    /\b(?:use|prefer|choose|adopt|run)\s+([A-Za-z0-9_.+-]+)\s+(?:instead of|over|rather than|not)\s+([A-Za-z0-9_.+-]+)/i
  );
  if (enSwap) {
    return `rule:prefer:${enSwap[1].toLowerCase()}-over-${enSwap[2].toLowerCase()}`;
  }
  const zhSwap = clean.match(
    /(?:用|使用|优先用|改用)\s*([A-Za-z0-9_.+-]+|[\u4e00-\u9fa5]{2,8})\s*(?:代替|替代|而不是|不要用|别用|不用)\s*([A-Za-z0-9_.+-]+|[\u4e00-\u9fa5]{2,8})/i
  );
  if (zhSwap) {
    return `rule:prefer:${zhSwap[1].toLowerCase()}-over-${zhSwap[2].toLowerCase()}`;
  }

  const isNeg =
    /\b(?:never|don't|do not|stop|avoid|no|forbid|prohibit)\b|(?:不要|别|禁止|严禁|禁用)/i.test(clean);
  const polarity = isNeg ? "neg" : "pos";

  const hasCjk = /[\u4e00-\u9fa5]/.test(clean);
  if (!hasCjk) {
    const tokens = (clean.toLowerCase().replace(/['’]/g, "").match(/[a-z0-9_.+-]+/g) || [])
      .map((t) => t.replace(/^[.+-]+|[.+-]+$/g, ""))
      .filter((t) => t.length >= 2 && !RULE_STOPWORDS.has(t))
      .map(singularizeWord);
    const uniq = Array.from(new Set(tokens)).sort();
    if (uniq.length > 0 && uniq.length <= 3) {
      return `rule:${polarity}:${uniq.join("-")}`;
    }
    if (uniq.length > 3) {
      return `rule:${polarity}:${shortHash(uniq.join("|"))}`;
    }
  }

  // 中文及中英混排偏好：优先通过明确规范概念槽位收敛同义表达；
  // 含非概念词表英文词且伴有丰富中文动词/宾语时，必须混入中文实词哈希防止 `.env`/`git` 跨语义误碰撞。
  const matchedZhConceptItems = [];
  for (const item of ZH_CONCEPT_SLOTS) {
    if (item.re.test(clean)) matchedZhConceptItems.push(item);
  }
  const embeddedEn = (clean.toLowerCase().match(/[a-z][a-z0-9_.+-]{1,24}/g) || [])
    .map((t) => t.replace(/^[.+-]+|[.+-]+$/g, ""))
    .filter((t) => t.length >= 2 && !RULE_STOPWORDS.has(t))
    .map(singularizeWord);
  const strippedZh = clean
    .toLowerCase()
    .replace(
      /(?:请|帮我|麻烦|以后|今后|永远|一律|默认|必须|务必|都|每次|回复|回答|里面|里|中|的|把|在|不要|别|禁止|严禁|禁用|使用|用|加|输出|记住(?:我的)?(?:习惯|偏好|规矩|规则)?)/g,
      ""
    )
    .replace(/[\s，,。；;！!？?：:、"'`~·()（）\[\]【】]/g, "");
  const residualCjk = strippedZh.replace(/[a-z0-9_.+-]+/g, "");

  if (matchedZhConceptItems.length > 0) {
    const slotNames = matchedZhConceptItems.map((it) => it.slot);
    // 规范极性槽位（如 backup-first 同时包含“先备份”与“不要覆盖”）在单槽位命中时统一极性，防止正反分裂
    const effectivePolarity =
      matchedZhConceptItems.length === 1 && matchedZhConceptItems[0].canonicalPolarity
        ? matchedZhConceptItems[0].canonicalPolarity
        : polarity;
    for (const t of embeddedEn) {
      if (!slotNames.includes(t)) slotNames.push(t);
    }
    const uniqConceptSlots = Array.from(new Set(slotNames)).sort();
    if (uniqConceptSlots.length <= 3) {
      return `rule:${effectivePolarity}:${uniqConceptSlots.join("-")}`;
    }
  }

  // 未命中概念槽位但包含英文技术词：仅当剥离通用停用词后无剩余中文实词（实质上纯靠英文词表意，
  // 如“以后不要用 markdown”）时直接用英文词聚类；只要存在差异化中文动词/宾语，必须拼接中文实词哈希，
  // 杜绝“严禁修改 .env”与“严禁提交 .env”错误合并。
  const uniqEn = Array.from(new Set(embeddedEn)).sort();
  if (uniqEn.length > 0) {
    if (uniqEn.length <= 3 && residualCjk.length === 0) {
      return `rule:${polarity}:${uniqEn.join("-")}`;
    }
    return `rule:${polarity}:${uniqEn.slice(0, 2).join("-")}:${shortHash((strippedZh || clean).slice(0, 64))}`;
  }

  return `rule:${polarity}:${shortHash((strippedZh || clean).slice(0, 64))}`;
}

/** Build a user-agnostic workflow skeleton normalizing URLs, literals, relative/abs paths, files, and numbers. */
export function buildWorkflowSkeleton(text) {
  let s = String(text || "").trim();
  s = s.replace(POLITE_PREFIX_RE, "");
  s = s.replace(/https?:\/\/\S+/gi, "<url>");
  s = s.replace(/(?:"[^"]*"|'[^']*'|`[^`]*`)/g, "<str>");
  s = s.replace(/[A-Za-z]:[\/\\][\w.\-\/\\\u4e00-\u9fa5]+/g, "<path>");
  s = s.replace(/(?:~|\.{1,2})?(?:[A-Za-z0-9_.\-\u4e00-\u9fa5]+[\/\\])+[A-Za-z0-9_.\-\u4e00-\u9fa5]+/g, "<path>");
  s = s.replace(/(?:^|\s)\/[A-Za-z0-9_.\-\u4e00-\u9fa5]+\/[A-Za-z0-9_.\-\/\u4e00-\u9fa5]*/g, " <path>");
  s = s.replace(
    /\b[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|swift|rb|php|cs|cpp|c|h|vue|svelte|css|scss|html|json|ya?ml|toml|md|sql|sh|ps1|cmd)\b/gi,
    "<file>"
  );
  s = s.replace(/\b\d+\b/g, "<num>");
  s = s.replace(/\s+/g, " ").trim().toLowerCase();
  return s;
}

export function isSubstantialWorkflow(skeleton, rawText = "") {
  if (!skeleton || CHITCHAT_QUERY_RE.test(rawText.trim()) || CHITCHAT_QUERY_RE.test(skeleton)) {
    return false;
  }
  if (!WORKFLOW_ACTION_RE.test(rawText) && !WORKFLOW_ACTION_RE.test(skeleton)) {
    return false;
  }
  const hasStructuredPlaceholder = /<(?:url|path|file)>/.test(skeleton);
  const withoutPlaceholders = skeleton.replace(/<(?:url|str|path|file|num)>/g, " ").trim();
  const hasCjk = /[\u4e00-\u9fa5]/.test(withoutPlaceholders);
  if (hasCjk) {
    const cjkCleanLen = withoutPlaceholders.replace(/\s+/g, "").length;
    if (cjkCleanLen < 8) return false;
    // 长段中文自由口语叙述跨会话字面复现概率趋近于 0，收紧上限防观察池退化为 count=1 聊天日志
    const maxLen = hasStructuredPlaceholder ? 110 : 52;
    if (cjkCleanLen > maxLen) return false;
    const commaCount = (skeleton.match(/[,，]/g) || []).length;
    if (!hasStructuredPlaceholder && commaCount >= 2) return false;
    return true;
  }
  if (skeleton.length > 160) return false;
  const words = withoutPlaceholders.split(/\s+/).filter(Boolean);
  return words.length >= 4;
}

/**
 * Split user utterance into clauses without breaking `{ts,tsx}` brace globs, quoted literals,
 * or English contractions (`don't`, `it's`).
 */
export function splitUtteranceClauses(text) {
  const s = String(text || "");
  const prelim = [];
  let cur = "";
  let braceDepth = 0;
  let quote = "";

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        cur += ch + s[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? s[i - 1] : "";
      const next = i + 1 < s.length ? s[i + 1] : "";
      const isContraction = /[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next);
      if (!isContraction) quote = "'";
      cur += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      cur += ch;
      continue;
    }
    if (braceDepth === 0 && /[，,。；;！!\r\n]/.test(ch)) {
      if (cur.trim()) prelim.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) prelim.push(cur.trim());

  const finalClauses = [];
  for (const part of prelim) {
    const sub = part
      .split(/(?:然后|并且|同时|另外)|\b(?:and then|also)\b/i)
      .map((x) => x.trim())
      .filter(Boolean);
    finalClauses.push(...sub);
  }
  return finalClauses;
}

export function isRuleDirectiveClause(clause) {
  const raw = String(clause || "").trim();
  if (!raw || raw.length > 180) return false;
  if (isNoisyPasteOrBanner(raw)) return false;
  if (META_LEADIN_ONLY_RE.test(raw)) return false;

  const clean = stripQuotedAndCodeSpans(raw);
  if (!clean || clean.length < 4) return false;

  if (DURABLE_RULE_RE.test(clean)) return true;
  if (
    DIRECT_PREF_RE.test(clean) &&
    !SINGLE_FILE_PATH_RE.test(clean) &&
    (!ONE_OFF_TASK_ACTION_RE.test(clean) || EXPLICIT_FUTURE_ANCHOR_RE.test(clean))
  ) {
    return true;
  }
  return false;
}

export function handlePostToolUse(payload, paths) {
  const { toolName, args, error, stepIdx, convId } = unwrapEnvelope(payload);
  if (toolName !== "run_command") return {};
  const cmdLine = String(args.CommandLine || args.command || "").trim();
  if (!cmdLine || DANGEROUS_PIPE_RE.test(cmdLine) || containsSecretValue(cmdLine)) {
    return {};
  }
  const stem = extractBinaryStem(cmdLine);
  if (!stem) return {};

  return withDataLock(paths.dataDir, () => {
    const pendingAll = readJsonSafe(paths.pendingPath, {});
    const convBucket =
      pendingAll[convId] && typeof pendingAll[convId] === "object" && !pendingAll[convId].cmd
        ? pendingAll[convId]
        : {};

    if (error) {
      convBucket[stem] = {
        stem,
        cmd: cmdLine,
        stepIdx,
        error: redactSecrets(String(error)).slice(0, 160),
        ts: Date.now(),
      };
      const stemKeys = Object.keys(convBucket);
      if (stemKeys.length > 8) delete convBucket[stemKeys[0]];
      pendingAll[convId] = convBucket;
      const convKeys = Object.keys(pendingAll);
      if (convKeys.length > 30) delete pendingAll[convKeys[0]];
      writeJsonSafe(paths.pendingPath, pendingAll);
      return {};
    }

    const prev = convBucket[stem];
    if (
      prev &&
      prev.stem === stem &&
      prev.cmd !== cmdLine &&
      stepIdx - prev.stepIdx >= 0 &&
      stepIdx - prev.stepIdx <= 8
    ) {
      appendObs(paths.obsPath, {
        schema: 2,
        ts: new Date().toISOString(),
        convId,
        kind: "cli_repair",
        trust: "untrusted_tool_trace",
        key: `cli:${stem}`,
        stem,
        sample: `${prev.cmd} -> ${cmdLine}`.slice(0, 200),
        failCmd: prev.cmd,
        okCmd: cmdLine,
        error: prev.error,
      });
      delete convBucket[stem];
      pendingAll[convId] = convBucket;
      writeJsonSafe(paths.pendingPath, pendingAll);
    }
    return {};
  });
}

export function handleStop(payload, paths) {
  if (payload?.continuationActive) return { decision: "stop" };
  const rawInput = String(payload?.lastUserInput || "").trim();
  if (!rawInput) return { decision: "stop" };

  if (SELF_SKILL_CMD_RE.test(rawInput)) {
    return { decision: "stop" };
  }

  const sanitizedInput = containsSecretValue(rawInput) ? redactSecrets(rawInput) : rawInput;
  const withoutSlashPrefix = sanitizedInput.replace(LEADING_SLASH_CMDS_RE, "").trim();
  if (!withoutSlashPrefix) return { decision: "stop" };

  return withDataLock(paths.dataDir, () => {
    const convId = String(payload?.conversationId || "default");
    const seenMap = readJsonSafe(paths.seenPath, {});
    const digest = crypto.createHash("sha1").update(withoutSlashPrefix).digest("hex");
    if (seenMap[convId] === digest) return { decision: "stop" };
    seenMap[convId] = digest;
    const seenKeys = Object.keys(seenMap);
    if (seenKeys.length > 50) delete seenMap[seenKeys[0]];
    writeJsonSafe(paths.seenPath, seenMap);

    const normalized = normalizeAsr(withoutSlashPrefix);
    const rawClauses = splitUtteranceClauses(normalized).filter(
      (s) => s && !META_LEADIN_ONLY_RE.test(s)
    );

    const validClauses = [];
    let tempShadowActive = false;
    for (const clause of rawClauses) {
      if (PURE_TEMP_PREFIX_RE.test(clause)) {
        tempShadowActive = true;
        continue;
      }
      if (LOCAL_EXCEPTION_RE.test(clause)) {
        tempShadowActive = false;
        continue;
      }
      if (tempShadowActive) {
        if (EXPLICIT_FUTURE_ANCHOR_RE.test(clause)) {
          tempShadowActive = false;
          validClauses.push(clause);
        }
        continue;
      }
      validClauses.push(clause);
    }

    const workflowClauses = [];
    for (const clause of validClauses) {
      if (isRuleDirectiveClause(clause)) {
        const stripped = clause.replace(POLITE_PREFIX_RE, "").trim();
        if (stripped.length >= 4 && !/<REDACTED_SECRET>/.test(stripped)) {
          appendObs(paths.obsPath, {
            schema: 2,
            ts: new Date().toISOString(),
            convId,
            kind: "directive_rule",
            trust: "user_utterance",
            key: buildRuleSemanticKey(stripped),
            sample: stripped.slice(0, 180),
          });
        }
      } else {
        workflowClauses.push(clause);
      }
    }

    if (workflowClauses.length > 0) {
      const joined = workflowClauses.join(", ");
      const noisyWhole =
        isNoisyPasteOrBanner(withoutSlashPrefix) ||
        isNoisyPasteOrBanner(joined) ||
        joined.length > 480;
      if (!noisyWhole) {
        const matchedOps = METHOD_OPERATORS.filter((op) => op.re.test(joined))
          .map((op) => op.id)
          .sort();
        if (matchedOps.length >= 2) {
          appendObs(paths.obsPath, {
            schema: 2,
            ts: new Date().toISOString(),
            convId,
            kind: "workflow_motif",
            trust: "user_utterance",
            key: `motif:method:${matchedOps.join("+")}`,
            operators: matchedOps,
            sample: joined.slice(0, 180),
          });
        } else if (joined.length <= 260) {
          const skeleton = buildWorkflowSkeleton(joined);
          if (isSubstantialWorkflow(skeleton, joined) && !/<REDACTED_SECRET>/.test(joined)) {
            appendObs(paths.obsPath, {
              schema: 2,
              ts: new Date().toISOString(),
              convId,
              kind: "workflow_motif",
              trust: "user_utterance",
              key: `motif:${shortHash(skeleton)}`,
              skeleton: skeleton.slice(0, 160),
              sample: joined.slice(0, 180),
            });
          }
        }
      }
    }
    return { decision: "stop" };
  });
}

/** 严格归一化观测记录信任标签：仅严格等于 "user_utterance" 视为可信，阻断非字符串与空白伪装。 */
function normalizeObservationTrust(rawTrust, key) {
  if (String(key || "").startsWith("cli:")) {
    return "untrusted_tool_trace";
  }
  if (rawTrust === "user_utterance") {
    return "user_utterance";
  }
  if (typeof rawTrust === "string") {
    const trimmed = rawTrust.trim();
    if (trimmed && trimmed !== "user_utterance") {
      return trimmed;
    }
  }
  return "unknown";
}

/** Aggregate observations into deduplicated candidates excluding ignored/promoted keys. */
export function aggregateCandidates(paths, { staleDays = DEFAULT_STALE_DAYS, nowMs = Date.now() } = {}) {
  if (!fs.existsSync(paths.obsPath)) return [];
  const ignored = readMarkedKeys(paths);
  const lines = fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean);
  const map = new Map();
  const taintedByKey = new Map();
  const staleCutoffMs = nowMs - Math.max(1, Number(staleDays) || DEFAULT_STALE_DAYS) * 24 * 60 * 60 * 1000;

  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (!rec?.key || ignored.has(rec.key)) continue;
      const recTrust = normalizeObservationTrust(rec.trust, rec.key);
      // 无论是否因自命令样本跳过计次，只要同一 key 在账本中出现过非 user_utterance 记录即记录单调污点，
      // 保证 aggregateCandidates、dashboard-data、面板 UI 与 promote-to-rule 全账本检查语义 100% 一致
      if (recTrust !== "user_utterance") {
        const prevTaint = taintedByKey.get(rec.key);
        if (!prevTaint || prevTaint === "unknown") {
          taintedByKey.set(rec.key, recTrust);
        }
      }
      if (rec.kind === "workflow_motif" && SELF_SKILL_CMD_RE.test(String(rec.sample || ""))) {
        continue;
      }
      const tsStr = rec.ts || null;
      const cur = map.get(rec.key) || {
        key: rec.key,
        kind: rec.kind,
        trust: recTrust,
        count: 0,
        convs: new Set(),
        sample: rec.sample || rec.clause || rec.skeleton || "",
        firstSeenAt: tsStr,
        lastSeenAt: tsStr,
      };
      if (recTrust !== "user_utterance") {
        if (cur.trust === "user_utterance" || !cur.trust || cur.trust === "unknown") {
          cur.trust = recTrust;
        }
      }
      cur.count += 1;
      cur.convs.add(rec.convId || "default");
      if (rec.sample || rec.clause) cur.sample = rec.sample || rec.clause;
      if (tsStr) {
        if (!cur.firstSeenAt || tsStr < cur.firstSeenAt) cur.firstSeenAt = tsStr;
        if (!cur.lastSeenAt || tsStr > cur.lastSeenAt) cur.lastSeenAt = tsStr;
      }
      map.set(rec.key, cur);
    } catch {
      // Skip malformed JSONL lines
    }
  }

  return Array.from(map.values())
    .map((item) => {
      const taint = taintedByKey.get(item.key);
      const effectiveTrust = taint || item.trust;
      const mature = item.count >= 3 && item.convs.size >= 2;
      const lastMs = item.lastSeenAt ? Date.parse(item.lastSeenAt) : NaN;
      const stale = !mature && item.count === 1 && Number.isFinite(lastMs) && lastMs < staleCutoffMs;
      return {
        key: item.key,
        kind: item.kind,
        trust: effectiveTrust,
        count: item.count,
        conversations: item.convs.size,
        mature,
        stale,
        firstSeenAt: item.firstSeenAt,
        lastSeenAt: item.lastSeenAt,
        sample: item.sample,
      };
    })
    .sort((a, b) => {
      if (a.mature !== b.mature) return a.mature ? -1 : 1;
      if (a.stale !== b.stale) return a.stale ? 1 : -1;
      if (b.count !== a.count) return b.count - a.count;
      return String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || ""));
    });
}

export function handleSessionStart(paths) {
  return withDataLock(paths.dataDir, () => {
    // 1. Auto-heal missing or drifted rules/*.local.md from persistent profile.json
    const hydration = hydrateProfileToLocalRules(paths, undefined, { enforceBudget: false });

    const notices = [];
    if (!hydration.ok && hydration.error === "CORRUPT_PROFILE_JSON") {
      notices.push(
        "Self-Evolve Warning: `profile.json` could not be parsed; existing `.local.md` rules were preserved untouched. Run `/evolve undo` or `/evolve status` to inspect."
      );
    }

    const totalBytes = hydration.totalAlwaysBytes ?? 0;
    const overBudget = totalBytes > MAX_RULES_BYTES;
    if (overBudget) {
      notices.push(
        `Rules budget warning: always-on rules total ${totalBytes} bytes (limit ${MAX_RULES_BYTES} bytes). Run \`/evolve status\` to consolidate.`
      );
    }

    const mature = aggregateCandidates(paths).filter((c) => c.mature);
    const matureKeysSorted = mature.map((c) => c.key).sort();
    if (mature.length > 0) {
      const preferCjk = mature.some((c) => /[\u4e00-\u9fa5]/.test(c.sample));
      const keysPreview = mature.slice(0, 3).map((c) => c.key).join(", ");
      if (preferCjk) {
        notices.push(
          `自进化提示：检测到 ${mature.length} 项重复习惯或排障模式已成熟（${keysPreview}），需要沉淀为规则、技能或门禁时请输入 \`/evolve\`。`
        );
      } else {
        notices.push(
          `Self-Evolve Notice: ${mature.length} recurring workflow or preference pattern(s) matured (${keysPreview}). Run \`/evolve\` to review and synthesize.`
        );
      }
    }

    if (notices.length === 0) return {};

    // 2. Cooldown lock to prevent nagging on every session open when state has not changed
    const cooldownMs = Number(
      process.env.AGY_EVOLVE_NOTIFY_COOLDOWN_MS ?? DEFAULT_NOTIFY_COOLDOWN_MS
    );
    const errTag = !hydration.ok ? hydration.error : "CLEAN";
    const signature = `${errTag}|${overBudget ? "OVER" : "OK"}|${matureKeysSorted.join(",")}`;
    const now = Date.now();
    const prevNotify = readJsonSafe(paths.notifyStatePath, null);
    if (
      prevNotify &&
      prevNotify.signature === signature &&
      typeof prevNotify.lastNotifiedAt === "number" &&
      now - prevNotify.lastNotifiedAt < cooldownMs
    ) {
      return {};
    }
    writeJsonSafe(paths.notifyStatePath, { signature, lastNotifiedAt: now });

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: { user_markdown: notices.join("\n\n") },
          },
        },
      ],
    };
  });
}

function getEventArg() {
  const idx = process.argv.indexOf("--event");
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}

function main() {
  let eventName = getEventArg();
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
    const payload = raw.trim() ? JSON.parse(raw) : {};
    eventName = eventName || payload?.hookEventName || "";
    const paths = getPaths();

    let out = {};
    if (eventName === "PostToolUse") out = handlePostToolUse(payload, paths);
    else if (eventName === "Stop") out = handleStop(payload, paths);
    else if (eventName === "SessionStart") out = handleSessionStart(paths);

    process.stdout.write(JSON.stringify(out) + "\n");
    process.exit(0);
  } catch {
    const isStop =
      eventName === "Stop" || /"hookEventName"\s*:\s*"Stop"/.test(raw);
    const fallback = isStop ? { decision: "stop" } : {};
    process.stdout.write(JSON.stringify(fallback) + "\n");
    process.exit(0);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  main();
}
