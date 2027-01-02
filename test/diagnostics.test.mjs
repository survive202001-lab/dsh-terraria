import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiagnostics, createDiagnosticsTools, defaultBridgeDir, EXPLAIN } from '../modules/diagnostics/index.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'terraria-diag-'));
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');

function goodDir() {
  const dir = tmp();
  write(dir, 'hello.json', { session: 'sess-1', mode: 'play', inWorld: true, paused: false, pauseReason: '', tick: 100, env: { terraria: '1.4.5.8', tml: 'v1', mod: '0.8', protocol: '1' } });
  write(dir, 'state.json', {
    tick: 100, status: 'idle', queue: 0, mode: 'play', paused: false, pauseReason: '', session: 'sess-1', failStreak: 0, eventSeq: 0, events: [],
    env: { terraria: '1.4.5.8', tml: 'v1', mod: '0.8', protocol: '1' },
    world: { id: 1, name: '测试世界', day: true, time: 1000, dayNum: 3, tiles: [4200, 1200], difficulty: 'classic', hardmode: false },
    p: { x: 100, y: 200, hp: 100, hpMax: 100, mp: 20, mpMax: 20, dead: false, held: 'CopperPickaxe', inv: [['CopperPickaxe', 1]] },
    receipts: [], tasks: [], log: ['[1] ok'],
  });
  write(dir, 'heartbeat.json', { session_id: 'sess-1', ttl_ms: 5000, controller: 'c', counter: '1' });
  write(dir, 'audit.log', '{"op":"pause","reason":"manual","hash":"abc"}\n');
  write(dir, 'diag.jsonl', '{"t":"now","level":"info","msg":"started"}\n');
  return dir;
}

test('桥接目录缺失 → BRIDGE_NOT_RUNNING', () => {
  const dir = tmp();
  const rep = createDiagnostics().inspect(dir, { tail: 5 });
  assert.ok(rep.issues.some((i) => i.code === 'BRIDGE_NOT_RUNNING'));
  assert.equal(rep.summary.connected, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('健康目录：没有 error 级问题，摘要读到连接/世界/角色', () => {
  const dir = goodDir();
  const rep = createDiagnostics().inspect(dir, { tail: 5 });
  assert.equal(rep.summary.connected, true);
  assert.equal(rep.summary.session, 'sess-1');
  assert.equal(rep.summary.world.name, '测试世界');
  assert.equal(rep.summary.player.hp, 100);
  assert.equal(rep.issues.filter((i) => i.severity === 'error').length, 0);
  assert.ok(!rep.issues.some((i) => i.code === 'BRIDGE_NOT_RUNNING'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('问题识别：暂停原因 / 心跳过期 / 命令未确认 / audit 损坏 / diag 警告 / 玩家死亡', () => {
  const dir = goodDir();
  const hello = JSON.parse(fs.readFileSync(path.join(dir, 'hello.json'), 'utf8'));
  hello.paused = true; hello.pauseReason = 'lease-expired';
  write(dir, 'hello.json', hello);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  state.paused = true; state.pauseReason = 'lease-expired'; state.p.dead = true; state.p.hp = 0;
  state.failStreak = 3; state.queue = 2;
  state.receipts = [{ seq: 1, op: 'mine', status: 'failed', reason: 'no pickaxe', task_id: 't1' }];
  write(dir, 'state.json', state);
  write(dir, 'cmd.json', { seq: 5, session_id: 'sess-1', task_id: 't1', ops: [] });
  write(dir, 'ack.json', { seq: 3, session_id: 'sess-1', status: 'ok' });
  write(dir, 'audit.log', '{"op":"pause","hash":"abc"}\nnot json\n');
  write(dir, 'diag.jsonl', '{"t":"now","level":"warn","msg":"state write slow"}\n');
  // 让心跳显得过期：mtime 拨到 10 秒前，ttl 5000ms
  const hbPath = path.join(dir, 'heartbeat.json');
  const past = new Date(Date.now() - 10000);
  fs.utimesSync(hbPath, past, past);

  const rep = createDiagnostics().inspect(dir, { tail: 5 });
  const codes = rep.issues.map((i) => i.code);
  for (const c of ['GAME_PAUSED', 'PLAYER_DEAD', 'HEARTBEAT_STALE', 'CMD_UNACKED', 'AUDIT_MALFORMED', 'DIAG_EVENTS', 'RECENT_FAILURES', 'FAIL_STREAK', 'QUEUE_WHILE_PAUSED']) {
    assert.ok(codes.includes(c), `缺少 ${c}，实际: ${codes.join(',')}`);
  }
  const paused = rep.issues.find((i) => i.code === 'GAME_PAUSED');
  assert.ok(paused.hint.includes('心跳'));
  const fail = rep.issues.find((i) => i.code === 'RECENT_FAILURES');
  assert.ok(String(fail.hint).includes('镐'));
  assert.equal(rep.summary.paused, true);
  assert.equal(rep.summary.pauseReason, 'lease-expired');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('explain：暂停原因 / 失败 reason / 错误码', () => {
  const diag = createDiagnostics();
  const e1 = diag.explain('lease-expired');
  assert.ok(e1.matches.length >= 1);
  assert.equal(e1.matches[0].group, 'pause');
  const e2 = diag.explain('no pickaxe');
  assert.ok(e2.matches.length >= 1);
  const e3 = diag.explain('GAME_PAUSED');
  assert.ok(e3.matches.some((m) => m.group === 'error'));
  const e4 = diag.explain('完全不存在的东西zzz');
  assert.equal(e4.matches.length, 0);
  assert.ok(EXPLAIN.pause['fail-streak-3'].hint.length > 0);
  const byReason = diag.explain('out of Wood placed 3');
  assert.ok(byReason.matches.length >= 1, '前缀匹配 out of ');
});

test('report：markdown 含检查项与文件清单；writeReport 落盘；工具 section 分发', async () => {
  const dir = goodDir();
  write(dir, 'diag.jsonl', '{"t":"now","level":"warn","msg":"warn for report"}\n');
  const diag = createDiagnostics();
  const rep = diag.inspect(dir, { tail: 5 });
  const md = diag.reportMarkdown(rep);
  assert.ok(md.includes('# AgentBridge 排错报告'));
  assert.ok(md.includes('DIAG_EVENTS'));
  assert.ok(md.includes('hello.json'));
  const written = diag.writeReport(dir, rep);
  assert.ok(fs.existsSync(written.markdown) && fs.existsSync(written.json));
  assert.ok(fs.readFileSync(written.markdown, 'utf8').includes('warn for report'));

  const tools = createDiagnosticsTools({ dir });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'terraria_diagnose');
  const ov = await tools[0].run({ section: 'overview' });
  assert.ok(ov.summary && Array.isArray(ov.issues));
  const files = await tools[0].run({ section: 'files' });
  assert.equal(files.files['hello.json'].exists, true);
  const logs = await tools[0].run({ section: 'logs', tail: 3 });
  assert.ok(Array.isArray(logs.logs.diag));
  const ex = await tools[0].run({ section: 'explain', query: 'lease-expired' });
  assert.ok(ex.matches.length >= 1);
  const all = await tools[0].run({ section: 'all', writeReport: true });
  assert.ok(all.reportWritten && fs.existsSync(all.reportWritten.markdown));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('默认桥接目录与环境变量', () => {
  const prev = process.env.TERRARIA_AGENTBRIDGE_DIR;
  process.env.TERRARIA_AGENTBRIDGE_DIR = path.join(os.tmpdir(), 'x-bridge');
  assert.equal(defaultBridgeDir(), path.join(os.tmpdir(), 'x-bridge'));
  if (prev === undefined) delete process.env.TERRARIA_AGENTBRIDGE_DIR; else process.env.TERRARIA_AGENTBRIDGE_DIR = prev;
});
