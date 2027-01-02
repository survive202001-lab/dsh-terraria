// 模块一：游戏内部控制 bridge —— 客户端。只管桥接通讯与玩家级动作，不碰手记/日记/数据包/诊断。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BridgeError, validateOps, preflightOps, eventsAfter } from './protocol.mjs';

const TERMINAL = new Set(['done', 'failed', 'stopped']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 同步小憩：只用于「文件正在被改写」时的重读退避。
const syncSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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
  }

  _requireDir() {
    if (!this.dir) throw new BridgeError('NO_BRIDGE_DIR', '未设置 TERRARIA_AGENTBRIDGE_DIR（AgentBridge 通讯目录）');
    return this.dir;
  }
  _path(name) { return path.join(this._requireDir(), name); }

  // 供其他模块（交互/诊断）读桥接目录里的公开文件；缺失返回 null。
  readJson(name, required = false) { return this._readJson(name, required); }

  _readJson(name, required = false) {
    const file = this._path(name);
    for (let attempt = 0; ; attempt++) {
      let txt;
      try { txt = fs.readFileSync(file, 'utf8'); }
      catch (e) {
        if (e.code === 'ENOENT') {
          if (required) throw new BridgeError('BRIDGE_NOT_RUNNING', `找不到 ${name}：请先启动 tModLoader 并进入单人世界，且启用 AgentBridge 模组`);
          return null;
        }
        if (attempt < 2) { syncSleep(5); continue; }
        throw new BridgeError('READ_FAILED', `读取 ${name} 失败: ${e.message}`);
      }
      try { return JSON.parse(txt.replace(/^\uFEFF/, '')); }
      catch (e) {
        // 写端可能正在原地重写同一文件（Windows 上 tmp+rename 会触发查毒扫描且偶发 EPERM），
        // 读到半截 JSON 时稍等再读，不要把一次瞬态撕裂当成「文件坏了」。
        if (attempt < 2) { syncSleep(8); continue; }
        if (required) throw new BridgeError('BAD_STATE', `${name} 暂时不是有效 JSON，请稍后重试: ${e.message}`);
        return null;
      }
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
    if (p && !Array.isArray(p.inv) && Array.isArray(state?.inv)) p.inv = state.inv;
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
          // 轮询等待回执（最多 900ms），不要只 sleep 一次就断定没收到：机器/游戏 tick 慢时 120ms 可能还没轮到。
          let st = {};
          let receipt = null;
          const ackEnd = this.now() + 900;
          while (!receipt && this.now() < ackEnd) {
            await sleep(50);
            st = this._readJson('state.json') || {};
            receipt = (st.receipts || []).find((r) => r.seq === seq) || null;
          }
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
        return { action, accepted: 'unknown', note: '已写入指令但游戏尚未在约 2.7s 内回执；请用 terraria_status 确认。若刚暂停，心跳释放后游戏会自动进入安全暂停。' };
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
      // 模组里的 ms 按 tick 换算（ms/15）；游戏实际 tick 速率可能远低于 60/s（实测约 15/s），
      // 所以墙钟等待预算按实测 tick 速率放大（最多 4 倍），否则动作没跑完客户端就撤租约、模组安全暂停。
      // 但本进程自己的卡顿（Windows 查毒扫描/磁盘抖动）也会拉长采样窗口，那不是游戏 tick 慢，
      // 所以相邻两次轮询间隔过大时丢掉这一段样本，避免把卡顿误算成 tick 慢而放大预算。
      let wallBudget = timeoutMs;
      let tickSample = null;
      let lastPollAt = null;
      let timedOut = false;
      for (;;) {
        await sleep(120);
        let st;
        try { st = this.getTask(taskId); } catch (e) { this._stopLease(); this._active.delete(taskId); throw e; }
        const now = this.now();
        if (st.task && TERMINAL.has(st.task.state)) {
          this._active.delete(taskId); this._stopLease();
          const ev = eventsAfter(st.events, sinceEventSeq);
          // 客户端还在续租却在超时前被模组以 lease-expired 停掉：本机卡顿导致心跳断档，
          // 对调用方来说和超时一样是「任务没跑完、租约已丢」，按 timedOut 返回更符合事实。
          const leaseLost = st.task.state === 'stopped' && st.task.reason === 'lease-expired';
          return { ok: st.task.state === 'done', timedOut: leaseLost, submitted: { seq, taskId, ops: cleanOps.length }, ...st, events: ev.events, eventsTruncated: ev.truncated, wallMs: Math.max(0, now - wallStart) };
        }
        const tick = Number.isInteger(st.game?.tick) ? st.game.tick : null;
        const stalled = lastPollAt !== null && now - lastPollAt > 300;
        lastPollAt = now;
        if (tick !== null) {
          if (tickSample === null) tickSample = { tick, at: now };
          else if (stalled) tickSample = { tick, at: now };
          else if (now - tickSample.at >= 400) {
            const tps = (tick - tickSample.tick) * 1000 / (now - tickSample.at);
            if (tps > 0) wallBudget = Math.min(timeoutMs * 4, Math.round(timeoutMs * Math.max(1, 60 / tps)));
            tickSample = { tick, at: now };
          }
        }
        if (now >= wallStart + wallBudget) { timedOut = true; break; }
        if (now % 1000 < 130) {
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
      };
    });
  }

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
