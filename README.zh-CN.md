# agy-self-evolve（Google Antigravity 纯白板自进化插件）

[English](README.md) | 简体中文

一个面向 **Google Antigravity** 的**纯白板、零守护进程、跨平台自进化记忆与技能合成插件**。

不同于越写越长且容易过时的静态 `AGENTS.md` / `CLAUDE.md`，也不同于后台乱改配置导致上下文腐烂（Context Rot）的自动记忆插件，`agy-self-evolve` 出厂即为干净空白底座：每个安装它的人都能从零开始，随着自己每天聊天、纠错、排障，让插件自动摸清**他自己的编程偏好与高频套路**，并在经过本人确认后沉淀为精简规则、可复用技能（`SKILL.md`）、命令行工具或防呆拦截门禁。

---

## 核心特性

1. **出厂纯白板，千人千面动态进化**：
   - 预置空白 `rules/AGENTS.md` 模板，不强加作者个人偏好；
   - 新用户可用 `/evolve init` 一键从电脑上已有的 `CLAUDE.md` / `.cursorrules` / `.windsurfrules` 导入习惯，也可以完全零配置直接开始日常对话；
   - 除中英双语显式偏好识别外，内置**去噪语义骨架提取**，能自动发现每个用户自己最常重复的专属工作流（无需提前写死关键词）。
2. **中英双语子句级去噪**：
   - 自动按标点与连词切分长句，过滤“一次性 / 先不要 / 暂时 / just this once / for now”等局部临时指令，避免把权宜之计写进永久规矩。
3. **双信任域隔离与防注入清洗**：
   - 严格区分用户亲口输入（`user_utterance`）与终端命令排障轨迹（`untrusted_tool_trace`），自动屏蔽同命令 TDD 红绿灯噪音，并拒入含密钥或 `curl ... | sh` 外联管道的危险命令。
4. **零模型 Token 提醒与硬预算护栏**：
   - 只有同一模式在至少 `2` 个会话累计出现满 `3` 次时，才在下次启动会话通过 `metadata.user_markdown` 在界面展示一行提示（大模型侧严格 `0` Token 消耗）；
   - 通过 `evolve_cli.mjs` 强制锁死常驻规则 `< 4,000 Bytes` 上限，支持 `--supersedes` 旧规替换、`undo` 一键回滚、屏蔽误报与跨设备导出导入。
5. **纯 Node 零依赖，免锁兼容沙盒**：
   - 仅依赖 Node.js 标准库（`>= 18.18.0`），使用纯 UTF-8 `.jsonl` / `.json` 存储，彻底规避 SQLite WAL 在受限沙盒内的文件锁报错。

---

## 一行命令安装

### macOS / Linux

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git ~/.gemini/config/plugins/agy-self-evolve
```

### Windows (PowerShell)

```powershell
git clone https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git "$env:USERPROFILE\.gemini\config\plugins\agy-self-evolve"
```

安装后可在插件目录运行健康检查与自测：

```bash
node scripts/evolve_cli.mjs doctor
npm test
```

> **提示**：如果你使用 `nvm` / `fnm` 等版本管理器导致桌面端 GUI 启动钩子时找不到 `node`，在安装目录下执行一次 `node scripts/evolve_cli.mjs doctor --fix-node` 即可将本机 `node` 绝对路径绑定到本地 `hooks.json`。

---

## 常用指令一览

| 指令 | 作用 |
|---|---|
| `/evolve init` | 首次引导：扫描导入已有规则文件，或通过 3 个简短问题初始化。 |
| `/evolve` | 审阅跨会话成熟的使用偏好与排障线索，经确认后铸造规则/技能/脚本/门禁。 |
| `/evolve status` | 查看 `rules/AGENTS.md` 字节占用、账本统计与备份快照数量。 |
| `/evolve undo` | 一键回滚最近一次对 `rules/AGENTS.md` 的修改。 |
| `/evolve export` / `import` | 打包导出或在新电脑导入个人规则与已沉淀记录。 |

---

## 如何发布到你的 GitHub 仓库

仓库已完成标准化构建与本地 `main` 分支初始化，按以下 3 步即可公开发布：

1. **在 GitHub 网页新建空仓库**：
   登录 GitHub，新建一个公开仓库命名为 `agy-self-evolve`（**不要**勾选 Add README / .gitignore / License，保持完全空库）。
2. **替换仓名占位符并推送**：
   在本地仓库目录执行（把 `YOUR_GITHUB_USERNAME` 换成你的真实 GitHub 用户名）：
   ```bash
   # 将 plugin.json、README.md、README.zh-CN.md 中的 YOUR_GITHUB_USERNAME 替换为你的用户名并补充提交
   git add -A
   git commit -m "docs: set repository url"
   git remote add origin https://github.com/YOUR_GITHUB_USERNAME/agy-self-evolve.git
   git push -u origin main
   ```
3. **打上正式版本号标签（可选但推荐）**：
   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```
   推送后 GitHub Actions（`.github/workflows/ci.yml`）会自动在 Windows / macOS / Linux 三端跑通全部 `npm test` 与 `npm run doctor`。

---

## 许可证

[MIT](LICENSE)
