// 模块一：游戏内部控制 bridge —— MCP 工具定义（状态 / 控制 / 玩家动作 / 任务查询）。
// 只做桥接控制；交互模块（手记/日记/工具台）、资料模块（数据包查询）、排错模块（诊断报告）不在这里。
import { ACTIONS } from './protocol.mjs';
import { listActionTrees, expandActionTree, DEFAULT_TREE_FILE } from './actiontree.mjs';

export const STATUS_SCHEMA = {
  type: 'object',
  properties: {
    includeInventory: { type: 'boolean', description: '设为 true 才返回背包物品列表（可能较长）' },
    sinceEventSeq: { type: 'integer', minimum: 0, description: '上次看到的 eventSeq；给出后只返回比它新的事件（增量感知）。不给出则返回事件环里的全部最近事件。' },
  },
  additionalProperties: false,
};

export function createBridgeTools(client, { statusExtras = null, taskExtras = null } = {}) {
  const decorateStatus = async (view) => {
    if (typeof statusExtras === 'function') await statusExtras(view);
    return view;
  };
  const decorateResult = (result) => {
    if (typeof taskExtras === 'function') taskExtras(result);
    return result;
  };
  return [
    {
      name: 'terraria_status',
      description: '只读查看 AgentBridge 桥接的泰拉瑞亚游戏：是否在运行中的单人世界、会话、暂停原因/模式、角色位置/血量/魔力/手持物（含工具 kinds pick/axe/hammer）、附近 NPC 与掉落物、最近任务回执与日志；另附 env（Terraria/tModLoader/模组/协议版本）、notebook（手记三态计数）、diary（今日日记是否已写、游戏钟点、距天黑、是否 overdue 与提醒语），以及事件环 eventSeq/events（最近 80 条事件）。先调用它确认状态，再提交动作。connected=false 或 paused=true 表示当前不能动作；不要绕过安全暂停。日记提醒只是提醒，不拦任何动作。',
      inputSchema: STATUS_SCHEMA,
      run: async ({ includeInventory, sinceEventSeq }) => decorateStatus(await client.getStatus(includeInventory === true, Number.isInteger(sinceEventSeq) ? sinceEventSeq : null)),
    },
    {
      name: 'terraria_control',
      description: '发送控制指令：pause（立即安全暂停并停止队列）、resume（请求恢复；仅游戏内人工确认后由模组接受，控制器自动 resume 会被拒绝）、stop（停止当前与排队动作）、clear（同 stop 的软清空）。暂停后需在游戏内人工确认才能动作：输入 /bridge resume（或在游戏「设置 → 键位 → AgentBridge145」里绑定了暂停键的话按它，默认不绑定以避免和玩家快捷键冲突）。仅返回短回执，不改变长期模式。',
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
      description: '让 AgentBridge 在泰拉瑞亚单人世界里执行一小段玩家级动作，并阻塞等待结果（默认 15 秒，最多 50 秒；游戏 tick 速率低于 60/s 时墙钟预算会自动放大，最多 4 倍；真超时会释放租约并让模组安全暂停）。先 terraria_status 确认 connected=true 且未暂停；失败或暂停先读原因。发送前控制器会做本地结构预检（世界边界、暂停/学习/死亡、背包快照警告）；dryRun:true 只做预检并返回游戏快照，不写任何文件、不提交动作。ops 是有序动作数组（1–24 条），可用动作：wait{ms 15–60000} 原地等待；walk{x, ms?} / goto{x, ms?} 向目标世界方块 x 坐标水平移动（ms 毫秒预算，默认 walk 3000/goto 6000）；jump{ms} 起跳（15–1000ms）；climb{ms} 纯向上攀爬附近绳梯（15–5000ms，回执后持续按住到时限，需用状态或后续 wait 核对实际位移）；cursor{x,y,ms?} 把游戏内虚拟鼠标光标移到该方块上（ms 默认 600，持续按住不动）；click{x,y,button,ms?} 把虚拟鼠标移到该方块并点击，button=right 走游戏原生的「使用方块」输入（开关门、开箱等，controlUseTile），button=left 走「使用手持物」（controlUseItem），ms 默认 90；mine{x,y} 尝试挖掉该单个方块（非 DEV 必须手持镐）；attack{ms?, range?, count?} 用当前手持物攻击附近可见目标（非 DEV 必须是武器；敌人与小动物 critter 都算，友军/城镇 NPC 跳过）；select{item} 从热键栏 0–9 选到手中（背包里的道具必须先放进热键栏）；heal{count} count 为 1–100 的血量百分比阈值，低于阈值按游戏原生快捷治疗（H 键）使用背包里的治疗物品；pickup{range?, ms?} 靠近并拾取最近掉落物；place{item,x,y,count?} 尝试放置方块（非 DEV 下依赖真实手持与瞄准，可能超时）；craft{item,count?} 按已满足的配方制作（需靠近对应合成站）；say{item} 在游戏聊天栏显示这段文字。x/y 是整数世界方块坐标（与 state.p.x/y 同单位），item 是泰拉瑞亚内部英文 ItemID（如 Wood、Torch、CopperPickaxe）或 say 的文字；不支持 tp/god/spawn 等开发者/作弊动作。只做小步骤，逐项读回执 status+reason+evidence.checks，不要仅凭任务 state=done 就断言动作达到预期；回执带 risk/elapsedMs/elapsedTicks、任务带 wallMs；返回里的 events/eventsTruncated 是本次任务期间的新事件（damaged/killed/op/task 等）。',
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
                button: { type: 'string', enum: ['left', 'right'], description: 'click 用：left=使用手持物，right=使用方块（开关门/开箱等）' },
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
      run: async (args) => decorateResult(await client.doTask(args)),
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
      name: 'terraria_actiontree',
      description: '动作树：常用游戏动作的命名模板（带参数），展开成玩家级 ops 后走和 terraria_do 相同的校验/租约/回执流程。action=list 列出内置与自定义动作树（名字、说明、参数）；action=run 用 name + params 展开并执行（最多 24 条 ops），dryRun:true 只展开不执行。自定义树写在项目根 actiontrees.json（{ "trees": { 名字: { desc, params, steps } } }，steps 里可用 "$参数名" 和 {"tree":名字,"params":{...}} 引用别的树）。内置树：walk-to / climb-rope / move-cursor / use-tile / heal / pickup / select-attack / craft / say。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'run'] },
          name: { type: 'string', minLength: 1, maxLength: 64 },
          params: { type: 'object', description: '动作树参数（整数/字符串），缺省用树的默认值' },
          timeoutMs: { type: 'integer', minimum: 200, maximum: 50000 },
          dryRun: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      run: async ({ action, name, params, timeoutMs, dryRun }) => {
        if (action === 'list') return { file: DEFAULT_TREE_FILE, trees: listActionTrees() };
        const ops = expandActionTree(name, params || {});
        if (dryRun === true) return { dryRun: true, name, ops };
        return client.doTask({ title: '动作树: ' + name, ops, ...(Number.isInteger(timeoutMs) ? { timeoutMs } : {}) });
      },
    },
  ];
}
