import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGameData, createGamedataTools, defaultWikiDataDir, GameDataError, stripWiki } from '../modules/gamedata/index.mjs';

const DATA_ROOT = defaultWikiDataDir();
const hasData = fs.existsSync(path.join(DATA_ROOT, 'crafting-data', 'data__recipes.json'));

test('资料包状态：文件与计数', { skip: !hasData && 'wiki-data 不存在' }, () => {
  const gd = createGameData();
  const s = gd.status();
  assert.equal(s.files.items.exists, true);
  assert.equal(s.files.cdRecipes.exists, true);
  assert.ok(s.counts.items > 5000, `items=${s.counts.items}`);
  assert.ok(s.counts.craftingRecipes > 3000, `cdRecipes=${s.counts.craftingRecipes}`);
  assert.ok(s.counts.npcs > 500);
  assert.ok(s.counts.titles > 20000);
});

test('物品查询：中文名 / 英文名 / 数字 ID 都能命中，带合成配方', { skip: !hasData && 'wiki-data 不存在' }, () => {
  const gd = createGameData();
  const byZh = gd.item('铜短剑', 6);
  assert.ok(byZh.items.length >= 1);
  const it = byZh.items[0];
  assert.equal(it.id, 3507);
  assert.ok(it.enName && /Copper Shortsword/i.test(it.enName));
  assert.ok(byZh.recipes.length >= 1, '铜短剑应有配方');
  const r = byZh.recipes[0];
  assert.ok(Array.isArray(r.ingredients) && r.ingredients.length >= 1);
  assert.ok(r.station.length >= 1);

  const byEn = gd.item('Copper Shortsword', 3);
  assert.equal(byEn.items[0].id, 3507);
  const byId = gd.item('3507', 3);
  assert.equal(byId.items[0].id, 3507);

  // 按配方查结果
  const rec = gd.recipe('工作台', 8);
  assert.ok(rec.recipes.length >= 1, '工作台应有配方');
  assert.ok(rec.recipes.some((x) => (x.resultEnName || x.resultZhName) && (x.resultEnName === 'Work Bench' || x.resultZhName === '工作台') && (x.ingredients || []).some((ing) => ing.enName === 'Wood' && ing.quantity === 10)), '工作台 = 木材 x10');
  assert.ok(rec.recipes.every((x) => Array.isArray(x.ingredients) && x.ingredients.length >= 1));
  // 作为材料的使用
  assert.ok(Array.isArray(byZh.usedIn));
});

test('怪物与掉落、缓存页、标题搜索', { skip: !hasData && 'wiki-data 不存在' }, () => {
  const gd = createGameData();
  const npcs = gd.npc('Green Slime', 5);
  assert.ok(npcs.npcs.length >= 1);
  assert.equal(npcs.npcs[0].enName, 'Green Slime');
  assert.ok(Array.isArray(npcs.drops));

  const drops = gd.drops('Gel', 10);
  assert.ok(drops.npcDrops.length + drops.itemDrops.length >= 1, 'Gel 应有掉落');

  const page = gd.page('铜短剑');
  assert.ok(page.page, 'current.json 应有铜短剑页');
  assert.equal(page.page.title, '铜短剑');
  assert.ok(page.page.kind);

  const t = gd.title('铜', 10);
  assert.ok(t.total > 0);
  assert.ok(t.matches.length >= 1);

  const auto = gd.lookup('铜短剑', { kind: 'auto', limit: 5 });
  assert.ok(auto.items.length >= 1);
  assert.ok(auto.recipes.length >= 1);
  assert.ok(auto.kind === 'auto');
});

test('未知查询返回空而不抛；缺数据目录时 status 标为缺失', () => {
  const gd = createGameData();
  const none = gd.item('这个物品肯定不存在zzz', 3);
  assert.equal(none.items.length, 0);
  assert.equal(none.recipes.length, 0);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'terraria-gd-empty-'));
  const gdEmpty = createGameData({ root: empty });
  const s = gdEmpty.status();
  assert.equal(s.files.items.exists, false);
  assert.equal(gdEmpty.item('铜短剑', 3).items.length, 0);
  fs.rmSync(empty, { recursive: true, force: true });
});

test('terraria_lookup 工具定义与错误形状', { skip: !hasData && 'wiki-data 不存在' }, async () => {
  const gd = createGameData();
  const tools = createGamedataTools(gd);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'terraria_lookup');
  assert.equal(tools[0].inputSchema.type, 'object');
  const out = await tools[0].run({ query: '木', kind: 'item', limit: 2 });
  assert.ok(out.items.length >= 1);
  assert.ok(out.items.length <= 2);
  let e = null;
  try { await tools[0].run({}); } catch (err) { e = err; }
  assert.ok(e instanceof GameDataError);
  assert.equal(e.code, 'BAD_INPUT');
  assert.equal(stripWiki('[[铜短剑|铜短剑]] <span>35%</span>'), '铜短剑 35%');
});
