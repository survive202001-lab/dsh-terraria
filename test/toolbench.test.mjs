import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolbenchView, computeAccessories, createToolbenchReader, TOOLBENCH_SECTIONS } from '../toolbench.mjs';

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
  assert.equal(computeAccessories(['CopperWatch']).hasByClass.clock, true);
  assert.equal(computeAccessories(['UnknownThing']).hasByClass.compass, false);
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
  assert.equal(info.info.readings.time.hasAccessory, false);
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
});

test('参数校验与读取器', () => {
  const bad = view('nope');
  assert.equal(bad.error, 'BAD_SECTION');
  const badAround = view('map', { around: { x: 'a', y: 1 } });
  assert.equal(badAround.map.around.error, 'BAD_AROUND');
  const noDir = createToolbenchReader({}).read({});
  assert.equal(noDir.error, 'NO_BRIDGE_DIR');
});
