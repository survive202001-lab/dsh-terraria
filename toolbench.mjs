// 小鲸鱼的工具台（只读）：state.json + toolbench.json → 各 section 视图。
// 这里只做数据整理与口径换算，不产生任何游戏动作。
import fs from 'node:fs';
import path from 'node:path';

export const TOOLBENCH_SCHEMA = 1;
export const TOOLBENCH_SECTIONS = ['overview', 'info', 'location', 'time', 'inventory', 'tools', 'storage', 'kills', 'map', 'env'];

// 12 类信息配饰读数 → 哪件物品提供它（含组合件）
export const INFO_CLASSES = ['clock', 'moon', 'weather', 'depth', 'compass', 'radar', 'lifeform', 'tally', 'metalDetector', 'stopwatch', 'fishing', 'dps'];
export const INFO_CLASS_LABELS = {
  clock: '时间（表）', moon: '月相（六分仪）', weather: '天气（天气收音机）', depth: '深度（深度计）',
  compass: '水平位置（罗盘）', radar: '附近敌怪（雷达）', lifeform: '稀有生物（生命体分析机）',
  tally: '击杀计数（杀怪计数器）', metalDetector: '附近矿藏（金属探测器）', stopwatch: '移动速度（秒表）',
  fishing: '渔力（渔力计）', dps: '每秒伤害（每秒伤害计）',
};
const WATCHES = ['CopperWatch', 'TinWatch', 'SilverWatch', 'TungstenWatch', 'GoldWatch', 'PlatinumWatch'];
const ITEM_CLASSES = {
  ...Object.fromEntries(WATCHES.map((w) => [w, ['clock']])),
  Sextant: ['moon'], WeatherRadio: ['weather'], DepthMeter: ['depth'], Compass: ['compass'],
  Radar: ['radar'], LifeformAnalyzer: ['lifeform'], TallyCounter: ['tally'], MetalDetector: ['metalDetector'],
  Stopwatch: ['stopwatch'], FishermansPocketGuide: ['fishing'], DPSMeter: ['dps'],
  GPS: ['depth', 'compass'],
  'R.E.K.3000': ['radar', 'lifeform', 'tally'],
  GoblinTech: ['tally', 'stopwatch', 'dps'],
  PDA: INFO_CLASSES.slice(),
  CellPhone: INFO_CLASSES.slice(),
  Shellphone: INFO_CLASSES.slice(),
  'ShellPhone': INFO_CLASSES.slice(),
};
const COMBINED_ITEMS = ['GPS', 'R.E.K.3000', 'GoblinTech', 'PDA', 'CellPhone', 'Shellphone'];

/** 由背包物品名（英文 ItemID 名）算等效拥有的信息配饰类别与组合件。 */
export function computeAccessories(itemNames = []) {
  const names = itemNames.filter((n) => typeof n === 'string');
  const have = new Set();
  for (const n of names) for (const c of ITEM_CLASSES[n] || []) have.add(c);
  const combined = COMBINED_ITEMS.filter((c, i, arr) => names.includes(c) && arr.indexOf(c) === i && (c !== 'Shellphone' || !names.includes('ShellPhone')));
  const hasByClass = {};
  for (const c of INFO_CLASSES) hasByClass[c] = have.has(c);
  return {
    have: INFO_CLASSES.filter((c) => have.has(c)),
    missing: INFO_CLASSES.filter((c) => !have.has(c)),
    combined,
    hasByClass,
  };
}

const MOON_NAMES = ['满月', '亏凸月', '下弦月', '残月', '新月', '娥眉月', '上弦月', '盈凸月'];
const LAYER_NAMES = { space: '太空', surface: '地表', underground: '地下', cavern: '洞穴', underworld: '地狱' };

const clampStr = (s) => (typeof s === 'string' ? s.trim() : '');
const normName = (s) => String(s ?? '').trim().toLowerCase();

function num(v, fallback = null) { return Number.isFinite(v) ? v : fallback; }

function localClock(t = {}, world = {}) {
  const isDay = typeof t.isDay === 'boolean' ? t.isDay : (typeof world.day === 'boolean' ? world.day : null);
  const time = num(t.time, num(world.time, null));
  if (isDay === null || time === null) return null;
  const dayLength = num(t.dayLength, num(world.dayLength, 54000)) || 54000;
  const nightLength = num(t.nightLength, num(world.nightLength, 32400)) || 32400;
  const duskAt = dayLength - 2700;
  let minutes, untilDuskSec, untilDawnSec;
  if (isDay) {
    minutes = 270 + (time / dayLength) * 900;
    untilDuskSec = Math.max(0, Math.round((duskAt - time) / 60));
    untilDawnSec = Math.round((dayLength - time) / 60 + nightLength / 60);
  } else {
    minutes = 1170 + (time / nightLength) * 540;
    untilDuskSec = 0;
    untilDawnSec = Math.max(0, Math.round((nightLength - time) / 60));
  }
  let m = Math.round(minutes) % 1440; if (m < 0) m += 1440;
  const clock = String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  return { clock, isDay, time, dayLength, untilDuskSec, untilDawnSec, pastDusk: !isDay || time >= duskAt, dayNum: Number.isInteger(t.dayNum) ? t.dayNum : (Number.isInteger(world.dayNum) ? world.dayNum : null) };
}

// ---------- 工具归类 ----------
export function classifyToolItem(t) {
  if (!t || typeof t !== 'object') return null;
  const pick = num(t.pick, 0) || 0, axe = num(t.axe, 0) || 0, hammer = num(t.hammer, 0) || 0;
  const kinds = [];
  if (pick > 0) kinds.push('pick');
  if (axe > 0) kinds.push('axe');
  if (hammer > 0) kinds.push('hammer');
  if (Array.isArray(t.kinds)) for (const k of t.kinds) if (!kinds.includes(k)) kinds.push(k);
  if (kinds.length === 0) return null;
  return {
    slot: t.slot ?? null, item: t.item ?? null, kinds,
    pick, axe, hammer, damage: num(t.damage, 0) || 0, useTime: num(t.useTime, 0) || 0,
    fishingPole: num(t.fishingPole, 0) || 0,
  };
}

export function buildToolsView(toolbench, state) {
  const tb = toolbench || {};
  if (tb.tools && (tb.tools.current || Array.isArray(tb.tools.carried))) {
    const carried = (tb.tools.carried || []).map((x) => classifyToolItem(x)).filter(Boolean);
    const current = classifyToolItem(tb.tools.current);
    const summary = { pick: [], axe: [], hammer: [], other: [] };
    for (const c of carried) {
      for (const k of c.kinds) {
        if (summary[k] && !summary[k].includes(c.item)) summary[k].push(c.item);
        else if (!summary[k] && !summary.other.includes(c.item)) summary.other.push(c.item);
      }
    }
    return { current, carried, summary, source: 'toolbench.json' };
  }
  // 退化：只有 state（旧模组），只能报当前手持
  const held = state?.held && typeof state.held === 'object' ? state.held : null;
  const heldName = held?.name || (typeof state?.p?.held === 'string' ? state.p.held : '');
  const current = held ? classifyToolItem({ slot: null, item: heldName, kinds: held.kinds, pick: held.pick, axe: held.axe, hammer: held.hammer, damage: held.dmg, useTime: held.useTime }) : null;
  const carried = current ? [current] : [];
  return { current, carried, summary: { pick: [], axe: [], hammer: [], other: [] }, source: 'state.json(fallback)', note: 'toolbench.json 不可用：carried 只含当前手持物' };
}

// ---------- 构建视图 ----------
export function buildToolbenchView({ state = null, toolbench = null, section = 'overview', query = '', around = null, npc = '', now = Date.now() } = {}) {
  const st = state || {};
  const tb = toolbench || {};
  const sec = TOOLBENCH_SECTIONS.includes(section) ? section : null;
  if (!sec) return { error: 'BAD_SECTION', message: `section 只能是 ${TOOLBENCH_SECTIONS.join(' / ')}` };
  const available = !!(tb && typeof tb === 'object' && Object.keys(tb).length > 0);
  let ageMs = null;
  if (available) {
    if (typeof tb.real === 'string') { const t = Date.parse(tb.real); if (Number.isFinite(t)) ageMs = Math.max(0, now - t); }
  }
  const tickGap = available && Number.isFinite(tb.tick) && Number.isFinite(st.tick) ? Math.abs(st.tick - tb.tick) : null;
  const sessionMismatch = !!(available && tb.session && st.session && tb.session !== st.session);
  const stale = available && ((ageMs !== null && ageMs > 10000) || (tickGap !== null && tickGap > 2400) || sessionMismatch);
  const warn = [];
  if (!available) warn.push('toolbench.json 不存在或为空：这是一个只写了 state.json 的模组/还没写完第一份快照。以下只用 state.json 能给的字段。');
  else if (stale) warn.push('toolbench.json 不够新鲜（模组停写、游戏暂停/退出或会话变了）；数值可能是旧的。');
  if (available && tb.schema !== undefined && tb.schema !== TOOLBENCH_SCHEMA) warn.push(`toolbench.json schema=${tb.schema} 与本控制器期望的 ${TOOLBENCH_SCHEMA} 不一致，字段可能有错位。`);
  const meta = { schema: TOOLBENCH_SCHEMA, section: sec, available, fresh: available ? !stale : null, ageMs, tickGap, sessionMismatch, warnings: warn };

  const env = {
    terraria: st.env?.terraria ?? tb.env?.terraria ?? null,
    tml: st.env?.tml ?? tb.env?.tml ?? null,
    mod: st.env?.mod ?? tb.env?.mod ?? null,
    protocol: st.env?.protocol ?? tb.env?.protocol ?? '1',
    world: {
      id: st.world?.id ?? tb.worldId ?? null,
      name: st.world?.name ?? null,
      size: Array.isArray(st.world?.tiles) ? st.world.tiles : null,
      difficulty: st.world?.difficulty ?? tb.env?.world?.difficulty ?? null,
      hardmode: typeof st.world?.hardmode === 'boolean' ? st.world.hardmode : null,
      dayNum: st.world?.dayNum ?? tb.time?.dayNum ?? null,
    },
  };
  if (!env.terraria && !env.tml) env.note = '当前模组没有上报 env（旧版本）；请用与模组匹配的控制器版本';

  const timeTb = tb.time || {};
  const worldTb = { ...st.world };
  const locTb = tb.location || {};
  const clk = localClock(timeTb, worldTb);
  const time = clk ? {
    dayNum: clk.dayNum, isDay: clk.isDay, clock: clk.clock, time: clk.time, dayLength: clk.dayLength,
    untilDuskSec: clk.untilDuskSec, untilDawnSec: clk.untilDawnSec,
    moonPhase: num(timeTb.moonPhase, null), moonName: Number.isInteger(timeTb.moonPhase) ? MOON_NAMES[((timeTb.moonPhase % 8) + 8) % 8] : null,
    weather: timeTb.weather ?? null, windSpeedMph: num(timeTb.windSpeedMph, null), windDir: timeTb.windDir ?? null,
    event: timeTb.event ?? null,
  } : null;

  const invItems = Array.isArray(tb.inventory) && tb.inventory.length
    ? tb.inventory.map((it, i) => ({ slot: it.slot ?? i + 1, item: it.item, stack: it.stack ?? 1, ...(it.kind ? { kind: it.kind } : {}) }))
    : (Array.isArray(st.p?.inv) ? st.p.inv.map((e, i) => ({ slot: i + 1, item: Array.isArray(e) ? e[0] : e?.item, stack: Array.isArray(e) ? e[1] : (e?.stack ?? 1) })) : null);
  const tools = buildToolsView(tb, st);
  const acc = (() => {
    const fromTb = tb.info?.accessories;
    const names = Array.isArray(tb.inventory) && tb.inventory.length
      ? tb.inventory.map((x) => x.item)
      : (Array.isArray(st.p?.inv) ? st.p.inv.map((e) => (Array.isArray(e) ? e[0] : e?.item)) : []);
    const computed = computeAccessories(names);
    if (fromTb && Array.isArray(fromTb.have)) {
      const have = Array.from(new Set([...(fromTb.have || []), ...computed.have]));
      const combined = Array.from(new Set([...(fromTb.combined || []), ...computed.combined]));
      const hasByClass = {}; for (const c of INFO_CLASSES) hasByClass[c] = have.includes(c);
      return { have, missing: INFO_CLASSES.filter((c) => !hasByClass[c]), combined, hasByClass };
    }
    return computed;
  })();

  const killsTb = tb.kills || {};
  const byNpc = {};
  if (killsTb.byNpc && typeof killsTb.byNpc === 'object' && !Array.isArray(killsTb.byNpc)) {
    for (const [k, v] of Object.entries(killsTb.byNpc)) {
      if (v && typeof v === 'object') byNpc[k] = { total: num(v.total, 0), today: num(v.today, 0) };
      else byNpc[k] = { total: num(v, 0), today: 0 };
    }
  }
  const killsTotal = Object.values(byNpc).reduce((a, b) => a + b.total, 0);
  const killsToday = Object.values(byNpc).reduce((a, b) => a + b.today, 0);
  const kills = {
    total: num(killsTb.total, killsTotal), today: num(killsTb.today, killsToday), session: num(killsTb.session, null),
    deathsTotal: num(killsTb.deathsTotal, 0), deathsToday: num(killsTb.deathsToday, 0),
    ranking: Object.entries(byNpc).sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0])).map(([name, v]) => ({ npc: name, ...v })),
    byNpc, lastKill: tb.info?.tally?.lastKill ?? killsTb.lastKill ?? null,
    note: '杀怪数从模组装上该世界后开始算（GlobalNPC.OnKill），不等于原版图鉴历史计数；雕像怪/城镇 NPC 不计。',
  };
  kills.sumMatches = kills.total === killsTotal;

  const storageTb = tb.storage || {};
  const chests = Array.isArray(storageTb.chests) ? storageTb.chests.map((c) => ({
    x: c.x, y: c.y, seenTick: c.seenTick ?? null, dayNum: c.dayNum ?? null,
    items: Array.isArray(c.items) ? c.items.map((it) => Array.isArray(it) ? { item: it[0], stack: it[1] ?? 1 } : { item: it.item, stack: it.stack ?? 1 }) : [],
  })) : [];
  const banks = storageTb.banks && typeof storageTb.banks === 'object' ? storageTb.banks : {};

  const mapTb = tb.map || null;

  const out = { ...meta, env };

  if (sec === 'env') {
    out.world = env.world; out.modLoaded = env.terraria != null || env.tml != null; out.dataSchema = { toolbench: TOOLBENCH_SCHEMA, state: st.env?.protocol ?? null };
    return out;
  }
  if (sec === 'time') { out.time = time; out.clock = clk; out.moon = time ? { phase: time.moonPhase, name: time.moonName } : null; return out; }
  if (sec === 'location') {
    const p = st.p || {};
    out.location = {
      x: num(locTb.x, num(p.x, null)), y: num(locTb.y, num(p.y, null)),
      depthFeet: num(locTb.depthFeet, null), layer: locTb.layer ?? null, layerName: locTb.layer ? (LAYER_NAMES[locTb.layer] || locTb.layer) : null,
      compassFeet: num(locTb.compassFeet, null), biome: locTb.biome ?? null,
      inWater: locTb.inWater ?? null, inLava: locTb.inLava ?? null,
      spawnTileX: num(locTb.spawnTileX, Array.isArray(st.world?.spawn) ? st.world.spawn[0] : null),
      spawnTileY: num(locTb.spawnTileY, Array.isArray(st.world?.spawn) ? st.world.spawn[1] : null),
      hp: num(p.hp, null), hpMax: num(p.hpMax, null), mp: num(p.mp, null), mpMax: num(p.mpMax, null),
      held: tools.current ?? (typeof p.held === 'string' && p.held ? p.held : (st.held?.name ?? null)),
      nearbyNpcs: Array.isArray(st.npcs) ? st.npcs.slice(0, 12) : [],
      nearbyItems: Array.isArray(st.items) ? st.items.slice(0, 12) : [],
    };
    return out;
  }
  if (sec === 'inventory') {
    const kw = normName(query);
    const items = invItems ?? [];
    const shown = kw ? items.filter((x) => normName(x.item).includes(kw)) : items;
    out.inventory = { slots: 50, used: items.length, returned: shown.length, query: kw || null, items: shown, source: Array.isArray(tb.inventory) && tb.inventory.length ? 'toolbench.json' : 'state.json(fallback)' };
    return out;
  }
  if (sec === 'tools') { out.tools = tools; return out; }
  if (sec === 'kills') {
    const kw = normName(npc);
    const ranking = kw ? kills.ranking.filter((r) => normName(r.npc).includes(kw)) : kills.ranking;
    out.kills = { ...kills, ranking, returned: ranking.length, query: kw || null };
    return out;
  }
  if (sec === 'storage') {
    const kw = normName(query);
    const all = [];
    for (const c of chests) for (const it of c.items) all.push({ where: `chest@${c.x},${c.y}`, item: it.item, stack: it.stack, seenTick: c.seenTick, dayNum: c.dayNum });
    const bankNames = { piggy: '猪猪存钱罐', safe: '保险箱', forge: '守卫熔炉', voidVault: '虚空保险库' };
    for (const [k, list] of Object.entries(banks)) {
      if (!Array.isArray(list)) continue;
      for (const it of list) {
        const item = Array.isArray(it) ? it[0] : it?.item; const stack = Array.isArray(it) ? (it[1] ?? 1) : (it?.stack ?? 1);
        all.push({ where: k, whereLabel: bankNames[k] || k, item, stack });
      }
    }
    const totals = {};
    for (const x of all) totals[x.item] = (totals[x.item] || 0) + x.stack;
    const matches = kw ? all.filter((x) => normName(x.item).includes(kw)) : [];
    out.storage = {
      chests: kw ? chests.map((c) => ({ ...c, items: c.items.filter((it) => normName(it.item).includes(kw)) })).filter((c) => c.items.length) : chests,
      chestCount: chests.length,
      banks: Object.fromEntries(Object.entries(banks).map(([k, v]) => [k, { label: bankNames[k] || k, items: Array.isArray(v) ? v : [] }])),
      totals,
      query: kw || null,
      matches,
      note: '只记录角色走到 10 格内或打开过的箱子（快照带 seenTick/dayNum）；看不到没见过的箱子。随身仓库按模组能读到的四项列出。',
    };
    return out;
  }
  if (sec === 'map') {
    let mapView = { available: !!mapTb, note: mapTb ? '' : 'toolbench.json 没有 map（旧模组或还没写快照）' };
    if (mapTb) {
      const cols = num(mapTb.cols, 0), rows = num(mapTb.rows, 0);
      const values = typeof mapTb.values === 'string' ? mapTb.values : '';
      mapView = {
        available: true, coarse: num(mapTb.coarse, 128), cols, rows,
        values, exploredPct: num(mapTb.exploredPct, null), bbox: mapTb.bbox ?? null,
        note: '粗格每格 = 128×128 tile，0–9 表示该格已探明比例（0=没探过）；已探明 = Main.Map[x,y].Light > 0.01。',
      };
      if (around && typeof around === 'object') {
        const ax = Number(around.x), ay = Number(around.y), radius = Number(around.radius ?? 0);
        const fine = mapTb.fine;
        if (!Number.isFinite(ax) || !Number.isFinite(ay)) mapView.around = { error: 'BAD_AROUND', message: 'around 需要 {x,y,radius?} 数字' };
        else if (!fine || !Number.isFinite(fine.cell) || !Array.isArray(fine.rows)) mapView.around = { available: false, note: '模组还没写细格（fine）数据' };
        else {
          const cell = fine.cell, ox = num(fine.ox, 0), oy = num(fine.oy, 0), w = num(fine.w, 0), h = num(fine.h, 0);
          const cx = Math.floor(ax / cell), cy = Math.floor(ay / cell);
          const r = Number.isFinite(radius) && radius > 0 ? Math.min(Math.ceil(radius / cell), 16) : 2;
          const rowsOut = [];
          for (let yy = cy - r; yy <= cy + r; yy++) {
            const ry = yy - Math.floor(oy / cell);
            if (ry < 0 || ry >= h) { continue; }
            const row = String(fine.rows[ry] ?? '');
            let s = '';
            for (let xx = cx - r; xx <= cx + r; xx++) {
              const rx = xx - Math.floor(ox / cell);
              s += (rx >= 0 && rx < w && rx < row.length) ? row[rx] : '?';
            }
            rowsOut.push({ y: yy * cell, cells: s });
          }
          mapView.around = rowsOut.length ? { cell, x: cx * cell, y: cy * cell, rows: rowsOut, note: '1=已探明，0=没探过，?=不在模组当前细格缓存范围内' } : { available: false, note: 'around 不在模组当前细格缓存范围内（细格只覆盖玩家附近）' };
        }
      }
    }
    out.map = mapView;
    return out;
  }
  if (sec === 'info') {
    const infoTb = tb.info || {};
    const readings = {
      time: time ? {
        clock: time.clock, dayNum: time.dayNum, isDay: time.isDay, untilDuskSec: time.untilDuskSec, untilDawnSec: time.untilDawnSec,
        hasAccessory: acc.hasByClass.clock,
      } : null,
      moon: { phase: time?.moonPhase ?? null, name: time?.moonName ?? null, hasAccessory: acc.hasByClass.moon },
      weather: { kind: time?.weather ?? null, windSpeedMph: time?.windSpeedMph ?? null, windDir: time?.windDir ?? null, hasAccessory: acc.hasByClass.weather },
      depth: { feet: num(locTb.depthFeet, null), layer: locTb.layer ?? null, text: num(locTb.depthFeet, null) !== null ? `${locTb.depthFeet >= 0 ? '地下' : '地表以上'} ${Math.abs(locTb.depthFeet)} 英尺` : null, hasAccessory: acc.hasByClass.depth },
      compass: { feet: num(locTb.compassFeet, null), text: num(locTb.compassFeet, null) !== null ? `地图中心以${locTb.compassFeet >= 0 ? '东' : '西'} ${Math.abs(locTb.compassFeet)} 英尺` : null, hasAccessory: acc.hasByClass.compass },
      radar: { enemiesNearby: num(infoTb.radar?.enemiesNearby, null), hasAccessory: acc.hasByClass.radar },
      lifeform: { name: infoTb.lifeform?.name ?? null, hasAccessory: acc.hasByClass.lifeform },
      tally: { lastKill: infoTb.tally?.lastKill ?? null, hasAccessory: acc.hasByClass.tally },
      metalDetector: { detected: infoTb.metalDetector?.detected ?? null, hasAccessory: acc.hasByClass.metalDetector },
      stopwatch: { mph: num(infoTb.stopwatch?.mph, null), hasAccessory: acc.hasByClass.stopwatch },
      fishing: { power: num(infoTb.fishing?.power, null), hasAccessory: acc.hasByClass.fishing },
      dps: { value: num(infoTb.dps?.value, null), windowSec: num(infoTb.dps?.windowSec, null), hasAccessory: acc.hasByClass.dps },
    };
    const notes = Array.isArray(infoTb.notes) ? infoTb.notes.slice() : [];
    if (!notes.length) notes.push('未带对应信息配饰时仍给出读数（hasAccessory:false 表示原版里此刻看不到），不硬锁；待用户决定是否改严格模式。');
    if (infoTb.radar || infoTb.lifeform || infoTb.metalDetector || infoTb.stopwatch || infoTb.dps || infoTb.fishing) notes.push('radar/lifeform/metalDetector/stopwatch/fishing/dps 为模组按原版口径推算的读数（推算值），不是原版 InfoDisplay 直接暴露的字段。');
    out.info = { readings, accessories: acc, notes };
    return out;
  }
  // overview
  const explored = mapTb ? { available: true, coarse: num(mapTb.coarse, 128), exploredPct: num(mapTb.exploredPct, null), bbox: mapTb.bbox ?? null } : { available: false };
  out.overview = {
    version: { terraria: env.terraria, tml: env.tml, mod: env.mod, protocol: env.protocol },
    world: env.world,
    time,
    location: {
      x: num(locTb.x, num(st.p?.x, null)), y: num(locTb.y, num(st.p?.y, null)),
      layer: locTb.layer ?? null, layerName: locTb.layer ? (LAYER_NAMES[locTb.layer] || locTb.layer) : null,
      depthFeet: num(locTb.depthFeet, null), biome: locTb.biome ?? null,
    },
    vitals: { hp: num(st.p?.hp, null), hpMax: num(st.p?.hpMax, null), mp: num(st.p?.mp, null), mpMax: num(st.p?.mpMax, null), dead: st.p?.dead ?? null },
    held: tools.current ?? (typeof st.p?.held === 'string' && st.p.held ? st.p.held : (st.held?.name ?? null)),
    kills: { total: kills.total, today: kills.today, session: kills.session, deathsTotal: kills.deathsTotal, deathsToday: kills.deathsToday },
    explored,
    inventory: { used: invItems ? invItems.length : null, slots: 50 },
    storage: { chestCount: chests.length },
    freshness: { toolbenchAvailable: available, ageMs, tickGap, stale },
  };
  return out;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

/** 文件版读取器：从桥接目录读 state.json + toolbench.json，再交给 buildToolbenchView。 */
export function createToolbenchReader({ dir, now = () => Date.now() } = {}) {
  const base = () => dir || process.env.TERRARIA_AGENTBRIDGE_DIR || '';
  return {
    read({ section = 'overview', query = '', around = null, npc = '' } = {}) {
      const d = base();
      if (!d) return { error: 'NO_BRIDGE_DIR', message: '未设置 TERRARIA_AGENTBRIDGE_DIR（AgentBridge 通讯目录）' };
      const state = readJson(path.join(d, 'state.json'));
      const toolbench = readJson(path.join(d, 'toolbench.json'));
      if (!state && !toolbench) return { error: 'BRIDGE_NOT_RUNNING', message: '还没有 state.json / toolbench.json：请确认模组已加载并进入单人世界' };
      return buildToolbenchView({ state, toolbench, section, query, around, npc, now: now() });
    },
  };
}
