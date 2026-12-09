/**
 * agy-self-evolve 右侧「自进化管家」面板核心业务逻辑与视图渲染（零外部依赖，可独立单测）。
 * 安全保障：
 * 1. 动态复用 run_hook.mjs 的 getPaths(pluginRoot)，彻底杜绝硬编码 DATA_DIR；
 * 2. 所有前端交互严格使用 data-* + 单一事件委托，零内联 onclick，物理根除 HTML 实体解码 XSS；
 * 3. 晋升按钮真实铸造规则并水合，且在后端与 CLI 双层拦截 untrusted_tool_trace 与真实密钥；
 * 4. 完整透传 CLI 结构化错误码并转译为可读中文提示。
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  MAX_RULES_BYTES,
  MAX_SINGLE_RULE_FILE_BYTES,
  getPaths,
  readJsonSafe,
  inspectHydrationState,
  createEmptyProfile,
  computeRuleByteBreakdown,
  aggregateCandidates,
  readMarkedLedger,
  renderHydrationTargets,
} from "../../scripts/run_hook.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const VALID_TRIGGERS = new Set(["always_on", "glob", "model_decision", "manual"]);
const SAFE_BACKUP_RE = /^profile\.[A-Za-z0-9._-]+\.json$/;

const ERROR_MESSAGES_ZH = {
  RULES_BUDGET_EXCEEDED: "超出 4,000 B 常驻预算上限，请先将部分规则转为按需触发或精简内容。",
  SCOPED_RULE_FILE_TOO_LARGE: "单条按需规则超过 24,000 B 上限，未写入磁盘。",
  UNTRUSTED_TRACE_REQUIRES_REVIEW: "安全门禁拦截：仅纯用户表达（user_utterance）可直接晋升，不可信日志或混合来源请点击“交由 AI 审查”。",
  CANDIDATE_NOT_FOUND: "目标候选项不在观测账本中，禁止凭空晋升；如需手建请前往“生效规则”页新增。",
  RULE_ID_ALREADY_EXISTS: "已存在同名规则 ID，为防静默覆盖旧规则已拦截；请修改规则 ID 后再晋升。",
  SECRET_DETECTED_IN_RULE: "安全门禁拦截：检测到规则正文或描述包含真实密钥或令牌，禁止写入；请改为引用环境变量名。",
  NO_BACKUPS_FOUND: "当前没有可回滚的历史快照。",
  NO_REDO_SNAPSHOT: "当前没有可撤销回滚（Redo）的快照。",
  INVALID_BACKUP_FILENAME: "非法的快照文件名，已拒绝访问。",
  BACKUP_NOT_FOUND: "目标快照文件不存在。",
  CORRUPT_BACKUP_FILE: "目标快照文件已损坏或结构非法，已拒绝恢复以保护当前配置。",
  CORRUPT_REDO_SNAPSHOT: "Redo 快照已损坏，已拒绝恢复。",
  INVALID_PRESET_NAME: "预设名称格式非法，已拒绝访问。",
  INVALID_IMPORT_RULE_SCHEMA: "导入包内存在格式非法的规则条目，已拒绝写入。",
  KEY_NOT_MARKED: "该条目当前不在已屏蔽或已晋升清单中。",
  RULE_NOT_FOUND: "未找到对应 ID 的规则。",
  CORRUPT_PROFILE_JSON: "profile.json 解析异常，已保护现有本地规则不被清空，请先回滚快照。",
  MISSING_ID_OR_TEXT: "规则 ID 与内容均不能为空。",
  MISSING_OR_INVALID_KEY: "候选标识为空或格式非法。",
};

export function translateCliError(code, fallbackMsg = "") {
  if (code && ERROR_MESSAGES_ZH[code]) return ERROR_MESSAGES_ZH[code];
  return fallbackMsg || code || "操作执行失败";
}

function tryParseJson(raw) {
  const txt = String(raw || "").trim();
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

export function createPanelHandlers(pluginRootOverride = DEFAULT_PLUGIN_ROOT, envOverride = null) {
  const pluginRoot = path.resolve(pluginRootOverride || DEFAULT_PLUGIN_ROOT);
  const cliPath = path.join(pluginRoot, "scripts", "evolve_cli.mjs");

  function resolveRuntimePaths() {
    if (!envOverride) return getPaths(pluginRoot);
    const prev = {
      PLUGIN_ROOT: process.env.PLUGIN_ROOT,
      PLUGIN_DATA: process.env.PLUGIN_DATA,
      AGY_EVOLVE_DATA_DIR: process.env.AGY_EVOLVE_DATA_DIR,
      AGY_EVOLVE_RULES_DIR: process.env.AGY_EVOLVE_RULES_DIR,
      AGY_EVOLVE_RULES_FILE: process.env.AGY_EVOLVE_RULES_FILE,
    };
    try {
      for (const k of Object.keys(prev)) {
        if (Object.prototype.hasOwnProperty.call(envOverride, k)) {
          if (envOverride[k] == null) delete process.env[k];
          else process.env[k] = String(envOverride[k]);
        }
      }
      return getPaths(pluginRoot);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  async function runCliJson(args) {
    const childEnv = envOverride ? { ...process.env, ...envOverride } : process.env;
    try {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
        env: childEnv,
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = tryParseJson(stdout);
      if (parsed) return parsed;
      return { ok: false, error: "INVALID_CLI_JSON", raw: stdout };
    } catch (err) {
      const parsedOut = tryParseJson(err?.stdout);
      if (parsedOut) return parsedOut;
      const parsedErr = tryParseJson(err?.stderr);
      if (parsedErr) return parsedErr;
      return {
        ok: false,
        error: "CLI_EXEC_ERROR",
        message: String(err?.message || err),
      };
    }
  }

  function listSnapshotsMeta(paths) {
    if (!fs.existsSync(paths.backupsDir)) return [];
    try {
      return fs
        .readdirSync(paths.backupsDir)
        .filter((f) => SAFE_BACKUP_RE.test(f))
        .sort()
        .reverse()
        .slice(0, 15)
        .map((file) => {
          const prof = readJsonSafe(path.join(paths.backupsDir, file), null);
          const validObj =
            prof &&
            typeof prof === "object" &&
            !Array.isArray(prof) &&
            (prof.rules === undefined ||
              (Array.isArray(prof.rules) &&
                prof.rules.every((r) => r && typeof r === "object" && !Array.isArray(r) && typeof r.id === "string")));
          let bytes = null;
          let ruleCount = 0;
          let updatedAt = null;
          let corrupt = !validObj;
          if (validObj) {
            try {
              ruleCount = Array.isArray(prof.rules) ? prof.rules.length : 0;
              updatedAt = prof.updatedAt || null;
              bytes = renderHydrationTargets(paths, prof).totalAlwaysBytes;
            } catch {
              corrupt = true;
            }
          }
          return { file, ruleCount, bytes, updatedAt, corrupt };
        });
    } catch {
      return [];
    }
  }

  function getHydratedLocalRules(paths) {
    if (!fs.existsSync(paths.rulesDir)) return [];
    try {
      const out = [];
      for (const name of fs.readdirSync(paths.rulesDir).filter((f) => /\.local\.md$/i.test(f)).sort()) {
        try {
          const full = path.join(paths.rulesDir, name);
          if (!fs.statSync(full).isFile()) continue;
          const content = fs.readFileSync(full, "utf8");
          out.push({
            name,
            bytes: Buffer.byteLength(content, "utf8"),
            preview: content.slice(0, 800),
          });
        } catch {
          // Single-file fault tolerance
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async function getState() {
    const paths = resolveRuntimePaths();
    const snap = inspectHydrationState(paths);
    const profile = snap.profile || createEmptyProfile();
    const breakdown = computeRuleByteBreakdown(paths, profile);
    const candidates = aggregateCandidates(paths);
    const ledger = readMarkedLedger(paths);
    const markedEntries = Object.entries(ledger.entries)
      .map(([key, info]) => ({ key, ...info }))
      .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    const snapshots = listSnapshotsMeta(paths);
    const obsLines = fs.existsSync(paths.obsPath)
      ? fs.readFileSync(paths.obsPath, "utf8").split(/\r?\n/).filter(Boolean).length
      : 0;
    const hasRedoSnapshot = fs.existsSync(path.join(paths.backupsDir, "redo.latest.json"));
    const pluginManifest = readJsonSafe(paths.pluginManifest, {});

    return {
      ok: true,
      status: {
        ok: snap.profileOk,
        profileOk: snap.profileOk,
        inSync: snap.inSync,
        orphanFiles: snap.orphanFiles || [],
        hydrationError: snap.error,
        version: pluginManifest?.version || "2.1.0",
        dataDir: paths.dataDir,
        isWorkspaceScoped: paths.isWorkspaceScoped,
        rulesBytes: snap.totalAlwaysBytes,
        baseTrackedBytes: snap.baseTrackedBytes,
        alwaysLocalBytes: snap.alwaysLocalBytes,
        constitutionBytes: breakdown.constitutionBytes,
        maxRulesBytes: MAX_RULES_BYTES,
        remainingBytes: MAX_RULES_BYTES - snap.totalAlwaysBytes,
        withinBudget: snap.totalAlwaysBytes <= MAX_RULES_BYTES,
        alwaysRuleCount: breakdown.rules.filter((r) => r.trigger === "always_on").length,
        scopedRuleCount: snap.profileOk
          ? breakdown.rules.filter((r) => r.trigger !== "always_on").length
          : snap.scopedCount,
        totalObservations: obsLines,
        activeCandidates: candidates.length,
        matureCandidatesCount: candidates.filter((c) => c.mature).length,
        staleCandidatesCount: candidates.filter((c) => c.stale).length,
        backupsCount: snapshots.length,
        hasRedoSnapshot,
      },
      candidates,
      rules: breakdown.rules,
      markedEntries,
      constitutionPreview: String(profile.rawConstitutionMarkdown || ""),
      localRules: getHydratedLocalRules(paths),
      snapshots,
      updatedAt: new Date().toISOString(),
    };
  }

  function validateCleanToken(val, maxLen = 200) {
    const s = String(val || "").trim();
    if (!s || s.length > maxLen || s.startsWith("--")) return "";
    return s;
  }

  async function handleAction(body) {
    try {
      const action = String(body?.action || "").trim();

      if (action === "hydrate") {
        const res = await runCliJson(["hydrate"]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok ? "已重新水合本地规则文件" : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "undo") {
        const res = await runCliJson(["undo"]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok
            ? `已回滚至快照 ${res.restoredFrom}（随时可点击“撤销回滚”反悔）`
            : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "redo") {
        const res = await runCliJson(["redo"]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok ? "已撤销刚才的回滚，恢复至之前状态" : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "restore_backup") {
        const file = String(body?.file || "").trim();
        if (
          !file ||
          file.includes("/") ||
          file.includes("\\") ||
          file.includes("..") ||
          path.basename(file) !== file ||
          !SAFE_BACKUP_RE.test(file)
        ) {
          return { ok: false, error: "INVALID_BACKUP_FILENAME", message: translateCliError("INVALID_BACKUP_FILENAME") };
        }
        const res = await runCliJson(["restore-backup", "--file", file]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok ? `已恢复快照 ${file}（恢复前状态已自动备份）` : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "ignore") {
        const key = validateCleanToken(body?.key, 200);
        if (!key) return { ok: false, error: "MISSING_OR_INVALID_KEY", message: translateCliError("MISSING_OR_INVALID_KEY") };
        const res = await runCliJson(["ignore", key]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok ? "已加入屏蔽清单（可在“已屏蔽与维护”随时恢复）" : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "unignore") {
        const key = validateCleanToken(body?.key, 200);
        if (!key) return { ok: false, error: "MISSING_OR_INVALID_KEY", message: translateCliError("MISSING_OR_INVALID_KEY") };
        const res = await runCliJson(["unignore", key]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok ? "已从清单移除，该候选项已恢复至观察池" : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "promote_to_rule") {
        const key = validateCleanToken(body?.key, 200);
        if (!key) return { ok: false, error: "MISSING_OR_INVALID_KEY", message: translateCliError("MISSING_OR_INVALID_KEY") };
        const trigger = String(body?.trigger || "always_on").trim().toLowerCase();
        if (!VALID_TRIGGERS.has(trigger)) {
          return { ok: false, error: "INVALID_TRIGGER", message: "不支持的规则触发类型" };
        }
        const cliArgs = ["promote-to-rule", "--key", key, "--trigger", trigger];
        const id = validateCleanToken(body?.id, 80);
        if (id) cliArgs.push("--id", id);
        const text = String(body?.text || "").trim();
        if (text) cliArgs.push("--text", text);
        const globs = String(body?.globs || "").trim();
        if (trigger === "glob" && globs) cliArgs.push("--globs", globs);
        const description = String(body?.description || "").trim();
        if (trigger === "model_decision" && description) cliArgs.push("--description", description);
        if (body?.overwrite === true) cliArgs.push("--overwrite");

        const res = await runCliJson(cliArgs);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok
            ? `已正式晋升为规则 [${res.id}] 并完成本地水合（当前常驻 ${res.bytes} / ${MAX_RULES_BYTES} B）`
            : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "apply_rule") {
        const id = validateCleanToken(body?.id, 80);
        const text = String(body?.text || "").trim();
        const trigger = String(body?.trigger || "always_on").trim().toLowerCase();
        if (!id || !text) {
          return { ok: false, error: "MISSING_ID_OR_TEXT", message: translateCliError("MISSING_ID_OR_TEXT") };
        }
        if (!VALID_TRIGGERS.has(trigger)) {
          return { ok: false, error: "INVALID_TRIGGER", message: "不支持的规则触发类型" };
        }
        const cliArgs = ["apply-rule", "--id", id, "--text", text, "--trigger", trigger];
        const globs = String(body?.globs || "").trim();
        if (trigger === "glob" && globs) cliArgs.push("--globs", globs);
        const description = String(body?.description || "").trim();
        if (trigger === "model_decision" && description) cliArgs.push("--description", description);
        const supersedes = validateCleanToken(body?.supersedes, 80);
        if (supersedes) cliArgs.push("--supersedes", supersedes);

        const res = await runCliJson(cliArgs);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok
            ? `规则 [${id}] 已保存并水合（当前常驻 ${res.bytes} / ${MAX_RULES_BYTES} B）`
            : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "set_trigger") {
        const id = validateCleanToken(body?.id, 80);
        const trigger = String(body?.trigger || "").trim().toLowerCase();
        if (!id || !VALID_TRIGGERS.has(trigger)) {
          return { ok: false, error: "MISSING_OR_INVALID_TRIGGER", message: "规则 ID 或触发类型无效" };
        }
        const cliArgs = ["set-trigger", "--id", id, "--trigger", trigger];
        const globs = String(body?.globs || "").trim();
        if (trigger === "glob" && globs) cliArgs.push("--globs", globs);
        const description = String(body?.description || "").trim();
        if (trigger === "model_decision" && description) cliArgs.push("--description", description);

        const res = await runCliJson(cliArgs);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok
            ? `规则 [${id}] 已切换为 ${trigger}（当前常驻 ${res.bytes} / ${MAX_RULES_BYTES} B）`
            : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "remove_rule") {
        const id = validateCleanToken(body?.id, 80);
        if (!id) return { ok: false, error: "MISSING_ID", message: "缺少规则 ID" };
        const res = await runCliJson(["remove-rule", "--id", id]);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok
            ? `已移除规则 [${id}] 并自动备份快照（当前常驻 ${res.bytes} B）`
            : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      if (action === "prune_preview" || action === "prune_apply") {
        const days = Math.max(1, Math.min(365, Number(body?.staleDays || 14) || 14));
        const cliArgs = ["prune", "--stale-days", String(days)];
        if (action === "prune_apply") cliArgs.push("--apply");
        const res = await runCliJson(cliArgs);
        return {
          ok: Boolean(res?.ok),
          error: res?.ok ? undefined : res?.error,
          message: res?.ok
            ? action === "prune_apply"
              ? `已清理 ${res.prunableCount} 条老化/噪声单次观测，原账本已自动备份`
              : `扫描完成：共 ${res.total} 条记录，其中 ${res.prunableCount} 条为可清理老化或噪声记录`
            : translateCliError(res?.error, res?.message),
          data: res,
        };
      }

      // 兼容旧版 mark-only promote 调用：显式提示已升级
      if (action === "promote") {
        return {
          ok: false,
          error: "DEPRECATED_MARK_ONLY_PROMOTE",
          message: "为防止假晋升丢习惯，请使用“晋升为规则”确认写入 profile.json。",
        };
      }

      return { ok: false, error: "UNSUPPORTED_ACTION", message: "不支持的操作参数" };
    } catch (err) {
      return { ok: false, error: "INTERNAL_PANEL_ERROR", message: String(err?.message || err) };
    }
  }

  return {
    getState,
    handleAction,
    renderHtml,
  };
}

export function renderHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>自进化管家</title>
<script src="/preload.js"></script>
<style>
  :root {
    --bg: var(--background, #18181b);
    --fg: var(--foreground, #f4f4f5);
    --card-bg: var(--card, #222226);
    --bd: var(--border, #34343b);
    --pri: var(--primary, #3b82f6);
    --pri-fg: var(--primary-foreground, #ffffff);
    --mut: var(--muted, #2c2c32);
    --mut-fg: var(--muted-foreground, #a1a1aa);
    --ok: #22c55e;
    --warn: #eab308;
    --err: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 12px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    font-size: 13px; line-height: 1.5;
    background: var(--bg); color: var(--fg);
  }
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 10px; gap: 8px; flex-wrap: wrap; }
  .title { font-size: 15px; font-weight: 600; }
  .sub { font-size: 11px; color: var(--mut-fg); }
  .btn-row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  button {
    border: 1px solid var(--bd); background: var(--mut); color: var(--fg);
    border-radius: 6px; padding: 4px 9px; font-size: 12px; cursor: pointer;
  }
  button:hover { opacity: 0.92; }
  button.primary { background: var(--pri); color: var(--pri-fg); border-color: var(--pri); }
  button.warn { border-color: var(--warn); color: var(--warn); background: transparent; }
  button.danger { border-color: var(--err); color: var(--err); background: transparent; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .tabs { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
  .tab { padding: 5px 10px; border-radius: 6px; border: 1px solid var(--bd); background: var(--card-bg); color: var(--mut-fg); font-size: 12px; }
  .tab.active { background: var(--pri); color: var(--pri-fg); border-color: var(--pri); font-weight: 600; }
  .card {
    background: var(--card-bg); border: 1px solid var(--bd);
    border-radius: 8px; padding: 10px; margin-bottom: 10px;
  }
  .card-title { font-size: 12px; font-weight: 600; color: var(--mut-fg); margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .bar-wrap { height: 8px; background: var(--mut); border-radius: 99px; overflow: hidden; margin: 6px 0; }
  .bar-fill { height: 100%; background: var(--ok); transition: width 0.2s; }
  .bar-fill.warn { background: var(--warn); }
  .bar-fill.err { background: var(--err); }
  .kv { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; font-size: 12px; }
  .stat { background: var(--mut); border-radius: 6px; padding: 6px 8px; }
  .stat b { display: block; font-size: 14px; }
  .item { border-top: 1px solid var(--bd); padding: 8px 0; }
  .item:first-child { border-top: 0; padding-top: 0; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; background: var(--mut); color: var(--mut-fg); margin-right: 4px; margin-bottom: 2px; }
  .badge.ok { color: var(--ok); border: 1px solid var(--ok); background: transparent; }
  .badge.warn { color: var(--warn); border: 1px solid var(--warn); background: transparent; }
  .badge.err { color: var(--err); border: 1px solid var(--err); background: transparent; }
  .sample { font-size: 12px; color: var(--fg); word-break: break-word; margin: 4px 0 6px; white-space: pre-wrap; }
  .editor-box { margin-top: 8px; padding: 8px; border-radius: 6px; background: var(--mut); border: 1px solid var(--bd); }
  .field { margin-bottom: 6px; }
  .field label { display: block; font-size: 11px; color: var(--mut-fg); margin-bottom: 2px; }
  input, select, textarea {
    width: 100%; background: var(--bg); color: var(--fg); border: 1px solid var(--bd);
    border-radius: 5px; padding: 5px 7px; font-size: 12px; font-family: inherit;
  }
  textarea { min-height: 64px; resize: vertical; }
  pre {
    margin: 6px 0 0; padding: 8px; background: var(--mut); border-radius: 6px;
    font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 180px; overflow: auto;
  }
  .toast { font-size: 12px; color: var(--ok); margin-bottom: 8px; min-height: 18px; }
  .filter-row { display: flex; gap: 4px; margin-bottom: 8px; flex-wrap: wrap; }
  .chip { padding: 2px 8px; font-size: 11px; border-radius: 99px; }
  .chip.active { background: var(--pri); color: var(--pri-fg); border-color: var(--pri); }
  .confirm-bar { margin-top: 6px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--warn); background: rgba(234,179,8,0.08); font-size: 12px; }
  .alert-bar { margin-bottom: 8px; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--err); background: rgba(239,68,68,0.12); color: var(--fg); font-size: 12px; }
</style>
</head>
<body>
  <div class="header">
    <div>
      <div class="title">自进化偏好与习惯管家</div>
      <div class="sub" id="metaLine">正在加载状态...</div>
    </div>
    <div class="btn-row" id="topActions">
      <button data-action="refresh">刷新</button>
      <button class="warn" id="btnHydrate" data-action="hydrate" style="display:none">立即水合</button>
      <button id="btnUndo" data-action="ask-undo">回滚</button>
      <button class="warn" id="btnRedo" data-action="redo" style="display:none">撤销回滚</button>
      <button class="primary" data-action="send-evolve">发起审查</button>
    </div>
  </div>
  <div id="alertSlot"></div>
  <div class="toast" id="toast"></div>
  <div id="confirmSlot"></div>
  <div id="budgetSlot"></div>
  <div class="tabs" id="tabsBar">
    <button class="tab active" data-action="switch-tab" data-tab="candidates">观察池</button>
    <button class="tab" data-action="switch-tab" data-tab="rules">生效规则与预算</button>
    <button class="tab" data-action="switch-tab" data-tab="snapshots">快照与回滚</button>
    <button class="tab" data-action="switch-tab" data-tab="maintenance">已屏蔽与维护</button>
  </div>
  <div id="content"></div>
<script>
const UI = {
  state: null,
  busy: false,
  tab: "candidates",
  candFilter: "all",
  promoteEditorKey: null,
  editingRuleId: null,
  showNewRuleForm: false,
  pendingConfirm: null,
  prunePreview: null,
};

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function(c) {
    return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
  });
}

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str || "")).length;
}

function suggestRuleId(key) {
  return String(key || "")
    .replace(/^(?:rule|motif):/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "evolved-rule";
}

function setToast(msg, isErr) {
  const el = document.getElementById("toast");
  el.style.color = isErr ? "var(--err)" : "var(--ok)";
  el.textContent = msg || "";
}

async function apiGet(url) {
  const res = await window.sidecar.fetch(url);
  return await res.json();
}

async function apiPost(payload) {
  const res = await window.sidecar.fetch("/api/action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return await res.json();
}

async function loadState() {
  try {
    const data = await apiGet("/api/status");
    if (!data.ok) throw new Error(data.error || "读取失败");
    UI.state = data;
    renderAll();
  } catch (err) {
    setToast("加载失败: " + err.message, true);
  }
}

function setBusy(flag) {
  UI.busy = Boolean(flag);
  document.querySelectorAll("button[data-action]").forEach(function(b) {
    if (b.dataset.corrupt === "1") {
      b.disabled = true;
      return;
    }
    b.disabled = UI.busy;
  });
}

async function runAction(payload, onSuccess) {
  if (UI.busy) return;
  setBusy(true);
  try {
    setToast("正在执行...");
    const data = await apiPost(payload);
    if (!data.ok) {
      setToast(data.message || data.error || "操作失败", true);
      return;
    }
    setToast(data.message || "操作完成", false);
    if (onSuccess) onSuccess(data);
    await loadState();
  } catch (err) {
    setToast("操作异常: " + err.message, true);
  } finally {
    setBusy(false);
  }
}

function renderAlertBanner(st) {
  const slot = document.getElementById("alertSlot");
  if (!slot) return;
  if (st.profileOk === false) {
    slot.innerHTML =
      '<div class="alert-bar">'
      + '<div><b>严重告警：profile.json 解析损坏（' + esc(st.hydrationError || "CORRUPT_PROFILE_JSON") + '）</b></div>'
      + '<div class="sub" style="margin-top:2px;color:var(--fg)">现有本地 .local.md 规则已受保护未被清空。请立即前往“快照与回滚”恢复历史快照。</div>'
      + '<div class="btn-row" style="margin-top:6px"><button class="warn" data-action="switch-tab" data-tab="snapshots">前往快照恢复</button></div>'
      + '</div>';
    return;
  }
  if (Array.isArray(st.orphanFiles) && st.orphanFiles.length > 0) {
    slot.innerHTML =
      '<div class="confirm-bar" style="margin-bottom:8px">'
      + '检测到 ' + st.orphanFiles.length + ' 个已废弃的残留本地规则文件（' + esc(st.orphanFiles.join(", ")) + '），请点击顶部“立即水合”清理对齐。'
      + '</div>';
    return;
  }
  slot.innerHTML = "";
}

function renderBudget(st) {
  const pct = Math.min(100, Math.round(((st.rulesBytes || 0) / (st.maxRulesBytes || 4000)) * 100));
  const cls = pct >= 90 ? "err" : pct >= 75 ? "warn" : "";
  document.getElementById("metaLine").textContent =
    "v" + (st.version || "2.1.0") + " | 同步: " + (st.profileOk === false ? "配置损坏" : (st.inSync ? "已对齐" : "待水合")) + " | 剩余常驻预算: " + (st.remainingBytes || 0) + " B";
  document.getElementById("btnHydrate").style.display = (st.profileOk === false || st.inSync) ? "none" : "inline-block";
  document.getElementById("btnRedo").style.display = st.hasRedoSnapshot ? "inline-block" : "none";

  document.getElementById("budgetSlot").innerHTML =
    '<div class="card">'
    + '<div class="card-title"><span>常驻规则字节预算</span><span>' + (st.rulesBytes || 0) + ' / ' + (st.maxRulesBytes || 4000) + ' B (' + pct + '%)</span></div>'
    + '<div class="bar-wrap"><div class="bar-fill ' + cls + '" style="width:' + pct + '%"></div></div>'
    + '<div class="kv">'
    + '<div class="stat"><span>个人宪章 / 常驻规则</span><b>' + (st.constitutionBytes || 0) + ' B / ' + (st.alwaysRuleCount || 0) + ' 条</b></div>'
    + '<div class="stat"><span>按需规则 (不占4KB)</span><b>' + (st.scopedRuleCount || 0) + ' 条</b></div>'
    + '<div class="stat"><span>成熟 / 活跃候选</span><b>' + (st.matureCandidatesCount || 0) + ' / ' + (st.activeCandidates || 0) + ' 项</b></div>'
    + '<div class="stat"><span>可恢复快照</span><b>' + (st.backupsCount || 0) + ' 份</b></div>'
    + '</div></div>';
}

function formatRuleBulletPreview(idVal, textVal) {
  const lines = String(textVal || "")
    .trim()
    .split(/\\r?\\n/)
    .map(function(l) { return l.replace(/\\s+$/, ""); });
  if (lines.length <= 1) {
    return "- [" + (idVal || "rule") + "] " + (lines[0] || "");
  }
  const rest = lines.slice(1).map(function(l) { return "  " + l; }).join("\\n");
  return "- [" + (idVal || "rule") + "] " + lines[0] + "\\n" + rest;
}

function computeRulePreviewInfo(idVal, triggerVal, textVal, mode) {
  const existingRules = (UI.state && UI.state.rules) || [];
  const statusObj = (UI.state && UI.state.status) || {};
  const cleanId = String(idVal || "").trim();
  const cleanText = String(textVal || "").trim();
  const existing = cleanId ? existingRules.find(function(r) { return r.id === cleanId; }) : null;
  const bulletBytes = utf8Bytes(formatRuleBulletPreview(cleanId || "rule", cleanText) + "\\n");
  const rem = typeof statusObj.remainingBytes === "number" ? statusObj.remainingBytes : ${MAX_RULES_BYTES};
  const prevAlwaysCount = Number(statusObj.alwaysRuleCount || 0);
  const hasConstitution = Number(statusObj.constitutionBytes || 0) > 0;
  let headerOverhead = 0;
  if (triggerVal === "always_on" && prevAlwaysCount === 0) {
    headerOverhead = hasConstitution
      ? utf8Bytes("\\n\\n## Evolved Rules\\n")
      : utf8Bytes("---\\ntrigger: always_on\\n---\\n\\n# Personal Preferences & Engineering Guidelines\\n\\n");
  }
  const deltaBytes = (mode === "new" && existing && existing.trigger === "always_on" && triggerVal === "always_on")
    ? (bulletBytes - (existing.bytes || 0))
    : (bulletBytes + headerOverhead);
  const scopedEstBytes = utf8Bytes("---\\ntrigger: " + triggerVal + "\\n---\\n\\n" + cleanText + "\\n");
  const overBudget = triggerVal === "always_on"
    ? (deltaBytes > rem)
    : (scopedEstBytes > ${MAX_SINGLE_RULE_FILE_BYTES});
  let msg = "";
  if (triggerVal === "always_on") {
    const deltaLabel = deltaBytes >= 0 ? ("+" + deltaBytes) : String(deltaBytes);
    msg = (mode === "new" ? "保存后将写入 profile.json 并水合本地规则" : "确认后将真实写入 profile.json 并水合本地规则")
      + "（预计常驻增量约 " + deltaLabel + " B" + (overBudget ? "，将超出 4KB 上限！" : "") + "）";
  } else {
    const freedBytes = (mode === "new" && existing && existing.trigger === "always_on")
      ? (existing.bytes || 0)
      : 0;
    msg = (mode === "new" ? "保存后将写入 profile.json 并生成独立按需 .local.md" : "确认后将真实写入 profile.json 并生成独立按需 .local.md")
      + "（不占 4KB 常驻预算"
      + (freedBytes > 0 ? ("，预计释放约 " + freedBytes + " B 常驻预算") : "")
      + "，预计文件约 " + scopedEstBytes + " B"
      + (overBudget ? "，将超出 24KB 单文件上限！" : "") + "）";
  }
  if (existing) {
    msg += mode === "new"
      ? (" ｜ 警告：规则 ID [" + cleanId + "] 已存在，继续保存将覆盖原规则！")
      : (" ｜ 注意：规则 ID [" + cleanId + "] 已存在，请修改 ID 以防冲突！");
  }
  return { msg: msg, duplicate: Boolean(existing), overBudget: overBudget };
}

function previewHintStyle(info) {
  if (info.overBudget) return "margin-bottom:6px;color:var(--err)";
  if (info.duplicate) return "margin-bottom:6px;color:var(--warn)";
  return "margin-bottom:6px";
}

function applyPreviewHint(hintEl, info) {
  if (!hintEl) return;
  hintEl.textContent = info.msg;
  hintEl.style.color = info.overBudget ? "var(--err)" : (info.duplicate ? "var(--warn)" : "");
}

function updatePromoteHintDom() {
  const hint = document.getElementById("promByteHint");
  const idEl = document.getElementById("promId");
  const trigEl = document.getElementById("promTrigger");
  const txtEl = document.getElementById("promText");
  if (!hint || !idEl || !trigEl || !txtEl) return;
  applyPreviewHint(hint, computeRulePreviewInfo(idEl.value, trigEl.value, txtEl.value, "promote"));
}

function updateNewRuleHintDom() {
  const hint = document.getElementById("newRuleByteHint");
  const idEl = document.getElementById("newRuleId");
  const trigEl = document.getElementById("newRuleTrigger");
  const txtEl = document.getElementById("newRuleText");
  if (!hint || !idEl || !trigEl || !txtEl) return;
  applyPreviewHint(hint, computeRulePreviewInfo(idEl.value, trigEl.value, txtEl.value, "new"));
}

function renderConfirmBar() {
  const slot = document.getElementById("confirmSlot");
  if (!UI.pendingConfirm) {
    slot.innerHTML = "";
    return;
  }
  slot.innerHTML =
    '<div class="confirm-bar">'
    + '<div>' + esc(UI.pendingConfirm.label) + '</div>'
    + '<div class="btn-row" style="margin-top:6px">'
    + '<button class="danger" data-action="confirm-yes">确认执行</button>'
    + '<button data-action="confirm-no">取消</button>'
    + '</div></div>';
}

function renderCandidatesTab(data) {
  const all = data.candidates || [];
  const filtered = all.filter(function(c) {
    if (UI.candFilter === "mature") return c.mature;
    if (UI.candFilter === "incubating") return !c.mature && !c.stale;
    if (UI.candFilter === "stale") return c.stale;
    return true;
  });

  let html = '<div class="card"><div class="card-title"><span>观察池候选习惯</span><span>显示 ' + filtered.length + ' / ' + all.length + ' 项</span></div>';
  html += '<div class="filter-row">'
    + '<button class="chip ' + (UI.candFilter === "all" ? "active" : "") + '" data-action="filter-cands" data-filter="all">全部 (' + all.length + ')</button>'
    + '<button class="chip ' + (UI.candFilter === "mature" ? "active" : "") + '" data-action="filter-cands" data-filter="mature">已成熟 (' + all.filter(function(x){return x.mature;}).length + ')</button>'
    + '<button class="chip ' + (UI.candFilter === "incubating" ? "active" : "") + '" data-action="filter-cands" data-filter="incubating">积累中 (' + all.filter(function(x){return !x.mature && !x.stale;}).length + ')</button>'
    + '<button class="chip ' + (UI.candFilter === "stale" ? "active" : "") + '" data-action="filter-cands" data-filter="stale">老化单次 (' + all.filter(function(x){return x.stale;}).length + ')</button>'
    + '</div>';

  if (!filtered.length) {
    html += '<div class="sub">当前筛选下暂无候选项。</div>';
  } else {
    for (const c of filtered) {
      const isUntrusted = c.trust !== "user_utterance" || String(c.key || "").startsWith("cli:");
      const kindLabel = c.kind === "directive_rule" ? "用户偏好" : (c.kind === "cli_repair" ? "CLI排障" : "工作流模式");
      html += '<div class="item">'
        + '<div>'
        + '<span class="badge">' + esc(kindLabel) + '</span>'
        + '<span class="badge">' + esc(c.count) + ' 次 / ' + esc(c.conversations) + ' 会话</span>'
        + (c.mature ? '<span class="badge ok">已成熟</span>' : (c.stale ? '<span class="badge warn">已老化</span>' : '<span class="badge">积累中</span>'))
        + (isUntrusted ? '<span class="badge err">不可信来源·需AI审查</span>' : '<span class="badge ok">用户表达</span>')
        + '</div>'
        + '<div class="sample">' + esc(c.sample) + '</div>'
        + '<div class="btn-row">';

      if (isUntrusted) {
        html += '<button class="primary" data-action="review-untrusted" data-key="' + esc(c.key) + '">交由 AI 审查铸造</button>';
      } else {
        html += '<button class="primary" data-action="open-promote" data-key="' + esc(c.key) + '">晋升为规则</button>';
      }
      html += '<button data-action="ignore" data-key="' + esc(c.key) + '">忽略屏蔽</button></div>';

      if (!isUntrusted && UI.promoteEditorKey === c.key) {
        const initId = suggestRuleId(c.key);
        const initInfo = computeRulePreviewInfo(initId, "always_on", c.sample, "promote");
        html += '<div class="editor-box">'
          + '<div class="sub" id="promByteHint" style="' + previewHintStyle(initInfo) + '">' + esc(initInfo.msg) + '</div>'
          + '<div class="field"><label>规则 ID</label><input id="promId" value="' + esc(initId) + '" /></div>'
          + '<div class="field"><label>触发方式</label><select id="promTrigger">'
          + '<option value="always_on">always_on（常驻生效，计入 4KB 预算）</option>'
          + '<option value="model_decision">model_decision（按需自动激活，不占 4KB）</option>'
          + '<option value="glob">glob（按文件匹配激活，不占 4KB）</option>'
          + '<option value="manual">manual（仅手动触发，不占 4KB）</option>'
          + '</select></div>'
          + '<div class="field"><label>规则正文（可精简编辑）</label><textarea id="promText">' + esc(c.sample) + '</textarea></div>'
          + '<div class="field"><label>匹配条件（glob 模式或 model_decision 描述，可选）</label><input id="promMeta" placeholder="如 **/*.ts 或 适用场景说明" /></div>'
          + '<div class="btn-row">'
          + '<button class="primary" data-action="submit-promote" data-key="' + esc(c.key) + '">确认写入规则</button>'
          + '<button data-action="close-promote">取消</button>'
          + '</div></div>';
      }
      html += '</div>';
    }
  }
  html += '</div>';
  return html;
}

function renderRulesTab(data) {
  const rules = data.rules || [];
  let html = '<div class="card"><div class="card-title"><span>已生效结构化规则</span>'
    + '<button class="primary" data-action="toggle-new-rule">' + (UI.showNewRuleForm ? "收起表单" : "+ 新增规则") + '</button></div>';

  if (UI.showNewRuleForm) {
    const initNewInfo = computeRulePreviewInfo("", "always_on", "", "new");
    html += '<div class="editor-box" style="margin-bottom:8px">'
      + '<div class="sub" id="newRuleByteHint" style="' + previewHintStyle(initNewInfo) + '">' + esc(initNewInfo.msg) + '</div>'
      + '<div class="field"><label>规则 ID（英文短横线）</label><input id="newRuleId" placeholder="如 concise-cn-output" /></div>'
      + '<div class="field"><label>触发方式</label><select id="newRuleTrigger">'
      + '<option value="always_on">always_on（常驻，计入 4KB）</option>'
      + '<option value="model_decision">model_decision（按需自动激活，不占 4KB）</option>'
      + '<option value="glob">glob（按文件匹配，不占 4KB）</option>'
      + '<option value="manual">manual（仅手动触发，不占 4KB）</option>'
      + '</select></div>'
      + '<div class="field"><label>规则正文</label><textarea id="newRuleText" placeholder="写明清晰可执行的工程或沟通规范"></textarea></div>'
      + '<div class="field"><label>匹配条件（glob 或 model_decision 描述，可选）</label><input id="newRuleMeta" placeholder="如 **/*.py 或 写安全报告时激活" /></div>'
      + '<div class="btn-row"><button class="primary" data-action="submit-new-rule">保存并水合</button></div>'
      + '</div>';
  }

  if (!rules.length) {
    html += '<div class="sub">当前暂无额外结构化规则。</div>';
  } else {
    for (const r of rules) {
      const isAlways = r.trigger === "always_on";
      html += '<div class="item">'
        + '<div><b>[' + esc(r.id) + ']</b> '
        + '<span class="badge ' + (isAlways ? "warn" : "ok") + '">' + esc(r.trigger) + '</span>'
        + '<span class="badge">' + esc(r.bytes) + ' B</span>'
        + (r.globs ? '<span class="badge">glob: ' + esc(r.globs) + '</span>' : '')
        + '</div>'
        + '<div class="sample">' + esc(r.text) + '</div>'
        + '<div class="btn-row">'
        + '<button data-action="open-edit-rule" data-id="' + esc(r.id) + '">编辑</button>'
        + (isAlways
            ? '<button data-action="demote-rule" data-id="' + esc(r.id) + '">转为按需(省预算)</button>'
            : '<button data-action="promote-always" data-id="' + esc(r.id) + '">升为常驻</button>')
        + '<button class="danger" data-action="ask-remove-rule" data-id="' + esc(r.id) + '">删除</button>'
        + '</div>';

      if (UI.editingRuleId === r.id) {
        html += '<div class="editor-box">'
          + '<div class="field"><label>触发方式</label><select id="editRuleTrigger">'
          + '<option value="always_on"' + (r.trigger === "always_on" ? " selected" : "") + '>always_on</option>'
          + '<option value="model_decision"' + (r.trigger === "model_decision" ? " selected" : "") + '>model_decision</option>'
          + '<option value="glob"' + (r.trigger === "glob" ? " selected" : "") + '>glob</option>'
          + '<option value="manual"' + (r.trigger === "manual" ? " selected" : "") + '>manual</option>'
          + '</select></div>'
          + '<div class="field"><label>规则正文</label><textarea id="editRuleText">' + esc(r.text) + '</textarea></div>'
          + '<div class="field"><label>匹配条件（glob 或描述）</label><input id="editRuleMeta" value="' + esc(r.trigger === "glob" ? (r.globs || "") : (r.description || "")) + '" /></div>'
          + '<div class="btn-row">'
          + '<button class="primary" data-action="submit-edit-rule" data-id="' + esc(r.id) + '">保存更新</button>'
          + '<button data-action="close-edit-rule">取消</button>'
          + '</div></div>';
      }
      html += '</div>';
    }
  }
  html += '</div>';

  if (data.constitutionPreview) {
    html += '<div class="card"><div class="card-title"><span>个人常驻宪章底座（只读预览）</span><span>' + esc(data.status.constitutionBytes || 0) + ' B</span></div>'
      + '<pre>' + esc(data.constitutionPreview) + '</pre></div>';
  }

  html += '<div class="card"><div class="card-title"><span>本地水合产物 (.local.md)</span><span>' + (data.localRules || []).length + ' 个</span></div>';
  for (const lf of (data.localRules || [])) {
    html += '<div class="item"><div><b>' + esc(lf.name) + '</b> <span class="badge">' + esc(lf.bytes) + ' B</span></div></div>';
  }
  html += '</div>';
  return html;
}

function renderSnapshotsTab(data) {
  const list = data.snapshots || [];
  let html = '<div class="card"><div class="card-title"><span>可恢复历史快照</span><span>' + list.length + ' 份</span></div>';
  if (data.status.hasRedoSnapshot) {
    html += '<div class="confirm-bar" style="margin-bottom:8px">检测到可撤销的上次回滚，如刚才误点回滚可点击：'
      + '<button class="warn" style="margin-left:6px" data-action="redo">撤销回滚 (Redo)</button></div>';
  }
  if (!list.length) {
    html += '<div class="sub">暂无历史快照，每次增删改规则时会自动留存备份。</div>';
  } else {
    for (const s of list) {
      html += '<div class="item">'
        + '<div><b>' + esc(s.file) + '</b>' + (s.corrupt ? ' <span class="badge err">损坏快照</span>' : '') + '</div>'
        + '<div class="sub">' + (s.corrupt
          ? '该快照 JSON 结构损坏，已禁止恢复。'
          : ('规则数: ' + esc(s.ruleCount) + ' 条 | 常驻字节: ' + esc(s.bytes) + ' B | 更新于: ' + esc(s.updatedAt || "未知")))
        + '</div>'
        + '<div class="btn-row" style="margin-top:4px"><button data-action="ask-restore-backup" data-file="' + esc(s.file) + '"' + (s.corrupt ? ' data-corrupt="1" disabled' : '') + '>恢复此快照</button></div>'
        + '</div>';
    }
  }
  html += '</div>';
  return html;
}

function renderMaintenanceTab(data) {
  const marked = data.markedEntries || [];
  let html = '<div class="card"><div class="card-title"><span>已屏蔽与已晋升清单</span><span>' + marked.length + ' 项</span></div>';
  if (!marked.length) {
    html += '<div class="sub">暂无已屏蔽或已晋升记录。</div>';
  } else {
    for (const m of marked) {
      html += '<div class="item">'
        + '<div><span class="badge ' + (m.mode === "promoted" ? "ok" : "warn") + '">' + (m.mode === "promoted" ? "已晋升" : "已忽略") + '</span>'
        + '<b>' + esc(m.key) + '</b>'
        + (m.ruleId ? ' <span class="badge">规则: ' + esc(m.ruleId) + '</span>' : '')
        + '</div>'
        + '<div class="btn-row" style="margin-top:4px"><button data-action="unignore" data-key="' + esc(m.key) + '">恢复回观察池</button></div>'
        + '</div>';
    }
  }
  html += '</div>';

  html += '<div class="card"><div class="card-title"><span>观察池老化噪音治理</span><span>安全备份优先</span></div>'
    + '<div class="sub" style="margin-bottom:8px">扫描出现 1 次且超过 14 天的孤立记录、终端横幅/粘贴噪声以及历史误捕的无效规则（obsolete_false_directive）；出现 >=2 次的习惯永远受保护，清理前自动备份原账本。</div>'
    + '<div class="btn-row"><button data-action="prune-preview">扫描可清理噪音（只读预览）</button>';
  if (UI.prunePreview && UI.prunePreview.prunableCount > 0) {
    html += '<button class="danger" data-action="ask-prune-apply">备份并清理 ' + esc(UI.prunePreview.prunableCount) + ' 条噪音</button>';
  }
  html += '</div>';
  if (UI.prunePreview) {
    html += '<pre>' + esc(JSON.stringify(UI.prunePreview, null, 2)) + '</pre>';
  }
  html += '</div>';
  return html;
}

function renderAll() {
  if (!UI.state) return;
  renderAlertBanner(UI.state.status || {});
  renderBudget(UI.state.status || {});
  renderConfirmBar();
  document.querySelectorAll("#tabsBar .tab").forEach(function(btn) {
    btn.classList.toggle("active", btn.dataset.tab === UI.tab);
  });
  const container = document.getElementById("content");
  if (UI.tab === "candidates") container.innerHTML = renderCandidatesTab(UI.state);
  else if (UI.tab === "rules") container.innerHTML = renderRulesTab(UI.state);
  else if (UI.tab === "snapshots") container.innerHTML = renderSnapshotsTab(UI.state);
  else container.innerHTML = renderMaintenanceTab(UI.state);
  setBusy(UI.busy);
}

document.addEventListener("input", function(ev) {
  const id = ev.target && ev.target.id;
  if (id === "promId" || id === "promText") updatePromoteHintDom();
  if (id === "newRuleId" || id === "newRuleText") updateNewRuleHintDom();
});
document.addEventListener("change", function(ev) {
  const id = ev.target && ev.target.id;
  if (id === "promTrigger") updatePromoteHintDom();
  if (id === "newRuleTrigger") updateNewRuleHintDom();
});

document.addEventListener("click", function(ev) {
  const btn = ev.target.closest("button[data-action]");
  if (!btn || btn.disabled || UI.busy) return;
  const action = btn.dataset.action;

  if (action === "refresh") { loadState(); return; }
  if (action === "hydrate") { runAction({ action: "hydrate" }); return; }
  if (action === "redo") { runAction({ action: "redo" }); return; }
  if (action === "send-evolve") {
    if (window.sidecar && window.sidecar.agent) {
      window.sidecar.agent.sendMessage("/evolve 请展示当前待晋升候选规则与预算健康度");
      setToast("已将 /evolve 审查指令发送至当前对话");
    }
    return;
  }
  if (action === "switch-tab") {
    UI.tab = btn.dataset.tab;
    UI.pendingConfirm = null;
    renderAll();
    return;
  }
  if (action === "filter-cands") {
    UI.candFilter = btn.dataset.filter;
    renderAll();
    return;
  }
  if (action === "open-promote") {
    UI.promoteEditorKey = UI.promoteEditorKey === btn.dataset.key ? null : btn.dataset.key;
    renderAll();
    return;
  }
  if (action === "close-promote") {
    UI.promoteEditorKey = null;
    renderAll();
    return;
  }
  if (action === "submit-promote") {
    const trigger = document.getElementById("promTrigger").value;
    const meta = document.getElementById("promMeta").value.trim();
    runAction({
      action: "promote_to_rule",
      key: btn.dataset.key,
      id: document.getElementById("promId").value.trim(),
      trigger: trigger,
      text: document.getElementById("promText").value.trim(),
      globs: trigger === "glob" ? meta : "",
      description: trigger === "model_decision" ? meta : "",
    }, function() { UI.promoteEditorKey = null; });
    return;
  }
  if (action === "review-untrusted") {
    const key = btn.dataset.key;
    if (window.sidecar && window.sidecar.agent) {
      window.sidecar.agent.sendMessage("/evolve 请审查 CLI 排障候选 " + key + "，评估是否应封装为独立脚本或技能（勿直接写入常驻规则）");
      setToast("已将不可信排障线索交由对话中的 AI 审查");
    }
    return;
  }
  if (action === "ignore") { runAction({ action: "ignore", key: btn.dataset.key }); return; }
  if (action === "unignore") { runAction({ action: "unignore", key: btn.dataset.key }); return; }
  if (action === "toggle-new-rule") {
    UI.showNewRuleForm = !UI.showNewRuleForm;
    renderAll();
    return;
  }
  if (action === "submit-new-rule") {
    const trigger = document.getElementById("newRuleTrigger").value;
    const meta = document.getElementById("newRuleMeta").value.trim();
    runAction({
      action: "apply_rule",
      id: document.getElementById("newRuleId").value.trim(),
      trigger: trigger,
      text: document.getElementById("newRuleText").value.trim(),
      globs: trigger === "glob" ? meta : "",
      description: trigger === "model_decision" ? meta : "",
    }, function() { UI.showNewRuleForm = false; });
    return;
  }
  if (action === "open-edit-rule") {
    UI.editingRuleId = UI.editingRuleId === btn.dataset.id ? null : btn.dataset.id;
    renderAll();
    return;
  }
  if (action === "close-edit-rule") {
    UI.editingRuleId = null;
    renderAll();
    return;
  }
  if (action === "submit-edit-rule") {
    const trigger = document.getElementById("editRuleTrigger").value;
    const meta = document.getElementById("editRuleMeta").value.trim();
    const origRule = ((UI.state && UI.state.rules) || []).find(function(r) { return r.id === btn.dataset.id; });
    runAction({
      action: "apply_rule",
      id: btn.dataset.id,
      trigger: trigger,
      text: document.getElementById("editRuleText").value.trim(),
      globs: trigger === "glob" ? meta : "",
      description: trigger === "model_decision" ? meta : "",
      supersedes: (origRule && origRule.supersedes) ? origRule.supersedes : "",
    }, function() { UI.editingRuleId = null; });
    return;
  }
  if (action === "demote-rule") {
    runAction({ action: "set_trigger", id: btn.dataset.id, trigger: "model_decision" });
    return;
  }
  if (action === "promote-always") {
    runAction({ action: "set_trigger", id: btn.dataset.id, trigger: "always_on" });
    return;
  }
  if (action === "ask-undo") {
    UI.pendingConfirm = { label: "确认回滚至最近一次历史快照？（回滚前状态会自动保存到 Redo，随时可反悔）", payload: { action: "undo" } };
    renderConfirmBar();
    return;
  }
  if (action === "ask-remove-rule") {
    UI.pendingConfirm = { label: "确认删除规则 [" + btn.dataset.id + "]？（删除前会自动生成备份快照）", payload: { action: "remove_rule", id: btn.dataset.id } };
    renderConfirmBar();
    return;
  }
  if (action === "ask-restore-backup") {
    UI.pendingConfirm = { label: "确认恢复历史快照 " + btn.dataset.file + "？（当前状态将自动备份）", payload: { action: "restore_backup", file: btn.dataset.file } };
    renderConfirmBar();
    return;
  }
  if (action === "prune-preview") {
    runAction({ action: "prune_preview", staleDays: 14 }, function(res) { UI.prunePreview = res.data; });
    return;
  }
  if (action === "ask-prune-apply") {
    UI.pendingConfirm = { label: "确认备份并清理扫描到的老化/噪声观测记录？", payload: { action: "prune_apply", staleDays: 14 } };
    renderConfirmBar();
    return;
  }
  if (action === "confirm-no") {
    UI.pendingConfirm = null;
    renderConfirmBar();
    return;
  }
  if (action === "confirm-yes") {
    const payload = UI.pendingConfirm && UI.pendingConfirm.payload;
    UI.pendingConfirm = null;
    renderConfirmBar();
    if (payload) {
      runAction(payload, function() {
        if (payload.action === "prune_apply") UI.prunePreview = null;
      });
    }
  }
});

loadState();
</script>
</body>
</html>`;
}
