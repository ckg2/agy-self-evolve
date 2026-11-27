#!/usr/bin/env node
/**
 * Cross-platform, zero-dependency lifecycle hook & hydration engine for agy-self-evolve v2.0.
 * Events: SessionStart | PostToolUse (run_command) | Stop
 * Safety: Fail-Open on all unexpected errors; strict separation of user_utterance vs untrusted_tool_trace;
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
]);

const SCRIPT_EXT_RE = /\.(mjs|js|cjs|ts|tsx|jsx|py|ps1|sh|cmd|bat|rb|pl)$/i;
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const DANGEROUS_PIPE_RE =
  /(curl|wget|Invoke-WebRequest|iwr|irm)\b.*(\|\s*(sh|bash|zsh|pwsh|powershell|iex)|Invoke-Expression)/i;

/**
 * Matches concrete secret values and literal credential assignments without false-firing
 * on bare environment variable names like `GEMINI_API_KEY` in security rules.
 */
const SECRET_VALUE_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\b(?:[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)\s*[:=]\s*["']?(?!\$|\$\{|your[_-]|<|placeholder|example|none\b|null\b|true\b|false\b)[A-Za-z0-9._~+/=-]{8,}["']?/gi,
];

const SELF_SKILL_CMD_RE = /(?:^|\s)\/(?:evolve|evole|plugin)\b/i;
const LEADING_SLASH_CMDS_RE = /^(?:\/[A-Za-z0-9_-]+\s*)+/;

export const LOCAL_EXCEPTION_RE =
  /(一次性|这次先|这回先|暂时先|临时先|先不要|先别|仅本次|\b(?:just this once|for this test|temporarily|for now|one-off|quick hack)\b|\bskip\b.*\bfor now\b)/i;

const META_LEADIN_ONLY_RE =
  /^(?:please\s+)?(?:remember\s+(?:my\s+)?(?:preferences?|habits?|rules?|this)|make\s+it\s+a\s+rule|note\s+this\s+preference|from\s+now\s+on|by\s+default|记住(?:我的)?(?:习惯|偏好|规矩|规则)?|记一下|立个规矩)[.!]?$/i;

const DURABLE_RULE_RE =
  /(以后.*(?:都|一律|默认|生成|放|存|改|写|用|按|别|不要)|记住.*(?:习惯|偏好|规矩|规则|路径|格式)|永远不要|严禁再|默认(?:都)?(?:用|放|存|按|把|写|读)|\b(?:from now on|always\s+\w+|never\s+\w+|do not ever|by default(?:\s+always)?|in all (?:future )?responses|make it a rule)\b)/i;

const DIRECT_PREF_RE =
  /(?:^(?:please\s+)?(?:don't|do not|stop|avoid)\s+(?:use|using|add|adding|include|including|output|outputting)\b|^(?:请)?(?:不要|别|禁止|严禁)(?:再)?(?:使用|用|加|带|输出))/i;

const SINGLE_FILE_PATH_RE =
  /(?:[A-Za-z0-9_.-]+[\/\\][A-Za-z0-9_.-]+|\b[A-Za-z0-9_-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|vue|css|html|json|ya?ml|toml|sql|sh|ps1)\b)/;

const POLITE_PREFIX_RE =
  /^(?:please|can you|could you|would you|remember to|make sure to|don't forget to|请|帮我|麻烦|记得|务必)\s+/i;

const CHITCHAT_QUERY_RE =
  /^(?:what\s+(?:is|are|was|were)|who\s+(?:is|was|are)|tell\s+me\s+about|explain\s+(?:what|why|how)|give\s+me\s+a\s+(?:history|summary|joke|story)|history\s+of|什么是|谁是|介绍一下|给我讲讲|科普一下)\b/i;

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
  };
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonSafe(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

export function readMarkedKeys(paths) {
  const a = readJsonSafe(paths.ignoredPath, []);
  const b = readJsonSafe(paths.legacyPromotedPath, []);
  return new Set([
    ...(Array.isArray(a) ? a : []),
    ...(Array.isArray(b) ? b : []),
  ]);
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

export function readProfile(paths) {
  const raw = readJsonSafe(paths.profilePath, null);
  if (!raw || typeof raw !== "object") return createEmptyProfile();
  return {
    schema: 2,
    updatedAt: raw.updatedAt || null,
    preset: raw.preset || null,
    rawConstitutionMarkdown: String(raw.rawConstitutionMarkdown || ""),
    rules: Array.isArray(raw.rules) ? raw.rules : [],
  };
}

function escapeYamlDoubleQuoted(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, " ")
    .trim();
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

export function renderHydrationTargets(paths, profileInput) {
  const profile = profileInput || readProfile(paths);
  const rawConst = String(profile.rawConstitutionMarkdown || "").trim();
  const allRules = Array.isArray(profile.rules) ? profile.rules : [];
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

  const baseTrackedBytes = fs.existsSync(paths.rulesFile) ? fs.statSync(paths.rulesFile).size : 0;
  const alwaysLocalBytes = alwaysContent ? Buffer.byteLength(alwaysContent, "utf8") : 0;
  const totalAlwaysBytes = baseTrackedBytes + alwaysLocalBytes;

  const scopedFiles = new Map();
  for (const r of scopedRules) {
    let slug = slugifyRuleId(r.id);
    let fileName = `evolved-${slug}.local.md`;
    if (scopedFiles.has(fileName)) {
      slug = `${slug}-${shortHash(r.id).slice(0, 6)}`;
      fileName = `evolved-${slug}.local.md`;
    }
    const fm = ["---"];
    if (r.trigger === "glob") {
      fm.push("trigger: glob");
      fm.push(`globs: "${escapeYamlDoubleQuoted(r.globs || "**/*")}"`);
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
 * Hydrate ${PLUGIN_DATA}/profile.json into gitignored rules/*.local.md.
 * Idempotent: writes only when missing or drifted, and prunes stale evolved-*.local.md files.
 */
export function hydrateProfileToLocalRules(paths, profileInput, { enforceBudget = true } = {}) {
  const rendered = renderHydrationTargets(paths, profileInput);
  if (enforceBudget && rendered.totalAlwaysBytes > MAX_RULES_BYTES) {
    return {
      ok: false,
      error: "RULES_BUDGET_EXCEEDED",
      bytes: rendered.totalAlwaysBytes,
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
        limit: MAX_SINGLE_RULE_FILE_BYTES,
      };
    }
  }

  try {
    fs.mkdirSync(paths.rulesDir, { recursive: true });
    let writes = 0;

    if (rendered.alwaysContent) {
      const existing = fs.existsSync(paths.alwaysLocalFile)
        ? fs.readFileSync(paths.alwaysLocalFile, "utf8")
        : null;
      if (existing !== rendered.alwaysContent) {
        fs.writeFileSync(paths.alwaysLocalFile, rendered.alwaysContent, "utf8");
        writes += 1;
      }
    } else if (fs.existsSync(paths.alwaysLocalFile)) {
      fs.rmSync(paths.alwaysLocalFile, { force: true });
      writes += 1;
    }

    const expectedNames = new Set(rendered.scopedFiles.keys());
    if (rendered.alwaysContent) expectedNames.add(path.basename(paths.alwaysLocalFile));

    for (const [name, item] of rendered.scopedFiles.entries()) {
      const target = path.join(paths.rulesDir, name);
      const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
      if (existing !== item.content) {
        fs.writeFileSync(target, item.content, "utf8");
        writes += 1;
      }
    }

    for (const entry of fs.readdirSync(paths.rulesDir)) {
      if (/^evolved-.*\.local\.md$/i.test(entry) && !expectedNames.has(entry)) {
        fs.rmSync(path.join(paths.rulesDir, entry), { force: true });
        writes += 1;
      }
    }

    return {
      ok: true,
      writes,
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
      fs.writeFileSync(obsPath, keepChunk.join("\n") + "\n", "utf8");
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

export function extractBinaryStem(cmdLine) {
  const rawTokens = String(cmdLine || "").match(/"[^"]*"|'[^']*'|\S+/g) || [];
  if (rawTokens.length === 0) return "";
  const tokens = rawTokens.map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);

  let idx = 0;
  while (idx < tokens.length) {
    const cur = tokens[idx];
    if (CALL_PREFIX_TOKENS.has(cur.toLowerCase()) || ENV_ASSIGN_TOKEN_RE.test(cur)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return "";

  const headRaw = tokens[idx];
  const headBase = path.win32.basename(headRaw.replace(/\//g, "\\")).toLowerCase();
  const stemBase = headBase.replace(/\.(?:exe|cmd|bat)$/i, "");

  if (INTERPRETERS.has(headBase) || INTERPRETERS.has(stemBase)) {
    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const low = tok.toLowerCase();
      if (INTERP_VALUE_FLAGS.has(low)) {
        return "";
      }
      if (low === "-m" && i + 1 < tokens.length) {
        return `${stemBase}:-m:${tokens[i + 1].toLowerCase()}`;
      }
      if (low === "-file" && i + 1 < tokens.length) {
        const sc = path.win32.basename(tokens[i + 1].replace(/\//g, "\\")).toLowerCase();
        return `${stemBase}:${sc}`;
      }
      if (tok.startsWith("-")) continue;
      if (SCRIPT_EXT_RE.test(tok)) {
        const sc = path.win32.basename(tok.replace(/\//g, "\\")).toLowerCase();
        return `${stemBase}:${sc}`;
      }
    }
    return stemBase;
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
        return `${stemBase}:${tok.toLowerCase()}`;
      }
      break;
    }
  }

  return stemBase;
}

export function normalizeAsr(text) {
  return String(text || "")
    .replace(/第一[行型星性]原理|[dD]型原理/g, "第一性原理")
    .replace(/苏格拉[底地弟]/g, "苏格拉底")
    .replace(/对抗[式是事]审查/g, "对抗式审查")
    .replace(/\bj\s*e\s*v\b/gi, "JEV");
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

  const strippedZh = clean
    .toLowerCase()
    .replace(/(?:请|帮我|麻烦|以后|永远|一律|默认|都|每次|记住(?:我的)?(?:习惯|偏好|规矩|规则)?)/g, "")
    .replace(/\s+/g, "");
  return `rule:${polarity}:${shortHash(strippedZh.slice(0, 64))}`;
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
  const withoutPlaceholders = skeleton.replace(/<(?:url|str|path|file|num)>/g, " ").trim();
  const hasCjk = /[\u4e00-\u9fa5]/.test(withoutPlaceholders);
  if (hasCjk) {
    return withoutPlaceholders.replace(/\s+/g, "").length >= 8;
  }
  const words = withoutPlaceholders.split(/\s+/).filter(Boolean);
  return words.length >= 4;
}

function isRuleDirectiveClause(clause) {
  if (META_LEADIN_ONLY_RE.test(clause)) return false;
  if (DURABLE_RULE_RE.test(clause)) return true;
  if (DIRECT_PREF_RE.test(clause) && !SINGLE_FILE_PATH_RE.test(clause)) return true;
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

  const convId = String(payload?.conversationId || "default");
  const seenMap = readJsonSafe(paths.seenPath, {});
  const digest = crypto.createHash("sha1").update(withoutSlashPrefix).digest("hex");
  if (seenMap[convId] === digest) return { decision: "stop" };
  seenMap[convId] = digest;
  const seenKeys = Object.keys(seenMap);
  if (seenKeys.length > 50) delete seenMap[seenKeys[0]];
  writeJsonSafe(paths.seenPath, seenMap);

  const normalized = normalizeAsr(withoutSlashPrefix);
  const clauses = normalized
    .split(/[，,。；;！!\r\n]+|(?:然后|并且|同时|另外)|\b(?:and then|also)\b/i)
    .map((s) => s.trim())
    .filter((s) => s && !META_LEADIN_ONLY_RE.test(s));

  const validClauses = clauses.filter((c) => !LOCAL_EXCEPTION_RE.test(c));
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
    const matchedOps = METHOD_OPERATORS.filter((op) => op.re.test(joined)).map((op) => op.id).sort();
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
    } else {
      const skeleton = buildWorkflowSkeleton(joined);
      if (isSubstantialWorkflow(skeleton, joined)) {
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
  return { decision: "stop" };
}

/** Aggregate observations into deduplicated candidates excluding ignored/promoted keys. */
export function aggregateCandidates(paths) {
  if (!fs.existsSync(paths.obsPath)) return [];
  const ignored = readMarkedKeys(paths);
  const lines = fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean);
  const map = new Map();

  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (!rec?.key || ignored.has(rec.key)) continue;
      if (rec.kind === "workflow_motif" && SELF_SKILL_CMD_RE.test(String(rec.sample || ""))) {
        continue;
      }
      const cur = map.get(rec.key) || {
        key: rec.key,
        kind: rec.kind,
        trust: rec.trust,
        count: 0,
        convs: new Set(),
        sample: rec.sample || rec.clause || rec.skeleton || "",
      };
      cur.count += 1;
      cur.convs.add(rec.convId || "default");
      if (rec.sample || rec.clause) cur.sample = rec.sample || rec.clause;
      map.set(rec.key, cur);
    } catch {
      // Skip malformed JSONL lines
    }
  }

  return Array.from(map.values()).map((item) => ({
    key: item.key,
    kind: item.kind,
    trust: item.trust,
    count: item.count,
    conversations: item.convs.size,
    mature: item.count >= 3 && item.convs.size >= 2,
    sample: item.sample,
  }));
}

export function handleSessionStart(paths) {
  // 1. Auto-heal missing or drifted rules/*.local.md from persistent profile.json
  const hydration = hydrateProfileToLocalRules(paths, undefined, { enforceBudget: false });

  const notices = [];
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
  const signature = `${overBudget ? "OVER" : "OK"}|${matureKeysSorted.join(",")}`;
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
