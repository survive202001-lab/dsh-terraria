#!/usr/bin/env node
// Zero-dependency stdio MCP server for the Terraria AgentBridge mod. stdout is protocol-only.
// 四个模块：bridge（游戏内控制）/ interaction（AI 角色互动：手记·日记·工具台）/ gamedata（资料查询）/ diagnostics（排错）。
import readline from 'node:readline';
import { BridgeClient, BridgeError, createBridgeTools } from './modules/bridge/index.mjs';
import { createInteraction, createInteractionTools } from './modules/interaction/index.mjs';
import { createGameData, createGamedataTools } from './modules/gamedata/index.mjs';
import { createDiagnosticsTools } from './modules/diagnostics/index.mjs';

const VERSION = '0.4.0';
const client = new BridgeClient();
const interaction = createInteraction(client);
const gamedata = createGameData();
const SERVER = { name: 'terraria-bridge', version: VERSION };

const TOOLS = [
  ...createBridgeTools(client, {
    statusExtras: (view) => interaction.applyToStatus(view),
    taskExtras: (result) => interaction.applyToTaskResult(result),
  }),
  ...createInteractionTools(interaction),
  ...createGamedataTools(gamedata),
  ...createDiagnosticsTools({ dir: client.dir, dataDir: gamedata.root }),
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
          instructions: '泰拉瑞亚日常辅助（AgentBridge 模组），分四块：①bridge（terraria_status/control/do/task/actiontree）——先 terraria_status 确认 connected 且未暂停（顺便看 env 版本、eventSeq、notebook 计数、diary 提醒），用 terraria_do 提交小步动作（可先 dryRun:true 预检），用 sinceEventSeq 游标增量读事件，常用动作模板用 terraria_actiontree 调用；②AI 角色互动——调查手记 terraria_notebook、鲸鱼日记 terraria_diary、只读工具台 terraria_toolbench、学习回放 terraria_learn（把 LEARNING 模式录到的真实操作同步成动作路径）；③游戏资料——terraria_lookup 查离线泰拉瑞亚数据包（物品/配方/怪物/掉落/缓存页）；④排错——terraria_diagnose 读桥接目录日志自动生成检查项与原因说明（writeReport=true 可落成 diagnose-report.md）。遇到 paused/lease-expired/dead 先看 terraria_status 与 terraria_diagnose，请用户在游戏内输入 /bridge resume（或在「设置 → 键位 → AgentBridge145」里自行绑定的暂停键，默认不绑定）人工确认恢复（控制器发出的 resume 会被模组拒绝）。所有动作受模组安全暂停、租约、风险分级、执行前二次校验和回执保护；日记提醒只提醒、不拦动作。',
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
          if (e instanceof BridgeError || e?.name === 'GameDataError') return reply({ result: textResult({ error: e.code || 'ERROR', message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) }, true) });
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
