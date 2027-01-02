// In-process simulator of AgentBridge's file protocol, for protocol tests only (NOT real Terraria).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class FakeMod {
  constructor(options = {}) {
    this.dir = options.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-fake-'));
    this.session = options.session || 'test-session';
    this.opDelayMs = options.opDelayMs ?? 80;
    this.tickMs = options.tickMs ?? 20;
    this.inWorld = options.inWorld ?? true;
    this.tickNo = 0;
    this.lastSeq = 0;
    this.lastCounter = 0n;
    this.lastCmdRaw = '';
    this.lastHbRaw = '';
    this.lease = { required: false, active: false, id: '', ttl_ms: 5000, until: 0 };
    this.work = [];
    this.tasks = [];
    this.receipts = [];
    this.log = ['[0] fake ready'];
    this.paused = false;
    this.pauseReason = '';
    this.mode = 'play';
    this.eventSeq = 0;
    this.events = [];
    this.eventsMax = 80;
    this.timer = null;
    this.dayNum = options.dayNum ?? 5;
    this.isDay = options.isDay ?? true;
    this.time = options.time ?? 1000;
    this.heldTool = options.heldTool ?? { name: 'CopperPickaxe', dmg: 5, useTime: 15, pick: 35, axe: 0, hammer: 0 };
    fs.mkdirSync(this.dir, { recursive: true });
    // hello 只提供会话/世界/新鲜度，按真实模组节奏低频刷新即可（真实模组每 10 tick 一次）；state/toolbench 每个 tick 都刷。
    if (this.tickNo % 5 === 0) this.writeHello();
    this.writeState();
    this.writeToolbench();
  }

  _p(name) { return path.join(this.dir, name); }
  _writeJson(name, obj) {
    const file = this._p(name);
    const text = JSON.stringify(obj);
    let lastErr;
    // Windows: tmp+rename 每写一次都会触发新文件查毒扫描（实测 ~50ms/次）并偶发 EPERM，
    // 把 tick 拖到 100ms 级、远超测试里 500ms 的租约。这里改成原地写（~5ms/次），
    // 读端（client._readJson）对瞬间的半截 JSON 会稍等重读。
    for (let attempt = 0; attempt < 5; attempt++) {
      try { fs.writeFileSync(file, text, 'utf8'); return; }
      catch (e) {
        lastErr = e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    throw lastErr;
  }
  writeHello() {
    this._writeJson('hello.json', { session: this.session, mode: this.mode, inWorld: this.inWorld, paused: this.paused, pauseReason: this.pauseReason, tick: this.tickNo, dir: this.dir, real: new Date().toISOString() });
  }
  writeState(extra = {}) {
    const lease = this.lease;
    const h = this.heldTool;
    this._writeJson('state.json', {
      tick: this.tickNo, status: this.paused ? 'paused:' + this.pauseReason : (this.work[0]?.c.op || 'idle'),
      queue: Math.max(0, this.work.length - 1), mode: this.mode, paused: this.paused, pauseReason: this.pauseReason, session: this.session,
      failStreak: 0, held: extra.held ?? { name: h.name, dmg: h.dmg, useTime: h.useTime, pick: h.pick, axe: h.axe ?? 0, hammer: h.hammer ?? 0, kinds: h.pick > 0 ? ['pick'] : [] },
      eventSeq: this.eventSeq, events: this.events,
      env: { terraria: '1.4.5.8', tml: 'v9999.0 1.4.5 Dev', mod: '0.2', protocol: '1' },
      world: { id: 4242, name: 'Fake World', day: this.isDay, time: this.time, dayLength: 54000, nightLength: 32400, dayNum: this.dayNum, hardmode: false, blood: false, difficulty: 'classic', tiles: [4200, 1200], spawn: [100, 200] },
      p: { x: 100.0, y: 200.0, px: 1608, py: 3200, hp: 100, hpMax: 100, mp: 20, mpMax: 20, dead: false, buffs: [], held: h.name, inv: [['CopperPickaxe', 1], ['Torch', 12], ['Compass', 1]] },
      receipts: this.receipts.slice(-160), tasks: this.tasks.slice(-32),
      lease: { required: lease.required, active: lease.active, id: lease.id, ttl_ms: lease.ttl_ms, remaining_ms: lease.active ? Math.max(0, lease.until - Date.now()) : 0 },
      npcs: [['GreenSlime', 104.5, 200.0, 14, 14, false, false]], items: [['CopperCoin', 3, 101.2, 200.0]],
      log: this.log.slice(-25),
    });
  }
  writeToolbench() {
    this._writeJson('toolbench.json', {
      schema: 1, tick: this.tickNo, session: this.session, worldId: 4242, real: new Date().toISOString(),
      env: { terraria: '1.4.5.8', tml: 'v9999.0 1.4.5 Dev', mod: '0.2', protocol: '1' },
      time: { dayNum: this.dayNum, isDay: this.isDay, time: this.time, dayLength: 54000, nightLength: 32400, moonPhase: 0, weather: 'clear', windSpeedMph: 8, windDir: 'west', event: null },
      location: { x: 100.0, y: 200.0, depthFeet: 0, layer: 'surface', compassFeet: 0, biome: 'forest', inWater: false, inLava: false, spawnTileX: 100, spawnTileY: 200 },
      info: {
        radar: { enemiesNearby: 1 }, lifeform: { name: null }, metalDetector: { detected: null },
        stopwatch: { mph: 0 }, fishing: { power: 0 }, dps: { value: 0, windowSec: 3 },
        tally: { lastKill: { npc: 'GreenSlime', count: 2, today: 1 } },
        accessories: { have: ['compass'], combined: [] },
        notes: ['fake-mod 样例数据'],
      },
      inventory: [
        { slot: 1, item: 'CopperPickaxe', stack: 1, kind: 'tool' },
        { slot: 2, item: 'CopperAxe', stack: 1, kind: 'tool' },
        { slot: 3, item: 'WoodenHammer', stack: 1, kind: 'tool' },
        { slot: 4, item: 'Torch', stack: 12, kind: 'block' },
        { slot: 5, item: 'Compass', stack: 1, kind: 'accessory' },
      ],
      tools: {
        current: { slot: 1, item: 'CopperPickaxe', kinds: ['pick'], pick: 35, axe: 0, hammer: 0, damage: 5, useTime: 15 },
        carried: [
          { slot: 1, item: 'CopperPickaxe', kinds: ['pick'], held: true, pick: 35, axe: 0, hammer: 0, damage: 5, useTime: 15 },
          { slot: 2, item: 'CopperAxe', kinds: ['axe'], held: false, pick: 0, axe: 35, hammer: 0, damage: 5, useTime: 15 },
          { slot: 3, item: 'WoodenHammer', kinds: ['hammer'], held: false, pick: 0, axe: 0, hammer: 25, damage: 5, useTime: 15 },
        ],
        summary: { pick: ['CopperPickaxe'], axe: ['CopperAxe'], hammer: ['WoodenHammer'], other: [] },
      },
      storage: {
        chests: [{ x: 98, y: 198, seenTick: this.tickNo, dayNum: this.dayNum, items: [['Wood', 30], ['Gel', 5]] }],
        banks: { piggy: [['CopperCoin', 40]], safe: [], forge: [], voidVault: [] },
      },
      kills: {
        total: 5, today: 2, session: 1, deathsTotal: 1, deathsToday: 0,
        byNpc: { GreenSlime: { total: 3, today: 1 }, BlueSlime: { total: 2, today: 1 } },
      },
      map: {
        coarse: 128, cols: 2, rows: 1, values: '07', exploredPct: 17.5, bbox: { x0: 0, y0: 0, x1: 256, y1: 128 },
        fine: { ox: 64, oy: 128, w: 8, h: 8, cell: 16, rows: ['01010101', '10101010', '01010101', '10101010', '01010101', '10101010', '01010101', '10101010'] },
      },
    });
  }
  _receipt(seq, op, taskId, status, reason = '', evidence = { op, checks: [{ name: 'simulated', ok: true }] }) {
    this.receipts.push({ seq, op, status, reason, tick: this.tickNo, task_id: taskId, evidence });
    if (this.receipts.length > 160) this.receipts.splice(0, this.receipts.length - 120);
    this._emit('op', { op, status });
  }
  _emit(type, data = {}) {
    this.events.push({ seq: ++this.eventSeq, tick: this.tickNo, type, ...data });
    if (this.events.length > this.eventsMax) this.events.splice(0, this.events.length - this.eventsMax);
  }
  _task(taskId) { return this.tasks.find((t) => t.id === taskId); }
  _finish(taskId) {
    const t = this._task(taskId);
    if (!t || ['done', 'failed', 'stopped'].includes(t.state)) return;
    if (t.completed >= t.total) {
      t.endedTick = this.tickNo;
      t.state = t.stopped > 0 ? 'stopped' : (t.failed > 0 ? 'failed' : 'done');
      t.reason = t.state === 'done' ? '' : (t.lastReason || t.state);
      this._emit('task', { id: t.id, state: t.state });
    }
  }
  _stopAll(reason) {
    this.work.forEach((w) => {
      const t = this._task(w.c.taskId);
      this._receipt(w.c.seq, w.c.op, w.c.taskId, 'stopped', reason);
      if (t && !['done', 'failed', 'stopped'].includes(t.state)) { t.completed++; t.stopped++; t.lastOp = w.c.op; t.lastResult = 'stopped'; t.lastReason = reason; this._finish(w.c.taskId); }
    });
    this.work = [];
  }
  _handleCmd(root) {
    if (!root || typeof root !== 'object') return;
    const seq = root.seq;
    if (!Number.isInteger(seq) || seq <= this.lastSeq) return;
    this.lastSeq = seq;
    const taskId = root.task_id || ('legacy-' + seq);
    if (root.session_id !== this.session) { this._receipt(seq, 'packet', taskId, 'rejected', 'stale session'); return; }
    if (!Array.isArray(root.ops)) return;
    if (root.ops[0]?.op === 'clear') { this._stopAll('clear'); this._receipt(seq, 'clear', taskId, 'success', 'stopped'); return; }
    const ops = root.ops.filter((o) => o && typeof o === 'object');
    const control = ops.find((o) => ['pause', 'resume', 'stop'].includes(o.op));
    if (control) {
      if (control.op === 'pause') { this.paused = true; this.pauseReason = 'manual'; this._stopAll('manual'); }
      if (control.op === 'resume') { this.paused = false; this.pauseReason = ''; }
      if (control.op === 'stop') { this._stopAll('stop-requested'); }
      this._receipt(seq, control.op, taskId, 'success', control.op === 'resume' ? 'resumed' : control.op === 'pause' ? 'paused' : 'stopped');
      return;
    }
    if (this.paused) return;
    if (!this.lease.required || !this.lease.active || Date.now() > this.lease.until) {
      this._receipt(seq, 'packet', taskId, 'rejected', 'lease required');
      return;
    }
    if (this._task(taskId)) { this._receipt(seq, 'packet', taskId, 'rejected', 'duplicate task_id'); return; }
    const total = ops.filter((o) => !['resume', 'pause', 'stop'].includes(o.op)).length;
    this.tasks.push({ id: taskId, title: root.title || '', state: 'queued', reason: '', mode: this.mode, seq, total, completed: 0, ok: 0, failed: 0, stopped: 0, startedTick: -1, endedTick: -1, lastOp: '', lastResult: '', lastReason: '' });
    for (const c of ops) {
      if (['resume', 'pause', 'stop'].includes(c.op)) continue;
      const timed = ['wait', 'jump', 'climb', 'attack'].includes(c.op);
      this.work.push({ c: { ...c, seq, taskId }, remainingMs: timed ? Math.max(this.tickMs, c.ms ?? 40) : this.opDelayMs, started: false });
    }
  }
  tick() {
    this.tickNo++;
    // heartbeat.json: monotonically increasing counter, bounded TTL.
    try {
      const raw = fs.readFileSync(this._p('heartbeat.json'), 'utf8');
      if (raw !== this.lastHbRaw) {
        const hb = JSON.parse(raw);
        if (hb.session_id === this.session && typeof hb.ttl_ms === 'number' && hb.ttl_ms >= 500 && hb.ttl_ms <= 60000 && hb.controller && BigInt(hb.counter) > this.lastCounter) {
          this.lastHbRaw = raw;
          this.lastCounter = BigInt(hb.counter);
          this.lease = { required: true, active: true, id: hb.controller, ttl_ms: hb.ttl_ms, until: Date.now() + hb.ttl_ms };
        }
      }
    } catch {}
    // cmd.json
    try {
      const raw = fs.readFileSync(this._p('cmd.json'), 'utf8');
      if (raw !== this.lastCmdRaw) {
        this.lastCmdRaw = raw;
        fs.writeFileSync(this._p('seq.txt'), String(JSON.parse(raw).seq), 'utf8');
        this._handleCmd(JSON.parse(raw));
      }
    } catch {}
    // lease expiry pauses the game just like the real mod, and stops the active + queued work.
    if (this.lease.required && this.lease.active && Date.now() > this.lease.until) {
      this.lease.active = false;
      if (!this.paused) {
        this.paused = true; this.pauseReason = 'lease-expired';
        this._stopAll('lease-expired');
        this.log.push('[' + this.tickNo + '] paused: lease expired');
      }
    }
    // advance simulated operations
    if (!this.paused && this.work.length > 0) {
      const w = this.work[0];
      const t = this._task(w.c.taskId);
      if (t && t.state === 'queued') { t.state = 'active'; t.startedTick = this.tickNo; }
      if (t) t.lastOp = w.c.op;
      w.remainingMs -= this.tickMs;
      if (w.remainingMs <= 0) {
        this.work.shift();
        if (t && !['done', 'failed', 'stopped'].includes(t.state)) {
          t.completed++; t.ok++; t.lastOp = w.c.op; t.lastResult = 'success'; t.lastReason = 'sim ' + w.c.op;
          this._finish(w.c.taskId);
        }
        this._receipt(w.c.seq, w.c.op, w.c.taskId, 'success', 'sim ' + w.c.op);
      }
    }
    this.writeHello();
    this.writeState();
    this.writeToolbench();
  }
  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    return this;
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  cleanup() { this.stop(); try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {} }
}
