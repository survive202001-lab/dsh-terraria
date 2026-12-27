import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNotebookStore, NotebookError, diaryClock, normalizeClaim, verifyEvidence } from '../notebook.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-nb-'));

function setup({ world = { name: '测试世界', day: true, time: 1000, dayLength: 54000, nightLength: 32400, dayNum: 7 }, connected = true, session = 'sess-1', tick = 5000, receipts = [{ seq: 12, task_id: 'task-1', op: 'walk', status: 'success', tick: 4990 }] } = {}) {
  const dir = tmp();
  let state = { tick, session, receipts, world };
  let online = connected;
  const store = createNotebookStore({ dir, now: () => Date.parse('2026-12-26T08:00:00Z'), stateProvider: () => state, connectedProvider: () => online });
  return { dir, store, set: (patch) => { state = { ...state, ...patch, world: { ...state.world, ...(patch.world || {}) } }; }, setOnline: (v) => { online = v; } };
}

const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };

test('手记：三态、证据门槛、窗口核对、history、去重', () => {
  const { store, dir } = setup();
  const a = store.addNotebook({ claim: '丛林东边约 320 格有一间弃屋', kind: 'place', where: { x: 3180, y: 420 }, day: 7 });
  assert.equal(a.id, 'n-0001');
  assert.equal(a.status, 'guess');
  assert.equal(a.day, 7);
  assert.equal(a.evidence.length, 0);
  assert.equal(a.history.length, 1);
  assert.equal(a.createdAt, '2026-12-26T08:00:00.000Z');

  // 没证据不能 confirmed / refuted
  let e = err(() => store.updateNotebook(a.id, { status: 'confirmed' }));
  assert.equal(e.code, 'NEED_EVIDENCE');
  e = err(() => store.addNotebook({ claim: '另一条', status: 'confirmed' }));
  assert.equal(e.code, 'NEED_EVIDENCE');

  // 重复 claim（归一化后）被拒，返回已有 id
  e = err(() => store.addNotebook({ claim: '  丛林东边约   320 格有一间弃屋 ', kind: 'place' }));
  assert.equal(e.code, 'DUP_CLAIM');
  assert.equal(e.details.existingId, 'n-0001');

  // 窗口内回执 → verified:true
  e = err(() => store.updateNotebook(a.id, { status: 'confirmed', addEvidence: [{ type: 'receipt', taskId: 'task-1', seq: 12, note: 'walk 回执 arrived' }] }));
  assert.equal(e, null);
  let r = store.getNotebook(a.id);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.evidence.length, 1);
  assert.equal(r.evidence[0].verified, true);
  assert.equal(r.evidence[0].verify, 'in-window');
  assert.deepEqual(r.history.map((h) => [h.from, h.to]), [[null, 'guess'], ['guess', 'confirmed']]);

  // 窗口外回执：照样保存但 verified=false + out-of-window
  store.updateNotebook(a.id, { addEvidence: [{ type: 'receipt', taskId: 'task-old', seq: 3, note: '旧回执' }] });
  r = store.getNotebook(a.id);
  assert.equal(r.evidence[1].verified, false);
  assert.equal(r.evidence[1].verify, 'out-of-window');

  // observation 按 session+tick 核对
  store.updateNotebook(a.id, { addEvidence: [{ type: 'observation', session: 'sess-1', tick: 4800, note: 'find 结果里出现木箱' }] });
  r = store.getNotebook(a.id);
  assert.equal(r.evidence[2].verified, true);
  assert.equal(r.evidence[2].verify, 'in-session');
  store.updateNotebook(a.id, { addEvidence: [{ type: 'observation', session: 'sess-other', tick: 10 }] });
  r = store.getNotebook(a.id);
  assert.equal(r.evidence[3].verified, false);

  // confirmed → refuted：新版本，旧状态留在 history
  store.updateNotebook(a.id, { status: 'refuted', note: '实地看过了，是空矿洞' });
  r = store.getNotebook(a.id);
  assert.equal(r.status, 'refuted');
  assert.deepEqual(r.history.map((h) => [h.from, h.to]), [[null, 'guess'], ['guess', 'confirmed'], ['confirmed', 'refuted']]);
  const counts = store.notebookCounts();
  assert.deepEqual(counts, { guess: 0, confirmed: 0, refuted: 1, total: 1 });

  // 列表过滤与落盘
  store.addNotebook({ claim: '钨矿在地下 80 格', kind: 'item', status: 'guess' });
  assert.equal(store.listNotebook({ status: 'guess' }).items.length, 1);
  assert.equal(store.listNotebook({ q: '钨矿' }).items.length, 1);
  assert.equal(store.listNotebook({ kind: 'place' }).items.length, 1);
  assert.equal(store.listNotebook().counts.total, 2);
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'notebook.json'), 'utf8'));
  assert.equal(disk.schema, 1);
  assert.equal(disk.entries.length, 2);
});

test('手记：输入校验与离线只读', () => {
  const { store, setOnline } = setup();
  assert.equal(err(() => store.addNotebook({ claim: '' })).code, 'BAD_INPUT');
  assert.equal(err(() => store.addNotebook({ claim: 'x', kind: 'nope' })).code, 'BAD_INPUT');
  assert.equal(err(() => store.addNotebook({ claim: 'x', evidence: [{ type: 'receipt' }] })).code, 'BAD_EVIDENCE');
  assert.equal(err(() => store.addNotebook({ claim: 'x', evidence: [{ type: 'observation', session: 's', tick: -1 }] })).code, 'BAD_EVIDENCE');
  assert.equal(err(() => store.addNotebook({ claim: 'x', evidence: [{ type: 'observation', session: '', tick: 1 }] })).code, 'BAD_EVIDENCE');
  assert.equal(err(() => store.addNotebook({ claim: 'x', where: { x: 'a', y: 1 } })).code, 'BAD_INPUT');
  const a = store.addNotebook({ claim: '第一条' });
  assert.equal(err(() => store.updateNotebook(a.id, {})).code, 'NO_CHANGE');
  assert.equal(err(() => store.updateNotebook('n-9999', { claim: 'y' })).code, 'NOT_FOUND');
  setOnline(false);
  assert.equal(err(() => store.addNotebook({ claim: '离线写' })).code, 'GAME_NOT_CONNECTED');
  assert.equal(err(() => store.updateNotebook(a.id, { claim: '离线改' })).code, 'GAME_NOT_CONNECTED');
  assert.equal(store.listNotebook().total, 1, '离线仍可读');
});

test('时钟：白天/夜晚/距天黑换算', () => {
  const noon = diaryClock({ day: true, time: 27000, dayLength: 54000, nightLength: 32400, dayNum: 3 });
  assert.equal(noon.clock, '12:00');
  assert.equal(noon.untilDuskSec, Math.round((54000 - 2700 - 27000) / 60));
  assert.equal(noon.pastDusk, false);
  assert.equal(noon.dayNum, 3);
  const night = diaryClock({ day: false, time: 16200, dayLength: 54000, nightLength: 32400, dayNum: 3 });
  assert.equal(night.clock, '00:00');
  assert.equal(night.pastDusk, true);
  assert.equal(night.untilDuskSec, 0);
  assert.equal(night.untilDawnSec, Math.round((32400 - 16200) / 60));
  assert.equal(diaryClock({}).available, false);
  assert.equal(normalizeClaim('  A   b '), 'a b');
  assert.equal(verifyEvidence({ type: 'receipt', seq: 1 }, { receipts: [{ seq: 1 }] }).verified, true);
});

test('日记：一天一条、late、overdue 只提醒、跨黎明', () => {
  const { store, set } = setup();
  // 白天没到黄昏：今天不 overdue；但跨过黎明后昨天(6)没写，仍按逾期提醒
  let d = store.diaryStatus();
  assert.equal(d.available, true);
  assert.equal(d.dayNum, 7);
  assert.equal(d.overdue, true);
  assert.deepEqual(d.overdueDays, [6]);
  assert.match(d.reminder, /第 6 天/);
  assert.equal(d.untilDuskSec, Math.round((54000 - 2700 - 1000) / 60));

  // 写今天的日记
  const w = store.writeDiary({ events: ['砍了一棵树', '遇见史莱姆'], feeling: '有点紧张', keep: '天黑前回家', evidence: ['task-1'] });
  assert.equal(w.entry.day, 7);
  assert.equal(w.late, false);
  assert.equal(w.entry.writtenAt.isDay, true);
  assert.equal(w.entry.writtenAt.tick, 5000);
  assert.equal(w.entry.writtenAt.gameTime, 1000);
  assert.equal(w.entry.world, '测试世界');
  assert.equal(w.entry.schema, 1);
  assert.equal(w.diary.writtenToday, true);
  assert.equal(w.diary.overdue, false);
  assert.equal(w.diary.reminder, '');

  // 同一天再写被拒
  let e = err(() => store.writeDiary({ events: ['重复'], feeling: 'x' }));
  assert.equal(e.code, 'DUP_DAY');
  assert.equal(e.details.day, 7);

  // 不能写未来
  e = err(() => store.writeDiary({ day: 9, events: ['未来'], feeling: 'x' }));
  assert.equal(e.code, 'BAD_DAY');

  // 补写过去某天 → late:true
  const late = store.writeDiary({ day: 6, events: ['前天的补记'], feeling: '忘了写', keep: '' });
  assert.equal(late.late, true);
  assert.equal(late.entry.writtenAt.late, true);

  // 入夜后当天没写 → overdue + 提醒语
  set({ world: { day: false, time: 300, dayNum: 8 } });
  d = store.diaryStatus();
  assert.equal(d.overdue, true);
  assert.deepEqual(d.overdueDays, [8]);
  assert.match(d.reminder, /第 8 天/);
  assert.equal(d.writtenToday, false);

  // 补写后提醒消失
  const w2 = store.writeDiary({ events: ['夜里到的家'], feeling: '累' });
  assert.equal(w2.late, false);
  assert.equal(w2.entry.writtenAt.isDay, false);
  d = store.diaryStatus();
  assert.equal(d.overdue, false);
  assert.equal(d.reminder, '');

  // 过黎明 dayNum+1：昨天（8）已写 → 不 overdue
  set({ world: { day: true, time: 100, dayNum: 9 } });
  d = store.diaryStatus();
  assert.equal(d.overdue, false);

  // 过黎明但前一天没写 → 仍按逾期提醒
  const s2 = setup();
  s2.set({ world: { day: true, time: 100, dayNum: 9 } });
  const d2 = s2.store.diaryStatus();
  assert.equal(d2.overdue, true);
  assert.deepEqual(d2.overdueDays, [8]);

  // 校验
  assert.equal(err(() => store.writeDiary({ events: [], feeling: 'x' })).code, 'BAD_INPUT');
  assert.equal(err(() => store.writeDiary({ events: ['a'], feeling: '' })).code, 'BAD_INPUT');
  assert.equal(err(() => store.writeDiary({ events: Array(6).fill('a'), feeling: 'x' })).code, 'BAD_INPUT');

  // list / get
  const list = store.listDiary();
  assert.equal(list.total, 3);
  assert.deepEqual(list.items.map((x) => x.day), [7, 6, 8]);
  assert.equal(store.getDiary(6).writtenAt.late, true);
  assert.equal(err(() => store.getDiary(99)).code, 'NOT_FOUND');
});

test('日记：缺 dayNum 时明确提示、离线拒绝写入', () => {
  const s = setup({ world: { name: '旧模组', day: true, time: 100 } });
  const d = s.store.diaryStatus();
  assert.equal(d.available, false);
  assert.equal(d.overdue, false);
  assert.equal(err(() => s.store.writeDiary({ events: ['a'], feeling: 'b' })).code, 'NO_DAY');
  const s2 = setup({ connected: false });
  assert.equal(err(() => s2.store.writeDiary({ events: ['a'], feeling: 'b' })).code, 'GAME_NOT_CONNECTED');
});
