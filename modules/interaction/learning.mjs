// 模块二 · 学习回放：把模组在 LEARNING 模式录下的真实玩家输入（learn.jsonl）同步成可读的「动作路径」。
// learn.jsonl 每行一个采样（模组每 20 帧 flush 一次）：
//   {session,t,ts,x,y,vx,vy,left,right,jump,down,use,use_tile,mouse_left,mouse_right,mouse_x,mouse_y,held}
// 坐标单位：x/y/mouse_x/mouse_y 是世界像素（1 tile = 16），t 是世界 tick。
// 本模块零依赖、只读 learn.jsonl（不改它），产物写到桥接目录：learned-paths.json / learned-paths.md。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LEARN_FILE = 'learn.jsonl';
export const LEARNED_JSON = 'learned-paths.json';
export const LEARNED_MD = 'learned-paths.md';
export const TILES = 16;
const GAP_TICKS = 40;
const KEY_FIELDS = ['left', 'right', 'jump', 'down', 'use', 'use_tile', 'mouse_left', 'mouse_right'];

export class LearningError extends Error {
  constructor(code, message, details) { super(message); this.name = 'LearningError'; this.code = code; this.details = details; }
}

function num(v, fallback = 0) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function flag(v) { return num(v) ? 1 : 0; }
function round2(n) { return Math.round(n * 100) / 100; }
function tileOf(px) { return Math.floor(px / TILES); }

// 把一行/一组行/一整段文本解析成规范化采样（坏行静默跳过）。
export function parseLearn(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/\r?\n/);
  const out = [];
  for (const line of raw) {
    const text = String(line).trim();
    if (!text) continue;
    let r;
    try { r = JSON.parse(text); } catch { continue; }
    if (!r || typeof r !== 'object' || !r.session) continue;
    out.push({
      session: String(r.session),
      t: num(r.t),
      ts: typeof r.ts === 'string' ? r.ts : '',
      x: num(r.x), y: num(r.y), vx: num(r.vx), vy: num(r.vy),
      left: flag(r.left), right: flag(r.right), jump: flag(r.jump), down: flag(r.down),
      use: flag(r.use), use_tile: flag(r.use_tile),
      mouse_left: flag(r.mouse_left), mouse_right: flag(r.mouse_right),
      mouse_x: num(r.mouse_x), mouse_y: num(r.mouse_y),
      held: typeof r.held === 'string' ? r.held : '',
    });
  }
  return out;
}

// 采样属于哪一类动作。优先级：右键交互 > 用物品/攻击 > 跳 > 走 > 下降 > 静止。
export function kindOf(s) {
  if (s.use_tile || s.mouse_right) return 'interact';
  if (s.use || s.mouse_left) return 'use';
  if (s.jump) return 'jump';
  if (s.left) return 'walk_left';
  if (s.right) return 'walk_right';
  if (s.down) return 'down';
  return 'idle';
}

const KIND_LABEL = {
  interact: '右键交互/使用方块', use: '使用物品/攻击', jump: '跳跃', walk_left: '向左走',
  walk_right: '向右走', down: '下蹲/下降', idle: '静止',
};

function summarizeSession(session, samples) {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const keys = Object.fromEntries(KEY_FIELDS.map((k) => [k, 0]));
  const held = {};
  for (const s of samples) {
    for (const k of KEY_FIELDS) keys[k] += s[k];
    if (s.held) held[s.held] = (held[s.held] || 0) + 1;
  }
  return {
    session,
    samples: samples.length,
    ticks: { from: first.t, to: last.t },
    ts: { from: first.ts, to: last.ts },
    start: { x: first.x, y: first.y, tileX: tileOf(first.x), tileY: tileOf(first.y) },
    end: { x: last.x, y: last.y, tileX: tileOf(last.x), tileY: tileOf(last.y) },
    keys,
    held: Object.entries(held).sort((a, b) => b[1] - a[1]).map(([name, frames]) => ({ name, frames })),
  };
}

// 切「动作路径」：同一 session 内，动作类别/手持物变化或 tick 断档超过 GAP_TICKS 就断开。
export function extractPaths(input, opts = {}) {
  const samples = Array.isArray(input) && input[0] && typeof input[0] === 'object' && 'held' in input[0] ? input : parseLearn(input);
  const bySession = new Map();
  for (const s of samples) {
    if (!bySession.has(s.session)) bySession.set(s.session, []);
    bySession.get(s.session).push(s);
  }
  const episodes = [];
  for (const [session, list] of bySession) {
    list.sort((a, b) => a.t - b.t);
    let cur = null;
    let prev = null;
    for (const s of list) {
      const kind = kindOf(s);
      const breakNow = !cur
        || kind !== cur.kind
        || s.held !== cur.held
        || (prev && s.t - prev.t > GAP_TICKS);
      if (breakNow) {
        if (cur) episodes.push(finishEpisode(cur));
        cur = { session, kind, held: s.held, first: s, last: s, samples: [s], prevMouse: { left: 0, right: 0 } };
      } else {
        cur.last = s;
        cur.samples.push(s);
      }
      prev = s;
    }
    if (cur) episodes.push(finishEpisode(cur));
  }
  const filtered = opts.session ? episodes.filter((e) => e.session === opts.session) : episodes;
  return opts.limit && opts.limit > 0 ? filtered.slice(-opts.limit) : filtered;
}

function finishEpisode(cur) {
  const { first, last } = cur;
  const keys = Object.fromEntries(KEY_FIELDS.map((k) => [k, 0]));
  const clicks = [];
  let prevLeft = 0;
  let prevRight = 0;
  for (const s of cur.samples) {
    for (const k of KEY_FIELDS) keys[k] += s[k];
    if (s.use || s.mouse_left) {
      if (!prevLeft) clicks.push({ t: s.t, ts: s.ts, button: 'left', tileX: s.mouse_x, tileY: s.mouse_y, held: s.held });
      prevLeft = 1;
    } else prevLeft = 0;
    if (s.use_tile || s.mouse_right) {
      if (!prevRight) clicks.push({ t: s.t, ts: s.ts, button: 'right', tileX: s.mouse_x, tileY: s.mouse_y, held: s.held });
      prevRight = 1;
    } else prevRight = 0;
  }
  return {
    session: cur.session,
    kind: cur.kind,
    label: KIND_LABEL[cur.kind] || cur.kind,
    startTick: first.t,
    endTick: last.t,
    ticks: last.t - first.t,
    startTs: first.ts,
    endTs: last.ts,
    samples: cur.samples.length,
    from: { x: first.x, y: first.y, tileX: tileOf(first.x), tileY: tileOf(first.y) },
    to: { x: last.x, y: last.y, tileX: tileOf(last.x), tileY: tileOf(last.y) },
    dxTiles: round2((last.x - first.x) / TILES),
    dyTiles: round2((last.y - first.y) / TILES),
    held: cur.held,
    keys,
    clicks,
  };
}

export function summarizeLearn(input) {
  const samples = Array.isArray(input) && input[0] && typeof input[0] === 'object' && 'held' in input[0] ? input : parseLearn(input);
  const bySession = new Map();
  for (const s of samples) {
    if (!bySession.has(s.session)) bySession.set(s.session, []);
    bySession.get(s.session).push(s);
  }
  const episodes = extractPaths(samples, {});
  const sessions = [];
  for (const [session, list] of bySession) {
    list.sort((a, b) => a.t - b.t);
    const eps = episodes.filter((e) => e.session === session);
    sessions.push({ ...summarizeSession(session, list), episodes: eps.length });
  }
  sessions.sort((a, b) => String(a.ts.from).localeCompare(String(b.ts.from)) || a.session.localeCompare(b.session));
  return {
    file: LEARN_FILE,
    sessions,
    totals: { sessions: sessions.length, samples: samples.length, episodes: episodes.length },
  };
}

export function readLearn(bridgeDir) {
  const file = path.join(bridgeDir, LEARN_FILE);
  if (!fs.existsSync(file)) throw new LearningError('NO_LEARN_FILE', `没找到 ${LEARN_FILE}：${file}（游戏里切到 LEARNING 模式录过操作才会有）`);
  const text = fs.readFileSync(file, 'utf8');
  const samples = parseLearn(text);
  if (!samples.length) throw new LearningError('EMPTY_LEARN_FILE', `${LEARN_FILE} 里没有可解析的采样：${file}`);
  return { file, samples, text };
}

export function renderPathsMarkdown(summary, episodes, opts = {}) {
  const lines = [];
  lines.push('# 学习回放：动作路径');
  lines.push('');
  lines.push(`来源：\`${LEARN_FILE}\` — ${summary.totals.sessions} 个 session、${summary.totals.samples} 条采样、${episodes.length} 段动作路径。`);
  lines.push('每段路径 = 同一 session 里连续的同一种动作（走/跳/用物品/右键交互），动作或手持物切换、或断档超过 40 tick 就切开。');
  lines.push('');
  lines.push('## 会话一览');
  lines.push('');
  lines.push('| session | 采样 | tick | 起止 x | 主要按键 | 手持 |');
  lines.push('| --- | ---: | --- | --- | --- | --- |');
  for (const s of summary.sessions) {
    const keys = Object.entries(s.keys).filter(([, n]) => n > 0).map(([k, n]) => `${k}:${n}`).join(' ');
    const held = s.held.slice(0, 3).map((h) => `${h.name}×${h.frames}`).join('、');
    lines.push(`| ${s.session} | ${s.samples} | ${s.ticks.from}–${s.ticks.to} | ${s.start.tileX} → ${s.end.tileX} | ${keys || '—'} | ${held || '—'} |`);
  }
  if (opts.session) lines.push('', `只列会话：\`${opts.session}\``);
  lines.push('');
  lines.push('## 动作路径');
  lines.push('');
  for (const e of episodes) {
    const move = e.kind === 'walk_left' || e.kind === 'walk_right' || e.kind === 'jump' || e.kind === 'down'
      ? `，移动 ${e.dxTiles >= 0 ? '+' : ''}${e.dxTiles} 格` : '';
    const clicks = e.clicks.length
      ? `；${e.clicks.map((c) => `${c.button === 'right' ? '右键' : '左键'} (${c.tileX},${c.tileY})`).join(' / ')}`
      : '';
    lines.push(`- [${e.session}] ${e.kind === 'idle' ? '静止' : (KIND_LABEL[e.kind] || e.kind)} @ tick ${e.startTick}–${e.endTick}（${e.samples} 采样${e.held ? `，手持 ${e.held}` : ''}${move}），从 (${e.from.tileX},${e.from.tileY}) 到 (${e.to.tileX},${e.to.tileY})${clicks}`);
  }
  lines.push('');
  return lines.join('\n');
}

// 同步：读 learn.jsonl → 写 learned-paths.json + learned-paths.md 到同一个桥接目录。
export function syncLearn(bridgeDir, opts = {}) {
  if (!bridgeDir) throw new LearningError('NO_BRIDGE_DIR', '没有桥接目录：设置 TERRARIA_AGENTBRIDGE_DIR 或显式传 dir');
  const { samples } = readLearn(bridgeDir);
  const summary = summarizeLearn(samples);
  const episodes = extractPaths(samples, { session: opts.session || undefined });
  const outDir = opts.outDir || bridgeDir;
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, LEARNED_JSON);
  const mdPath = path.join(outDir, LEARNED_MD);
  const payload = { generatedAt: new Date().toISOString(), summary, episodes };
  fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, renderPathsMarkdown(summary, episodes, opts), 'utf8');
  return { files: { json: jsonPath, md: mdPath }, totals: summary.totals, episodes: episodes.length };
}

// ---- CLI：node modules/interaction/learning.mjs [--dir <bridgeDir>] [--out <dir>] [--session <id>] [--json] [--sync] ----
const isCli = (() => { try { return !!process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isCli) {
  const argv = process.argv.slice(2);
  const get = (name, def) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
  const dir = get('--dir', process.env.TERRARIA_AGENTBRIDGE_DIR || path.resolve(process.env.USERPROFILE || process.env.HOME || 'D:\\', 'Documents', 'My Games', 'Terraria', 'tModLoader', 'AgentBridge'));
  try {
    if (argv.includes('--sync')) {
      const r = syncLearn(dir, { session: get('--session', ''), outDir: get('--out', '') || undefined });
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else {
      const { samples } = readLearn(dir);
      const summary = summarizeLearn(samples);
      if (argv.includes('--json')) process.stdout.write(JSON.stringify({ summary, episodes: extractPaths(samples, { session: get('--session', '') || undefined }) }, null, 2) + '\n');
      else process.stdout.write(renderPathsMarkdown(summary, extractPaths(samples, { session: get('--session', '') || undefined }), { session: get('--session', '') }));
    }
  } catch (e) {
    process.stderr.write((e && e.message) || String(e));
    process.stderr.write('\n');
    process.exit(1);
  }
}
