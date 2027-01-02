// 模块一：游戏内部控制 bridge —— 动作树（常用的玩家级动作模板）。
// 动作树 = 带参数的命名动作序列，展开成 ops 后走和 terraria_do 完全相同的校验/租约/回执流程。
// 内置树写在本文件；自定义树写在 dsh-terraria/actiontrees.json：
//   { "trees": { "名字": { "desc": "说明", "params": { "x": { "type": "int", "default": 0 } },
//       "steps": [ { "op": "walk", "x": "$x" }, { "tree": "other", "params": { "y": "$x" } } ] } } }
// steps 里的字符串 "$参数名" 会在展开时替换；steps 里也可以引用别的动作树（不能递归成环）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeError, validateOps } from './protocol.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TREE_FILE = path.join(HERE, '..', '..', 'actiontrees.json');

// 内置动作树：build(params) 直接返回 ops 数组。
export const BUILTIN_TREES = {
  'walk-to': {
    desc: '水平走到目标方块 x 坐标（ms 毫秒预算，默认 5000）',
    params: { x: { type: 'int', required: true }, ms: { type: 'int', default: 5000 } },
    build: (p) => [{ op: 'walk', x: p.x, ms: p.ms }],
  },
  'climb-rope': {
    desc: '在绳子上连续起跳攀爬（每次按住 jump 再等 500ms）',
    params: { jumps: { type: 'int', default: 2 }, ms: { type: 'int', default: 800 } },
    build: (p) => {
      const ops = [];
      for (let i = 0; i < p.jumps; i++) ops.push({ op: 'jump', ms: p.ms }, { op: 'wait', ms: 500 });
      return ops;
    },
  },
  'move-cursor': {
    desc: '把游戏内虚拟鼠标光标移到方块 (x,y) 上并停住（ms 默认 600）',
    params: { x: { type: 'int', required: true }, y: { type: 'int', required: true }, ms: { type: 'int', default: 600 } },
    build: (p) => [{ op: 'cursor', x: p.x, y: p.y, ms: p.ms }],
  },
  'use-tile': {
    desc: '虚拟点击方块：button=right 使用方块（开关门/开箱等），button=left 使用手持物（ms 默认 90）',
    params: {
      x: { type: 'int', required: true }, y: { type: 'int', required: true },
      button: { type: 'enum', values: ['left', 'right'], default: 'right' },
      ms: { type: 'int', default: 90 },
    },
    build: (p) => [{ op: 'click', x: p.x, y: p.y, button: p.button, ms: p.ms }],
  },
  heal: {
    desc: '低于 count% 血量时按游戏原生快捷治疗键（H）回血',
    params: { count: { type: 'int', default: 60 } },
    build: (p) => [{ op: 'heal', count: p.count }],
  },
  pickup: {
    desc: '靠近并拾取最近的掉落物',
    params: { range: { type: 'int', default: 12 }, ms: { type: 'int', default: 1500 } },
    build: (p) => [{ op: 'pickup', range: p.range, ms: p.ms }],
  },
  'select-attack': {
    desc: '从热键栏选武器并攻击附近目标（敌人与 critter 都算）',
    params: { item: { type: 'str', required: true }, ms: { type: 'int', default: 1500 }, range: { type: 'int', default: 12 } },
    build: (p) => [{ op: 'select', item: p.item }, { op: 'attack', ms: p.ms, range: p.range }],
  },
  craft: {
    desc: '按已满足的配方制作物品',
    params: { item: { type: 'str', required: true }, count: { type: 'int', default: 1 } },
    build: (p) => [{ op: 'craft', item: p.item, count: p.count }],
  },
  say: {
    desc: '在游戏聊天栏显示一行文字',
    params: { text: { type: 'str', required: true } },
    build: (p) => [{ op: 'say', item: p.text }],
  },
};

function coerceParam(treeName, key, spec, raw, fallback) {
  const val = raw === undefined || raw === null ? fallback : raw;
  if (val === undefined || val === null || val === '') {
    if (spec.required) throw new BridgeError('BAD_TREE_PARAM', `动作树 ${treeName} 缺少参数 ${key}`);
    return spec.default;
  }
  if (spec.type === 'int') {
    const n = typeof val === 'number' ? val : Number(String(val).trim());
    if (!Number.isInteger(n)) throw new BridgeError('BAD_TREE_PARAM', `动作树 ${treeName} 参数 ${key} 必须是整数`);
    return n;
  }
  const s = String(val);
  if (spec.type === 'enum' && Array.isArray(spec.values) && !spec.values.includes(s)) {
    throw new BridgeError('BAD_TREE_PARAM', `动作树 ${treeName} 参数 ${key} 只能是 ${spec.values.join('/')}`);
  }
  if (spec.type === 'str' && !s.trim()) throw new BridgeError('BAD_TREE_PARAM', `动作树 ${treeName} 参数 ${key} 不能为空`);
  return s;
}

function coerceParams(treeName, specs, raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [key, spec] of Object.entries(specs || {})) out[key] = coerceParam(treeName, key, spec || {}, src[key], undefined);
  for (const key of Object.keys(src)) {
    if (!Object.prototype.hasOwnProperty.call(specs || {}, key)) throw new BridgeError('BAD_TREE_PARAM', `动作树 ${treeName} 没有参数 ${key}`);
  }
  return out;
}

export function loadCustomTrees(file = DEFAULT_TREE_FILE) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  let doc;
  try { doc = JSON.parse(txt.replace(/^\uFEFF/, '')); } catch (e) { throw new BridgeError('BAD_TREE_FILE', `actiontrees.json 不是合法 JSON: ${e.message}`); }
  const trees = doc && typeof doc === 'object' && doc.trees && typeof doc.trees === 'object' ? doc.trees : {};
  const out = {};
  for (const [name, t] of Object.entries(trees)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || !t || typeof t !== 'object' || !Array.isArray(t.steps)) continue;
    out[name] = { desc: typeof t.desc === 'string' ? t.desc : '', params: t.params && typeof t.params === 'object' ? t.params : {}, steps: t.steps };
  }
  return out;
}

export function listActionTrees({ file = DEFAULT_TREE_FILE } = {}) {
  const custom = loadCustomTrees(file);
  const list = [];
  for (const [name, t] of Object.entries(BUILTIN_TREES)) list.push({ name, desc: t.desc, params: t.params, source: 'builtin' });
  for (const [name, t] of Object.entries(custom)) {
    if (BUILTIN_TREES[name]) continue;
    list.push({ name, desc: t.desc, params: t.params, source: 'custom' });
  }
  return list;
}

function substitute(value, params) {
  if (typeof value === 'string' && /^\$[A-Za-z0-9_]+$/.test(value)) return params[value.slice(1)];
  if (Array.isArray(value)) return value.map((v) => substitute(v, params));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, params);
    return out;
  }
  return value;
}

export function expandActionTree(name, rawParams = {}, { file = DEFAULT_TREE_FILE, depth = 0 } = {}) {
  if (typeof name !== 'string' || !name.trim()) throw new BridgeError('BAD_TREE_NAME', '动作树名字不能为空');
  if (depth > 4) throw new BridgeError('BAD_TREE', '动作树嵌套太深');
  const builtin = BUILTIN_TREES[name];
  if (builtin) {
    return validateOps(builtin.build(coerceParams(name, builtin.params, rawParams)));
  }
  const custom = loadCustomTrees(file);
  const t = custom[name];
  if (!t) throw new BridgeError('UNKNOWN_TREE', `没有动作树 ${name}。可用: ${listActionTrees({ file }).map((x) => x.name).join(', ')}`);
  const params = coerceParams(name, t.params, rawParams);
  const ops = [];
  for (const step of t.steps) {
    if (step && typeof step === 'object' && typeof step.tree === 'string') {
      const sub = substitute(step.params || {}, params);
      ops.push(...expandActionTree(step.tree, sub, { file, depth: depth + 1 }));
    } else {
      ops.push(substitute(step, params));
    }
  }
  return validateOps(ops);
}
