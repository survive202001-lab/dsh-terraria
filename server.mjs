#!/usr/bin/env node
// Zero-dependency stdio MCP server for the Terraria AgentBridge mod. stdout is protocol-only.
import readline from 'node:readline';
import { BridgeClient, BridgeError } from './bridge-client.mjs';
import { NOTEBOOK_KINDS, NOTEBOOK_STATUSES } from './notebook.mjs';
import { TOOLBENCH_SECTIONS } from './toolbench.mjs';

const client = new BridgeClient();
const SERVER = { name: 'terraria-bridge', version: '0.2.2' };

const STATUS_SCHEMA = {
  type: 'object',
  properties: {
    includeInventory: { type: 'boolean', description: '设为 true 才返回背包物品列表（可能较长）' },
    sinceEventSeq: { type: 'integer', minimum: 0, description: '上次看到的 eventSeq；给出后只返回比它新的事件（增量感知）。不给出则返回事件环里的全部最近事件。' },
  },
  additionalProperties: false,
};

const ACTIONS = ['wait', 'walk', 'jump', 'climb', 'goto', 'mine', 'attack', 'select', 'heal', 'pickup', 'place', 'craft', 'say'];

const TOOLS = [
  {
    name: 'terraria_status',
    description: '只读查看 AgentBridge 桥接的泰拉瑞亚游戏：是否在运行中的单人世界、会话、暂停原因/模式、角色位置/血量/魔力/手持物（含工具 kinds pick/axe/hammer）、附近 NPC 与掉落物、最近任务回执与日志；另附 env（Terraria/tModLoader/模组/协议版本）、notebook（手记三态计数）、diary（今日日记是否已写、游戏钟点、距天黑、是否 overdue 与提醒语），以及事件环 eventSeq/events（最近 80 条事件：damaged/op/task/world/paused/resumed/mode/killed/day/dusk/died/weather/event；带 sinceEventSeq 时只返回新增事件，eventsTruncated=true 表示你漏看了被挤掉的事件）。先调用它确认状态，再提交动作。connected=false 或 paused=true 表示当前不能动作；不要绕过安全暂停。日记提醒只是提醒，不拦任何动作。',
    inputSchema: STATUS_SCHEMA,
    run: async ({ includeInventory, sinceEventSeq }) => client.getStatus(includeInventory === true, Number.isInteger(sinceEventSeq) ? sinceEventSeq : null),
  },
  {
    name: 'terraria_control',
    description: '发送控制指令：pause（立即安全暂停并停止队列）、resume（请求恢复；仅游戏内人工确认后由模组接受，控制器自动 resume 会被拒绝）、stop（停止当前与排队动作）、clear（同 stop 的软清空）。暂停后需游戏内按 F9 或输入 /bridge resume 人工确认才能动作。仅返回短回执，不改变长期模式。',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['pause', 'resume', 'stop', 'clear'] } },
      required: ['action'],
      additionalProperties: false,
    },
    run: async ({ action }) => client.control(action),
  },
  {
    name: 'terraria_do',
    description: '让 AgentBridge 在泰拉瑞亚单人世界里执行一小段玩家级动作，并阻塞等待结果（默认 15 秒，最多 50 秒；超时会释放租约并让模组安全暂停）。先 terraria_status 确认 connected=true 且未暂停；失败或暂停先读原因。发送前控制器会做本地结构预检（世界边界、暂停/学习/死亡、背包快照警告）；dryRun:true 只做预检并返回游戏快照，不写任何文件、不提交动作。ops 是有序动作数组（1–24 条），可用动作：wait{ms 15–60000} 原地等待；walk{x, ms?} / goto{x, ms?} 向目标世界方块 x 坐标水平移动（ms 毫秒预算，默认 walk 3000/goto 6000）；jump{ms} 起跳（15–1000ms）；climb{ms} 纯向上攀爬附近绳梯（15–5000ms，回执后持续按住到时限，需用状态或后续 wait 核对实际位移）；mine{x,y} 尝试挖掉该单个方块；attack{ms?, range?, count?} 用当前手持物攻击附近可见敌人（range 方块，默认40；count 可选，保持距离 *16px）；select{item} 从背包选到手中；heal{count} count 为 1–100 的血量百分比阈值，低于阈值尝试使用背包里的治疗物品；pickup{range?, ms?} 靠近并拾取最近掉落物；place{item,x,y,count?} 尝试放置方块（非 DEV 下依赖真实手持与瞄准，可能超时）；craft{item,count?} 按已满足的配方制作；say{item} 在游戏聊天栏显示这段文字。x/y 是整数世界方块坐标（与 state.p.x/y 同单位），item 是泰拉瑞亚内部英文 ItemID（如 Wood、Torch、CopperPickaxe）或 say 的文字；不支持 tp/god/spawn 等开发者/作弊动作。只做小步骤，逐项读回执 status+reason+evidence.checks，不要仅凭任务 state=done 就断言动作达到预期；回执带 risk/elapsedMs/elapsedTicks、任务带 wallMs；返回里的 events/eventsTruncated 是本次任务期间的新事件（damaged/killed/op/task 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '一行任务标题（1–120 字符）' },
        ops: {
          type: 'array', minItems: 1, maxItems: 24,
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ACTIONS },
              x: { type: 'integer' }, y: { type: 'integer' }, ms: { type: 'integer' },
              count: { type: 'integer' }, range: { type: 'integer' },
              item: { type: 'string' },
            },
            required: ['op'],
            additionalProperties: false,
          },
        },
        timeoutMs: { type: 'integer', minimum: 200, maximum: 50000, description: '本次工具调用的等待预算；到时自动释放租约并安全暂停' },
        dryRun: { type: 'boolean', description: 'true 时只做本地预检并返回当前游戏快照，不提交任何动作、不占用租约' },
      },
      required: ['ops'],
      additionalProperties: false,
    },
    run: async (args) => client.doTask(args),
  },
  {
    name: 'terraria_task',
    description: '只读查询某次 terraria_do 返回的 task_id 的任务状态、每个动作的回执（含 evidence 证据、risk 风险分级、elapsedMs/elapsedTicks 耗时）、任务 wallMs 和近期日志，以及当前事件环 eventSeq/events。不会提交或续租任务；正常 terraria_do 返回时任务已到终态，超时后模组会安全暂停。',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', minLength: 1, maxLength: 120 } },
      required: ['task_id'],
      additionalProperties: false,
    },
    run: async ({ task_id }) => client.getTask(task_id),
  },
  {
    name: 'terraria_notebook',
    description: '调查手记（角色自己相信什么，第二层记忆；存桥接目录 notebook.json，不写回存档）。action=list 按 status/kind/q 过滤（返回计数）；get 取一条；add 新建（claim 必填，kind 见枚举，status 默认 guess；改成 confirmed/refuted 至少带一条 evidence：{type:"receipt",taskId?,seq?,note?} 或 {type:"observation",session,tick,note?}；服务器会拿当前 state 核对回执窗口，窗口外仍保存但 verified=false）；update 改 claim/status/where 或 addEvidence（状态变化写 history，不删除旧状态）。归一化后重复的 claim 会被拒绝并返回已有 id。写入需要游戏会话在线（connected=true），离线只读。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'add', 'update'] },
        id: { type: 'string', minLength: 1, maxLength: 40 },
        status: { type: 'string', enum: NOTEBOOK_STATUSES },
        kind: { type: 'string', enum: NOTEBOOK_KINDS },
        q: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        claim: { type: 'string', minLength: 1, maxLength: 300 },
        where: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false },
        evidence: { type: 'array', items: { type: 'object' }, maxItems: 20 },
        addEvidence: { type: 'array', items: { type: 'object' }, maxItems: 20 },
        note: { type: 'string', maxLength: 200 },
        day: { type: 'integer', minimum: 1 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    run: async (args) => {
      switch (args.action) {
        case 'list': return client.notebookList({ status: args.status, kind: args.kind, q: args.q, limit: args.limit });
        case 'get': if (!args.id) throw new BridgeError('BAD_ARGS', 'get 需要 id'); return client.notebookGet(args.id);
        case 'add': return client.notebookAdd(args);
        case 'update': if (!args.id) throw new BridgeError('BAD_ARGS', 'update 需要 id'); return client.notebookUpdate(args.id, args);
        default: throw new BridgeError('BAD_ARGS', 'action 只能是 list / get / add / update');
      }
    },
  },
  {
    name: 'terraria_diary',
    description: '鲸鱼日记（每个游戏日一条，存桥接目录 diary.jsonl，不覆盖不删除）。action=write 写今天的日记（events 1–5 条事实短句、feeling 一句感受、keep 一句长期记忆可空、evidence 可选 taskId 数组；可用 day 补写过去某天，会标 late:true）；同一天再写被拒；每个游戏日只一条。writtenAt 记录写时的游戏 tick/时间/是否白天/late。action=list 列出所有日记+今天是否该写；get 取某天。入夜未写只会出现在 terraria_status/terraria_do 的提醒里（只提醒不拦），补写后提醒消失。写入需要游戏会话在线（connected=true），离线只读。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['write', 'list', 'get'] },
        events: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 120 }, minItems: 1, maxItems: 5 },
        feeling: { type: 'string', minLength: 1, maxLength: 200 },
        keep: { type: 'string', maxLength: 200 },
        evidence: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 120 }, maxItems: 10 },
        day: { type: 'integer', minimum: 1 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    run: async (args) => {
      switch (args.action) {
        case 'write': return client.diaryWrite(args);
        case 'list': return client.diaryList();
        case 'get': if (!Number.isInteger(args.day)) throw new BridgeError('BAD_ARGS', 'get 需要整数 day'); return client.diaryGet(args.day);
        default: throw new BridgeError('BAD_ARGS', 'action 只能是 write / list / get');
      }
    },
  },
  {
    name: 'terraria_toolbench',
    description: '小鲸鱼的工具台（只读，不产生任何游戏动作）。读 state.json + toolbench.json，按 section 取一屏数据：overview 摘要；env 版本与兼容性（Terraria/tModLoader/模组/协议/世界 id·大小·难度·肉山后）；info 对齐原版 12 类信息配饰读数（时间/月相/天气/深度/罗盘/雷达/生命体分析机/杀怪计数/金属探测器/秒表/渔力/每秒伤害，每项带 hasAccessory，组合件按等效算）；location 位置/层/群系/血蓝/附近；time 第几天/钟点/距天黑天亮/月相/天气/事件；inventory 背包（可 query 过滤物品名）；tools 当前手持与携带的镐/斧/锤等工具（kinds、pick/axe/hammer、damage、useTime、summary）；storage 走到过/打开过的箱子快照与随身仓库（可 query 查某物在哪、共几个）；kills 杀怪计数（累计/今日/本次进世界，按种类排行，可 npc 过滤，附死亡数；口径为模组装上后开始算）；map 已探索粗格 128 tile + 总探索度 + 可传 around:{x,y,radius} 取玩家附近的 16 tile 细格切片。toolbench.json 缺失或过期时返回明确警告而不是报错。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: TOOLBENCH_SECTIONS },
        query: { type: 'string', maxLength: 80, description: 'inventory/storage 的物品名过滤（子串，不区分大小写）' },
        npc: { type: 'string', maxLength: 80, description: 'kills 的怪物名过滤（子串）' },
        around: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, radius: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const r = client.getToolbench({ section: args.section || 'overview', query: args.query || '', npc: args.npc || '', around: args.around || null });
      if (r && r.error) throw new BridgeError(r.error, r.message || r.error);
      return r;
    },
  },
];

const textResult = (value, isError = false) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && msg.id !== undefined) return { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } };
    return null;
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  const reply = (payload) => hasId ? { jsonrpc: '2.0', id: msg.id, ...payload } : null;
  if (!hasId) return null; // notifications (initialized, cancelled, ...) need no response
  try {
    switch (msg.method) {
      case 'initialize':
        return reply({ result: {
          protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER,
          instructions: '泰拉瑞亚日常辅助（AgentBridge 模组）。先 terraria_status 确认 connected 且未暂停（顺便看 env 版本、notebook 计数、diary 提醒、eventSeq）；用 terraria_do 提交小步动作（可先 dryRun:true 预检）；用 sinceEventSeq 游标增量读取事件；遇到 paused/lease-expired/dead 先读状态和原因，请用户在游戏内按 F9 或输入 /bridge resume 人工确认恢复（控制器发出的 resume 会被模组拒绝）。所有动作受模组安全暂停、租约、风险分级、执行前二次校验和回执保护。调查手记用 terraria_notebook，鲸鱼日记用 terraria_diary，只读工具台用 terraria_toolbench（section 取数）。日记提醒只提醒、不拦动作。',
        } });
      case 'ping':
        return reply({ result: {} });
      case 'tools/list':
        return reply({ result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
      case 'tools/call': {
        const name = msg.params?.name;
        const tool = TOOLS.find((t) => t.name === name);
        if (!tool) return reply({ result: textResult({ error: 'UNKNOWN_TOOL', message: `未知工具 ${name}` }, true) });
        const args = msg.params?.arguments ?? {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) return reply({ result: textResult({ error: 'BAD_ARGS', message: 'arguments 必须是对象' }, true) });
        try {
          return reply({ result: textResult(await tool.run(args)) });
        } catch (e) {
          if (e instanceof BridgeError) return reply({ result: textResult({ error: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) }, true) });
          return reply({ result: textResult({ error: 'INTERNAL_ERROR', message: e?.message || String(e) }, true) });
        }
      }
      default:
        return reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  } catch (e) {
    return reply({ error: { code: -32603, message: e?.message || String(e) } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); }
  catch (e) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return; }
  const messages = Array.isArray(msg) ? msg : [msg];
  for (const m of messages) {
    const response = await handle(m);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
});
rl.on('close', () => { try { client.close(); } catch {} process.exit(0); });
process.on('uncaughtException', (e) => { process.stderr.write('[terraria-bridge] uncaught: ' + (e?.stack || e) + '\n'); process.exit(1); });
