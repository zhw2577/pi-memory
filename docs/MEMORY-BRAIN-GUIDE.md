# 主脑（Memory Brain）与卫星端（Satellite）统一共享记忆手册

本文档说明如何以一台主机作为 **主脑（Memory Brain）**，并让多台 **卫星端（Satellite）** 通过 SSH 实时共享同一份 **Pi / Codex / Antigravity（`agy` CLI 与 Orca）** 记忆库与 `qmd` 语义索引。

> 若只需英文速览，见 [codex/README.md](../codex/README.md)。

---

## 一、架构总览

```text
                    +-------------------------------------------+
                    |           主脑（Memory Brain）            |
                    |  ~/.agent-memory/   (唯一 Markdown 真源)  |
                    |  ~/.cache/qmd/      (SQLite + 向量索引)   |
                    |                                           |
                    |  [sshd 常驻开机自启]                      |
                    |     └─ 按需拉起原生 node memory-mcp.mjs   |
                    |     └─ .memory-write.lock 跨进程并发锁    |
                    |     └─ 单实例 index-worker 合并更新索引   |
                    +---------------------+---------------------+
                                          ^
              +---------------------------+---------------------------+
              | localhost (直接调用)                                  | SSH stdio 管道 (ssh -T)
              v                                                       v
+---------------------------+                           +---------------------------------+
|   主脑本地 Agent 宿主     |                           |       卫星端（Satellite）        |
| - Pi (index.ts)           |                           | 零 qmd / 零模型 / 零文件同步    |
| - Codex (MCP + Hook)      |                           | - Antigravity / Orca 本地工作区 |
| - Antigravity / Orca      |                           | - Codex CLI / App               |
|   (含共享/配对远程工作区) |                           | - Pi (agent-memory-ssh.ts)      |
+---------------------------+                           +---------------------------------+
```

### 为什么不是常驻 MCP 守护进程？
- **系统服务常驻**：主脑开机自启的是系统原生 `sshd`（不依赖终端或桌面登录）。
- **记忆 MCP 按需启停**：无论是主脑本地会话还是卫星端通过 `ssh -T` 连入，都是在每次会话需要时现场启动轻量 `node` 进程运行 `memory-mcp.mjs`，会话结束即自动退出——平时零内存占用、无常驻进程假死重启问题。
- **并发与来源可追溯**：多个宿主或主脑 + 多台卫星端同时写入时，统一由主脑的 `.memory-write.lock` 串行化并原子替换，同时由后台单实例 `index-worker.mjs` 合并触发 `qmd update -> embed` 与 6 小时周期清理；写入条目的来源标签会自动区分 `[a<hash7>]`（Antigravity）、`[c<hash7>]`（Codex）与 `[p<hash7>]`/8 位 ID（Pi）。

---

## 二、敏感配置与 `.env` 脱敏规范

本仓库为公开项目，**严禁在任何受 Git 跟踪的文件或提交记录中写入个人用户名、内网/公网 IP、真实主机名、SSH 别名或凭据**：

- 仓库根目录提供了模板 [.env.example](../.env.example)。
- [.gitignore](../.gitignore) 已忽略 `.env`、`.env.*`（保留 `.env.example`）以及全部构建产物目录（`codex/dist/`、`agy/dist/`、`remote/*/dist/`）。
- 需要覆盖本机路径或默认 SSH 别名时，仅在**本机或卫星端本地**复制并修改 `.env`：

```bash
cp .env.example .env
```

---

## 三、主脑（Memory Brain）部署与自检

主脑需要 **Node.js >= 22.19**、全局可用 `qmd`、`sshd` 服务，以及你打算使用的 Agent 宿主。

### 1. 构建与本地自检

```bash
git clone <your-pi-memory-repo-url> pi-memory
cd pi-memory
npm ci --ignore-scripts
npm run build
npm run build:codex
npm run lint
npm run test:codex
```

> 若主脑将 Antigravity 插件安装在非默认目录，可先在主脑本地创建 `.env` 并设置 `AGY_PLUGIN_DIR=/path/to/plugins/agent-memory`，`npm run build:codex` 会自动展开 `agy/dist/mcp_config.json` 中的绝对路径。

### 2. 初始化或复用共享记忆目录与 `qmd`

默认公共目录为 `~/.agent-memory/`（也可通过环境变量 `AGENT_MEMORY_DIR` 指定）。确保 `qmd` 的 `pi-memory` 集合指向该目录：

```bash
mkdir -p ~/.agent-memory/daily ~/.agent-memory/recovery
qmd collection add ~/.agent-memory --name pi-memory
qmd context add / "Curated long-term memory: decisions, preferences, facts, lessons" -c pi-memory
qmd context add /daily "Daily append-only work logs organized by date" -c pi-memory
qmd embed
```

### 3. 安装主脑三端宿主插件

1. **Antigravity（`agy` CLI & Orca 会话）**：将构建产物 `agy/dist/` 完整复制（注意使用实体目录拷贝，不要用失效链接）到 `~/.gemini/config/plugins/agent-memory/`。完成后用 `agy plugin list` 确认状态为 `enabled`。
2. **Codex**：
   - 在主脑仓库根目录构建后，首次用 `codex plugin marketplace add .` 注册本地市场，再用 `codex plugin add codex-memory@pi-memory-local` 安装或更新。卫星端使用安装器生成的 SSH 市场，不要改用主脑插件。
   - **主脑与卫星端都需要核验**：打开官方 `codex`，选择启动提示中的 `Review hooks` 或输入 `/hooks`，进入 `SessionStart`，选中来源为 `codex-memory@pi-memory-local` 的 `Loading shared memory`。核对命令与来源，只有该项为新建或变更且确认可信时才按 `t`；不要在事件列表按 `t` 批量信任。已信任则无需重复操作。
   - 新开实际使用的 Codex 会话（Orca 用户新建 Chat Tab），确认无 Hook 错误，并询问「不要调用工具，仅根据启动上下文，报告是否收到共享记忆，只列通用区块标题，不输出正文」。确认出现实际记忆区块（例如 `SCRATCHPAD`、`MEMORY.md`）。`hooks/list`、MCP 可用或安装成功都不能证明已注入。
   - 在 `~/.codex/config.toml` 配置 `[mcp_servers.agent_memory]` 指向上述目录下的 `scripts/memory-mcp.mjs --harness codex`，并保持 `[features]` 中 `hooks = true`、`memories = false`。
3. **Pi**：保持共享记忆目录可用（`AGENT_MEMORY_DIR` / `PI_MEMORY_DIR` 或目录联接），并将仓库根目录最新的 [index.ts](../index.ts) 同步到本机 `pi-memory` 扩展目录，使 Pi 复用相同的写锁与秘密校验。

### 4. 开启主脑 SSH 服务与免密公钥

- 确认主脑 `sshd` 已启动且设为开机自启，并将各卫星端的 SSH 公钥写入主脑对应用户的 `~/.ssh/authorized_keys`。
- 确认通过非交互 SSH 可以直接调到 `node`（>= 22.19）与主脑脚本；在**卫星端**执行自检应能打印主脑的 Node 版本：

```bash
ssh -T -o BatchMode=yes <memory-brain> "node -v"
```

---

## 四、卫星端（Satellite）一键接入指南

卫星端**不需要**安装 `qmd`、向量模型或维护本地 Markdown 记忆库，也**不需要**运行 `npm install` 或构建命令，只需有 **Node.js >= 20**、`/usr/bin/ssh` 与能免密直连/经跳板连接主脑的 SSH 配置。

### 1. 配置卫星端 `~/.ssh/config`（通用示例）

按你的网络拓扑二选一（请把占位符替换为你自己的主机信息，不要提交到仓库）：

```sshconfig
# 场景 A：局域网 / Tailscale / VPN 直连主脑
Host memory-brain
  HostName <BRAIN_HOST_OR_IP>
  User <BRAIN_USER>
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes

# 场景 B：在外通过跳板机反向隧道连接主脑
Host brain-jump
  HostName <JUMP_HOST_OR_IP>
  User <JUMP_USER>
  IdentityFile ~/.ssh/id_ed25519

Host memory-brain
  HostName 127.0.0.1
  Port <REVERSE_TUNNEL_PORT>
  User <BRAIN_USER>
  ProxyJump brain-jump
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
```

### 2. 拉取仓库并运行安装器

在卫星端克隆（或 `git pull` 更新）本仓库后直接运行：

```bash
git clone <your-pi-memory-repo-url> pi-memory
cd pi-memory
bash remote/install-satellite.sh <memory-brain>
```

也可以在本机创建一个 `.env`（复制自 `.env.example`）填入 `AGENT_MEMORY_SSH_TARGET=<memory-brain>` 后直接无参数运行：

```bash
cp .env.example .env
# 在 .env 中填入 AGENT_MEMORY_SSH_TARGET=<memory-brain>
bash remote/install-satellite.sh
```

> **如果不方便在卫星端克隆完整仓库**，也可直接用单条 SSH 管道从主脑已暂存好的客户端目录拉取并安装（路径按主脑实际用户目录调整）：
> `mkdir -p ~/.agent-memory-remote && ssh <memory-brain> "tar -cf - -C <BRAIN_CLIENT_STAGE_DIR> ." | tar -xf - -C ~/.agent-memory-remote && bash ~/.agent-memory-remote/install-mac.sh <memory-brain>`

### 安装器会自动完成什么？

1. **`[0/4]` 自动探测主脑脚本路径**：通过 `ssh -T <memory-brain> node` 无引号 stdin 探测主脑上已部署的 `memory-mcp.mjs` 所在目录（无需硬编码任何用户名路径；也可用 `--remote-scripts-dir <path>` 或 `.env` 显式指定）。
2. **`[1/4]` 安装前联调自检**：通过 `ssh -T` 实测远程快照抓取与 MCP `initialize` + `memory_status` 握手，确认主脑可写可用后才修改本机配置（离线预配置可加 `--skip-verify --remote-scripts-dir <path>`）。
3. **`[2/4]` Antigravity & 卫星端本地 Orca 工作区**：安装 `~/.gemini/config/plugins/agent-memory/`（MCP 命令通过 `/usr/bin/ssh` 连回主脑；`SessionStart` 使用纯 POSIX `/bin/sh` 包装器 `session-start-ssh.sh`，GUI 应用启动不依赖 Homebrew PATH）。
4. **`[3/4]` Codex**：备份并更新 `~/.codex/config.toml`（写入 `[mcp_servers.agent_memory]`、开启 `hooks = true`、关闭 `memories = false`），有 CLI 时通过官方命令注册 SSH 插件；无 CLI 时只预置配置和缓存，安装 CLI 后需重跑安装器。脚本不代授权，需按上文 `/hooks` 步骤核验，并新开会话确认注入。
5. **`[4/4]` Pi**：安装 `~/.pi/agent/extensions/agent-memory-ssh.ts`（注册同名 7 个原生记忆工具，单会话复用持久 SSH MCP 通道，并在 `before_agent_start` 注入主脑快照）；若卫星端此前装过本地冲突包 `npm:pi-memory`，会自动备份并在 `~/.pi/agent/settings.json` 中移除。

---

## 五、接入后三端验证清单

安装完成后，按下面顺序在卫星端实测一次闭环：

1. **Antigravity / Orca 本地会话**：
   - 执行 `agy plugin list` 确认 `agent-memory` 已启用（1 skill, 1 MCP server, 1 hook）。
   - 在卫星端 Orca 本地目录新建会话，运行 `memory_status` 确认指向的是主脑 `~/.agent-memory` 且 `qmd` 就绪；再写入/检索一条测试记忆，最后用 `memory_forget` 清理。
2. **Codex**：
   - 打开本地 `codex` 会话，确认启动上下文里带有 `Remote memory directory (via SSH)`，且 `memory_search` / `memory_read` 可直接读取主脑最新内容。
3. **Pi**：
   - 启动本地 `pi`，确认能看到 `## Memory` 主脑快照，调用 `memory_status` 正常返回。
4. **出门断网 Fail-open 验证**：
   - 临时断网或把 `~/.agent-memory-remote/config.env` 中的 `SSH_TARGET` 改为不可达别名后新开任意三端会话：应在 4–6 秒超时内正常启动，不被卡死，并在 `client.log` 留下失败摘要（验证后记得改回）。

---

## 六、日志位置与排障速查

### 主脑侧（Memory Brain）
- **隐私安全审计日志**：`~/.agent-memory/.index-state/mcp.jsonl`（单文件达 `2 MiB` 自动轮转为 `mcp.jsonl.1`）
  - 记录事件：`mcp_init`、`tool_call`（工具名、来源 `agy`/`codex`/`pi`、传输通道 `local`/`ssh`、耗时、安全字段 `target`/`mode`/`action`/`indexStatus`）、`rpc_error`、`session_start`、`index_maintenance`。
  - **隐私保护**：绝不落盘 `content`、`query`、`text`、`match`、`reason` 等记忆正文。
- **后台索引任务日志**：`~/.agent-memory/.index-state/<uuid>.json` 与 `<uuid>.log`
  - 每 6 小时定期维护时自动清理超过 7 天（或超出 200 份）的旧任务文件，保留 `mcp.jsonl` 与 `last-cleanup.json`。
- **SSH 服务端日志**：Windows 在事件查看器 `Applications and Services Logs -> OpenSSH -> Operational`；Linux/macOS 查看 `sshd` 系统日志。

### 卫星端（Satellite）
- **降级与断连日志**：`~/.agent-memory-remote/client.log`（自动裁剪至最近几百行或 `256 KiB` 轮转为 `client.log.1`）
  - 记录 `session-start-snapshot` 超时/异常、`mcp-disconnect` 与 `tool-error`，同样不记录任何记忆正文。

### 常见问题速查

| 现象 | 排查方式 | 常见原因与解决 |
|---|---|---|
| `ssh -T ... node -v` 失败或被要求输入密码 | 确认 `BatchMode=yes` 可免密登录 | 公钥未加入主脑 `authorized_keys`，或 JumpHost 隧道未建立 |
| 卫星端找不到主脑的 `node` | 运行 `ssh -T <brain> "node -v"` 查报错 | 主脑非交互 SSH PATH 未包含 Node 安装目录，需把 Node 目录加入系统级 `PATH` |
| 卫星端 Orca 本地会话未注入记忆 | 查看 `~/.agent-memory-remote/client.log` | 网络超时 / `ssh` 配置别名不可达；Fail-open 机制已静默放行启动 |
| `memory_search` 报集合路径不匹配 | 在任一宿主跑 `memory_status` | 主脑 `qmd collection` 路径与当前 `AGENT_MEMORY_DIR` 不一致，需重新对齐集合路径 |
| Codex 新建会话未看到启动上下文 | 确认 `~/.codex/config.toml` | 检查 `[features] hooks = true`、`memories = false`，并通过 `codex` CLI/UI 信任插件 hook |

---

## 七、升级与一键回滚

### 升级
- **主脑（一条命令，自动识别本机装了哪些 agent）**：`git pull` 后在仓库根目录运行
  ```bash
  npm run deploy:brain                      # 构建 + 自检本机有哪些 agent + 只对检测到的 agent 做集成
  npm run deploy:brain -- --dry-run         # 只检测并打印计划，不改任何东西
  npm run deploy:brain -- --only codex,pi   # 只处理指定 agent（仍需检测到；加 --force 可强制）
  npm run deploy:brain -- --skip-build --skip-kit --skip-pi   # 跳过某些步骤
  ```
  脚本 [codex/deploy-brain.mjs](../codex/deploy-brain.mjs) 先检测（命令在 PATH 里，或它的配置目录存在），再逐个集成，某个 agent 失败不影响其它，最后汇总并用退出码反映结果：

  | agent | 检测依据 | 集成动作 |
  |---|---|---|
  | Antigravity（`agy`） | `agy` 命令或 `~/.gemini` | 把 `agy/dist` 的**内容**同步进插件目录（不会再出现嵌套 `dist/`），按本机路径重新生成 `mcp_config.json`，实测 `session-start` 并检查 `agy plugin list` |
  | Codex | `codex` 命令或 `~/.codex` | 先备份 `config.toml`；**通过 Codex 自己的流程**重装插件；把 `[mcp_servers.agent_memory]`、`[features]` 对齐到已部署的脚本（幂等，已正确则不改）；`needs-action` 表示请通过官方 `/hooks` 检查单项授权并用新会话验证，脚本不写信任状态 |
  | Pi | `pi` 命令或 `~/.pi/agent` | 若已装 `pi-memory` 包则同步 `index.ts`，并检查 Pi 的记忆目录是否就是共享目录；未装则提示先执行 `pi install npm:pi-memory`，不会擅自联网安装 |

  另外还会把卫星端安装包暂存到固定目录供 Mac 通过 SSH 拉取。以后新增 agent，只要在脚本的 `AGENTS` 列表里加一项（`detect` + `integrate`）。
  > **不要手动把文件复制进 Codex 插件缓存**：Codex 会记录插件内容指纹，内容变了而钩子没重新信任，下个会话就会报 `plugin contents changed; hook approval required`。
  机器相关的路径（Antigravity 插件目录、Pi 包路径、`AGY_BIN`/`CODEX_BIN`/`PI_BIN`、卫星端安装包暂存目录等）可在本机 `.env` 覆盖，见 [.env.example](../.env.example)。
- **卫星端**：`git pull` → `bash remote/install-satellite.sh <memory-brain>`（会先自动备份旧配置到 `~/.agent-memory-remote/backups/`）。

### 卸载 / 回滚
- **卫星端一键还原**：
  ```bash
  bash remote/uninstall-satellite.sh
  # 或在未留存仓库时直接运行：
  bash ~/.agent-memory-remote/uninstall-mac.sh
  ```
  会自动移除卫星端三端插件/配置、恢复原有 `npm:pi-memory` 设置，并**完全保留主脑记忆数据与历史备份**。
- **主脑回滚**：从主脑插件备份目录还原宿主配置即可，切勿删除 `~/.agent-memory/`，以免丢失更新的记忆内容。
