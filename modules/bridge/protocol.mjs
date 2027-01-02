// 模块一：游戏内部控制 bridge —— 协议层（纯游戏动作校验，不碰记忆/数据/诊断）。
export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.details = details;
  }
}

/** Only player-level actions are exposed to the assistant. Dev/cheat and raw file ops stay out. */
export const OP_SPECS = {
  wait:    { ms: [15, 60000] },
  walk:    { x: [0, 1000000], ms: [15, 5000, true] },
  jump:    { ms: [15, 1000, true] },
  climb:   { ms: [15, 5000, true] },
  goto:    { x: [0, 1000000], ms: [15, 15000, true] },
  cursor:  { x: [0, 1000000], y: [0, 1000000], ms: [15, 10000, true] },
  click:   { x: [0, 1000000], y: [0, 1000000], button: ['str', 4, 8], ms: [15, 5000, true] },
  mine:    { x: [0, 1000000], y: [0, 1000000] },
  attack:  { ms: [50, 5000, true], range: [1, 40, true], count: [1, 40, true] },
  select:  { item: ['str', 1, 80] },
  heal:    { count: [1, 100, true] },
  pickup:  { range: [1, 40, true], ms: [15, 5000, true] },
  place:   { item: ['str', 1, 80], x: [0, 1000000], y: [0, 1000000], count: [1, 20, true] },
  craft:   { item: ['str', 1, 80], count: [1, 100, true] },
  say:     { item: ['str', 1, 200] },
};

export const ACTIONS = ['wait', 'walk', 'jump', 'climb', 'goto', 'cursor', 'click', 'mine', 'attack', 'select', 'heal', 'pickup', 'place', 'craft', 'say'];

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
    if (op === 'click' && out.button !== 'left' && out.button !== 'right') {
      throw new BridgeError('BAD_OP', `ops[${index}] (click) button 只能是 left 或 right`);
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
  // 模组 0.7 把背包写在 state.inv（根级），也兼容 state.p.inv（旧/fake-mod 形状）
  const invRows = Array.isArray(state?.p?.inv) ? state.p.inv : (Array.isArray(state?.inv) ? state.inv : null);
  const invKnown = Array.isArray(invRows);
  const inv = new Set();
  if (invKnown) for (const row of invRows) if (Array.isArray(row) && typeof row[0] === 'string') inv.add(row[0].toLowerCase());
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
