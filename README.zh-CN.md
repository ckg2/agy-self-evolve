# agy-self-evolve v2.0（Google Antigravity 跨平台自进化记忆与技能合成插件）

[English](README.md) | 简体中文

面向 **Google Antigravity** 的**零守护进程、Git 升级零冲突、跨平台自进化记忆与技能合成插件**。

不同于越写越臃肿且容易过时的静态 `AGENTS.md`，也不同于直接改写 Git 受控文件导致 `git pull` 冲突或把闲聊误记为永久规则的粗糙记忆脚本，`agy-self-evolve` v2.0 出厂即为纯净白板底座：将用户确认的个人规则保存在持久数据目录 `${PLUGIN_DATA}/profile.json` 中，自动水合渲染至 `.gitignore` 忽略的 `rules/*.local.md`（支持 `always_on`、`glob`、`model_decision` 多触发器与 `SessionStart` 毫秒级自愈），开箱兼容全球任何开发者电脑与高阶本地工具链。

---

## v2.0 核心特性升级

1. **Git 零脏改水合架构 + 多触发器按需规则**：
   - 受 Git 跟踪的 `rules/AGENTS.md` 与 `hooks.json` 保持只读不动，日后 `git pull` 升级永远零冲突；
   - 用户规则真源存于 `${PLUGIN_DATA}/profile.json`，自动水合生成 `rules/evolved-always.local.md`（锁死常驻聚合 `< 4,000 Bytes` 上限）及按需规则 `rules/evolved-<slug>.local.md`（支持按文件 `glob` 或 `model_decision` 按需激活）；重装插件后在下次 `SessionStart` 自动自愈恢复。
2. **门控槽位传感器（高召回、零误报）**：
   - **防自激与防闲聊洪泛**：自动屏蔽 `/evolve` 等斜杠指令自激入账，相对路径（`src/app.tsx` vs `pages/home.tsx`）统一归一化，工作流骨架强制要求工程动作动词门禁，彻底拦截百科闲聊问答；
   - **同义槽位聚类与直接纠偏识别**：自动将不同说法的同类偏好（如 3 种 `pnpm` 替代 `npm` 表述或 `"Don't use emojis"` 否定纠偏）聚合成单一候选键，并支持中文语音输入（ASR）同音纠错；
   - **子命令级排障配对**：自动剥离 PowerShell `&` 包装器，按子命令隔离 `git:push` 与 `git:status`，过滤同命令 TDD 循环，仅捕获 8 步以内的真实异参修复。
3. **精准凭证防护与脱敏导出**：
   - 允许正常记录提及环境变量名（如 `GEMINI_API_KEY` 读取规范）的安全规则，同时精准拦截与脱敏 `AIzaSy...`、`sk-...`、`Bearer` 等真实凭证；`export` 默认仅导出脱敏规则结构，零泄露本机路径。
4. **跨平台免配置 Node 寻路 + 原生交互看板**：
   - 内置 `hook_entry.sh` / `hook_entry.cmd` 自动探测 `PATH`、`node_path.txt`、`nvm`、`fnm`、`Volta` 与 Homebrew，极端缺 Node 环境亦返回合法契约 JSON；
   - 支持 `/evolve dashboard` 原生 `<agent-embed>` 内联可视化看板、`presets` 三套开箱预设与 `backtest` 确定性负样本回测 CLI。

---

## 一键安装与升级

环境要求：**Node.js >= 18.18.0** 与 **Google Antigravity**。

### 方式一：克隆并运行一键安装/无损升级器（推荐）

自动缓存当前 Node 路径，且若检测到旧版安装会自动备份并无损迁移已有宪章与条件规则：

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git
cd agy-self-evolve
node install.mjs
```

### 方式二：直接克隆至插件目录

```bash
# macOS / Linux
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git ~/.gemini/config/plugins/agy-self-evolve
node ~/.gemini/config/plugins/agy-self-evolve/scripts/evolve_cli.mjs doctor --cache-node
```

```powershell
# Windows (PowerShell)
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git "$env:USERPROFILE\.gemini\config\plugins\agy-self-evolve"
node "$env:USERPROFILE\.gemini\config\plugins\agy-self-evolve\scripts\evolve_cli.mjs" doctor --cache-node
```

### 运行自检与 30 项红队回归测试

```bash
npm test          # 30 项功能、契约、并发与红队对抗测试
npm run backtest  # 标准中英双语正负样本回测（误报率 0%）
npm run doctor    # 环境、启动器与预算健康度检查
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

## 发布到 GitHub 指南

1. 在 GitHub 新建公开空仓库 `agy-self-evolve`（不勾选初始化文件）。
2. 将 `plugin.json`、`README.md`、`README.zh-CN.md` 中的 `YOUR_GITHUB_USERNAME` 替换为你的 GitHub 用户名后提交推送：
   ```bash
   git add -A
   git commit -m "chore: set github repository url"
   git remote add origin https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git
   git push -u origin main
   git tag v2.0.0 && git push origin v2.0.0
   ```
   推送后 GitHub Actions 将在 Ubuntu / macOS / Windows × Node 18 / 20 / 22（9 组矩阵）自动验证 `npm test`、`npm run backtest` 与 `npm run doctor`。

---

## 许可证

[MIT](LICENSE)
