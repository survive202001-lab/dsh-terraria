import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createNotebookStore, NotebookError } from './notebook.mjs';
import { createToolbenchReader } from './toolbench.mjs';

export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.details = details;
  }
}

const TERMINAL = new Set(['done', 'failed', 'stopped']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Only player-level actions are exposed to the assistant. Dev/cheat and raw file ops stay out. */
export const OP_SPECS = {
  wait:    { ms: [15, 60000] },
  walk:    { x: [0, 1000000], ms: [15, 5000, true] },
  jump:    { ms: [15, 1000, true] },
  climb:   { ms: [15, 5000, true] },
  goto:    { x: [0, 1000000], ms: [15, 15000, true] },
  mine:    { x: [0, 1000000], y: [0, 1000000] },
  attack:  { ms: [50, 5000, true], range: [1, 40, true], count: [1, 40, true] },
  select:  { item: ['str', 1, 80] },
  heal:    { count: [1, 100, true] },
  pickup:  { range: [1, 40, true], ms: [15, 5000, true] },
  place:   { item: ['str', 1, 80], x: [0, 1000000], y: [0, 1000000], count: [1, 20, true] },
  craft:   { item: ['str', 1, 80], count: [1, 100, true] },
  say:     { item: ['str', 1, 200] },
};

export function validateOps(ops) {
  if (!Array.isArray(ops) || ops.length < 1) throw new BridgeError('BAD_OPS', 'ops 必须是 1–24 条动作的数组');
  if (ops.length > 24) throw new BridgeError('BAD_OPS', '一次最多 24 条动作，请拆成小步');
  return ops.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BridgeError('BAD_OP', `ops[${index}] 不是对象`);
    const op = raw.op;
    if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(OP_SPECS, op)) {
      throw new BridgeError('BAD_OP', `ops[${index}] 动作不受支持。可用: ${Object.keys(OP_SPECS).join(', ')}`);
    }
    const out = { op };
    for (const key of Object.keys(raw)) {
      if (key !== 'op' && !Object.prototype.hasOwnProperty.call(OP_SPECS[op], key)) {
        throw new BridgeError('BAD_OP', `ops[${index}] (${op}) 不支持字段 ${key}`);
      }
    }
    for (const [key, spec] of Object.entries(OP_SPECS[op])) {
      const val = raw[key];
      if (val === undefined || val === null) {
        if (spec[0] !== 'str' && spec[2]) continue; // optional, mod supplies default
        throw new BridgeError('BAD_OP', `ops[${index}] (${op}) 缺少 ${key}`);
      }
      if (spec[0] === 'str') {
        const minLen = spec[1], maxLen = spec[2];
        if (typeof val !== 'string' || val.trim().length < minLen || val.length > maxLen || /[\r\n\0]/.test(val)) {
          throw new BridgeError('BAD_OP', `ops[${index}].${key} 必须是长度 ${minLen}–${maxLen} 的干净字符串`);
        }
        out[key] = val.trim();
      } else {
        if (!Number.isInteger(val) || val < spec[0] || val > spec[1]) {
          throw new BridgeError('BAD_OP', `ops[${index}].${key} 必须是 ${spec[0]}–${spec[1]} 的整数`);
        }
        out[key] = val;
      }
    }
    return out;
  });
}

// 发送前本地预检：把结构性错误挡在往返之前（世界边界、暂停/学习/死亡状态）。
// 背包快照最多滞后 30 tick，所以物品缺失只作 warning，不作硬错误。
export function preflightOps(ops, state) {
  const errors = [];
  const warnings = [];
  const tiles = Array.isArray(state?.world?.tiles) && state.world.tiles.length === 2 ? state.world.tiles : null;
  const invKnown = Array.isArray(state?.p?.inv);
  const inv = new Set();
  if (invKnown) for (const row of state.p.inv) if (Array.isArray(row) && typeof row[0] === 'string') inv.add(row[0].toLowerCase());
  if (state?.paused) errors.push({ index: -1, op: '', code: 'GAME_PAUSED', message: `游戏处于安全暂停 (${state?.pauseReason || 'unknown'})` });
  if (state?.mode === 'learning') errors.push({ index: -1, op: '', code: 'MODE_LEARNING', message: 'LEARNING 被动模式不接受动作' });
  if (state?.p?.dead) errors.push({ index: -1, op: '', code: 'PLAYER_DEAD', message: '玩家已死亡' });
  (Array.isArray(ops) ? ops : []).forEach((o, index) => {
    if (tiles) {
      if (Number.isInteger(o.x) && (o.x < 0 || o.x >= tiles[0])) {
        errors.push({ index, op: o.op, code: 'OUT_OF_WORLD', message: `x=${o.x} 超出世界宽度 ${tiles[0]}（0–${tiles[0] - 1}）` });
      }
      if (Number.isInteger(o.y) && (o.y < 0 || o.y >= tiles[1])) {
        errors.push({ index, op: o.op, code: 'OUT_OF_WORLD', message: `y=${o.y} 超出世界高度 ${tiles[1]}（0–${tiles[1] - 1}）` });
      }
    }
    if (o.op === 'select' || o.op === 'place') {
      if (invKnown && !inv.has(String(o.item).toLowerCase())) {
        warnings.push({ index, op: o.op, code: 'ITEM_NOT_IN_SNAPSHOT', message: `背包快照里没有 ${o.item}（state.json 最多滞后 30 tick；若刚拾取可忽略）` });
      }
    }
  });
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checked: {
      tiles: tiles ? tiles.slice() : null,
      inventoryKnown: invKnown,
      paused: state?.paused ?? null,
      mode: state?.mode ?? null,
      tick: state?.tick ?? null,
    },
  };
}

// 事件环只保留最近若干条：按游标取增量，并报告中间是否有事件被环形缓冲挤掉。
export function eventsAfter(allEvents, sinceSeq) {
  const events = Array.isArray(allEvents) ? allEvents : [];
  if (!Number.isInteger(sinceSeq)) return { events, truncated: false };
  const out = events.filter((e) => Number.isInteger(e?.seq) && e.seq > sinceSeq);
  const first = events.length && Number.isInteger(events[0]?.seq) ? events[0].seq : null;
  return { events: out, truncated: first !== null && first > sinceSeq + 1 };
}

export class BridgeClient {
  constructor(options = {}) {
    this.dir = options.dir || process.env.TERRARIA_AGENTBRIDGE_DIR
      || defaultBridgeDirCandidates().find((d) => {
        try { return fs.existsSync(d) && fs.statSync(d).isDirectory(); } catch { return false; }
      })
      || defaultBridgeDirCandidates()[0]
      || '';
    this.freshMs = options.freshMs ?? 4000;
    this.ttlMs = options.ttlMs ?? 2500;
    this.heartbeatMs = options.heartbeatMs ?? 500;
    this.now = options.now || (() => Date.now());
    this._seq = 0;
    this._lease = null;
    this._counter = 0n;
    this._lastCounter = 0n;
    this._chain = Promise.resolve();
    this._active = new Set();
    this._newNotebook = () => createNotebookStore({
      dir: this._requireDir(),
      now: this.now,
      stateProvider: () => { try { return this._readJson('state.json'); } catch { return null; } },
      connectedProvider: () => { try { return this.getStatus(false).connected === true; } catch { return false; } },
    });
    this._newToolbench = () => createToolbenchReader({ dir: this._requireDir(), now: this.now });
  }

  _notebookCall(fn) {
    try { return fn(this._newNotebook()); }
    catch (e) {
      if (e instanceof NotebookError) throw new BridgeError(e.code, e.message, e.details);
      throw e;
    }
  }

  _requireDir() {
    if (!this.dir) throw new BridgeError('NO_BRIDGE_DIR', '未设置 TERRARIA_AGENTBRIDGE_DIR（AgentBridge 通讯目录）');
    return this.dir;
  }
  _path(name) { return path.join(this._requireDir(), name); }

  _readJson(name, required = false) {
    const file = this._path(name);
    let txt;
    try { txt = fs.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') {
        if (required) throw new BridgeError('BRIDGE_NOT_RUNNING', `找不到 ${name}：请先启动 tModLoader 并进入单人世界，且启用 AgentBridge 模组`);
        return null;
      }
      throw new BridgeError('READ_FAILED', `读取 ${name} 失败: ${e.message}`);
    }
    try { return JSON.parse(txt.replace(/^\uFEFF/, '')); }
    catch (e) {
      if (required) throw new BridgeError('BAD_STATE', `${name} 暂时不是有效 JSON，请稍后重试: ${e.message}`);
      return null;
    }
  }

  _atomicWrite(name, value) {
    const file = this._path(name);
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    let lastErr;
    // cmd.json / heartbeat.json are cross-process mailboxes, not our private files.
    // On Windows a rename over a file the mod is currently reading can fail with EPERM/EBUSY,
    // so write in place; both readers treat a transient parse failure as "retry next tick".
    for (let attempt = 0; attempt < 3; attempt++) {
      try { fs.writeFileSync(file, text, 'utf8'); return; }
      catch (e) { lastErr = e; }
    }
    throw new BridgeError('WRITE_FAILED', `写入 ${name} 失败: ${lastErr?.message || lastErr}`);
  }

  _helloAge(hello) {
    const ts = Date.parse(hello?.real || '');
    return Number.isFinite(ts) ? Math.max(0, this.now() - ts) : Infinity;
  }

  // Self-check for the bridge directory link chain: the mod reports the directory it
  // actually writes into (`hello.dir`). Compare real paths so a junction pointing at the
  // same physical directory is still accepted, while a stale link is flagged loudly.
  _dirCheck(hello) {
    const helloDir = typeof hello?.dir === 'string' && hello.dir ? hello.dir : null;
    const out = { bridgeDir: this.dir || null, helloDir, dirMatch: null, dirWarning: null };
    if (!helloDir || !this.dir) return out;
    const canon = (p) => {
      try { return fs.realpathSync.native(p); }
      catch { try { return path.resolve(p); } catch { return p; } }
    };
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    const mine = canon(this.dir);
    const theirs = canon(helloDir);
    out.dirMatch = same(mine, theirs);
    if (!out.dirMatch) {
      out.dirWarning = `桥接目录不一致：控制器用 ${this.dir}（实际 ${mine}），模组写 ${helloDir}（实际 ${theirs}）——多半是旧路径/旧 junction 未更新，请把两边指到同一目录后重启模组`;
    }
    return out;
  }

  _freshSession() {
    let hello;
    try { hello = this._readJson('hello.json', true); } catch (e) { throw e; }
    const age = this._helloAge(hello);
    if (!hello.inWorld || age > this.freshMs) {
      throw new BridgeError('GAME_NOT_ACTIVE', 'AgentBridge 当前不在运行中的单人世界里（可能停在主菜单、已暂停退出或游戏已关闭）', { inWorld: hello.inWorld, ageMs: age });
    }
    return hello;
  }

  _nextSeq() {
    let disk = 0;
    try { disk = parseInt(fs.readFileSync(this._path('seq.txt'), 'utf8').trim(), 10) || 0; } catch {}
    this._seq = Math.max(this._seq, disk) + 1;
    return this._seq;
  }

  // ---------- bounded lease ----------
  _writeHeartbeat() {
    if (!this._lease) return;
    this._counter = BigInt(this.now()) * 1000n + (this._counter + 1n) % 1000n;
    if (this._counter <= this._lastCounter) this._counter = this._lastCounter + 1n;
    this._lastCounter = this._counter;
    this._atomicWrite('heartbeat.json', {
      session_id: this._lease.session,
      controller: this._lease.id,
      counter: Number(this._counter),
      ttl_ms: this.ttlMs,
    });
  }
  _startLease(hello) {
    if (this._lease) {
      if (this._lease.session !== hello.session) throw new BridgeError('SESSION_CHANGED', '游戏会话已变化，请重新提交');
      return;
    }
    this._lease = { id: 'dsh-terraria-' + randomUUID(), session: hello.session, timer: null };
    this._writeHeartbeat();
    this._lease.timer = setInterval(() => {
      try { this._writeHeartbeat(); } catch (e) { /* surface on next write/wait */ }
    }, this.heartbeatMs);
    this._lease.timer.unref?.();
  }
  _stopLease() {
    if (!this._lease) return;
    clearInterval(this._lease.timer);
    this._lease = null;
  }

  async _exclusive(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  // ---------- public reads ----------
  getStatus(includeInventory = false, sinceEventSeq = null) {
    let hello = null, state = null, helloError = null;
    try { hello = this._readJson('hello.json'); } catch (e) { helloError = e.message; }
    try { state = this._readJson('state.json'); } catch (e) { helloError = helloError || e.message; }
    if (!hello && !state) throw new BridgeError('BRIDGE_NOT_RUNNING', '还没有 AgentBridge 状态文件：请确认模组已加载并进入单人世界');
    const ageMs = hello ? this._helloAge(hello) : null;
    const fresh = !!(hello && hello.inWorld && ageMs !== null && ageMs <= this.freshMs);
    let mtimeMs = null;
    try { mtimeMs = fs.statSync(this._path('state.json')).mtimeMs; } catch {}
    const world = state?.world ? { ...state.world } : null;
    const p = state?.p ? { ...state.p, buffs: Array.isArray(state.p.buffs) ? state.p.buffs : [] } : null;
    if (p && !includeInventory) delete p.inv;
    const heldObj = state?.held && typeof state.held === 'object' ? { ...state.held } : null;
    if (heldObj && heldObj.name === '' && typeof state?.p?.held === 'string') heldObj.name = state.p.held;
    if (heldObj && !Array.isArray(heldObj.kinds)) heldObj.kinds = heldObj.pick > 0 ? ['pick'] : [];
    const evDelta = eventsAfter(state?.events, Number.isInteger(sinceEventSeq) ? sinceEventSeq : null);
    const view = {
      connected: fresh,
      gameInWorld: hello?.inWorld ?? null,
      heartbeatAgeMs: ageMs === null || ageMs === Infinity ? null : ageMs,
      stateFileAgeMs: mtimeMs === null ? null : Math.max(0, this.now() - mtimeMs),
      session: hello?.session || state?.session || null,
      mode: state?.mode || hello?.mode || null,
      paused: state?.paused ?? hello?.paused ?? null,
      pauseReason: state?.pauseReason || hello?.pauseReason || '',
      tick: state?.tick ?? null,
      runningOp: state?.status || null,
      queue: state?.queue ?? null,
      failStreak: state?.failStreak ?? null,
      world, player: p,
      held: heldObj || (typeof state?.held === 'string' ? { name: state.held, kinds: [] } : null),
      env: state?.env || null,
      nearbyNpcs: Array.isArray(state?.npcs) ? state.npcs.slice(0, 12) : [],
      nearbyItems: Array.isArray(state?.items) ? state.items.slice(0, 12) : [],
      lease: state?.lease || null,
      tasks: Array.isArray(state?.tasks) ? state.tasks.slice(-8) : [],
      recentReceipts: Array.isArray(state?.receipts) ? state.receipts.slice(-8) : [],
      recentLog: Array.isArray(state?.log) ? state.log.slice(-8) : [],
      eventSeq: Number.isInteger(state?.eventSeq) ? state.eventSeq : null,
      events: evDelta.events,
      eventsTruncated: evDelta.truncated,
    };
    Object.assign(view, this._dirCheck(hello));
    try {
      const nb = this._notebookCall((store) => store.notebookCounts());
      view.notebook = nb;
    } catch { view.notebook = null; }
    try {
      const diary = this._notebookCall((store) => store.diaryStatus());
      view.diary = diary;
      if (diary && diary.reminder) view.diaryReminder = diary.reminder;
    } catch { view.diary = null; }
    if (helloError && !state) view.readError = helloError;
    if (fresh && state) {
      this._active = new Set(this._active);
      for (const t of view.tasks) if (TERMINAL.has(t.state)) this._active.delete(t.id);
    }
    return view;
  }

  getTask(taskId) {
    const state = this._readJson('state.json');
    if (!state) throw new BridgeError('BRIDGE_NOT_RUNNING', '还没有 state.json，请先进入单人世界');
    const task = (state.tasks || []).find((t) => t.id === taskId) || null;
    const receipts = (state.receipts || []).filter((r) => r.task_id === taskId);
    if (task && TERMINAL.has(task.state)) this._active.delete(taskId);
    return {
      task, receipts,
      game: { tick: state.tick, paused: state.paused, pauseReason: state.pauseReason, mode: state.mode },
      recentLog: (state.log || []).slice(-6),
      eventSeq: Number.isInteger(state.eventSeq) ? state.eventSeq : null,
      events: Array.isArray(state.events) ? state.events : [],
    };
  }

  // ---------- writes ----------
  async control(action) {
    if (!['pause', 'resume', 'stop', 'clear'].includes(action)) throw new BridgeError('BAD_CONTROL', 'action 只能是 pause / resume / stop / clear');
    return this._exclusive(async () => {
      const hello = this._freshSession();
      const taskId = 'ctl-' + action + '-' + randomUUID().slice(0, 8);
      const wireOp = action === 'clear' ? 'stop' : action; // the mod acknowledges stop; clear is the same queue flush with no separate receipt
      try {
        this._startLease(hello);
        for (let attempt = 0; attempt < 3; attempt++) {
          if (this._lease?.session !== hello.session) this._freshSession();
          const seq = this._nextSeq();
          this._atomicWrite('cmd.json', { seq, session_id: hello.session, task_id: taskId, title: 'DSH control: ' + action, ops: [{ op: wireOp }] });
          await sleep(120);
          const st = this._readJson('state.json') || {};
          const receipt = (st.receipts || []).find((r) => r.seq === seq) || null;
          if (receipt) {
            // state.json is flushed on the next 30-tick cadence; wait briefly for the pause flag to catch up.
            let settled = st;
            const wantPaused = action === 'pause' ? true : (action === 'resume' ? false : null);
            const settleEnd = this.now() + 1200;
            while (wantPaused !== null && settled.paused !== wantPaused && this.now() < settleEnd) {
              await sleep(100);
              settled = this._readJson('state.json') || {};
            }
            return { action, seq, receipt, game: { paused: settled.paused, pauseReason: settled.pauseReason, mode: settled.mode, runningOp: settled.status } };
          }
        }
        return { action, accepted: 'unknown', note: '已写入指令但游戏尚未在 360ms 内回执；请用 terraria_status 确认。若刚暂停，心跳释放后游戏会自动进入安全暂停。' };
      } finally { this._stopLease(); this._maybeRelease(); }
    });
  }

  _maybeRelease() {
    // No background tasks are ever left running after a tool call returns.
    for (const id of [...this._active]) {
      try { if (TERMINAL.has(this.getTask(id).task?.state)) this._active.delete(id); } catch {}
    }
    if (this._active.size === 0) this._stopLease();
  }

  /**
   * Submit one bounded plan and wait for it. A lease is renewed while this call is alive.
   * On timeout the lease is released; the mod then pauses itself ("lease-expired") and stops the queue.
   */
  async doTask({ title = 'DSH daily assistant task', ops, timeoutMs = 15000, dryRun = false } = {}) {
    const cleanOps = validateOps(ops);
    if (typeof title !== 'string' || !title.trim() || title.length > 120 || /[\r\n]/.test(title)) throw new BridgeError('BAD_TITLE', 'title 必须是 1–120 字符的一行文字');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 200 || timeoutMs > 50000) throw new BridgeError('BAD_TIMEOUT', 'timeoutMs 必须是 200–50000 的整数');
    return this._exclusive(async () => {
      const hello = this._freshSession();
      const before = this._readJson('state.json') || {};
      if (dryRun === true) {
        const preflight = preflightOps(cleanOps, before);
        const diaryReminder = this._diaryReminder();
        return {
          ok: preflight.ok,
          dryRun: true,
          wouldSend: preflight.ok,
          title: title.trim(),
          submitted: { ops: cleanOps.length },
          preflight,
          game: {
            session: hello.session,
            mode: before.mode ?? null,
            paused: before.paused ?? null,
            pauseReason: before.pauseReason || '',
            tick: before.tick ?? null,
            world: before.world || null,
            player: before.p ? { dead: before.p.dead ?? null, hp: before.p.hp ?? null, x: before.p.x ?? null, y: before.p.y ?? null } : null,
          },
          ...(diaryReminder ? { diaryReminder } : {}),
        };
      }
      if (before.paused) throw new BridgeError('GAME_PAUSED', `游戏当前处于安全暂停 (${before.pauseReason || 'unknown'})；如确认要继续，先调用 terraria_control action=resume`, { pauseReason: before.pauseReason, mode: before.mode });
      if (before.mode === 'learning') throw new BridgeError('MODE_LEARNING', '当前是 LEARNING 被动模式，不接受动作');
      const preflight = preflightOps(cleanOps, before);
      if (!preflight.ok) {
        throw new BridgeError('PRECHECK_FAILED', `发送前预检未通过：${preflight.errors.map((e) => `${e.code}: ${e.message}`).join('；')}`, { preflight });
      }
      const wallStart = this.now();
      const sinceEventSeq = Number.isInteger(before.eventSeq) ? before.eventSeq : null;
      const taskId = 'dsh-' + randomUUID();
      const seq = this._nextSeq();
      this._active.add(taskId);
      this._startLease(hello);
      try {
        this._atomicWrite('cmd.json', { seq, session_id: hello.session, task_id: taskId, title: title.trim(), ops: cleanOps });
      } catch (e) { this._active.delete(taskId); this._stopLease(); throw e; }
      const deadline = this.now() + timeoutMs;
      let timedOut = false;
      for (;;) {
        await sleep(120);
        let st;
        try { st = this.getTask(taskId); } catch (e) { this._stopLease(); this._active.delete(taskId); throw e; }
        if (st.task && TERMINAL.has(st.task.state)) {
          this._active.delete(taskId); this._stopLease();
          const diaryReminder = this._diaryReminder();
          const ev = eventsAfter(st.events, sinceEventSeq);
          return { ok: st.task.state === 'done', timedOut: false, submitted: { seq, taskId, ops: cleanOps.length }, ...st, events: ev.events, eventsTruncated: ev.truncated, wallMs: Math.max(0, this.now() - wallStart), ...(diaryReminder ? { diaryReminder } : {}) };
        }
        if (this.now() >= deadline) { timedOut = true; break; }
        if (this.now() % 1000 < 130) {
          try { this._freshSession(); } catch (e) { this._stopLease(); this._active.delete(taskId); throw e; }
        }
      }
      // Do not leave a runaway lease: release it and wait for the mod's own lease-expired pause.
      this._stopLease();
      const graceEnd = this.now() + this.ttlMs + 1800;
      let last = this.getTask(taskId);
      while (this.now() < graceEnd && !(last.task && TERMINAL.has(last.task.state))) {
        await sleep(150);
        last = this.getTask(taskId);
      }
      if (last.task && TERMINAL.has(last.task.state)) this._active.delete(taskId);
      const ev = eventsAfter(last.events, sinceEventSeq);
      return {
        ok: false, timedOut: true, submitted: { seq, taskId, ops: cleanOps.length },
        note: '等待时间用完，已释放租约；模组会在 ttl 到期后自动暂停并停止任务。用 terraria_control resume 恢复。',
        ...last, events: ev.events, eventsTruncated: ev.truncated, wallMs: Math.max(0, this.now() - wallStart),
        ...(this._diaryReminder() ? { diaryReminder: this._diaryReminder() } : {}),
      };
    });
  }

  _diaryReminder() {
    try { const d = this._notebookCall((s) => s.diaryStatus()); return d?.reminder || ''; } catch { return ''; }
  }

  // ---------- 工具台（只读） ----------
  getToolbench(args = {}) {
    return this._newToolbench().read(args);
  }

  // ---------- 调查手记 ----------
  notebookList(args = {}) { return this._notebookCall((s) => s.listNotebook(args)); }
  notebookGet(id) { return this._notebookCall((s) => s.getNotebook(id)); }
  notebookAdd(input) { return this._notebookCall((s) => s.addNotebook(input)); }
  notebookUpdate(id, patch) { return this._notebookCall((s) => s.updateNotebook(id, patch)); }

  // ---------- 鲸鱼日记 ----------
  diaryStatus() { return this._notebookCall((s) => s.diaryStatus()); }
  diaryWrite(input) { return this._notebookCall((s) => s.writeDiary(input)); }
  diaryList() { return this._notebookCall((s) => s.listDiary()); }
  diaryGet(day) { return this._notebookCall((s) => s.getDiary(day)); }

  close() { this._stopLease(); }
}

export function defaultBridgeDirCandidates() {
  const home = os.homedir();
  return [
    process.env.TERRARIA_AGENTBRIDGE_DIR,
    path.join(home, 'Documents', 'My Games', 'Terraria', 'tModLoader', 'AgentBridge'),
    path.join(home, 'My Games', 'Terraria', 'tModLoader', 'AgentBridge'),
  ].filter(Boolean);
}
