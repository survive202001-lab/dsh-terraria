import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { BridgeClient, BridgeError, validateOps, preflightOps, eventsAfter, listActionTrees, expandActionTree } from '../bridge-client.mjs';
import { FakeMod } from './fake-mod.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..', 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class McpChild {
  constructor(dir) {
    this.child = spawn(process.execPath, [SERVER], { env: { ...process.env, TERRARIA_AGENTBRIDGE_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.child.stderr.on('data', (d) => { this.stderr += d.toString(); });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch (e) { for (const p of this.pending.values()) p.reject(new Error('non-JSON on stdout: ' + line + ' / ' + this.stderr)); return; }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error('RPC error ' + JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    });
  }
  sendRaw(obj) { this.child.stdin.write(JSON.stringify(obj) + '\n'); }
  request(method, params, timeoutMs = 12000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout waiting for ${method}; stderr=${this.stderr}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }
  async call(name, args) { return this.request('tools/call', { name, arguments: args }); }
  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => { this.child.once('exit', resolve); setTimeout(() => { this.child.kill(); resolve(); }, 1500); });
  }
}

const jsonOf = (result) => JSON.parse(result.content[0].text);

test('validateOps is a strict whitelist and caps plan size', () => {
  assert.deepEqual(validateOps([{ op: 'wait', ms: 15 }, { op: 'walk', x: 12 }, { op: 'climb', ms: 800 }, { op: 'pickup', range: 4, ms: 100 }, { op: 'cursor', x: 3, y: 4 }, { op: 'click', x: 3, y: 4, button: 'right' }]), [
    { op: 'wait', ms: 15 }, { op: 'walk', x: 12 }, { op: 'climb', ms: 800 }, { op: 'pickup', range: 4, ms: 100 }, { op: 'cursor', x: 3, y: 4 }, { op: 'click', x: 3, y: 4, button: 'right' },
  ]);
  const bad = [
    [{ op: 'tp', x: 1, y: 2 }], [{ op: 'god', n: 1 }], [{ op: 'spawn' }], [{ op: 'observe' }], [{ op: 'exit' }],
    Array.from({ length: 25 }, () => ({ op: 'wait', ms: 15 })),
    [{ op: 'walk' }], [{ op: 'walk', x: 1, ms: 1 }], [{ op: 'wait', ms: 15.5 }], [{ op: 'select', item: '' }],
    [{ op: 'mine', x: 1, y: 2, n: 3 }], [{ op: 'say', item: 'a\nb' }], [{ op: 'wait', ms: 15, extra: true }], [null],
    [{ op: 'climb', ms: 0 }], [{ op: 'climb', ms: 5001 }], [{ op: 'climb', ms: 100, item: 'up' }],
    [{ op: 'click', x: 1, y: 2, button: 'middle' }], [{ op: 'click', x: 1, y: 2 }], [{ op: 'cursor', x: -1, y: 2 }],
  ];
  for (const ops of bad) assert.throws(() => validateOps(ops), (e) => e instanceof BridgeError && ['BAD_OP', 'BAD_OPS'].includes(e.code), JSON.stringify(ops).slice(0, 80));
});

test('MCP stdio protocol, status, whitelist, task lifecycle and pause/resume', { timeout: 30000 }, async () => {
  const fake = new FakeMod({ opDelayMs: 70 }).start();
  const mcp = new McpChild(fake.dir);
  try {
    await sleep(80);
    const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'node-test', version: '1' } });
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.equal(init.serverInfo.name, 'terraria-bridge');
    assert.ok(init.capabilities.tools);
    mcp.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.deepEqual(await mcp.request('ping', {}), {});

    const list = await mcp.request('tools/list', {});
    assert.deepEqual(list.tools.map((t) => t.name), ['terraria_status', 'terraria_control', 'terraria_do', 'terraria_task', 'terraria_actiontree', 'terraria_notebook', 'terraria_diary', 'terraria_toolbench', 'terraria_learn', 'terraria_lookup', 'terraria_diagnose']);
    for (const t of list.tools) { assert.ok(t.description.length > 20); assert.equal(t.inputSchema.type, 'object'); }
    assert.ok(!list.tools.find((t) => t.name === 'terraria_do').description.includes('?见下'));

    const status = jsonOf(await mcp.call('terraria_status', {}));
    assert.equal(status.connected, true);
    assert.equal(status.session, fake.session);
    assert.equal(status.paused, false);
    assert.equal(status.player.hp, 100);
    assert.equal(status.player.inv, undefined, 'inventory omitted unless requested');
    assert.equal(status.recentLog.length > 0, true);

    const full = jsonOf(await mcp.call('terraria_status', { includeInventory: true }));
    assert.deepEqual(full.player.inv[0], ['CopperPickaxe', 1]);
    assert.equal(status.env.terraria, '1.4.5.8');
    assert.deepEqual(status.notebook, { guess: 0, confirmed: 0, refuted: 0, total: 0 });
    assert.equal(typeof status.diary.overdue, 'boolean');

    // 调查手记：新建 → 没证据不能确认 → 带观察证据确认
    const nbAdd = jsonOf(await mcp.call('terraria_notebook', { action: 'add', claim: '东边有史莱姆', kind: 'entity' }));
    assert.equal(nbAdd.id, 'n-0001');
    assert.equal(nbAdd.status, 'guess');
    const nbNoEv = await mcp.call('terraria_notebook', { action: 'update', id: 'n-0001', status: 'confirmed' });
    assert.equal(nbNoEv.isError, true);
    assert.equal(jsonOf(nbNoEv).error, 'NEED_EVIDENCE');
    const nbUpd = jsonOf(await mcp.call('terraria_notebook', { action: 'update', id: 'n-0001', status: 'confirmed', addEvidence: [{ type: 'observation', session: fake.session, tick: 0, note: 'smoke 观察' }] }));
    assert.equal(nbUpd.entry.status, 'confirmed');
    assert.equal(nbUpd.entry.evidence[0].verified, true);
    const nbList = jsonOf(await mcp.call('terraria_notebook', { action: 'list', status: 'confirmed' }));
    assert.equal(nbList.items.length, 1);

    // 鲸鱼日记：每游戏日一条，重复写被拒
    const diaryOk = jsonOf(await mcp.call('terraria_diary', { action: 'write', events: ['冒烟测试'], feeling: '平静' }));
    assert.equal(diaryOk.entry.day, 5);
    assert.equal(diaryOk.late, false);
    const diaryDup = await mcp.call('terraria_diary', { action: 'write', events: ['再来一次'], feeling: 'x' });
    assert.equal(diaryDup.isError, true);
    assert.equal(jsonOf(diaryDup).error, 'DUP_DAY');
    const diaryList = jsonOf(await mcp.call('terraria_diary', { action: 'list' }));
    assert.equal(diaryList.total, 1);

    // 工具台：只读，section 取数
    const tbTools = jsonOf(await mcp.call('terraria_toolbench', { section: 'tools' }));
    assert.equal(tbTools.tools.current.item, 'CopperPickaxe');
    assert.equal(tbTools.tools.current.kinds[0], 'pick');
    const tbEnv = jsonOf(await mcp.call('terraria_toolbench', { section: 'env' }));
    assert.equal(tbEnv.env.terraria, '1.4.5.8');
    const tbBad = await mcp.call('terraria_toolbench', { section: 'nope' });
    assert.equal(tbBad.isError, true);
    assert.equal(jsonOf(tbBad).error, 'BAD_SECTION');

    // A dev/cheat op is rejected in the client before touching the bridge directory.
    const seqBeforePath = path.join(fake.dir, 'seq.txt');
    const seqBefore = fs.existsSync(seqBeforePath) ? fs.readFileSync(seqBeforePath, 'utf8') : null;
    const cheat = await mcp.call('terraria_do', { ops: [{ op: 'tp', x: 10, y: 10 }] });
    assert.equal(cheat.isError, true);
    assert.equal(jsonOf(cheat).error, 'BAD_OP');
    const seqAfter = fs.existsSync(seqBeforePath) ? fs.readFileSync(seqBeforePath, 'utf8') : null;
    assert.equal(seqAfter, seqBefore, 'rejected plan must not be sent');

    const unknown = await mcp.call('no_such_tool', {});
    assert.equal(unknown.isError, true);
    assert.equal(jsonOf(unknown).error, 'UNKNOWN_TOOL');

    const task = jsonOf(await mcp.call('terraria_do', { title: '冒烟测试', ops: [{ op: 'wait', ms: 40 }, { op: 'select', item: 'CopperPickaxe' }], timeoutMs: 3000 }));
    assert.equal(task.timedOut, false);
    assert.equal(task.ok, true);
    assert.equal(task.task.state, 'done');
    assert.equal(task.task.total, 2);
    assert.equal(task.task.ok, 2);
    assert.equal(task.receipts.length, 2);
    assert.deepEqual(task.receipts.map((r) => [r.op, r.status]), [['wait', 'success'], ['select', 'success']]);
    assert.equal(task.receipts[1].evidence.checks[0].ok, true);
    const written = JSON.parse(fs.readFileSync(path.join(fake.dir, 'cmd.json'), 'utf8'));
    assert.equal(written.session_id, fake.session);
    assert.equal(written.task_id, task.task.id);
    assert.equal(written.ops[0].op, 'wait');
    const hb = JSON.parse(fs.readFileSync(path.join(fake.dir, 'heartbeat.json'), 'utf8'));
    assert.equal(hb.session_id, fake.session);
    assert.equal(hb.ttl_ms, 2500);
    assert.ok(hb.controller.startsWith('dsh-terraria-'));
    assert.ok(Number.isFinite(hb.counter));

    const queried = jsonOf(await mcp.call('terraria_task', { task_id: task.task.id }));
    assert.equal(queried.task.state, 'done');
    assert.equal(queried.receipts.length, 2);

    const paused = jsonOf(await mcp.call('terraria_control', { action: 'pause' }));
    assert.equal(paused.game.paused, true);
    assert.equal(paused.receipt.status, 'success');
    const refused = await mcp.call('terraria_do', { ops: [{ op: 'wait', ms: 20 }], timeoutMs: 1000 });
    assert.equal(refused.isError, true);
    assert.equal(jsonOf(refused).error, 'GAME_PAUSED');
    assert.equal(jsonOf(refused).details.pauseReason, 'manual');

    const resumed = jsonOf(await mcp.call('terraria_control', { action: 'resume' }));
    assert.equal(resumed.game.paused, false);
    const afterResume = jsonOf(await mcp.call('terraria_do', { title: '恢复后', ops: [{ op: 'jump', ms: 50 }], timeoutMs: 3000 }));
    assert.equal(afterResume.ok, true);
    assert.equal(afterResume.task.state, 'done');

    // clear maps to the acknowledged stop flush.
    const cleared = jsonOf(await mcp.call('terraria_control', { action: 'clear' }));
    assert.equal(cleared.action, 'clear');
    assert.equal(cleared.receipt.status, 'success');
    const wire = JSON.parse(fs.readFileSync(path.join(fake.dir, 'cmd.json'), 'utf8'));
    assert.equal(wire.ops[0].op, 'stop');
  } finally {
    await mcp.close();
    fake.cleanup();
  }
});

test('status exposes env, held kinds, notebook counts and non-blocking night diary reminders', { timeout: 15000 }, async () => {
  const fake = new FakeMod({ opDelayMs: 40, tickMs: 20, isDay: false, time: 1000, dayNum: 5 }).start();
  const mcp = new McpChild(fake.dir);
  try {
    await sleep(80);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'node-test', version: '1' } });
    mcp.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const night = jsonOf(await mcp.call('terraria_status', {}));
    assert.equal(night.connected, true);
    assert.deepEqual(night.env, { terraria: '1.4.5.8', tml: 'v9999.0 1.4.5 Dev', mod: '0.2', protocol: '1' });
    assert.equal(night.held.name, 'CopperPickaxe');
    assert.deepEqual(night.held.kinds, ['pick']);
    assert.deepEqual(night.notebook, { guess: 0, confirmed: 0, refuted: 0, total: 0 });
    assert.equal(night.player.inv, undefined);
    assert.equal(night.diary.available, true);
    assert.equal(night.diary.isDay, false);
    assert.equal(night.diary.writtenToday, false);
    assert.equal(night.diary.overdue, true);
    assert.deepEqual(night.diary.overdueDays, [5]);
    assert.match(night.diary.reminder, /第 5 天的鲸鱼日记还没写/);
    assert.equal(night.diaryReminder, night.diary.reminder);

    // 提醒只是信息：入夜未写日记时，动作仍可照常执行，并随结果再次提醒。
    const task = jsonOf(await mcp.call('terraria_do', { title: '夜间提醒不拦动作', ops: [{ op: 'wait', ms: 40 }], timeoutMs: 3000 }));
    assert.equal(task.ok, true);
    assert.equal(task.task.state, 'done');
    assert.match(task.diaryReminder, /第 5 天/);

    const added = jsonOf(await mcp.call('terraria_notebook', { action: 'add', claim: '宝箱在左边', kind: 'place' }));
    assert.equal(added.id, 'n-0001');
    const counted = jsonOf(await mcp.call('terraria_status', {}));
    assert.deepEqual(counted.notebook, { guess: 1, confirmed: 0, refuted: 0, total: 1 });

    const written = jsonOf(await mcp.call('terraria_diary', { action: 'write', events: ['夜巡'], feeling: '安心' }));
    assert.equal(written.entry.day, 5);
    assert.equal(written.late, false);
    assert.equal(written.diary.overdue, false);
    assert.equal(written.diary.reminder, '');
    const afterWriting = jsonOf(await mcp.call('terraria_status', {}));
    assert.equal(afterWriting.diary.writtenToday, true);
    assert.equal(afterWriting.diary.overdue, false);
    assert.deepEqual(afterWriting.diary.overdueDays, []);
    assert.equal(afterWriting.diary.reminder, '');
    assert.equal(afterWriting.diaryReminder, undefined);

    // 跨到第 7 天仍缺第 6 天：先提醒，补写过去天后标 late 且提醒消失。
    fake.dayNum = 7;
    fake.isDay = true;
    fake.time = 1000;
    fake.writeState();
    const overdueYesterday = jsonOf(await mcp.call('terraria_status', {}));
    assert.equal(overdueYesterday.diary.dayNum, 7);
    assert.deepEqual(overdueYesterday.diary.overdueDays, [6]);
    const late = jsonOf(await mcp.call('terraria_diary', { action: 'write', day: 6, events: ['补写昨天'], feeling: '踏实' }));
    assert.equal(late.entry.day, 6);
    assert.equal(late.late, true);
    assert.equal(late.diary.overdue, false);
    assert.equal(late.diary.reminder, '');
    const afterLate = jsonOf(await mcp.call('terraria_status', {}));
    assert.equal(afterLate.diary.totalEntries, 2);
    assert.equal(afterLate.diary.overdue, false);
    assert.equal(afterLate.diaryReminder, undefined);
  } finally {
    await mcp.close();
    fake.cleanup();
  }
});

test('timeout releases the lease, the mod pauses itself and stops work; resume recovers', { timeout: 20000 }, async () => {
  const fake = new FakeMod({ opDelayMs: 8000, tickMs: 15 }).start();
  const client = new BridgeClient({ dir: fake.dir, ttlMs: 500, heartbeatMs: 80 });
  try {
    await sleep(60);
    const started = Date.now();
    const timed = await client.doTask({ title: '长任务超时', ops: [{ op: 'wait', ms: 8000 }, { op: 'select', item: 'Torch' }], timeoutMs: 300 });
    const elapsed = Date.now() - started;
    assert.equal(timed.timedOut, true);
    assert.equal(timed.ok, false);
    assert.ok(timed.task, 'final task snapshot should be returned after lease-expiry');
    assert.equal(timed.task.state, 'stopped');
    assert.equal(timed.task.stopped, 2);
    assert.equal(timed.game.paused, true);
    assert.equal(timed.game.pauseReason, 'lease-expired');
    assert.ok(elapsed >= 450 && elapsed < 4000, `elapsed ${elapsed}ms`);
    assert.equal(client._lease, null);
    assert.equal(client._active.size, 0);
    const hbAfter = fs.readFileSync(path.join(fake.dir, 'heartbeat.json'), 'utf8');
    await sleep(450);
    assert.equal(fs.readFileSync(path.join(fake.dir, 'heartbeat.json'), 'utf8'), hbAfter, 'no heartbeat after timeout');
    assert.equal(fake.lease.active, false);
    assert.equal(fake.work.length, 0);

    const refused = await client.doTask({ ops: [{ op: 'jump', ms: 30 }], timeoutMs: 500 }).catch((e) => e);
    assert.ok(refused instanceof BridgeError);
    assert.equal(refused.code, 'GAME_PAUSED');

    const resumed = await client.control('resume');
    assert.equal(resumed.receipt.status, 'success');
    assert.equal(resumed.game.paused, false);
    const again = await client.doTask({ title: '恢复', ops: [{ op: 'jump', ms: 30 }], timeoutMs: 3000 });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.task.state, 'done');
  } finally {
    client.close();
    fake.cleanup();
  }
});

test('bridge not running is reported without waiting', { timeout: 8000 }, async () => {
  const missing = path.join(fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '.', 'agentbridge-empty-')), 'missing');
  const client = new BridgeClient({ dir: missing, ttlMs: 500, heartbeatMs: 80 });
  const e = await client.doTask({ ops: [{ op: 'wait', ms: 20 }] }).catch((err) => err);
  assert.ok(e instanceof BridgeError);
  assert.equal(e.code, 'BRIDGE_NOT_RUNNING');
  const ctl = await client.control('resume').catch((err) => err);
  assert.ok(ctl instanceof BridgeError);
  assert.equal(ctl.code, 'BRIDGE_NOT_RUNNING');
});

test('mod safety pause survives world load / mode switch and controller resume is rejected', () => {
  const cs = fs.readFileSync(path.resolve(HERE, '..', 'mod', 'AgentBridge145', 'AgentBridge.cs'), 'utf8');
  const onWorldStart = cs.indexOf('public override void OnWorldLoad()');
  const onWorldEnd = cs.indexOf('void Log(string s)', onWorldStart);
  assert.ok(onWorldStart >= 0 && onWorldEnd > onWorldStart, 'OnWorldLoad source found');
  const onWorld = cs.slice(onWorldStart, onWorldEnd);
  assert.ok(!/_paused\s*=\s*false/.test(onWorld), 'OnWorldLoad must not clear safety pause');
  const setModeStart = cs.indexOf('void SetMode(int m)');
  const setModeEnd = cs.indexOf('void SetMode(bool dev)', setModeStart);
  assert.ok(setModeStart >= 0 && setModeEnd > setModeStart, 'SetMode source found');
  const setMode = cs.slice(setModeStart, setModeEnd);
  assert.ok(!/_paused\s*=\s*false/.test(setMode), 'SetMode must not clear safety pause');
  assert.ok(cs.includes('resume requires in-game human confirmation'));
  assert.ok(cs.includes('Audit("reject-resume"'));
});

test('mod WriteState emits one structured held object and keeps the legacy label separate', () => {
  const cs = fs.readFileSync(path.resolve(HERE, '..', 'mod', 'AgentBridge145', 'AgentBridge.cs'), 'utf8');
  const start = cs.indexOf('void WriteState()');
  assert.ok(start >= 0, 'WriteState source found');
  const body = cs.slice(start, cs.indexOf('\n\t}', start));
  const heldKeys = body.match(/sb\.Append\(",\\"held\\":/g) || [];
  assert.equal(heldKeys.length, 1, 'duplicate held key would overwrite the structured object');
  assert.match(body, /\\"kinds\\":/);
  assert.match(body, /\\"heldName\\":/);
  assert.match(body, /\\"env\\":/);
  assert.match(body, /\\"dayNum\\":/);
});

test('mod keybinds: mode cycle uses a registered keybind (not hardcoded Keys.V) so game key settings apply', () => {
  const cs = fs.readFileSync(path.resolve(HERE, '..', 'mod', 'AgentBridge145', 'AgentBridge.cs'), 'utf8');
  assert.ok(cs.includes('KeybindLoader.RegisterKeybind(this, "CycleMode"'));
  assert.ok(cs.includes('KeyCycle.JustPressed'));
  assert.ok(!cs.includes('Main.keyState.IsKeyDown(Keys.V)'));
  assert.ok(cs.includes('KeyLabel(AgentBridgeMod.KeyCycle') || cs.includes('KeyLabel('));
  // F9 被用户用作物品栏快捷键：默认不绑定 PauseAI，避免与游戏键位冲突
  assert.ok(cs.includes('KeybindLoader.RegisterKeybind(this, "PauseAI", Keys.None)'));
  assert.ok(!cs.includes('Keys.F9'));
});

test('mod mouse cursor ops: cursor moves the in-game mouse, click right uses the tile under the mouse', () => {
  const cs = fs.readFileSync(path.resolve(HERE, '..', 'mod', 'AgentBridge145', 'AgentBridge.cs'), 'utf8');
  assert.ok(cs.includes('case "cursor":'));
  assert.ok(cs.includes('case "click":'));
  assert.ok(cs.includes('Main.mouseX = (int)('));
  assert.ok(cs.includes('controlUseTile = true'));
  assert.ok(cs.includes('Main.mouseRight = true'));
  assert.ok(cs.includes('_cursorUntil'));
  assert.ok(cs.includes('_clickUntil'));
  assert.ok(cs.includes('npc.catchItem <= 0'), 'critters should be attackable targets');
});

test('action trees expand into validated ops, reject bad params and support custom/nested trees', () => {
  const trees = listActionTrees();
  assert.ok(trees.some((t) => t.name === 'walk-to' && t.source === 'builtin'));
  assert.ok(trees.some((t) => t.name === 'use-tile' && t.source === 'builtin'));
  assert.deepEqual(expandActionTree('walk-to', { x: 12 }), [{ op: 'walk', x: 12, ms: 5000 }]);
  assert.deepEqual(expandActionTree('use-tile', { x: 3, y: 4 }), [{ op: 'click', x: 3, y: 4, button: 'right', ms: 90 }]);
  assert.deepEqual(expandActionTree('move-cursor', { x: 5, y: 6 }), [{ op: 'cursor', x: 5, y: 6, ms: 600 }]);
  assert.throws(() => expandActionTree('not-a-tree', {}), (e) => e instanceof BridgeError && e.code === 'UNKNOWN_TREE');
  assert.throws(() => expandActionTree('use-tile', { x: 1, y: 2, button: 'middle' }), (e) => e instanceof BridgeError && e.code === 'BAD_TREE_PARAM');
  assert.throws(() => expandActionTree('walk-to', { x: 1.5 }), (e) => e instanceof BridgeError && e.code === 'BAD_TREE_PARAM');
  // 自定义树（项目根 actiontrees.json）：嵌套引用内置树 + $参数替换
  const ops = expandActionTree('walk-and-use', { x: 12, y: 34 });
  assert.equal(ops[0].op, 'walk');
  assert.equal(ops[0].x, 12);
  assert.ok(ops.some((o) => o.op === 'click' && o.x === 12 && o.y === 34 && o.button === 'right'));
});

test('mod diagnostics: Diag() writes diag.jsonl and is wired at startup/pause/fail/packet/exception', () => {
  const cs = fs.readFileSync(path.resolve(HERE, '..', 'mod', 'AgentBridge145', 'AgentBridge.cs'), 'utf8');
  assert.ok(cs.includes('void Diag(string level'));
  assert.ok(cs.includes('"diag.jsonl"'));
  assert.ok(cs.includes('diag.old.jsonl'));
  assert.ok(cs.includes('Diag("warn", "pause"'));
  assert.ok(cs.includes('"op-" + st'));
  assert.ok(cs.includes('Diag("warn", "reject-packet"'));
  assert.ok(cs.includes('Diag("error", "update-exception"'));
  assert.ok(cs.includes('Diag("info", "startup"'));
  assert.ok(cs.includes('Diag("warn", "poll-bad-json"'));
  assert.ok(cs.includes('Diag("error", "audit-load"'));
});

test('preflightOps blocks structural errors and downgrades stale inventory to warnings', () => {
  const state = {
    paused: false, mode: 'play', world: { tiles: [4200, 1200] },
    p: { dead: false, inv: [['CopperPickaxe', 1], ['Torch', 12]] },
  };
  const ok = preflightOps([{ op: 'wait', ms: 20 }, { op: 'select', item: 'copperpickaxe' }, { op: 'mine', x: 4199, y: 1199 }], state);
  assert.equal(ok.ok, true);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.warnings.length, 0);
  assert.deepEqual(ok.checked.tiles, [4200, 1200]);
  assert.equal(ok.checked.inventoryKnown, true);

  const oob = preflightOps([{ op: 'wait', ms: 20 }, { op: 'mine', x: 4200, y: 5 }, { op: 'place', item: 'Torch', x: 10, y: 1200 }], state);
  assert.equal(oob.ok, false);
  assert.deepEqual(oob.errors.map((e) => [e.index, e.op, e.code]), [[1, 'mine', 'OUT_OF_WORLD'], [2, 'place', 'OUT_OF_WORLD']]);

  const blocked = preflightOps([{ op: 'wait', ms: 20 }], { ...state, paused: true, pauseReason: 'dead', mode: 'learning', p: { dead: true, inv: [] } });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.errors.map((e) => e.code), ['GAME_PAUSED', 'MODE_LEARNING', 'PLAYER_DEAD']);
  assert.match(blocked.errors[0].message, /dead/);

  const stale = preflightOps([{ op: 'select', item: 'NebulaBlaze' }, { op: 'place', item: 'Torch', x: 5, y: 5 }], state);
  assert.equal(stale.ok, true, 'missing inventory item is only a warning');
  assert.deepEqual(stale.warnings.map((w) => [w.index, w.code]), [[0, 'ITEM_NOT_IN_SNAPSHOT']]);

  const unknownState = preflightOps([{ op: 'mine', x: 999999, y: 5 }], {});
  assert.equal(unknownState.ok, true, 'no world snapshot means no bounds check');
  assert.equal(unknownState.checked.tiles, null);
});

test('eventsAfter returns only newer events and flags ring-buffer truncation', () => {
  const all = [{ seq: 10 }, { seq: 11 }, { seq: 12 }];
  assert.deepEqual(eventsAfter(all, 11), { events: [{ seq: 12 }], truncated: false });
  assert.deepEqual(eventsAfter(all, 10).events.map((e) => e.seq), [11, 12]);
  assert.equal(eventsAfter(all, 10).truncated, false);
  assert.equal(eventsAfter(all, 5).truncated, true, 'seq 6..9 were pushed out of the ring');
  assert.deepEqual(eventsAfter(all, null), { events: all, truncated: false });
  assert.deepEqual(eventsAfter(null, 3), { events: [], truncated: false });
});

test('dryRun preflights without touching the bridge; do results carry events and wallMs', { timeout: 25000 }, async () => {
  const fake = new FakeMod({ opDelayMs: 40, tickMs: 15 }).start();
  const mcp = new McpChild(fake.dir);
  try {
    await sleep(80);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'node-test', version: '1' } });
    mcp.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const before = jsonOf(await mcp.call('terraria_status', {}));
    assert.equal(before.eventSeq, 0);
    assert.deepEqual(before.events, []);
    assert.equal(before.eventsTruncated, false);

    // dryRun: 只预检，不写 cmd.json / heartbeat.json，不占用序号
    const dry = jsonOf(await mcp.call('terraria_do', { dryRun: true, ops: [{ op: 'wait', ms: 20 }, { op: 'select', item: 'CopperPickaxe' }] }));
    assert.equal(dry.dryRun, true);
    assert.equal(dry.ok, true);
    assert.equal(dry.wouldSend, true);
    assert.equal(dry.preflight.errors.length, 0);
    assert.equal(dry.game.paused, false);
    assert.equal(dry.game.player.hp, 100);
    assert.equal(fs.existsSync(path.join(fake.dir, 'cmd.json')), false, 'dryRun must not write cmd.json');
    assert.equal(fs.existsSync(path.join(fake.dir, 'heartbeat.json')), false, 'dryRun must not start a lease');
    assert.equal(fake.lastSeq, 0);

    const bad = jsonOf(await mcp.call('terraria_do', { dryRun: true, ops: [{ op: 'mine', x: 4200, y: 5 }] }));
    assert.equal(bad.ok, false);
    assert.equal(bad.wouldSend, false);
    assert.equal(bad.preflight.errors[0].code, 'OUT_OF_WORLD');
    assert.equal(fs.existsSync(path.join(fake.dir, 'cmd.json')), false);

    // 真任务：返回带本次任务期间的事件与耗时
    const task = jsonOf(await mcp.call('terraria_do', { title: '事件与耗时', ops: [{ op: 'wait', ms: 30 }, { op: 'select', item: 'Torch' }], timeoutMs: 4000 }));
    assert.equal(task.ok, true);
    assert.equal(task.task.state, 'done');
    assert.ok(Array.isArray(task.events), 'events carried on do result');
    assert.ok(task.events.length >= 2, 'receipt events should be carried back');
    assert.ok(task.events.every((e) => e.seq > before.eventSeq));
    assert.equal(task.eventsTruncated, false);
    assert.ok(Number.isFinite(task.wallMs) && task.wallMs >= 0);

    // 游标增量：只返回比游标新的事件
    const after = jsonOf(await mcp.call('terraria_status', {}));
    const cursor = after.eventSeq;
    assert.ok(cursor > 0);
    const delta = jsonOf(await mcp.call('terraria_status', { sinceEventSeq: cursor - 1 }));
    assert.deepEqual(delta.events.map((e) => e.seq), [cursor]);
    assert.equal(delta.eventsTruncated, false);
    const none = jsonOf(await mcp.call('terraria_status', { sinceEventSeq: cursor }));
    assert.deepEqual(none.events, []);
    assert.equal(none.eventsTruncated, false);

    // 环形缓冲挤掉旧事件时给 truncated 标记
    for (let i = 0; i < 90; i++) fake._emit('tick', {});
    fake.writeState();
    const gap = jsonOf(await mcp.call('terraria_status', { sinceEventSeq: cursor }));
    assert.equal(gap.eventsTruncated, true);
    assert.ok(gap.events.length <= 80);
    assert.ok(gap.events.every((e) => e.seq > cursor));
  } finally {
    await mcp.close();
    fake.cleanup();
  }
});

test('mod risk tiers, step precheck and event ring are wired in source', () => {
  const root = path.resolve(HERE, '..', 'mod', 'AgentBridge145');
  const cs = fs.readFileSync(path.join(root, 'AgentBridge.cs'), 'utf8');
  const tb = fs.readFileSync(path.join(root, 'Toolbench.cs'), 'utf8');
  const riskStart = cs.indexOf('static string RiskName(string op)');
  assert.ok(riskStart >= 0, 'RiskName source found');
  const riskBody = cs.slice(riskStart, cs.indexOf('\n\t}', riskStart));
  const ops = ['wait','observe','say','select','walk','jump','climb','cursor','click','goto','pickup','heal','info','iteminfo','recipes','probe',
    'mine','place','placewall','attack','craft','use','hold','equip','drop','find','scan','nav','buff','bridge',
    'tp','god','smite','scoop','spawn','invasion','lootnear','chestitems','save','exit','hover','digdown','dig','buffself',
    'pause','stop','clear','resume'];
  for (const op of ops) assert.ok(riskBody.includes(`"${op}"`), `RiskName must classify ${op}`);

  const stepStart = cs.indexOf('void Step()');
  assert.ok(stepStart >= 0, 'Step source found');
  const step = cs.slice(stepStart, cs.indexOf('\n\tvoid Receipt2(', stepStart));
  const precheckAt = step.indexOf('if (!Precheck(_cur, out string pw))');
  assert.ok(precheckAt >= 0, 'Step must run the second deterministic check after dequeue');
  assert.ok(precheckAt < step.indexOf('_opStartTick = _t'), 'precheck runs before timing/execution');
  assert.ok(step.includes('Emit("op"'), 'precheck rejection emits an event');
  assert.ok(cs.includes('Emit("paused"') && cs.includes('Emit("resumed"') && cs.includes('Emit("mode"'));
  assert.ok(cs.includes('Emit("damaged"'));
  assert.ok(tb.includes('b.Emit("killed"'));
  assert.ok(tb.includes('Emit("day"') && tb.includes('Emit("dusk"') && tb.includes('Emit("died"'));
  assert.ok(tb.includes('Emit("weather"') && tb.includes('Emit("event"'));

  const wsStart = cs.indexOf('void WriteState()');
  const ws = cs.slice(wsStart, cs.indexOf('\n\t}', wsStart));
  assert.match(ws, /eventSeq/);
  assert.match(ws, /events/);
  assert.match(ws, /elapsedMs/);
  assert.match(ws, /elapsedTicks/);
  assert.match(ws, /risk/);
  assert.match(ws, /wallMs/);
});
