import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildToolbenchView, computeAccessories, createToolbenchReader, INFO_CLASSES, INFO_CLASS_LABELS, TOOLBENCH_SECTIONS } from '../toolbench.mjs';

const NOW = Date.parse('2026-12-26T08:00:05Z');

const SAMPLE_STATE = {
  tick: 900, session: 'sess-1', held: { name: 'CopperPickaxe', dmg: 5, useTime: 15, pick: 35, axe: 0, hammer: 0, kinds: ['pick'] },
  env: { terraria: '1.4.5.8', tml: 'v9999.0', mod: '0.2', protocol: '1' },
  world: { id: 4242, name: '测试世界', day: true, time: 27000, dayLength: 54000, nightLength: 32400, dayNum: 7, hardmode: false, blood: false, difficulty: 'classic', tiles: [4200, 1200], spawn: [100, 200] },
  p: { x: 100.0, y: 200.0, px: 1608, py: 3200, hp: 100, hpMax: 100, mp: 20, mpMax: 20, inv: [['CopperPickaxe', 1], ['Torch', 12], ['Compass', 1]] },
};

const SAMPLE_TB = {
  schema: 1, tick: 900, session: 'sess-1', worldId: 4242, real: '2026-12-26T08:00:00Z',
  env: { terraria: '1.4.5.8', tml: 'v9999.0', mod: '0.2', protocol: '1' },
  time: { dayNum: 7, isDay: true, time: 27000, dayLength: 54000, nightLength: 32400, moonPhase: 0, weather: 'clear', windSpeedMph: 8, event: null },
  location: { x: 100.0, y: 200.0, depthFeet: 0, layer: 'surface', compassFeet: 0, biome: 'forest' },
  info: {
    radar: { enemiesNearby: 1 }, lifeform: { name: null }, metalDetector: { detected: null }, stopwatch: { mph: 0 },
    fishing: { power: 0 }, dps: { value: 0, windowSec: 3 }, tally: { lastKill: null },
    accessories: { have: ['compass'], combined: [] }, notes: [],
  },
  inventory: [
    { slot: 1, item: 'CopperPickaxe', stack: 1, kind: 'tool' },
    { slot: 2, item: 'WoodenHammer', stack: 1, kind: 'tool' },
    { slot: 3, item: 'Torch', stack: 12, kind: 'block' },
    { slot: 5, item: 'Compass', stack: 1, kind: 'accessory' },
  ],
  tools: {
    current: { slot: 1, item: 'CopperPickaxe', kinds: ['pick'], pick: 35, axe: 0, hammer: 0, damage: 5, useTime: 15 },
    carried: [
      { slot: 1, item: 'CopperPickaxe', kinds: ['pick'], held: true, pick: 35, axe: 0, hammer: 0, damage: 5, useTime: 15 },
      { slot: 2, item: 'WoodenHammer', kinds: ['hammer'], held: false, pick: 0, axe: 0, hammer: 25, damage: 5, useTime: 15 },
    ],
    summary: { pick: ['CopperPickaxe'], axe: [], hammer: ['WoodenHammer'], other: [] },
  },
  storage: { chests: [{ x: 98, y: 198, seenTick: 880, dayNum: 7, items: [['Wood', 30], ['Gel', 5], ['CopperOre', 14]] }], banks: { piggy: [['CopperCoin', 40]], safe: [], forge: [], voidVault: [] } },
  kills: { total: 12, today: 5, session: 3, deathsTotal: 1, deathsToday: 0, byNpc: { GreenSlime: { total: 7, today: 3 }, BlueSlime: { total: 5, today: 2 } } },
  map: {
    coarse: 128, cols: 2, rows: 1, values: '07', exploredPct: 3.5, bbox: { x0: 0, y0: 0, x1: 256, y1: 128 },
    fine: { ox: 64, oy: 128, w: 8, h: 8, cell: 16, rows: ['01010101', '10101010', '01010101', '10101010', '01010101', '10101010', '01010101', '10101010'] },
  },
};

const view = (section, extra = {}) => buildToolbenchView({ state: SAMPLE_STATE, toolbench: SAMPLE_TB, section, now: NOW, ...extra });

test('信息配饰等效表', () => {
  assert.equal(computeAccessories([]).hasByClass.compass, false);
  assert.equal(computeAccessories(['Compass']).hasByClass.compass, true);
  assert.equal(computeAccessories(['DepthMeter']).hasByClass.depth, true);
  const gps = computeAccessories(['GPS']);
  assert.equal(gps.hasByClass.compass, true);
  assert.equal(gps.hasByClass.depth, true);
  assert.equal(gps.hasByClass.clock, false);
  const rek = computeAccessories(['R.E.K.3000']);
  assert.equal(rek.hasByClass.radar, true);
  assert.equal(rek.hasByClass.lifeform, true);
  assert.equal(rek.hasByClass.tally, true);
  assert.equal(rek.hasByClass.stopwatch, false);
  const gob = computeAccessories(['GoblinTech']);
  assert.equal(gob.hasByClass.tally, true);
  assert.equal(gob.hasByClass.stopwatch, true);
  assert.equal(gob.hasByClass.dps, true);
  const pda = computeAccessories(['PDA']);
  assert.equal(pda.have.length, 12);
  const phone = computeAccessories(['CellPhone', 'ShellPhone']);
  assert.equal(phone.have.length, 12);
  assert.ok(phone.combined.includes('CellPhone'));
  assert.ok(phone.combined.includes('Shellphone'), 'ShellPhone 的另一种大小写写法也识别为组合件');
  assert.equal(phone.missing.length, 0);
  assert.deepEqual(INFO_CLASSES.every((c) => phone.hasByClass[c]), true);
  assert.equal(Object.keys(INFO_CLASS_LABELS).length, 12);
  assert.equal(computeAccessories(['CopperWatch']).hasByClass.clock, true);
  assert.equal(computeAccessories(['UnknownThing']).hasByClass.compass, false);
  assert.deepEqual(computeAccessories(null).have, [], '非数组输入不抛出');
});

test('sections：overview / env / info / location / time / inventory / tools / storage / kills / map', () => {
  assert.equal(TOOLBENCH_SECTIONS.length, 10);

  const ov = view('overview');
  assert.equal(ov.fresh, true);
  assert.deepEqual(ov.warnings, []);
  assert.equal(ov.overview.version.terraria, '1.4.5.8');
  assert.equal(ov.overview.world.name, '测试世界');
  assert.equal(ov.overview.world.id, 4242);
  assert.equal(ov.overview.world.dayNum, 7);
  assert.equal(ov.overview.held.item, 'CopperPickaxe');
  assert.equal(ov.overview.freshness.stale, false);
  assert.equal(ov.overview.kills.total, 12);

  const env = view('env');
  assert.equal(env.env.protocol, '1');
  assert.equal(env.env.world.id, 4242);
  assert.equal(env.env.world.size[0], 4200);
  assert.equal(env.modLoaded, true);

  const info = view('info');
  assert.equal(info.info.readings.compass.hasAccessory, true);
  assert.equal(info.info.readings.depth.hasAccessory, false);
  assert.equal(info.info.readings.radar.hasAccessory, false);
  assert.equal(info.info.readings.radar.enemiesNearby, 1, '未戴配饰也返回推算读数');
  assert.equal(info.info.readings.tally.lastKill, null);
  assert.equal(info.info.readings.dps.windowSec, 3);
  assert.equal(info.info.readings.clock.hasAccessory, false);
  assert.equal(info.info.readings.clock.clock, '12:00');
  assert.ok(info.info.notes.length > 0);

  const loc = view('location');
  assert.equal(loc.location.layer, 'surface');
  assert.equal(loc.location.x, 100);
  assert.equal(loc.location.hp, 100);
  assert.equal(loc.location.held.item, 'CopperPickaxe');

  const tm = view('time');
  assert.equal(tm.time.isDay, true);
  assert.equal(tm.time.dayNum, 7);
  assert.equal(tm.time.dayLength, 54000);
  assert.equal(tm.time.untilDuskSec, Math.round((54000 - 2700 - 27000) / 60));
  assert.equal(tm.time.moonName, '满月');

  const inv = view('inventory');
  assert.equal(inv.inventory.items.length, 4);
  assert.equal(view('inventory', { query: 'torch' }).inventory.items.length, 1);

  const tools = view('tools');
  assert.equal(tools.tools.current.item, 'CopperPickaxe');
  assert.deepEqual(tools.tools.current.kinds, ['pick']);
  assert.equal(tools.tools.carried.length, 2);
  assert.equal(tools.tools.summary.hammer[0], 'WoodenHammer');
  assert.equal(tools.tools.carried.some((x) => x.item === 'WoodenHammer'), true);
  assert.equal(tools.tools.source, 'toolbench.json');

  const st = view('storage', { query: 'wood' });
  assert.equal(st.storage.chests.length, 1);
  assert.equal(st.storage.chests[0].items[0].item, 'Wood');
  assert.equal(st.storage.matches.length, 1);
  assert.equal(st.storage.totals.Wood, 30);
  const stAll = view('storage');
  assert.equal(stAll.storage.chests[0].items.length, 3);
  assert.equal(stAll.storage.banks.piggy.items[0][0], 'CopperCoin');

  const kills = view('kills');
  assert.equal(kills.kills.total, 12);
  assert.equal(kills.kills.ranking[0].npc, 'GreenSlime');
  assert.equal(kills.kills.ranking[1].npc, 'BlueSlime');
  assert.equal(view('kills', { npc: 'blue' }).kills.ranking.length, 1);

  const map = view('map');
  assert.equal(map.map.coarse, 128);
  assert.equal(map.map.exploredPct, 3.5);
  const around = view('map', { around: { x: 100, y: 200, radius: 2 } });
  assert.equal(around.map.around.cell, 16);
  assert.equal(around.map.around.rows.length, 3);
  assert.equal(around.map.around.rows[0].cells.length, 3);
  assert.equal(around.map.around.rows[0].y, 176);
  assert.deepEqual(around.map.around.rows.map((r) => r.cells), ['010', '101', '010']);
});

test('缺失/过期/会话不匹配的 toolbench 都给警告而不是抛错', () => {
  const missing = buildToolbenchView({ state: SAMPLE_STATE, toolbench: null, section: 'overview', now: NOW });
  assert.equal(missing.fresh, null);
  assert.match(missing.warnings.join(' '), /不存在或为空/);
  assert.equal(missing.overview.world.name, '测试世界');
  const envMissing = buildToolbenchView({ state: SAMPLE_STATE, toolbench: null, section: 'env', now: NOW });
  assert.equal(envMissing.env.terraria, '1.4.5.8', 'env 可回退 state.env');
  const infoMissing = buildToolbenchView({ state: SAMPLE_STATE, toolbench: null, section: 'info', now: NOW });
  assert.equal(infoMissing.info.readings.depth.hasAccessory, false);

  const old = buildToolbenchView({ state: SAMPLE_STATE, toolbench: SAMPLE_TB, section: 'overview', now: NOW + 20000 });
  assert.equal(old.fresh, false);
  assert.match(old.warnings.join(' '), /不够新鲜/);

  const mismatch = buildToolbenchView({ state: SAMPLE_STATE, toolbench: { ...SAMPLE_TB, session: 'old-session' }, section: 'overview', now: NOW });
  assert.equal(mismatch.fresh, false);
  assert.equal(mismatch.sessionMismatch, true);
  assert.match(mismatch.warnings.join(' '), /不够新鲜/);

  const noKills = buildToolbenchView({ state: SAMPLE_STATE, toolbench: { ...SAMPLE_TB, kills: undefined }, section: 'kills', now: NOW });
  assert.equal(noKills.kills.total, 0);
  assert.ok(noKills.warnings.length >= 0);
  const badKillsSum = buildToolbenchView({ state: SAMPLE_STATE, toolbench: { ...SAMPLE_TB, kills: { ...SAMPLE_TB.kills, total: 99 } }, section: 'kills', now: NOW });
  assert.equal(badKillsSum.kills.sumMatches, false);
});

test('参数校验与读取器', () => {
  const bad = view('nope');
  assert.equal(bad.error, 'BAD_SECTION');
  const badAround = view('map', { around: { x: 'a', y: 1 } });
  assert.equal(badAround.map.around.error, 'BAD_AROUND');
  // 不受开发者 shell 里残留的 TERRARIA_AGENTBRIDGE_DIR 影响
  const savedDir = process.env.TERRARIA_AGENTBRIDGE_DIR;
  delete process.env.TERRARIA_AGENTBRIDGE_DIR;
  try {
    const noDir = createToolbenchReader({}).read({});
    assert.equal(noDir.error, 'NO_BRIDGE_DIR');
  } finally {
    if (savedDir !== undefined) process.env.TERRARIA_AGENTBRIDGE_DIR = savedDir;
  }
});

test('新鲜度：ageMs/tickGap 边界、schema 与缺 real 的提示', () => {
  const atDeadline = view('overview', { now: NOW + 5000 });
  assert.equal(atDeadline.ageMs, 10000);
  assert.equal(atDeadline.fresh, true, '恰好 ageMs=10000 还没过期');

  const zero = view('overview', { now: NOW - 6000 });
  assert.equal(zero.ageMs, 0, '本机时钟稍慢时不产生负 ageMs');
  assert.equal(zero.fresh, true);

  const tickLag = buildToolbenchView({ state: { ...SAMPLE_STATE, tick: 3401 }, toolbench: SAMPLE_TB, section: 'overview', now: NOW });
  assert.equal(tickLag.tickGap, 2501);
  assert.equal(tickLag.fresh, false);
  assert.match(tickLag.warnings.join(' '), /不够新鲜/);

  const schema = buildToolbenchView({ state: SAMPLE_STATE, toolbench: { ...SAMPLE_TB, schema: 2 }, section: 'env', now: NOW });
  assert.equal(schema.fresh, true);
  assert.match(schema.warnings.join(' '), /schema=2.*期望的 1/);

  const { real, ...withoutReal } = SAMPLE_TB;
  const noAge = buildToolbenchView({ state: SAMPLE_STATE, toolbench: withoutReal, section: 'location', now: NOW });
  assert.equal(noAge.ageMs, null);
  assert.equal(noAge.fresh, true, '仍有 tick 与会话可核对');
  assert.match(noAge.warnings.join(' '), /缺少有效的 real 时间戳/);
});

test('hasAccessory：12类读数齐全，组合件与背包计算取并集', () => {
  const all = view('info', {
    toolbench: {
      ...SAMPLE_TB,
      inventory: [],
      info: { ...SAMPLE_TB.info, accessories: { have: INFO_CLASSES.slice(), combined: ['CellPhone'] } },
    },
  });
  assert.deepEqual(Object.keys(all.info.readings).sort(), [...INFO_CLASSES].sort(), '读数键与12类配饰完全对应');
  for (const c of INFO_CLASSES) {
    assert.equal(all.info.readings[c].hasAccessory, true, `${c} 应具备 hasAccessory=true`);
  }
  assert.deepEqual(all.info.accessories.combined, ['CellPhone']);

  const fromInventory = buildToolbenchView({
    state: SAMPLE_STATE,
    toolbench: { ...SAMPLE_TB, inventory: [{ slot: 1, item: 'GPS', stack: 1 }, { slot: 2, item: 'GoblinTech', stack: 1 }], info: { ...SAMPLE_TB.info, accessories: undefined } },
    section: 'info', now: NOW,
  });
  assert.equal(fromInventory.info.readings.compass.hasAccessory, true);
  assert.equal(fromInventory.info.readings.depth.hasAccessory, true);
  assert.equal(fromInventory.info.readings.stopwatch.hasAccessory, true);
  assert.equal(fromInventory.info.readings.dps.hasAccessory, true);
  assert.equal(fromInventory.info.readings.radar.hasAccessory, false);
  assert.deepEqual(fromInventory.info.accessories.combined, ['GPS', 'GoblinTech']);
});

test('tools：携带工具分类、复合工具进多组、去重与仅 state 兜底', () => {
  const carried = [
    { slot: 1, item: 'CopperPickaxe', kinds: ['pick'], pick: 35, axe: 0, hammer: 0, damage: 5, useTime: 15 },
    { slot: 2, item: 'CopperPickaxe', kinds: ['pick'], pick: 35, axe: 0, hammer: 0, damage: 5, useTime: 15 },
    { slot: 3, item: 'CopperAxe', kinds: ['axe'], pick: 0, axe: 35, hammer: 0 },
    { slot: 4, item: 'WoodenHammer', kinds: ['hammer'], pick: 0, axe: 0, hammer: 25 },
    { slot: 5, item: 'Picksaw', kinds: ['pick', 'axe'], pick: 110, axe: 110, hammer: 0 },
    { slot: 6, item: 'MythrilDrill', kinds: ['pick'], pick: 60, axe: 0, hammer: 0 },
    { slot: 7, item: 'Chainsaw', kinds: ['axe'], pick: 0, axe: 70, hammer: 0 },
    { slot: 8, item: 'PaintRoller', kinds: ['builder'], pick: 0, axe: 0, hammer: 0 },
  ];
  const tools = view('tools', { toolbench: { ...SAMPLE_TB, tools: { current: carried[0], carried } } }).tools;
  assert.deepEqual(tools.summary.pick, ['CopperPickaxe', 'Picksaw', 'MythrilDrill']);
  assert.deepEqual(tools.summary.axe, ['CopperAxe', 'Picksaw', 'Chainsaw']);
  assert.deepEqual(tools.summary.hammer, ['WoodenHammer']);
  assert.deepEqual(tools.summary.other, ['PaintRoller']);
  assert.equal(tools.carried.length, 8);

  const fallback = buildToolbenchView({ state: SAMPLE_STATE, toolbench: null, section: 'tools', now: NOW });
  assert.equal(fallback.tools.source, 'state.json(fallback)');
  assert.equal(fallback.tools.current.item, 'CopperPickaxe');
  assert.deepEqual(fallback.tools.carried.map((x) => x.item), ['CopperPickaxe']);
  assert.deepEqual(fallback.tools.summary.pick, ['CopperPickaxe'], '兜底时也把当前手持归到 summary');
  assert.match(fallback.tools.note, /只含当前手持物/);
});

test('storage query：箱子与随身仓库都能定位，找不到时为空', () => {
  const bank = view('storage', { query: 'coppercoin' });
  assert.deepEqual(bank.storage.matches.map((x) => x.where), ['piggy']);
  assert.equal(bank.storage.matches[0].stack, 40);
  assert.equal(bank.storage.totals.CopperCoin, 40);
  assert.equal(bank.storage.chests.length, 0);

  const both = buildToolbenchView({
    state: SAMPLE_STATE,
    toolbench: { ...SAMPLE_TB, storage: { ...SAMPLE_TB.storage, banks: { ...SAMPLE_TB.storage.banks, safe: [['Wood', 7]] } } },
    section: 'storage', query: 'WOOD', now: NOW,
  });
  assert.deepEqual(both.storage.matches.map((x) => x.where), ['chest@98,198', 'safe']);
  assert.equal(both.storage.totals.Wood, 37);
  const none = view('storage', { query: 'NotARealItemName' });
  assert.deepEqual(none.storage.matches, []);
});

test('map.around：越界用?、半径上限与细格缺失提示', () => {
  const huge = view('map', { around: { x: 100, y: 200, radius: 100000 } });
  assert.ok(huge.map.around.rows.length <= 8);
  assert.equal(huge.map.around.rows.length, 8);
  assert.ok(huge.map.around.rows.every((r) => r.cells.length === 33), '半径封顶16格，越界部分用?补齐');
  assert.ok(huge.map.around.rows.some((r) => r.cells.includes('?')));

  const clipped = buildToolbenchView({ state: SAMPLE_STATE, toolbench: SAMPLE_TB, section: 'map', now: NOW, around: { x: 70, y: 135, radius: 1 } });
  assert.ok(clipped.map.around.rows.some((r) => r.cells.includes('?')));
  const outside = view('map', { around: { x: 0, y: 0, radius: 1 } });
  assert.equal(outside.map.around.available, false);
  assert.match(outside.map.around.note, /不在模组当前细格缓存范围内/);

  const noFine = view('map', { around: { x: 100, y: 200, radius: 2 }, toolbench: { ...SAMPLE_TB, map: { ...SAMPLE_TB.map, fine: undefined } } });
  assert.equal(noFine.map.around.available, false);
  assert.match(noFine.map.around.note, /还没写细格/);
  const noMap = buildToolbenchView({ state: SAMPLE_STATE, toolbench: { ...SAMPLE_TB, map: undefined }, section: 'map', now: NOW });
  assert.equal(noMap.map.available, false);
  assert.match(noMap.map.note, /没有 map/);
});

test('读取器：临时桥接目录缺文件/有效BOM快照', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbench-reader-'));
  try {
    const reader = createToolbenchReader({ dir, now: () => NOW });
    const absent = reader.read({ section: 'overview' });
    assert.equal(absent.error, 'BRIDGE_NOT_RUNNING');
    fs.writeFileSync(path.join(dir, 'state.json'), '\uFEFF' + JSON.stringify(SAMPLE_STATE), 'utf8');
    fs.writeFileSync(path.join(dir, 'toolbench.json'), '\uFEFF' + JSON.stringify(SAMPLE_TB), 'utf8');
    const ok = reader.read({ section: 'tools' });
    assert.equal(ok.fresh, true);
    assert.equal(ok.tools.current.item, 'CopperPickaxe');
    assert.equal(ok.ageMs, 5000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
