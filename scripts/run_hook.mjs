#!/usr/bin/env node
/**
 * Cross-platform, zero-dependency lifecycle hook engine for agy-self-evolve.
 * Events: SessionStart | PostToolUse (run_command) | Stop
 * Safety: Fail-Open on all unexpected errors; separates user_utterance from untrusted_tool_trace.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const MAX_RULES_BYTES = 4000;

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
]);
const SCRIPT_EXT_RE = /\.(mjs|js|cjs|ts|py|ps1|sh|cmd|bat)$/i;
const DANGEROUS_PIPE_RE =
  /(curl|wget|Invoke-WebRequest|iwr|irm)\b.*(\|\s*(sh|bash|zsh|pwsh|powershell|iex)|Invoke-Expression)/i;
const SECRET_PATTERN_RE =
  /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._\-]{12,}|\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GITHUB_TOKEN|GITHUB_PERSONAL_ACCESS_TOKEN|AWS_SECRET_ACCESS_KEY|TYPESAFE_API_KEY|BRAVE_API_KEY)\b)/i;

const LOCAL_EXCEPTION_RE =
  /(一次性|这次先|这回先|暂时先|临时先|先不要|先别|仅本次|\b(?:just this once|for this test|temporarily|for now|one-off|quick hack)\b|\bskip\b.*\bfor now\b)/i;

const DURABLE_RULE_RE =
  /(以后.*(?:都|一律|默认|生成|放|存|改|写|用|按|别|不要)|记住.*(?:习惯|偏好|规矩|规则|路径|格式)|永远不要|严禁再|默认都(?:用|放|存|按)|\b(?:from now on|always use|always prefer|never use|do not ever|remember my preference|by default always|make it a rule)\b)/i;

const POLITE_PREFIX_RE =
  /^(?:please|can you|could you|would you|remember to|make sure to|don't forget to|请|帮我|麻烦|记得|务必)\s*/i;

/** Resolve plugin runtime data and rule paths (supports env overrides for testing). */
export function getPaths(pluginRootOverride) {
  const pluginRoot =
    pluginRootOverride || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dataDir =
    process.env.AGY_EVOLVE_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-self-evolve");
  const rulesFile =
    process.env.AGY_EVOLVE_RULES_FILE || path.join(pluginRoot, "rules", "AGENTS.md");
  return {
    pluginRoot,
    dataDir,
    rulesFile,
    hooksFile: path.join(pluginRoot, "hooks.json"),
    pluginManifest: path.join(pluginRoot, "plugin.json"),
    skillFile: path.join(pluginRoot, "skills", "evolve", "SKILL.md"),
    obsPath: path.join(dataDir, "observations.jsonl"),
    pendingPath: path.join(dataDir, "pending_cmd_failures.json"),
    seenPath: path.join(dataDir, "last_seen_input.json"),
    ignoredPath: path.join(dataDir, "ignored_or_promoted.json"),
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
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), "utf8");
}

function appendObs(obsPath, record) {
  fs.mkdirSync(path.dirname(obsPath), { recursive: true });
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

function extractBinaryStem(cmdLine) {
  const tokens = String(cmdLine || "").match(/"[^"]+"|'[^']+'|\S+/g) || [];
  if (tokens.length === 0) return "";
  const clean = (t) => t.replace(/^["']|["']$/g, "");
  const headBase = path.basename(clean(tokens[0])).toLowerCase();
  if (INTERPRETERS.has(headBase)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = clean(tokens[i]);
      if (tok.startsWith("-")) continue;
      if (SCRIPT_EXT_RE.test(tok)) {
        return `${headBase.replace(/\.exe$/, "")}:${path.basename(tok).toLowerCase()}`;
      }
    }
  }
  return headBase.replace(/\.exe$/, "");
}

function normalizeAsr(text) {
  return String(text || "")
    .replace(/第一[行型星性]原理|[dD]型原理/g, "第一性原理")
    .replace(/苏格拉[底地弟]/g, "苏格拉底")
    .replace(/对抗[式是事]审查/g, "对抗式审查");
}

/** Build a user-agnostic workflow skeleton by stripping literals, URLs, paths, and numbers. */
function buildWorkflowSkeleton(text) {
  let s = String(text || "").trim();
  s = s.replace(POLITE_PREFIX_RE, "");
  s = s.replace(/https?:\/\/\S+/gi, "<url>");
  s = s.replace(/(?:"[^"]*"|'[^']*'|`[^`]*`)/g, "<str>");
  s = s.replace(/(?:~|\.{1,2})?(?:[\/\\][A-Za-z0-9_.\-\u4e00-\u9fa5]+)+/g, "<path>");
  s = s.replace(/\b\d+\b/g, "<num>");
  s = s.replace(/\s+/g, " ").trim().toLowerCase();
  return s;
}

function isSubstantialWorkflow(skeleton) {
  const hasCjk = /[\u4e00-\u9fa5]/.test(skeleton);
  if (hasCjk) {
    return skeleton.replace(/\s+/g, "").length >= 12;
  }
  const words = skeleton.split(/\s+/).filter(Boolean);
  return words.length >= 4;
}

function shortHash(text) {
  return crypto.createHash("sha1").update(text).digest("hex").slice(0, 8);
}

function handlePostToolUse(payload, paths) {
  const { toolName, args, error, stepIdx, convId } = unwrapEnvelope(payload);
  if (toolName !== "run_command") return {};
  const cmdLine = String(args.CommandLine || args.command || "").trim();
  if (!cmdLine || DANGEROUS_PIPE_RE.test(cmdLine) || SECRET_PATTERN_RE.test(cmdLine)) {
    return {};
  }
  const stem = extractBinaryStem(cmdLine);
  if (!stem) return {};

  const pendingMap = readJsonSafe(paths.pendingPath, {});
  if (error) {
    pendingMap[convId] = {
      stem,
      cmd: cmdLine,
      stepIdx,
      error: String(error).slice(0, 160),
      ts: Date.now(),
    };
    const keys = Object.keys(pendingMap);
    if (keys.length > 30) delete pendingMap[keys[0]];
    writeJsonSafe(paths.pendingPath, pendingMap);
    return {};
  }

  const prev = pendingMap[convId];
  if (
    prev &&
    prev.stem === stem &&
    prev.cmd !== cmdLine &&
    stepIdx - prev.stepIdx >= 0 &&
    stepIdx - prev.stepIdx <= 8
  ) {
    appendObs(paths.obsPath, {
      schema: 1,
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
    delete pendingMap[convId];
    writeJsonSafe(paths.pendingPath, pendingMap);
  }
  return {};
}

function handleStop(payload, paths) {
  if (payload?.continuationActive) return { decision: "stop" };
  const rawInput = String(payload?.lastUserInput || "").trim();
  if (!rawInput || SECRET_PATTERN_RE.test(rawInput)) return { decision: "stop" };

  const convId = String(payload?.conversationId || "default");
  const seenMap = readJsonSafe(paths.seenPath, {});
  const digest = crypto.createHash("sha1").update(rawInput).digest("hex");
  if (seenMap[convId] === digest) return { decision: "stop" };
  seenMap[convId] = digest;
  const seenKeys = Object.keys(seenMap);
  if (seenKeys.length > 50) delete seenMap[seenKeys[0]];
  writeJsonSafe(paths.seenPath, seenMap);

  const normalized = normalizeAsr(rawInput);
  const clauses = normalized
    .split(/[，,。；;！!\r\n]+|(?:然后|并且|同时|另外)|\b(?:and then|also)\b/i)
    .map((s) => s.trim())
    .filter(Boolean);
  const validClauses = clauses.filter((c) => !LOCAL_EXCEPTION_RE.test(c));

  let emittedRule = false;
  for (const clause of validClauses) {
    if (DURABLE_RULE_RE.test(clause)) {
      emittedRule = true;
      const keyNorm = clause.replace(/\s+/g, "").toLowerCase().slice(0, 60);
      appendObs(paths.obsPath, {
        schema: 1,
        ts: new Date().toISOString(),
        convId,
        kind: "directive_rule",
        trust: "user_utterance",
        key: `rule:${shortHash(keyNorm)}`,
        sample: clause.slice(0, 180),
      });
    }
  }

  if (!emittedRule && validClauses.length > 0) {
    const joined = validClauses.join(", ");
    const skeleton = buildWorkflowSkeleton(joined);
    if (isSubstantialWorkflow(skeleton)) {
      appendObs(paths.obsPath, {
        schema: 1,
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
  return { decision: "stop" };
}

/** Aggregate observations into deduplicated candidates. */
export function aggregateCandidates(paths) {
  if (!fs.existsSync(paths.obsPath)) return [];
  const ignored = new Set(readJsonSafe(paths.ignoredPath, []));
  const lines = fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean);
  const map = new Map();

  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (!rec?.key || ignored.has(rec.key)) continue;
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
      if (rec.sample) cur.sample = rec.sample;
      map.set(rec.key, cur);
    } catch {
      // Skip malformed lines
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

function handleSessionStart(paths) {
  const notices = [];
  let preferCjk = false;

  try {
    if (fs.existsSync(paths.rulesFile)) {
      const sizeBytes = fs.statSync(paths.rulesFile).size;
      if (sizeBytes > MAX_RULES_BYTES) {
        notices.push(
          `Rules budget warning: rules/AGENTS.md is ${sizeBytes} bytes (limit ${MAX_RULES_BYTES} bytes). Run /evolve status to trim or consolidate.`
        );
      }
    }
  } catch {
    // Ignore stat errors
  }

  const mature = aggregateCandidates(paths).filter((c) => c.mature);
  if (mature.length > 0) {
    preferCjk = mature.some((c) => /[\u4e00-\u9fa5]/.test(c.sample));
    const keysPreview = mature.slice(0, 3).map((c) => c.key).join(", ");
    if (preferCjk) {
      notices.push(
        `自进化提示：检测到 ${mature.length} 项重复使用习惯或排障模式已成熟（${keysPreview}），需要固化为新规则、技能或门禁时请输入 /evolve。`
      );
    } else {
      notices.push(
        `Self-Evolve Notice: ${mature.length} recurring workflow or preference pattern(s) matured (${keysPreview}). Run /evolve to review and synthesize.`
      );
    }
  }

  if (notices.length === 0) return {};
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
  try {
    const raw = fs.readFileSync(0, "utf8");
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
    const fallback = eventName === "Stop" ? { decision: "stop" } : {};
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
