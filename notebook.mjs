// 第二层记忆：调查手记（notebook.json）与鲸鱼日记（diary.jsonl）。
// 纯数据层：不碰游戏动作，不写回存档。所有文件都在 AgentBridge 桥接目录里。
import fs from 'node:fs';
import path from 'node:path';

export class NotebookError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'NotebookError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const NOTEBOOK_SCHEMA = 1;
export const NOTEBOOK_KINDS = ['place', 'entity', 'item', 'recipe', 'mechanic', 'person', 'goal', 'other'];
export const NOTEBOOK_STATUSES = ['guess', 'confirmed', 'refuted'];
export const DIARY_SCHEMA = 1;

// ---------- 小工具 ----------
export function normalizeClaim(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function cleanStr(value, min, max, what) {
  if (typeof value !== 'string') throw new NotebookError('BAD_INPUT', `${what} 必须是字符串`);
  const t = value.replace(/[\r\n\t\0]/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length < min || t.length > max) throw new NotebookError('BAD_INPUT', `${what} 长度需在 ${min}–${max} 之间`);
  return t;
}

function parseJsonFile(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw new NotebookError('READ_FAILED', `读取 ${path.basename(file)} 失败: ${e.message}`); }
  try { return JSON.parse(txt.replace(/^\uFEFF/, '')); }
  catch (e) { throw new NotebookError('BAD_FILE', `${path.basename(file)} 不是有效 JSON: ${e.message}`); }
}

function nowIso(now) { return new Date(now()).toISOString(); }

// ---------- 游戏时钟 ----------
const DAY_LENGTH = 54000;
const NIGHT_LENGTH = 32400;
export const DUSK_OFFSET_TICKS = 2700; // Main.dayTime 变 false 前 45 秒（现实时间）

function fmtClock(totalMinutes) {
  let m = Math.round(totalMinutes) % 1440;
  if (m < 0) m += 1440;
  const h = Math.floor(m / 60), mm = m % 60;
  return String(h).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}

/** 由 state.world 推算游戏钟点与距天黑/天亮（现实秒）。world.day 是泰拉瑞亚的 Main.dayTime。 */
export function diaryClock(world) {
  if (!world || typeof world.day !== 'boolean') {
    return { available: false, clock: null, isDay: null, dayNum: null, time: null, untilDuskSec: null, untilDawnSec: null, pastDusk: false };
  }
  const isDay = world.day;
  const time = Number.isFinite(world.time) ? world.time : 0;
  const dayLength = Number.isFinite(world.dayLength) && world.dayLength > 0 ? world.dayLength : DAY_LENGTH;
  const nightLength = Number.isFinite(world.nightLength) && world.nightLength > 0 ? world.nightLength : NIGHT_LENGTH;
  const dayNum = Number.isInteger(world.dayNum) ? world.dayNum : null;
  const duskAt = dayLength - DUSK_OFFSET_TICKS;
  const pastDusk = !isDay || time >= duskAt;
  let clock, untilDuskSec, untilDawnSec;
  if (isDay) {
    clock = fmtClock(270 + (time / dayLength) * 900);             // 04:30 → 19:30
    untilDuskSec = Math.max(0, Math.round((duskAt - time) / 60)); // 60 tick = 1 秒现实时间
    untilDawnSec = Math.round((dayLength - time) / 60 + nightLength / 60);
  } else {
    clock = fmtClock(1170 + (time / nightLength) * 540);          // 19:30 → 04:30
    untilDuskSec = 0;
    untilDawnSec = Math.max(0, Math.round((nightLength - time) / 60));
  }
  return { available: true, clock, isDay, dayNum, time, dayLength, nightLength, untilDuskSec, untilDawnSec, pastDusk };
}

// ---------- 证据 ----------
export function validateEvidence(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NotebookError('BAD_EVIDENCE', `evidence[${index}] 不是对象`);
  const type = raw.type;
  if (type !== 'receipt' && type !== 'observation') throw new NotebookError('BAD_EVIDENCE', `evidence[${index}].type 只能是 receipt 或 observation`);
  const out = { type };
  if (type === 'receipt') {
    if (raw.taskId !== undefined && raw.taskId !== null) {
      if (typeof raw.taskId !== 'string' || raw.taskId.length < 1 || raw.taskId.length > 120) throw new NotebookError('BAD_EVIDENCE', `evidence[${index}].taskId 不合法`);
      out.taskId = raw.taskId;
    }
    if (raw.seq !== undefined && raw.seq !== null) {
      if (!Number.isInteger(raw.seq) || raw.seq < 1) throw new NotebookError('BAD_EVIDENCE', `evidence[${index}].seq 必须是正整数`);
      out.seq = raw.seq;
    }
    if (out.taskId === undefined && out.seq === undefined) throw new NotebookError('BAD_EVIDENCE', `evidence[${index}] 的 receipt 证据至少要有 taskId 或 seq`);
  } else {
    if (typeof raw.session !== 'string' || raw.session.length < 1 || raw.session.length > 120) throw new NotebookError('BAD_EVIDENCE', `evidence[${index}].session 不合法`);
    if (!Number.isInteger(raw.tick) || raw.tick < 0) throw new NotebookError('BAD_EVIDENCE', `evidence[${index}].tick 必须是非负整数`);
    out.session = raw.session;
    out.tick = raw.tick;
  }
  if (raw.note !== undefined && raw.note !== null) out.note = cleanStr(raw.note, 0, 200, `evidence[${index}].note`);
  return out;
}

/** 拿当前 state/hello 核对证据：窗口内 → verified=true，窗口外 → verified=false 但照样存下。 */
export function verifyEvidence(ev, state) {
  const out = { ...ev };
  if (!state || typeof state !== 'object') { out.verified = false; out.verify = 'no-state'; return out; }
  if (ev.type === 'receipt') {
    const receipts = Array.isArray(state.receipts) ? state.receipts : [];
    const hit = receipts.some((r) => {
      if (!r || typeof r !== 'object') return false;
      if (ev.seq !== undefined && r.seq !== ev.seq) return false;
      if (ev.taskId !== undefined && r.task_id !== ev.taskId) return false;
      return true;
    });
    out.verified = hit;
    out.verify = hit ? 'in-window' : 'out-of-window';
  } else {
    const sameSession = !!state.session && state.session === ev.session;
    const inTicks = Number.isFinite(state.tick) && ev.tick <= state.tick;
    out.verified = sameSession && inTicks;
    out.verify = out.verified ? 'in-session' : 'out-of-window';
  }
  return out;
}

const whereValid = (w) => {
  if (w === undefined || w === null) return null;
  if (typeof w !== 'object' || Array.isArray(w)) throw new NotebookError('BAD_INPUT', 'where 必须是 {x,y} 对象');
  const x = Number(w.x), y = Number(w.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) throw new NotebookError('BAD_INPUT', 'where.x / where.y 必须是数字');
  return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
};

// ---------- 手记 + 日记存储 ----------
export function createNotebookStore({ dir, now = () => Date.now(), stateProvider = () => null, connectedProvider = () => false }) {
  if (!dir) throw new NotebookError('NO_BRIDGE_DIR', '未提供桥接目录');
  const nbFile = path.join(dir, 'notebook.json');
  const diaryFile = path.join(dir, 'diary.jsonl');
  const state = () => { try { return stateProvider(); } catch { return null; } };
  const requireOnline = () => {
    if (!connectedProvider()) throw new NotebookError('GAME_NOT_CONNECTED', '手记/日记的写入需要游戏会话在线（connected=true）；离线只能读');
  };

  function loadNotebook() {
    const data = parseJsonFile(nbFile);
    if (!data) return { schema: NOTEBOOK_SCHEMA, nextId: 1, entries: [] };
    if (!Array.isArray(data.entries)) data.entries = [];
    if (!Number.isInteger(data.nextId) || data.nextId < 1) data.nextId = data.entries.length + 1;
    data.schema = NOTEBOOK_SCHEMA;
    return data;
  }
  function saveNotebook(data) {
    fs.mkdirSync(dir, { recursive: true });
    data.schema = NOTEBOOK_SCHEMA;
    fs.writeFileSync(nbFile, JSON.stringify(data, null, 1), 'utf8');
  }
  function loadDiary() {
    let txt;
    try { txt = fs.readFileSync(diaryFile, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return []; throw new NotebookError('READ_FAILED', `读取 diary.jsonl 失败: ${e.message}`); }
    const out = [];
    for (const line of txt.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch { /* 单行坏掉不影响其余日子的记忆 */ }
    }
    return out;
  }

  // ---- 手记 ----
  function notebookCounts() {
    const counts = { guess: 0, confirmed: 0, refuted: 0, total: 0 };
    for (const e of loadNotebook().entries) if (counts[e.status] !== undefined) { counts[e.status]++; counts.total++; }
    return counts;
  }

  function listNotebook({ status, kind, q, limit } = {}) {
    const data = loadNotebook();
    const counts = { guess: 0, confirmed: 0, refuted: 0, total: 0 };
    for (const e of data.entries) if (counts[e.status] !== undefined) { counts[e.status]++; counts.total++; }
    const kw = typeof q === 'string' ? q.trim().toLowerCase() : '';
    const items = data.entries
      .filter((e) => (!status || e.status === status) && (!kind || e.kind === kind) && (!kw || String(e.claim).toLowerCase().includes(kw)))
      .map((e) => ({
        id: e.id, kind: e.kind, status: e.status, claim: e.claim, where: e.where ?? null,
        evidenceCount: Array.isArray(e.evidence) ? e.evidence.length : 0,
        verifiedCount: Array.isArray(e.evidence) ? e.evidence.filter((x) => x.verified).length : 0,
        day: e.day ?? null, updatedAt: e.updatedAt,
      }));
    const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100;
    return { schema: NOTEBOOK_SCHEMA, total: data.entries.length, counts, returned: Math.min(items.length, lim), items: items.slice(0, lim) };
  }

  function getNotebook(id) {
    const e = loadNotebook().entries.find((x) => x.id === id);
    if (!e) throw new NotebookError('NOT_FOUND', `没有这条手记: ${id}`);
    return e;
  }

  function addNotebook(raw = {}) {
    requireOnline();
    const claim = cleanStr(raw.claim, 1, 300, 'claim');
    const kind = raw.kind ?? 'other';
    if (!NOTEBOOK_KINDS.includes(kind)) throw new NotebookError('BAD_INPUT', `kind 只能是 ${NOTEBOOK_KINDS.join('/')}`);
    const status = raw.status ?? 'guess';
    if (!NOTEBOOK_STATUSES.includes(status)) throw new NotebookError('BAD_INPUT', `status 只能是 ${NOTEBOOK_STATUSES.join('/')}`);
    const where = whereValid(raw.where);
    const rawEv = raw.evidence === undefined ? [] : raw.evidence;
    if (!Array.isArray(rawEv) || rawEv.length > 20) throw new NotebookError('BAD_EVIDENCE', 'evidence 必须是数组（最多 20 条）');
    const st = state();
    const evidence = rawEv.map((x, i) => verifyEvidence(validateEvidence(x, i), st));
    if (status !== 'guess' && evidence.length === 0) throw new NotebookError('NEED_EVIDENCE', `改成 ${status} 至少要有一条证据（文字 + 回执编号/观察 tick）`);
    const data = loadNotebook();
    const norm = normalizeClaim(claim);
    const dup = data.entries.find((e) => normalizeClaim(e.claim) === norm);
    if (dup) throw new NotebookError('DUP_CLAIM', `已有一条相同 claim 的手记 ${dup.id}；请用 update 给它补证据或改状态`, { existingId: dup.id });
    const ts = nowIso(now);
    const world = st?.world || {};
    const entry = {
      id: 'n-' + String(data.nextId).padStart(4, '0'), kind, claim, status,
      ...(where ? { where } : {}), evidence,
      day: Number.isInteger(raw.day) ? raw.day : (Number.isInteger(world.dayNum) ? world.dayNum : null),
      createdAt: ts, updatedAt: ts,
      history: [{ at: ts, from: null, to: status, note: 'created' }],
    };
    data.nextId++;
    data.entries.push(entry);
    saveNotebook(data);
    return entry;
  }

  function updateNotebook(id, patch = {}) {
    requireOnline();
    const data = loadNotebook();
    const e = data.entries.find((x) => x.id === id);
    if (!e) throw new NotebookError('NOT_FOUND', `没有这条手记: ${id}`);
    const ts = nowIso(now);
    const st = state();
    let changed = false;

    if (patch.claim !== undefined) {
      const claim = cleanStr(patch.claim, 1, 300, 'claim');
      const norm = normalizeClaim(claim);
      const dup = data.entries.find((x) => x.id !== e.id && normalizeClaim(x.claim) === norm);
      if (dup) throw new NotebookError('DUP_CLAIM', `已有相同 claim 的手记 ${dup.id}`, { existingId: dup.id });
      if (claim !== e.claim) { e.claim = claim; changed = true; }
    }
    if (patch.kind !== undefined) {
      if (!NOTEBOOK_KINDS.includes(patch.kind)) throw new NotebookError('BAD_INPUT', `kind 只能是 ${NOTEBOOK_KINDS.join('/')}`);
      if (patch.kind !== e.kind) { e.kind = patch.kind; changed = true; }
    }
    if (patch.where !== undefined) {
      const w = whereValid(patch.where);
      if (w) { e.where = w; changed = true; } else if ('where' in e) { delete e.where; changed = true; }
    }
    if (patch.addEvidence !== undefined) {
      if (!Array.isArray(patch.addEvidence) || patch.addEvidence.length > 20) throw new NotebookError('BAD_EVIDENCE', 'addEvidence 必须是数组（最多 20 条）');
      e.evidence = Array.isArray(e.evidence) ? e.evidence : [];
      for (let i = 0; i < patch.addEvidence.length; i++) {
        e.evidence.push(verifyEvidence(validateEvidence(patch.addEvidence[i], i), st));
        changed = true;
      }
    }
    let statusChanged = false;
    if (patch.status !== undefined) {
      if (!NOTEBOOK_STATUSES.includes(patch.status)) throw new NotebookError('BAD_INPUT', `status 只能是 ${NOTEBOOK_STATUSES.join('/')}`);
      if (patch.status !== e.status) {
        if (patch.status !== 'guess' && !(Array.isArray(e.evidence) && e.evidence.length > 0)) {
          throw new NotebookError('NEED_EVIDENCE', `改成 ${patch.status} 至少要有一条证据（先 addEvidence 或带 evidence）`);
        }
        const from = e.status;
        e.status = patch.status;
        statusChanged = true; changed = true;
        e.history = Array.isArray(e.history) ? e.history : [];
        e.history.push({ at: ts, from, to: patch.status, note: patch.note ? cleanStr(patch.note, 0, 200, 'note') : '' });
      }
    }
    if (!changed) throw new NotebookError('NO_CHANGE', '没有提供任何可生效的改动');
    e.updatedAt = ts;
    saveNotebook(data);
    return { entry: e, statusChanged };
  }

  // ---- 日记 ----
  /** 今天该写哪一天、是否逾期、提醒语。只计算，不拦截任何动作。 */
  function diaryStatus() {
    const st = state();
    const world = st?.world;
    const clk = diaryClock(world);
    if (!clk.available || clk.dayNum === null) {
      return { schema: DIARY_SCHEMA, available: false, overdue: false, overdueDays: [], note: 'state.world 里缺 day/dayNum/time；模组可能是旧版本或尚未进世界' };
    }
    const entries = loadDiary();
    const byDay = new Map(entries.map((d) => [d.day, d]));
    const overdueDays = [];
    if (!byDay.has(clk.dayNum)) {
      if (clk.pastDusk || !clk.isDay) overdueDays.push(clk.dayNum);           // 入夜了今天的还没写
      else if (clk.dayNum > 1 && !byDay.has(clk.dayNum - 1)) overdueDays.push(clk.dayNum - 1); // 跨黎明后昨天没写
    }
    const today = byDay.get(clk.dayNum) || null;
    const reminder = overdueDays.length
      ? `第 ${overdueDays.join('、')} 天的鲸鱼日记还没写（现在 ${clk.clock}${clk.isDay ? '' : '，天已黑'}）。有空写一条；不写也不影响任何动作。`
      : '';
    return {
      schema: DIARY_SCHEMA, available: true, dayNum: clk.dayNum, isDay: clk.isDay, clock: clk.clock,
      untilDuskSec: clk.untilDuskSec, untilDawnSec: clk.untilDawnSec,
      writtenToday: !!today, overdue: overdueDays.length > 0, overdueDays, reminder,
      totalEntries: entries.length,
    };
  }

  function writeDiary(raw = {}) {
    requireOnline();
    const st = state();
    const world = st?.world || {};
    const clk = diaryClock(world);
    if (!clk.available || clk.dayNum === null) throw new NotebookError('NO_DAY', 'state.world 缺 day/dayNum，无法确定游戏日');
    let day = clk.dayNum;
    if (raw.day !== undefined && raw.day !== null) {
      if (!Number.isInteger(raw.day) || raw.day < 1) throw new NotebookError('BAD_INPUT', 'day 必须是正整数');
      if (raw.day > clk.dayNum) throw new NotebookError('BAD_DAY', `不能写未来某天的日记（现在第 ${clk.dayNum} 天）`);
      day = raw.day;
    }
    const existing = loadDiary().find((d) => d.day === day);
    if (existing) throw new NotebookError('DUP_DAY', `第 ${day} 天的日记已经写过了`, { day, writtenAt: existing.writtenAt });
    if (!Array.isArray(raw.events) || raw.events.length < 1 || raw.events.length > 5) throw new NotebookError('BAD_INPUT', 'events 必须是 1–5 条短句');
    const events = raw.events.map((s, i) => cleanStr(s, 1, 120, `events[${i}]`));
    const feeling = cleanStr(raw.feeling, 1, 200, 'feeling');
    const keep = raw.keep === undefined || raw.keep === null ? '' : cleanStr(raw.keep, 0, 200, 'keep');
    let evidence = [];
    if (raw.evidence !== undefined) {
      if (!Array.isArray(raw.evidence) || raw.evidence.length > 10) throw new NotebookError('BAD_INPUT', 'evidence 必须是字符串数组（最多 10 个 taskId）');
      evidence = raw.evidence.map((s, i) => cleanStr(String(s), 1, 120, `evidence[${i}]`));
    }
    const late = day < clk.dayNum;
    const entry = {
      schema: DIARY_SCHEMA, day, world: world.name ?? '',
      writtenAt: { tick: Number.isFinite(st?.tick) ? st.tick : null, gameTime: Number.isFinite(clk.time) ? clk.time : null, isDay: clk.isDay, clock: clk.clock, late },
      events, feeling, keep, evidence,
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(diaryFile, JSON.stringify(entry) + '\n', 'utf8');
    const status = diaryStatus();
    return { entry, late, diary: status };
  }

  function listDiary() {
    const entries = loadDiary();
    return {
      schema: DIARY_SCHEMA, total: entries.length,
      items: entries.map((d) => ({ day: d.day, world: d.world, clock: d.writtenAt?.clock ?? null, late: !!d.writtenAt?.late, events: d.events?.length ?? 0, feeling: d.feeling ?? '', keep: d.keep ?? '' })),
      diary: diaryStatus(),
    };
  }
  function getDiary(day) {
    const d = loadDiary().find((x) => x.day === day);
    if (!d) throw new NotebookError('NOT_FOUND', `第 ${day} 天没有日记`);
    return d;
  }

  return {
    notebookCounts, listNotebook, getNotebook, addNotebook, updateNotebook,
    diaryStatus, writeDiary, listDiary, getDiary,
  };
}
