# dsh-terraria — Terraria AgentBridge × DeepSeek Harness

让 DSH 里的 AI 用小鲸鱼的方式活在泰拉瑞亚里：**只读**游戏状态、提交**玩家级短操作**、写**调查手记 / 鲸鱼日记**、用**工具台**读环境与背包。
不是作弊面板：所有动作都走真实输入（按键/鼠标瞄准），模式升降只能由游戏内 `/agentbridge mode ...` 决定。

仓库内部分成四个相对独立的模块（`modules/` 下各自成目录，彼此不互相引用）：

| 模块 | 目录 | 职责 |
|---|---|---|
| ① 游戏接入与控制 bridge | `modules/bridge/` | 文件桥协议、MCP 工具、闸门/租约/会话/预检；只做「游戏怎么接进来、怎么控制」 |
| ② AI 角色互动 | `modules/interaction/` | 调查手记、鲸鱼日记、工具台（角色视角的内容与状态组装） |
| ③ 游戏资料查询 | `modules/gamedata/` | 离线资料包（物品/配方/怪物/掉落/维基页）查询，`terraria_lookup` |
| ④ 模组排错机制 | `modules/diagnostics/` | 读桥接目录日志/状态，自动生成带解释的排错报告，`terraria_diagnose` |

> 本文件是本仓库唯一的文档（原 `docs/` 的多份计划、实验记录、设计稿已提纯到这里；原件归档在工作区 `归档/旧文档/`）。

---

## 1. 快速开始

1. 装好 **tModLoader 1.4.5-dev**（Steam 登录运行），构建并启用 `AgentBridge145` 模组（见 §3）。**只支持 tModLoader 版**：Steam 最新版泰拉瑞亚走云存档，模组只能加载在 tModLoader 上，本仓库不面向 Steam 本体。
2. 用 DSH 插件管理器安装本目录（DSH bundle），确保 `@deepseek-ai/dsh-mcp-client` 可用（见 §4）。
3. 进游戏世界 → 调 `mcp__terraria__terraria_status` 确认 `connected=true`、`mode=PLAY`、`paused=false`。

---

## 2. 版本矩阵与前置条件

| 组件 | 版本 / 要求 | 说明 |
|---|---|---|
| DeepSeek Harness | `^0.3.0-rc.5`（开发验证：0.3.0-rc.5） | `package.json` 的 `engines.dsh` 声明；`cordis.patch.yml` 用 `!!js` 表达式（官方 loader 支持） |
| 随 DSH 的 Node | DSH 自带运行时（开发机 24.22.3），或系统 Node ≥ 22 | `cordis.patch.yml` 默认用 `DSH_NODE_EXECUTABLE`；子进程用 `ELECTRON_RUN_AS_NODE=1` |
| tModLoader | **1.4.5-dev**（开发验证 `1.4.5.8+9999.0\|2026.10\|1.4.5\|dev`，2026-12-17 构建，Steam buildid 27477373） | 模组用了 1.4.5 API；1.4.4 装不了 |
| 泰拉瑞亚本体（Steam 最新版） | **不支持 / 不需要** | Steam 最新版本体走云存档；所有模组都只能跑在 tModLoader 上。本仓库只针对 tModLoader 1.4.5-dev；tModLoader 存档在本地（默认 `%USERPROFILE%\Documents\My Games\Terraria\tModLoader`），与本体云存档互不相干 |
| .NET | 编译：系统 **.NET SDK 9+**（验证 9.0.205）；打包/运行：tModLoader 自带 `dotnet`（10.0.0） | `scripts/tml.mjs` 自动分用：编译找 `dotnet --list-sdks` 非空的 SDK（可用 `TERRARIA_DOTNET_SDK` 指定），打包/启动用 `tModLoader/dotnet/dotnet.exe` |
| Steam | 运行且已登录 | 否则 tModLoader 直接报 `Please ensure Steam is logged in and running.` |
| 系统 | Windows 10/11 x64 | 脚本按 Windows 写；游戏本身跨平台 |

### 需要的 DSH 对话权限与环境设定

- **安装**：插件管理器 `install_bundle` 本地目录需要 **danger-full-access**（或按提示审批）。
- **运行时权限**：在 Windows 上，DSH 的 `workspace-write` 沙箱会拦截 Node 子进程的命名管道 → `spawn EPERM`。**实测需要 `danger-full-access`，或使用 Native Bash 预设**；否则 MCP stdio 子进程起不来、`bridge.test.mjs` 用例 2 会挂住。
- **游戏内权限**（属于模组，不是 DSH）：PLAY 模式只能执行白名单动作，`terraria_control` 只提供 `pause/resume/stop/clear`，**不能**切模式、传送、无敌、刷物品、`smite` 等。
- **环境变量**（可选；在 DSH 进程环境里设置，或改 `cordis.patch.yml`）：
  - `TERRARIA_AGENTBRIDGE_DIR` — AgentBridge 桥接目录绝对路径（自定义 `-tmlsavedirectory` 时必须设；默认自动探测 `%USERPROFILE%\Documents\My Games\Terraria\tModLoader\AgentBridge` 与 `%USERPROFILE%\My Games\...\AgentBridge`）。
  - `DSH_TERRARIA_SERVER_MJS` — `server.mjs` 绝对路径（bundle 没装在 profile 的 `node_modules` 里时用）。
  - `DSH_TERRARIA_NODE` — Node 可执行文件（默认 `DSH_NODE_EXECUTABLE`，再退 `node`）。

### 建议配套的 DSH 插件（不是本 bundle 内嵌）

| 插件 | 必需? | 用途 |
|---|---|---|
| `@deepseek-ai/dsh-mcp-client` | **必需** | 本 bundle 通过它在 `cordis.patch.yml` 里挂 `terraria` MCP server（stdio） |
| `dsh-bash-native` | 建议 | Native Bash 预设：跑单测/构建脚本，绕过上面说的 spawn 限制 |
| `dsh-windows-mcp` | 可选 | 桌面操作（OS 键鼠、窗口截图）；PLAY 模式本身不依赖它 |

---

## 3. 构建与安装模组（tModLoader 侧）

模组源码在本仓库 `mod/AgentBridge145/`（不再放 `ModSources`，避免双份漂移）。`scripts/tml.mjs` 自动探测 Steam 库里的 tModLoader，**没有任何本机硬编码路径**：

```bash
# 1) 关闭 tModLoader 游戏（覆盖 .tmod 时游戏占用会失败）
# 2) 编译 + 打包（.tmod 落在 <savedir>/Mods/）
node scripts/tml.mjs build \
  --tmodloader "<SteamLibrary>/steamapps/common/tModLoader" \
  --savedir   "<你的 tModLoader 存档目录>"
# 3) 可选：直接安装到某个 savedir（复制 .tmod 并确保 enabled.json 含 AgentBridge145）
node scripts/tml.mjs build --savedir "<savedir>" --install "<目标 savedir>"
# 4) 启动（Steam 必须已登录）
node scripts/tml.mjs run --tmodloader "<...>/tModLoader" --savedir "<savedir>"
```

也可用环境变量 `TMODLOADER_PATH` / `TMODLOADER_SAVEDIR` 代替 `--tmodloader` / `--savedir`。

脚本做的事：
1. 用系统 **.NET SDK** 编译：`dotnet build -c Release -p:BuildMod=false -p:NuGetAudit=false -p:tModLoaderSteamPath=<tmod> -p:Net10Dir=<tmod>/dotnet/shared/Microsoft.NETCore.App/10.x/`（`DOTNET_CLI_HOME/APPDATA/NUGET_PACKAGES/TMP/TEMP` 指到 `<savedir>/_buildenv/`）。tModLoader 自带的 `dotnet` 只有运行时、没有 SDK，不能直接 `build`。
2. 用 tModLoader 自带 `dotnet` 跑 `tModLoader.dll -server -build <modDir> -eac <bin/Release/AgentBridge145.dll> -tmlsavedirectory <savedir>` 打包 `.tmod`。
3. 写 `enabled.json`；`--install` 时复制到目标 `Mods/`。

游戏内：`Mods` 菜单里启用 **AgentBridge**（`AgentBridge145`），进世界后桥接目录会写 `hello.json` / `state.json`（默认在 `Documents/My Games/Terraria/tModLoader/AgentBridge/`，存档目录可由 `-tmlsavedirectory` 改）。

---

## 4. 安装 DSH bundle

- 用 DSH 插件管理器安装本目录（`plugin_manager install_bundle`），它会把本包放入 profile 的 `node_modules` 并激活 `cordis.patch.yml`。
- `cordis.patch.yml` 会 `insert` 一行 `@deepseek-ai/dsh-mcp-client`（`serverName: terraria`，stdio，`failOnStartupError: true`）。server 路径由表达式在运行时解析：`DSH_TERRARIA_SERVER_MJS` → `$DSH_PROFILE_DIR/node_modules/{dsh-terraria,@bluefish/dsh-terraria}/server.mjs` → `$DSH_HOME/profiles/$DSH_PROFILE/node_modules/...`。
- 若手工把目录放进 profile，请确保 DSH 重启后加载到 patch；`serverName` 冲突时改 `cordis.patch.yml` 里的 `serverName`（工具前缀会随之变成 `mcp__<serverName>__*`）。
- 验证：`terraria_status` 返回 `connected=false` 表示模组没写状态 / 桥接目录不对；`paused=true` 或 `mode=LEARNING` 时不执行动作；暂停后必须在**游戏内人工确认**才能恢复（输入 `/bridge resume`，或在游戏键位里自己给 `PauseAI` 绑一个键），控制器发出的 `resume` 会被模组以 `rejected: resume requires in-game human confirmation` 拒绝。

---

## 5. 提供的工具（11 个）

| 工具 | 作用 |
|---|---|
| `terraria_status` | 只读：角色/世界/暂停与学习状态、队列、最近任务与回执；附 `env`（Terraria/tModLoader/模组/协议版本）、`notebook` 计数、`diary` 提醒、事件环 `eventSeq/events`（传 `sinceEventSeq` 取增量，`eventsTruncated=true` 表示你漏看了被挤掉的事件） |
| `terraria_control` | `pause` / `stop` / `clear` 有效；`resume` 仅请求，模组拒绝自动恢复（须游戏内 `/bridge resume` 或自行绑定的 `PauseAI` 键人工确认）；**不能**切 PLAY/LEARNING/DEV |
| `terraria_do` | 提交 1–24 条 PLAY 白名单动作，阻塞等待任务结果（默认 15s、最多 50s）；发送前本地结构预检，`dryRun:true` 只预检并返回游戏快照、不写文件不占租约；返回带本次任务期间的新事件 `events/eventsTruncated` 与 `wallMs`，附 `diaryReminder`（只提醒不拦动作）；超时即释放租约，模组 TTL 到期自动暂停并停止任务。轮询会按 `state.tick` 实测游戏 tick 速率：低于 60 tick/s 时墙钟预算按 `60/tps` 放大（最多 4 倍），避免慢机器上误判超时导致安全暂停 |
| `terraria_task` | 只读查询任务与回执（含 `risk`、`elapsedMs`、`elapsedTicks`、任务 `wallMs`）与当前事件环，不续租 |
| `terraria_actiontree` | 动作树（模块①）：`list` 列出内置与自定义动作模板（名字/说明/参数）；`run` 用 `name` + `params` 展开成玩家级 ops 后走和 `terraria_do` 完全相同的校验/租约/回执流程，`dryRun:true` 只展开不执行。内置树：`walk-to / climb-rope / move-cursor / use-tile / heal / pickup / select-attack / craft / say`；自定义树写在项目根 `actiontrees.json`（`steps` 支持 `"$参数名"` 替换与 `{"tree":名字,"params":{...}}` 嵌套） |
| `terraria_notebook` | 调查手记（存桥接目录 `notebook.json`，模组不读写）：`list`/`get`/`add`/`update`；三态 `guess`/`confirmed`/`refuted` + 证据（回执编号/观测，不存截图）+ `history` + claim 去重；写入要求 `connected=true` |
| `terraria_diary` | 鲸鱼日记（`diary.jsonl`，每游戏日一条）：`write`/`list`/`get`；`events` 1–5 条 + `feeling` + `keep`；同日再写被拒；可 `day` 补写过去某天（`late:true`）；天黑未写只在返回里提醒，不拦动作，补写后提醒消失 |
| `terraria_toolbench` | 只读工具台：`run` + `section` = `overview` / `info` / `location` / `time` / `inventory` / `tools` / `storage` / `kills` / `map` / `env`；数据来自 `state.json` + 模组写的 `toolbench.json`，带 `tick/ageMs` 新鲜度 |
| `terraria_learn` | 学习回放（只读 `learn.jsonl`，不产生游戏动作）：`summary` 会话一览与统计；`paths` 把 LEARNING 模式录下的真实玩家输入切段成「动作路径」（向右走/向左走/跳跃/使用物品攻击/右键交互/下蹲/静止，按 tick 连成段，动作或手持物切换、断档 >40 tick 切开；可按 `session` 过滤、`limit` 取最近 N 段）；`sync` 写成桥接目录的 `learned-paths.json` 与 `learned-paths.md` |
| `terraria_lookup` | 游戏资料查询（模块③，离线资料包，不联网）：`query` + `kind` = `auto` / `status` / `item` / `recipe` / `npc` / `drops` / `page` / `title`；物品中英文名/内部名/数字 ID 都能查，返回配方（中文维基 cargo + crafting-data 英文数据合并）、用途、掉落、缓存页与标题搜索；`kind=status` 列数据包文件与条数 |
| `terraria_diagnose` | 模组排错（模块④，只读诊断）：`section` = `overview` / `checks` / `files` / `logs` / `explain` / `all`；读 `hello/state/heartbeat/cmd/ack/audit/diag/learn/toolbench` 生成检查项（`BRIDGE_NOT_RUNNING`、`GAME_PAUSED`、`HEARTBEAT_STALE`、`CMD_UNACKED`、`AUDIT_MALFORMED`、`DIAG_EVENTS` 等）与解释（暂停原因/失败 reason/错误码），`writeReport:true` 落盘 `diagnose-report.md/.json` |

> 模块③数据包默认在 `../wiki-data`（相对 `dsh-terraria`），可用环境变量 `TERRARIA_WIKIDATA` 覆盖；模块④默认读 `TERRARIA_AGENTBRIDGE_DIR` 或 `Documents/My Games/Terraria/tModLoader/AgentBridge`。

**动作白名单**：`wait, walk, jump, climb, cursor, click, goto, mine, attack, select, heal, pickup, place, craft, say`（共 15 个）。
`climb{ms}` 只按“上”键攀爬附近绳梯，不跳不离开绳。
`cursor{x,y,ms}` 把游戏内虚拟鼠标指针移到方块 (x,y) 上并停住（`Main.mouseX/Y`，只影响游戏内，不动系统光标）；`click{x,y,button,ms}` 先在 (x,y) 上按住 `button`（`right`=使用方块：开关门/开箱/坐下等 `controlUseTile`，`left`=使用手持物 `controlUseItem`），默认 `button=right`、`ms=90`。两者都在物理更新前由 `SetControls` 注入，和玩家自己按鼠标同一条游戏逻辑。
`attack` 的目标选择同时包含敌对 NPC 与 critter（`damage<=0` 但 `catchItem>0` 的兔子/松鼠等也能被瞄准），但伤害仍按武器本身修正走游戏原生结算。
不支持传送/无敌/生成物品等开发者动作。

**回执语义**：`done` 只表示脚本走完；是否挖到/走到/爬到/拾取到，要读每条回执的 `status`、`reason` 与 `evidence.checks`。`jump`/`climb` 的按键在同 tick 生效，需接 `wait` 或读新状态确认位移。

---

## 6. 实现结构

```
dsh-terraria/
├─ package.json            DSH bundle 清单（dsh.bundle.patch → cordis.patch.yml）
├─ cordis.patch.yml        MCP 行（!!js 便携解析 server 与 node）
├─ server.mjs              stdio MCP server（装配四模块共 11 工具；stdout 仅协议；错误作 isError 返回）
├─ actiontrees.json        自定义动作树示例（heal-and-pickup / walk-and-use），可自行增删
├─ bridge-client.mjs       兼容入口 → modules/bridge/index.mjs（旧 import 路径仍可用）
├─ notebook.mjs            兼容入口 → modules/interaction/notebook.mjs
├─ toolbench.mjs           兼容入口 → modules/interaction/toolbench.mjs
├─ modules/bridge/         ① 游戏接入与控制：protocol.mjs（ops 白名单/预检）、client.mjs（闸门/租约/会话/任务）、actiontree.mjs（动作树模板）、tools.mjs（status/control/do/task/actiontree）、index.mjs
├─ modules/interaction/    ② AI 角色互动：notebook.mjs（手记/日记）、toolbench.mjs（工具台）、learning.mjs（学习/经验）、tools.mjs、index.mjs
├─ modules/gamedata/       ③ 游戏资料查询：gamedata.mjs、index.mjs（terraria_lookup）
├─ modules/diagnostics/    ④ 模组排错：diagnose.mjs（检查/解释/报告）、index.mjs（terraria_diagnose）
├─ locale/{en,zh}.json     插件页文案（meta.detail → README.md）
├─ icon.svg
├─ scripts/tml.mjs         模组构建/打包/运行辅助（无硬编码路径）
├─ mod/AgentBridge145/     1.4.5 模组源码（AgentBridge.cs, Toolbench.cs, Pathing.cs, build.txt v0.9, …）
├─ test/                   fake-mod.mjs + notebook/toolbench/bridge/gamedata/diagnostics 五份直跑测试
└─ .gitignore
```

- **模组侧**：文件桥（`hello.json`、`state.json`、`cmd.json`、`heartbeat.json`、`ack.json`、`seq.txt`、`audit.log`、`toolbench.json`）维护 `TaskState`、逐操作 `receipts`、暂停原因与审计；校验心跳会话与递增计数，TTL 过期后暂停并停止当前与排队动作。控制操作（pause/resume/stop）也走 `cmd.json` 的 ops，回执落在 `state.json` 的 `receipts`，**没有**单独的 control 文件。模组每 tick 维护最多 80 条的事件环（`eventSeq/events`：damaged/op/task/world/paused/resumed/mode/killed/day/dusk/died/weather/event）；`Precheck` 在 `Step` 出队后按风险分级（low/medium/high/control）与 `WorldGen.InWorld(±2)` 二次校验，失败即 `rejected` + 审计 + 事件，不执行动作。
- **模组侧新增 `Diag()` 诊断事件**：`diag.jsonl` 每行 JSON（`t/real/level/code/session/mode/msg/data`），只在启动、暂停、失败/被拒回执、异常、坏包、审计损坏等关键点写；超过 2MB 轮转成 `diag.old.jsonl`。模块④的 `terraria_diagnose` 读它生成 `DIAG_EVENTS` 检查项。
- **键位对齐游戏设置**：暂停键 `PauseAI`（**默认不绑定**，`Keys.None`——F9 已被玩家用作物品栏快捷键，避免冲突）、DEV 切换 `ToggleDevMode`（默认 F8）、模式轮换 `CycleMode`（默认 V）都用 `KeybindLoader.RegisterKeybind` 注册，玩家可在游戏「设置 → 键位 → AgentBridge145」重绑；聊天/UI 里的键名用 `KeyLabel()` 读当前绑定，不再硬编码 `Keys.V`。暂停恢复同样可用 `/bridge resume`。
- **治疗走原生**：`heal` 与 `hold{keys:[quickheal]}` 设 `p.controlQuickHeal`（对齐游戏 H 键快捷治疗），不直接改 `statLife`；`select` 用 `p.selectedItem = slot` 选热键栏，不改背包槽位。
- **模组侧新增** `Toolbench.cs`（partial `Bridge` + `BridgeGlobalNPC`）：持久化 `dayNum` / 击杀 / 死亡；`ModPlayer.OnHitNPCWithItem/OnHitNPCWithProj` 记 3 秒 DPS 窗口；`GlobalNPC.OnKill` 记击杀（过滤友好/城镇/雕像/TargetDummy）；每 30 tick 宝箱快照（10 格内）；每 tick 8×16 格地图粗扫（`Main.Map[x,y].Light > 0.01`）；每 90 tick 写 `toolbench.json`（`schema:1`）。
- **控制器侧**：工具返回后不再后台续租，避免 DSH 退出后仍被驱动。
- **数据归属**：手记 `notebook.json`、日记 `diary.jsonl`、`toolbench.json` 都只落在桥接目录；模组只写 `toolbench.json`，不读手记/日记。`storage` 只列已见（10 格内）或已开的宝箱，不做透视。

### 设计约束（踩坑 → 落点）

这些都是过去调试踩出的硬约束，已落在代码里；加新 op/改协议时不要破：

- **风险分级与执行前二次校验**：`RiskName(op)` 分 low/medium/high/control（high 为 tp/god/smite/spawn/dig 等 DEV 动作，必须 `_dev`）；`Precheck` 在出队后再次检查审计损坏/暂停/`Allowed`/高风险管理/坐标世界边界，失败写 `receipt(status=rejected)`、`Audit("precheck", ...)` 并返回。回执带 `risk`、`elapsedMs`、`elapsedTicks`，任务带 `wallMs`。
- **事件环与游标**：模组最多保留 80 条事件（`eventSeq/events`）；`terraria_status(sinceEventSeq)`、`terraria_do`、`terraria_task` 返回按游标过滤的新增事件，`eventsTruncated=true` 表示中间有事件被环挤掉。控制器 `preflightOps` 在发送 `cmd.json` 前做本地结构预检（世界边界 / 暂停 / LEARNING / 死亡 / 背包快照警告），`doTask({dryRun:true})` 只预检不落盘。
- **权限闸门在模组侧，不止在控制器**：`server.mjs` 只有 15 个 PLAY 白名单动作；模组 `Allowed()` 再按审计/暂停/模式复核：PLAY 拒 DEV op 与合成输入类 op（`hold`/`use`/`dig`/`hover`），`find`/`scan`/`nav` 的 `range` 限到 40；LEARNING 只记录真实输入，不执行 `cmd.json`。PLAY 对外只暴露这 15 个玩家级动作，内部走真实输入；`hold`/`use`/`dig` 是合成输入原语，按设计在 PLAY 被拒。
- **安全暂停持久（fail-closed）**：暂停状态不被“重进世界 / 切模式 / 控制器 resume”清除；`OnWorldLoad` 与 `SetMode` 保留 `_paused/_pauseReason`；cmd `resume` 回执 `rejected: resume requires in-game human confirmation`。只有游戏内人工确认（`/bridge resume`、自行绑定的 `PauseAI` 键、配置面板取消暂停）能解除。
- **审计哈希链**：`audit.log` 每条含 `prev`/`hash`（SHA256，`prev` 指向上一条 `hash`）；启动 `LoadAuditTail` 验链（首行不比对 `prev`）；运行中以文件字节长度 `_auditLen` 检出追加篡改 → `audit-tampered` 暂停；坏链/写失败各自暂停。
- **会话、序号、租约**：只接受与 `hello.json` 当前 session 一致的 `cmd.json`；`seq.txt` 持久化 `_lastSeq` 去重；`heartbeat.json` 的 `controller`/`counter`/`ttl_ms` 递增心跳，TTL 到期且仍有任务/队列 → `lease-expired` 暂停；控制器 `freshMs=4000` 判活，拿没刷新的 `state.json` 下结论是错的。
- **不透视**：`Toolbench.cs` 只快照 10 格内已见/已开的宝箱（每 30 tick）；地图只用已探索区域（`Main.Map[x,y].Light > 0.01`）粗扫（每 tick 8×16 格）；TEdit 导出的整图 tile 索引/早期探图资料只能 DEV 规划或人类参考，不得进入 PLAY 决策（等于全图透视）。
- **真实规则交互**：`StationNear` 手扫 ±6 格判定工作站，不依赖 `PostUpdateEverything` 里未刷新的 `Player.adjTile`；`CanCraft` 同时校验配方与站点；PLAY 的移动走 `controlLeft/Right` 真实输入（`WalkX` 的 `!_dev` 分支），只有 `_dev` 才直写速度。
- **稳健落盘**：`Wr()` 统一走 `name.tmp` → `File.Move(tmp, name, overwrite:true)`（天然原子替换），遇读者占用等失败时退回 `File.Copy` 覆盖；`hello.json`/`state.json`/`toolbench.json` 都走这条路径；统一 `UTF8Encoding(false)` 写文件（无 BOM，避免中文乱码）。控制器读取半写 `state.json` 不会崩（`getStatus` 返回 `world=null`），见 §9 实测。
- **自检与拒绝**：模组写桥接文件失败会在游戏内红字报警（30 秒节流）；`hello.json` 带 `dir`（模组实际写入目录），控制器 `terraria_status` 用 `realpath` 比对 `bridgeDir` 与 `hello.dir`，旧路径/旧 junction 不一致时给 `dirWarning`（`dirMatch=false`）；DEV `save` op 拒绝 `IsCloudSave` 世界（`rejected`，提示改用游戏内「保存并退出」），避免 `WorldFile.SaveWorld` 把 `.wld` 搬进 `Backups/*-cloud.zip`。
- **手记/日记归控制器、工具台归模组**：模组不读不写 `notebook.json`/`diary.jsonl`；未知/未实现读数返回 null/空，不编造。

---

## 7. AgentBridge 文件协议（桥接目录）

| 文件 | 写入方 | 内容 |
|---|---|---|
| `hello.json` | 模组 | `session_id`、`tick`、`mode`、`inWorld`、`paused`、`pauseReason`、`real`（时间戳）、`dir`（模组实际写入的桥接目录，供控制器自检）；判断模组存活/最新会话 |
| `state.json` | 模组 | 玩家/世界/库存/手持/`env`/`world{id,dayNum,dayLength,nightLength,difficulty}`/`held{kinds}`/任务与回执/暂停/（旧）`tiles` |
| `cmd.json` | 控制器 | `{seq, session_id, task_id, title, ops:[...]}`；seq 必须递增（模组以 `seq.txt` 去重；只接受现 session；多实例用旧 `state.json` 会话会被丢弃）。pause/resume/stop 也走这里（`terraria_control` 写入 ops，`clear` 映射为 `stop`），回执在 `state.json.receipts` |
| `heartbeat.json` | 控制器 | 租约心跳（`controller`/`counter`/`ttl_ms`，500–60000ms）；TTL 过期且仍有任务/排队 → 模组暂停并停动作 |
| `ack.json` | 控制器 | `{ack: seq}`；模组裁剪 `seq <= ack` 的回执（`PollAck`） |
| `seq.txt` | 模组 | 最后接受序号（重启续用，防重复执行） |
| `audit.log` | 模组 | JSONL 哈希链审计（`t/real/mode/session/op/args/result/prev/hash`，SHA256；启动验链；追加篡改以文件字节长度检出） |
| `learn.jsonl` | 模组 | LEARNING 模式采样（真实玩家输入；`SetControls` 前采样，每 20 帧 flush） |
| `toolbench.json` | 模组 | 工具台快照（`schema:1`、`tick`、`env`、time/location/info/inventory/tools/storage/kills/map…） |
| `diag.jsonl` | 模组 | 诊断事件流（`t/real/level/code/session/mode/msg/data`；超 2MB 轮转 `diag.old.jsonl`），供 `terraria_diagnose` 读 |
| `diagnose-report.md` / `.json` | 控制器（`terraria_diagnose writeReport:true`） | 最近一次自动生成的排错报告 |
| `notebook.json` / `diary.jsonl` | 控制器 | 手记 / 日记（模组不碰） |

- **会话与回执**：任务终态 `done` / `failed` / `stopped`（被 stop/pause/租约过期/冒烟中止）；回执 `{seq, op, status, reason, tick, task_id, evidence}`，`status` ∈ success/rejected/failed/timeout/partial；**rejected 不计失败**。`resume` 控制 op 在模组侧被拒绝（仅游戏内人工确认可解暂停）；receipts 保留 50 条。
- **暂停**：自动触发：死亡、连续失败 3 次、审计损坏/写失败、回执积压 > 200、配置、租约过期，`smoke` 冒烟；手动：`/bridge pause`、自行绑定的 `PauseAI` 键（默认未绑定）、控制器 `pause`。**只有游戏内人工确认（`/bridge resume`、自行绑定的 `PauseAI` 键、配置取消勾选）能解除暂停**，重进世界、切模式、控制器 `resume` 都不清。
- **模式**：`/agentbridge mode player|learning|dev`（PLAY / LEARNING 只记录真实输入不执行 cmd 动作 / DEV）；1.4.5-dev 无公开 `ModLoader.Reload()`，重载需游戏 UI 点击；重启回到 PLAY。

---

## 8. 安装/运行已知问题（简述）

- **Steam 必须登录运行**，否则 tModLoader 直接退出。
- **替换 `.tmod` 前先关游戏**（否则 `Device or resource busy`）；实验请在隔离的 `-tmlsavedirectory`，别拿真实生存档首次测试破坏性动作。
- **云存档/平台说明**：Steam 最新版本体走云存档，**本项目所有模组都建立在 tModLoader 版本上**（不是 Steam 本体）。tModLoader 存档默认在本地目录，不依赖 Steam 云存档。保险起见仍用游戏内「保存并退出」；不要在游戏运行中杀进程（玩家/背包不回滚落盘）。若世界带云存档标记（`Main.ActiveWorldFileData.IsCloudSave`），DEV `save` op 现在会拒绝（`rejected`），不再调用 `WorldFile.SaveWorld`。
- **桥接目录指错/断链**：`terraria_status` 会返回 `bridgeDir` / `helloDir` / `dirMatch` / `dirWarning`；`dirWarning` 非空说明控制器与模组写入的不是同一真实目录（多半是旧 junction 或 `TERRARIA_AGENTBRIDGE_DIR` 指错）；模组写失败也会在游戏内红字报警。
- **并发读半写文件**：模组写文件先写 `.tmp` 再 `File.Move` 覆盖（失败退 `File.Copy`）；Windows 下读取方若占着目标文件，rename 可能 `EPERM` → 退回 Copy（短暂非原子窗口）。控制器侧容忍度已验证：截断的 `state.json` 不抛错（`world=null`），截断的 `hello.json` 会报桥接不可用（见 §9 `partial-read-probe`）。
- **回档与 dayNum**：`world.dayNum` 持久化在 tModLoader 世界存档里，`notebook.json`/`diary.jsonl` 在桥接目录、不随世界回档；世界回档后日记的 `day` 可能与新 `dayNum` 不连续（设计中的世界备份/校验仍在 Phase2 未实现）。
- **DSH 权限**：Windows `workspace-write` 沙箱会 `spawn EPERM` → 用 `danger-full-access` 或 Native Bash。
- **找不到工具/连不上**：看 `@deepseek-ai/dsh-mcp-client` 是否启用、`serverName` 是否冲突、`TERRARIA_AGENTBRIDGE_DIR` 是否指对、`hello.json`/`state.json` 是否在刷新。
- 更多游戏/模组开发踩坑不随本仓库上传（用户习惯归档在工作区 `归档/开发前提与踩坑记录.md`）。

---

## 9. 验证记录与已知限制

控制器单测（2026-12-26，danger-full-access / Native Bash 直跑）：
- `node test/notebook.test.mjs` 5/5
- `node test/toolbench.test.mjs` 4/4
- `node test/bridge.test.mjs` 4/4（含 MCP stdio 子进程）— 在 `workspace-write` 沙箱下会 `spawn EPERM`（用例 2 挂住），需要宽权限。
`FakeMod` 是文件协议模拟器，**不等于游戏引擎**。

**2026-12-27 P3 复核**：`node --test test/notebook.test.mjs` 再次 **5/5 通过**；`toolbench.test.mjs` 4/4。`bridge.test.mjs` 本次在 Windows 终端重跑未稳定复现旧记录：一次 3/4（FakeMod 临时 `state.json` rename `EPERM`）、一次 2/4（同名竞态）、单文件直跑 3/4（任务生命周期断言未取到结果）；与本次未改动的手记/日记纯逻辑无关，留待桥接专项单独排查，不伪记全绿。实机验收仍待游戏启动。

**2026-12-28 P4 复核**：工具台 `node --test test/toolbench.test.mjs` 扩到 **10/10 通过**；`node --test test` 全量 **19/19 通过**（bridge 4 + notebook 5 + toolbench 10），含 MCP stdio 子进程，本次本机重跑未复现 P3 的 rename 竞态。本轮补齐 `info.readings` 12 类字段与 `INFO_CLASSES` 一一对应（时钟读数键为 `clock`）、`ShellPhone` 大小写等效、仅有 state 时 `tools.summary` 也归入当前手持，并验证 `ageMs/tickGap` 边界、缺有效 `real` 的时间戳提示、复合工具多组去重、箱子/钱罐查询、`map.around` 越界与半径封顶、读取器 BOM/缺文件。工具台是纯只读逻辑，**未做游戏内/模组加载验收**。

**2026-12-29 P5 复核**：阶段3控制器接线已用 MCP stdio + `FakeMod` 验证。`test/bridge.test.mjs` 新增集成用例，覆盖 `terraria_status` 返回完整 `env`、`held.kinds`（当前 `CopperPickaxe` → `pick`）、手记三态计数随新增变化，以及入夜未写日记时 `diary.overdue/overdueDays/reminder` 与 `diaryReminder` 出现、动作仍照常完成；写当天日记后 `writtenToday=true` 且提醒消失，跨日缺写昨天会提醒，`day` 补写后 `late:true` 且提醒消失。`node --test test/bridge.test.mjs` **5/5**，`node --test test` 全量 **20/20**（bridge 5 + notebook 5 + toolbench 10）；`node --check bridge-client.mjs`、`server.mjs`、`test/bridge.test.mjs` 通过，全量再连续跑 3 次均退出 0。仅改测试与文档，未改模组、正式存档或桥接文件，**实机验收仍待 P6**。

**2026-12-30 P6 第一批（env / world.id / dayNum / held.kinds）**：修掉 `AgentBridge.cs` 的 `WriteState()` 里重复的 `"held"` 键：原来结构化 `held{name,dmg,useTime,pick,axe,hammer,kinds}` 会被后面的纯文本 `held` 覆盖；现将旧纯文本标签改名为 `heldName`，保留旧信息且不再覆盖结构化对象。`env` 与 `world.id` / `world.dayNum` 沿用既有状态写出字段，`held.kinds` 随结构化手持一起输出。`test/bridge.test.mjs` 新增源码回归断言（结构化 `"held"` 只写一次，旧 `heldName` 保留），当前 `env` / `world.id` / `world.dayNum` / `held.kinds` 的模拟状态断言通过。`node --check`、`node --test test/bridge.test.mjs` **6/6**、`node --test test` 全量 **21/21**（bridge 6 + notebook 5 + toolbench 10）通过，`build-p6.log` 确认源码编译 0 错误；`build.txt` 升至 **0.5** 后再次构建退出 0，`devtest/Mods/AgentBridge145.tmod` 65,622 B，SHA-256 `8255D132AD7BBB60376AFB7CF5E41472B795AA03986287D0677CD7738142AA51`。**实机烟测结转**：Steam 需要邮箱登录才能进入 tModLoader；本轮启动 `devtest` 在进入世界前即被 tModLoader 的 FATAL “Please ensure Steam is logged in and running”挡住，未生成新 `state.json`，因此这些字段只完成了源码、单测、编译、打包验证，未做游戏内加载确认；本轮启动的 Steam/tModLoader/dotnet 进程已清理。

模组 0.4（2026-12-26 11:22）：编译 0 错误（62 警告，均为资源冲突/CA1416），`.tmod` 65,018 B（`devtest/Mods/` 与 `tml/Mods/`）；新增云存档拒绝、`hello.dir` 自检、`Wr()`/`state.json`/`toolbench.json` 原子写（回应猫猫第四轮二审：state.json 半写并发读）。**模组 0.4 尚未在游戏内加载验证**（2026-12-26 09:49 启动 devtest 因 Steam 未运行失败）。`partial-read-probe`：截断 `state.json` → `getStatus` 不抛错（`connected=true, world=null`）；截断 `hello.json` → `BRIDGE_NOT_RUNNING`；Windows 上对已被 Node 打开的文件做 rename → `EPERM`（故保留 Copy 兜底）。

桥接目录自检（2026-12-26 10:55）：同路径 → `dirMatch=true`；`My Games/Terraria/AgentBridge` junction（实际指向 `devtest/AgentBridge`）→ `dirMatch=true`；旧断链目录 `蓝色大肥鱼之家‘’\tml\AgentBridge` → `dirMatch=false` 并给出 `dirWarning`。

**待实机验收清单**：`env` / `world.dayNum` / `held.kinds` / `toolbench.json` 实际写出；白天写日记、入夜不写只提醒且动作照常、补写后提醒消失、过黎明 `dayNum`+1；手记 add/update；工具台 10 个 section 各取一遍；各动作在真实世界的效果与后置检查强度（尤其 place/craft/mine 的成功/超时判定）；`hello.json/state.json` 实际路径与格式。不要在真实生存档首次测试破坏性动作：先备份，用测试角色/空手测。

**已从教训补进模组的**（0.4，待实机验证）：DEV `save` op 云存档保护；桥接目录写入失败游戏内报警 + `hello.dir` 控制器自检；状态/工具台文件原子写。

**2027-01-02 最小改进（Skill 采纳 Skydive 思路，用户要求先改进、暂不测试）**：模组 0.7 加事件环（最多 80 条，`eventSeq/events`）、`RiskName`/`Precheck` 风险分级与执行前二次校验、回执 `risk/elapsedMs/elapsedTicks`、任务 `wallMs`；控制器 `bridge-client.mjs` 加 `preflightOps`、`eventsAfter`、`doTask({dryRun})`、`getStatus(includeInventory, sinceEventSeq)`、`getTask` 的 `eventSeq/events`；`server.mjs` 升至 `0.2.2`（schema 加 `sinceEventSeq`/`dryRun`，文案同步）；`package.json` 升至 `0.2.2`。`node scripts/tml.mjs build` 编译 **0 错误 / 62 警告**，打包 **68,309 B**，SHA-256 `78ed9cd25d5861d85918b0b853c196b7faaa094c12dee2988abb11312414d7b2`，已同步到 `01-泰拉瑞亚\tml\Mods` 与 `devtest\Mods`（三者哈希一致）；`node --check server.mjs bridge-client.mjs` 通过。**按用户“先不测试”未跑单测与实机**。

**2027-01-02 最小改进单测补齐（本地单测全绿，实机待做）**：`test/bridge.test.mjs` 补 4 个用例（`preflightOps` 结构预检/快照警告；`eventsAfter` 增量与截断；MCP `dryRun` 不写 `cmd.json`/`heartbeat.json`、不占序号，真任务回传 `events/eventsTruncated/wallMs`，`sinceEventSeq` 游标与环形截断；模组源码断言 `RiskName`/`Precheck`/事件环/耗时字段）；`test/fake-mod.mjs` 加事件环与 `_emit`。逐文件直跑结果：**notebook 5/5、toolbench 10/10、bridge 11/11（共 26/26）**，日志见 `test/*-run.log`（已忽略）。**实机验收仍未做**（Steam 未运行，模组 0.7 已装 `devtest\Mods`）。

**2027-01-02 设计复审整改（按 dafeiyu-coding v4.4；未跑测试/未实机）**：`OnWorldLoad`/`SetMode` 不再清 `_paused/_pauseReason`；模组拒绝控制器的 `resume` op（仅游戏内 F9 或 `/bridge resume` 人工确认可恢复）；`server.mjs` 的 `terraria_control` 说明同步；`bridge.test.mjs` 新增源码回归断言；`build.txt` 升至 **0.6**；README 补 TEdit 地图禁入 PLAY、安全暂停持久、回档 dayNum 局限；归档顶部加“旧设计→现口径”对照表。构建 0 错误 / 62 警告；打包 65,651 B（SHA256 `26ddea37a1316fc238a6cd07352aedb1decbe12ce315f0a923fef0882caba6bc`），已复制进 `devtest\Mods`；**未实机验证**。

**2027-01-02 四模块整改（按用户“以游戏本身运行逻辑为前提，结合数据包和 getting started”）**：源码拆成 `modules/{bridge,interaction,gamedata,diagnostics}`，根下旧的三个入口文件改为兼容 re-export；`server.mjs` 升 0.3.0 并装配 9 个工具（新增 `terraria_lookup` 与 `terraria_diagnose`）；新增 `test/gamedata.test.mjs`（5 用例）与 `test/diagnostics.test.mjs`（6 用例）；`bridge.test.mjs` 增补键位注册与 `Diag()` 源码断言。模组侧：三个键位改用 `KeybindLoader.RegisterKeybind`（`CycleMode` 默认 V，游戏内可重绑，`ApplyControls` 不再硬编码 `Keys.V`）；`select` 改为 `p.selectedItem`；`heal` 走 `p.controlQuickHeal`（原生 H 键）；新增 `Diag()` 写 `diag.jsonl`（启动/暂停/失败回执/坏包/异常/审计损坏，超 2MB 轮转）。**验证**：`node test/notebook.test.mjs` 5/5、`toolbench.test.mjs` 10/10、`bridge.test.mjs` **13/13**、`gamedata.test.mjs` 5/5、`diagnostics.test.mjs` 6/6（共 **39** 项，本机直跑通过）；`node scripts/tml.mjs build` 编译 **0 错误 / 62 警告**，打包 **69,939 B**。**未实机验证**（Steam 未启动，键位/治疗/`diag.jsonl` 只做了源码、单测与编译验证）。

**2027-01-03 上机测试整改（lease-expired 排错 + 4 项待办主体，单测全绿，实机待验证）**：①排错 `lease-expired`：实测本机游戏约 16 tick/s，`doTask` 用墙钟 `performance.now()` 计时但 `timeoutMs` 按 60 tick/s 的 tick 预算换算，18s 任务在 6.9s 时误判超时、释放租约，模组 TTL 到期后触发安全暂停；修复=控制器按 `state.tick` 实测 tps 把墙钟预算按 `60/tps` 放大（最多 4 倍），模组每 tick 调 `PollHeartbeat()`（原为每 5 tick）、`WriteHello/WriteState` 由 30 tick 改为 10 tick。②新增 PLAY op `cursor{x,y,ms}`（把 `Main.mouseX/Y` 虚拟指针移到方块上）与 `click{x,y,button,ms}`（`right`=使用方块 `controlUseTile`，`left`=使用手持物 `controlUseItem`，默认 right/90ms），在 `SetControls` 注入；新增工具 `terraria_actiontree`（内置 9 棵树 + 项目根 `actiontrees.json` 自定义/嵌套树，`list`/`run`/`dryRun`，工具共 10 个）。③`attack` 目标选择加 critter 例外（`damage<=0` 但 `catchItem>0` 可被瞄准）。④`PauseAI` 默认键由 F9 改为 `Keys.None`（F9 与玩家物品栏冲突），resume 提示统一为 `/bridge resume` 或自行绑定键。**验证**：`node --test test/` **41/41**（bridge 15、notebook 5、toolbench 10、gamedata 5、diagnostics 6；跑前需清 `TERRARIA_AGENTBRIDGE_DIR`，否则 toolbench 的 `NO_BRIDGE_DIR` 用例会读到真实目录）；`build.txt` 升至 **0.9**，`node scripts/tml.mjs build` 编译 **0 错误 / 62 警告**，打包 **70,408 B**（SHA256 前缀 `B54A9646982C`），已同步 `devtest\Mods` 与 `tml\Mods`（三处哈希一致）。**实机验证待做**（游戏已退出；cursor/click、键位、攻击 critter、动作树都还没在游戏里跑过）。

**2027-01-03 控制回执偶发失败修复（发布 v0.4.0 前，`node --test test/` 43/43）**：修复 `terraria_control pause/resume` 偶发读到 `accepted:'unknown'`（无 game）导致 `bridge.test.mjs` 偶发失败——`test/fake-mod.mjs` 的 `_writeJson` 改为原地写（去 Windows 临时文件 rename 的 EPERM 竞态）；控制器 `modules/bridge/client.mjs` 的 `_readJson` 读失败退避重读 2 次、`doTask` 在 300ms 无新 poll 时重置 tps 采样、租约丢失（`lease-expired`）时 `timedOut: true` 且 `ok:false`。验证：`node --test test/` **43/43**（新增 `test/learning.test.mjs` 2 项，bridge 15、notebook 5、toolbench 10、gamedata 5、diagnostics 6）；单文件 `bridge.test.mjs` 连跑 6 次全过、控制回执探针 80/80、并行 50/50 超时用例全过；`npm test` 脚本补上 `learning.test.mjs`。`build.txt` 0.9 重新构建 **0 错误 / 60 警告**，打包 **70,408 B**，SHA-256 `8c584e051f05a2ae87c3e51d215620cc5342b2614286e1111911295543c2e555`，已同步 `devtest\Mods` 与 `tml\Mods`（三处哈希一致）。**实机验证待做**（发布后测试）。

**已知限制**：PLAY 白名单没有下键/绳降动作（`climb` 只上爬，合成输入原语 `hold` 在 PLAY 被拒）；需要时新增玩家级动作而不是放开 `hold`。手记/日记不随世界回档。控制器侧已记录 `wallMs`/`elapsedMs`/`elapsedTicks`，但还没有 v4.4 要求的强制操作预算/时间盒，当前以 `terraria_do` 15s/50s 超时 + 连续失败 3 次暂停 + TTL 租约作临时护栏，属后续项。

**移除**：DSH 插件管理器移除本 bundle + tModLoader 禁用 AgentBridge145。移除不改游戏存档；正在执行的动作会因心跳停止在 TTL 到期后自行停止。

## 10. 仓库与许可

- 仓库：<https://github.com/survive202001-lab/dsh-terraria>
- 许可：MIT（见 `LICENSE`）。
- **当前为开发预览**：上面的待实机验收项尚未完成；欢迎先用测试角色和隔离存档试用，不要直接在真实生存档上首次测试破坏性动作。
- 发布记录：首个公开版本 v0.2.0；tag **v0.2.1**（2027-01-02，含 P5/P6 与暂停整改）；tag **v0.2.2**（2027-01-02，含事件环/回执耗时/风险分级执行前二次校验/控制器 dry-run 预检，已推送 GitHub 预发布）；tag **v0.3.0**（2027-01-02，四模块整改：`modules/{bridge,interaction,gamedata,diagnostics}`、9 工具、键位对齐游戏设置、原生快捷治疗、`diag.jsonl` 诊断流，39 项单测全绿，待实机验证）；tag **v0.4.0**（2027-01-03，11 工具：新增 `terraria_actiontree` 动作树与 `terraria_learn` 学习回放；模组 0.9 新增 `cursor`/`click` 虚拟指针与点击 op、critter 目标攻击、`PauseAI` 默认改 `Keys.None`；修复控制回执偶发失败（原地写/退避重读/tps 停滞重置/`lease-expired` 标 `timedOut`）；单测 43/43 全绿，实机待验证）；问题与改进建议请提 Issue。
