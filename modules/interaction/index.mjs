// 模块二：AI 角色互动（调查手记、鲸鱼日记、小鲸鱼的工具台）。
// 数据层在 notebook.mjs / toolbench.mjs；这里负责装配到 bridge 目录上的读写会话，并给 MCP 工具定义。
import { createNotebookStore, NotebookError, NOTEBOOK_KINDS, NOTEBOOK_STATUSES } from './notebook.mjs';
import { createToolbenchReader, TOOLBENCH_SECTIONS } from './toolbench.mjs';
import { summarizeLearn, extractPaths, readLearn, syncLearn, LearningError } from './learning.mjs';
import { BridgeError } from '../bridge/protocol.mjs';

export { NOTEBOOK_KINDS, NOTEBOOK_STATUSES, TOOLBENCH_SECTIONS };

export function createInteraction(client, options = {}) {
  const now = options.now || client.now || (() => Date.now());
  const dir = client.dir;

  const newStore = () => createNotebookStore({
    dir,
    now,
    stateProvider: () => { try { return client.readJson('state.json'); } catch { return null; } },
    connectedProvider: () => { try { return client.getStatus(false).connected === true; } catch { return false; } },
  });
  const call = (fn) => {
    try { return fn(newStore()); }
    catch (e) { if (e instanceof NotebookError) throw new BridgeError(e.code, e.message, e.details); throw e; }
  };
  const reminder = () => {
    try { return call((s) => s.diaryStatus())?.reminder || ''; } catch { return ''; }
  };
  const toolbench = (args = {}) => createToolbenchReader({ dir, now }).read(args);
  // ---- 学习回放（LEARNING 模式录到的真实操作 → 动作路径） ----
  const learnSummary = () => summarizeLearn(readLearn(dir).samples);
  const learnPaths = (opts = {}) => extractPaths(readLearn(dir).samples, { session: opts.session || undefined, limit: opts.limit || 0 });
  const learnSync = (opts = {}) => syncLearn(dir, { session: opts.session || '', outDir: opts.outDir || '' });

  return {
    // ---- 手记 ----
    notebookList: (args = {}) => call((s) => s.listNotebook(args)),
    notebookGet: (id) => call((s) => s.getNotebook(id)),
    notebookAdd: (input) => call((s) => s.addNotebook(input)),
    notebookUpdate: (id, patch) => call((s) => s.updateNotebook(id, patch)),
    // ---- 日记 ----
    diaryStatus: () => call((s) => s.diaryStatus()),
    diaryWrite: (input) => call((s) => s.writeDiary(input)),
    diaryList: () => call((s) => s.listDiary()),
    diaryGet: (day) => call((s) => s.getDiary(day)),
    // ---- 工具台（只读） ----
    getToolbench: (args = {}) => toolbench(args),
    // ---- 学习回放 ----
    learnSummary,
    learnPaths,
    learnSync,
    // ---- 给 bridge 的 status / do 结果附上提醒与计数（不拦动作） ----
    diaryReminder: reminder,
    applyToStatus(view) {
      try { view.notebook = call((s) => s.notebookCounts()); } catch { view.notebook = null; }
      try {
        const d = call((s) => s.diaryStatus());
        view.diary = d;
        if (d && d.reminder) view.diaryReminder = d.reminder;
      } catch { view.diary = null; }
      return view;
    },
    applyToTaskResult(result) {
      const rem = reminder();
      if (rem && result && typeof result === 'object') result.diaryReminder = rem;
      return result;
    },
  };
}

export function createInteractionTools(interaction) {
  return [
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
          case 'list': return interaction.notebookList({ status: args.status, kind: args.kind, q: args.q, limit: args.limit });
          case 'get': if (!args.id) throw new BridgeError('BAD_ARGS', 'get 需要 id'); return interaction.notebookGet(args.id);
          case 'add': return interaction.notebookAdd(args);
          case 'update': if (!args.id) throw new BridgeError('BAD_ARGS', 'update 需要 id'); return interaction.notebookUpdate(args.id, args);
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
          case 'write': return interaction.diaryWrite(args);
          case 'list': return interaction.diaryList();
          case 'get': if (!Number.isInteger(args.day)) throw new BridgeError('BAD_ARGS', 'get 需要整数 day'); return interaction.diaryGet(args.day);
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
        const r = interaction.getToolbench({ section: args.section || 'overview', query: args.query || '', npc: args.npc || '', around: args.around || null });
        if (r && r.error) throw new BridgeError(r.error, r.message || r.error);
        return r;
      },
    },
    {
      name: 'terraria_learn',
      description: '学习回放（只读 learn.jsonl，不产生游戏动作）：把模组在 LEARNING 模式录下的真实玩家输入同步成可读的「动作路径」。learn.jsonl 在桥接目录，每行一个采样（session/t/ts/x/y/left/right/jump/down/use/use_tile/mouse_left/mouse_right/mouse_x/mouse_y/held）。action=summary 会话一览与统计（采样数、tick 范围、按键计数、手持物）；paths 取动作路径（同 session 内：右键交互/使用物品攻击/跳跃/向左走/向右走/下蹲/静止，动作或手持物变化、或断档>40 tick 切段；可按 session 过滤、limit 取最近 N 段）；sync 把结果写成桥接目录的 learned-paths.json 与 learned-paths.md（可选 session/outDir）。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['summary', 'paths', 'sync'] },
          session: { type: 'string', maxLength: 80 },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
          outDir: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      run: async (args) => {
        try {
          switch (args.action) {
            case 'summary': return interaction.learnSummary();
            case 'paths': return { session: args.session || null, episodes: interaction.learnPaths({ session: args.session, limit: args.limit }) };
            case 'sync': return interaction.learnSync({ session: args.session, outDir: args.outDir });
            default: throw new BridgeError('BAD_ARGS', 'action 只能是 summary / paths / sync');
          }
        } catch (e) { if (e instanceof LearningError) throw new BridgeError(e.code, e.message, e.details); throw e; }
      },
    },
  ];
}
