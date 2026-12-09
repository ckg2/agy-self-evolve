# agy-self-evolve v2.1（Google Antigravity 跨平台自进化记忆与自进化管家插件）

[English](README.md) | 简体中文

面向 **Google Antigravity** 的**零守护进程、Git 升级零冲突、跨平台自进化记忆与右侧实时管理面板插件**。

不同于越写越臃肿且容易过时的静态 `AGENTS.md`，也不同于直接改写 Git 受控文件导致 `git pull` 冲突或把闲聊/提示词误记为永久规则的粗糙记忆脚本，`agy-self-evolve` v2.1 出厂即为纯净白板底座：将用户确认的个人规则保存在持久数据目录 `${PLUGIN_DATA}/profile.json` 中，自动水合渲染至 `.gitignore` 忽略的 `rules/*.local.md`（支持 `always_on`、`glob`、`model_decision` 多触发器与 `SessionStart` 毫秒级自愈），并自带零外部依赖的右侧「**自进化管家**」交互面板（`sidecars/evolve_panel`），开箱兼容全球任何开发者电脑与高阶本地工具链。

---

## v2.1 核心特性升级

1. **右侧「自进化管家」真闭环面板（`sidecars/evolve_panel`）**：
   - **真晋升 + 信任硬门禁**：用户偏好（`user_utterance`）支持内联编辑、实时字节预估并真实写入 `profile.json` 完成水合；CLI 排障日志（`untrusted_tool_trace`）由前后端双层硬拦截禁止直写常驻规则，仅引导交由对话 AI 审查；
   - **零内联 `onclick` 防 XSS + 动态路径**：全部按钮采用 `data-*` 事件委托彻底根除 HTML 实体解码 XSS；核心逻辑抽离为纯零依赖 `panel_core.mjs`，动态复用 `getPaths()`，支持跨平台 CI 全量自动化单测；
   - **预算瘦身与可反悔治理**：支持规则增删改、逐条规则 UTF-8 字节账单、一键常驻转按需释放 4KB 预算、任意历史快照恢复与 `undo/redo` 双向反悔、误屏蔽一键恢复（`unignore`）以及老化单次噪音预览/备份清理（`prune`）。
2. **中英双语门控槽位传感器（高召回、零误报）**：
   - **粘贴/提示词/日志预闸门**：先剥离代码块、反引号与英文括号注释再判定偏好，拦截终端 `====` 横幅、Markdown 列表粘贴与一次性任务句，彻底解决“提示词里含 `never` 被误抓为全局规范”的问题；
   - **中英双语同义槽位聚类 + 语音纠偏**：新增中文概念槽位归并（如不同说法的“不要用 emoji”、“通俗易懂汇报”自动收敛成单一成熟键）及常见中文语音（ASR）纠偏；
   - **子命令级排障配对**：自动剥离 PowerShell `&` 包装器，按子命令隔离 `git:push` 与 `git:status`，过滤同命令 TDD 循环。
3. **原子性前校验与精准凭证防护**：
   - 写入 `profile.json` 前同时校验 4,000 B 常驻上限与 24,000 B 单条作用域上限，杜绝失败写入导致失步；
   - 允许正常记录提及环境变量名（如 `GEMINI_API_KEY`）的安全规则，同时硬拒绝将真实密钥（`AIzaSy...`、`sk-...`、`Bearer` 等）写入规则或观察账本。
4. **跨平台免配置 Node 寻路 + 完整打包安装器**：
   - `install.mjs` 自动同步 `sidecars/evolve_panel` 与核心引擎并缓存 Node 路径；`hook_entry.sh` / `hook_entry.cmd` 在极端缺 Node 环境亦返回合法契约 JSON。

---

## 一键安装与升级

环境要求：**Node.js >= 18.18.0** 与 **Google Antigravity**。

### 方式一：克隆并运行一键安装/无损升级器（推荐）

自动缓存当前 Node 路径，且若检测到旧版安装会自动备份并无损迁移已有宪章与条件规则：

```bash
git clone https://github.com/ckg2/agy-self-evolve.git
cd agy-self-evolve
node install.mjs
```

### 方式二：直接克隆至插件目录

```bash
# macOS / Linux
git clone https://github.com/ckg2/agy-self-evolve.git ~/.gemini/config/plugins/agy-self-evolve
node ~/.gemini/config/plugins/agy-self-evolve/scripts/evolve_cli.mjs doctor --cache-node
```

```powershell
# Windows (PowerShell)
git clone https://github.com/ckg2/agy-self-evolve.git "$env:USERPROFILE\.gemini\config\plugins\agy-self-evolve"
node "$env:USERPROFILE\.gemini\config\plugins\agy-self-evolve\scripts\evolve_cli.mjs" doctor --cache-node
```

### 运行自检与 56 项红队回归测试

```bash
npm test          # 56 项功能、契约、并发、侧栏 DOM 沙箱与红队对抗测试
npm run backtest  # 标准中英双语正负样本回测（误报率 0%）
npm run doctor    # 环境、启动器、侧栏面板与预算健康度检查
```

---

## 常用指令一览

| 指令 | 作用 |
|---|---|
| `/evolve init` | 首次引导：扫描导入已有 `CLAUDE.md` / `.cursorrules`，选用 3 套开箱预设，或通过 3 个问题快速初始化。 |
| `/evolve` | 审阅跨会话成熟的使用偏好与排障线索，经确认后铸造常驻/按需规则、技能、CLI 工具或灰度门禁。 |
| `/evolve dashboard` | 在聊天窗内联渲染原生 `<agent-embed>` 预算、规则与候选项看板。 |
| `/evolve status` | 查看 `<4KB` 常驻预算占用、水合文件数、账本统计与本地可选适配器状态。 |
| `/evolve boost-jev` | 一键展开第一性原理拆解 + 苏格拉底追问 + JEV/多准则对抗审查。 |
| `/evolve undo` | 从自动快照一键回滚最近一次 `profile.json` 变更并重新水合。 |
| `/evolve export` / `import` | 默认安全脱敏导出或跨设备导入个人规则与已处理键（兼容 v1/v2 格式）。 |

---

## 从源码更新与贡献指南

- **日常零冲突更新**：个人规则保存在插件目录外并通过 `.gitignore` 隔离，直接执行 `git pull` 或重新运行 `node install.mjs` 即可平滑升级；
- **持续集成**：仓库内 [ci.yml](.github/workflows/ci.yml) 已配置 Ubuntu / macOS / Windows × Node 18 / 20 / 22（9 组矩阵）自动化回归验证 `npm test`、`npm run backtest` 与 `npm run doctor`；
- **提交规范**：欢迎通过 Issue 与 Pull Request 贡献新语言模式或预设模板（PR 提交前请确保 `npm test` 全部通过且无本机隐私路径）。

---

## 许可证

[MIT](LICENSE)
