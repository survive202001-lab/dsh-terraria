// 模块三：游戏资料说明查询 —— 离线泰拉瑞亚 Wiki 数据包（物品 / 配方 / 怪物 / 掉落 / 中文维基缓存页）。
// 纯只读，不碰游戏状态、不产生任何游戏动作。数据根目录默认是 01-泰拉瑞亚/wiki-data，可用 TERRARIA_WIKIDATA_DIR 覆盖。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const GAMEDATA_FILES = {
  items: 'cn-wiki/data/cargo_tables/Items.json',
  npcs: 'cn-wiki/data/cargo_tables/NPCs.json',
  drops: 'cn-wiki/data/cargo_tables/Drops.json',
  recipes: 'cn-wiki/data/cargo_tables/Recipes.json',
  equipinfo: 'cn-wiki/data/cargo_tables/Equipinfo.json',
  current: 'cn-wiki/data/current.json',
  titles: 'cn-wiki/data/all_pages.json',
  cdItems: 'crafting-data/data__items.json',
  cdRecipes: 'crafting-data/data__recipes.json',
  cdCategories: 'crafting-data/data__ingredient_categories.json',
};

export class GameDataError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'GameDataError';
    this.code = code;
    this.details = details;
  }
}

export function defaultWikiDataDir() {
  return process.env.TERRARIA_WIKIDATA_DIR || path.resolve(HERE, '..', '..', '..', 'wiki-data');
}

/** 去掉 wiki 标记（<...>、[[a|b]] → b、HTML 实体）。 */
export function stripWiki(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

const numOrNull = (v) => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = s.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};

const lower = (s) => String(s ?? '').toLowerCase();

export function createGameData(options = {}) {
  const root = options.root || defaultWikiDataDir();
  const cache = new Map();

  function load(name) {
    if (cache.has(name)) return cache.get(name);
    const rel = GAMEDATA_FILES[name];
    if (!rel) throw new GameDataError('BAD_DATA', `未知数据文件 ${name}`);
    let val = null;
    try {
      const txt = fs.readFileSync(path.join(root, rel), 'utf8');
      val = JSON.parse(txt.replace(/^\uFEFF/, ''));
    } catch (e) {
      if (e.code !== 'ENOENT') throw new GameDataError('DATA_BAD', `读取 ${rel} 失败: ${e.message}`, { root });
      val = null;
    }
    cache.set(name, val);
    return val;
  }

  const items = () => load('items') || [];
  const npcs = () => load('npcs') || [];
  const drops = () => load('drops') || [];
  const cargoRecipes = () => load('recipes') || [];
  const cdItems = () => load('cdItems') || [];
  const cdRecipes = () => load('cdRecipes') || [];
  const cdCategories = () => load('cdCategories') || {};
  const currentPages = () => load('current')?.pages || {};
  const allTitles = () => load('titles') || [];

  const cdById = () => { const m = new Map(); for (const it of cdItems()) m.set(it.id, it); return m; };
  const cnById = () => { const m = new Map(); for (const it of items()) m.set(Number(it.itemid), it); return m; };

  /** 找物品：名字（中文/英文/内部名）或数字 ID；返回 { cn, cd, id } 候选列表。
   *  注意中文维基的 _pageName 是「页面名」，同一页面会有多个变体物品（44 个物品共用「工作台」页），
   *  所以「英文名/内部名精确」排最前，其次「页面名精确」（按物品 ID 升序，基础物品通常 ID 最小），最后才是子串。 */
  function findItems(query, limit = 12) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const qn = Number(q);
    const cnMap = cnById(); const cdMap = cdById();
    const byId = Number.isFinite(qn) && /^\d+$/.test(q) ? (cnMap.get(qn) || cdMap.get(qn) || null) : null;
    if (byId) return [{ cn: byId.itemid ? byId : cnMap.get(qn) || null, cd: byId.category ? byId : cdMap.get(qn) || null, id: qn }];
    const ql = lower(q);
    const enExact = []; const zhExact = []; const partial = [];
    const seenIds = new Set();
    const rows = [];
    for (const it of items()) {
      const id = Number(it.itemid);
      rows.push({ id, cn: it, cd: cdMap.get(id) || null });
    }
    for (const cd of cdItems()) {
      if (cnMap.get(cd.id)) continue;
      rows.push({ id: cd.id, cn: null, cd });
    }
    for (const row of rows) {
      const en = [row.cn?.name, row.cn?.internalname, row.cd?.name].filter(Boolean).map((s) => lower(stripWiki(s)));
      const zh = [row.cn?._pageName, row.cn ? zhDisplayName(row.cn) : null].filter(Boolean).map((s) => lower(stripWiki(s)));
      if (en.some((n) => n === ql)) enExact.push(row);
      else if (zh.some((n) => n === ql)) zhExact.push(row);
      else if (en.some((n) => n.includes(ql)) || zh.some((n) => n.includes(ql))) partial.push(row);
    }
    enExact.sort((a, b) => a.id - b.id);
    zhExact.sort((a, b) => a.id - b.id);
    partial.sort((a, b) => a.id - b.id);
    const out = [];
    for (const r of enExact.concat(zhExact, partial)) {
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id); out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** 中文显示名：cargo 的 _pageName 是页面名（变体物品共用一页），真正的物品中文名在 image 的 alt 里（「X的物品外观」）。 */
  function zhDisplayName(cn) {
    if (!cn) return null;
    const alt = stripWiki(cn.image || '');
    const m = alt.match(/^(.*?)的物品外观$/);
    if (m && m[1]) return m[1];
    return cn._pageName || null;
  }

  function itemView({ cn, cd, id }) {
    const zh = zhDisplayName(cn);
    const en = cn?.name || cd?.name || null;
    return {
      id: id ?? (cn ? Number(cn.itemid) : cd?.id ?? null),
      zhName: zh, enName: en, internalName: cn?.internalname || null,
      type: cn?.type || null, category: cd?.category || null, subcategory: cd?.subcategory || null,
      damage: numOrNull(cn?.damage) ?? numOrNull(cd?.damage),
      damageType: cn?.damagetype || cd?.damageType || null,
      defense: numOrNull(cn?.defense),
      pick: cn?.pick || null, axe: cn?.axe || null, hammer: cn?.hammer || null,
      useTime: numOrNull(cn?.usetime), toolSpeed: numOrNull(cn?.toolspeed),
      rarity: numOrNull(cn?.rare) ?? numOrNull(cd?.rarity),
      stack: numOrNull(cn?.stack), sell: stripWiki(cn?.sell) || (cd?.sellValue != null ? cd.sellValue : null),
      buy: stripWiki(cn?.buy) || null,
      tooltip: stripWiki(cn?.tooltip) || null,
      hardmode: cn?.hardmode === '1',
    };
  }

  function findNpcs(query, limit = 8) {
    const ql = lower(String(query ?? '').trim());
    if (!ql) return [];
    const exact = []; const partial = [];
    for (const n of npcs()) {
      const names = [n._pageName, n.nameraw, stripWiki(n.name)].filter(Boolean).map(lower);
      if (names.some((x) => x === ql)) exact.push(n);
      else if (names.some((x) => x.includes(ql))) partial.push(n);
    }
    return exact.concat(partial).slice(0, limit);
  }

  function npcView(n) {
    return {
      id: numOrNull(n.npcid), enName: n.nameraw || stripWiki(n.name) || null, zhName: n._pageName || null,
      life: numOrNull(n.life), defense: numOrNull(n.defense), damage: numOrNull(n.damage),
      ai: n.ai || null, environment: n.environment || null, money: stripWiki(n.money) || null,
      immunities: stripWiki(n.immunities) || null,
    };
  }

  function resolveCdIngredient(ing) {
    const cdMap = cdById(); const cnMap = cnById();
    if (ing.categoryHint) return { name: ing.categoryHint, category: true, quantity: ing.quantity };
    if (ing.itemId === null || ing.itemId === undefined) return { name: 'unknown', category: true, quantity: ing.quantity };
    const cd = cdMap.get(ing.itemId); const cn = cnMap.get(ing.itemId);
    if (!cd && !cn && cdCategories()[String(ing.itemId)]) return { name: String(ing.itemId), category: true, quantity: ing.quantity };
    return { itemId: ing.itemId, zhName: zhDisplayName(cn), enName: cn?.name || cd?.name || null, quantity: ing.quantity };
  }

  function cdRecipeView(r) {
    return {
      source: 'crafting-data',
      id: r.id,
      resultItemId: r.resultItemId,
      resultEnName: cdById().get(r.resultItemId)?.name || cnById().get(r.resultItemId)?.name || null,
      resultZhName: zhDisplayName(cnById().get(r.resultItemId)),
      quantity: r.resultQuantity,
      ingredients: (r.ingredients || []).map(resolveCdIngredient),
      station: r.station || [],
      requiredCondition: r.requiredCondition || null,
    };
  }

  function parseCargoIngs(s) {
    return String(s || '').split('^').map((part) => {
      const p = part.split('¦').filter((x) => x !== '');
      return { name: p[0] || '', count: p[1] || '' };
    }).filter((x) => x.name);
  }

  function cargoRecipeView(r) {
    return {
      source: 'cn-wiki',
      result: stripWiki(r.result) || r.result || null,
      resultId: numOrNull(r.resultid),
      quantity: numOrNull(r.amount) ?? 1,
      ingredients: parseCargoIngs(r.ings || r.ingredients),
      station: String(r.station || '').split('^').filter(Boolean),
      version: r.version || null,
      legacy: r.legacy === '1',
    };
  }

  /** 某物品的合成配方（crafting-data 优先 + cargo 中文行，去旧平台）。 */
  function recipesForItem(query, limit = 20) {
    const found = findItems(query, 1)[0];
    if (!found) return [];
    const id = found.id;
    const nameZh = zhDisplayName(found.cn);
    const enName = found.cd?.name || found.cn?.name || null;
    const cdList = cdRecipes().filter((r) => r.resultItemId === id).map(cdRecipeView);
    const cargoList = cargoRecipes()
      .filter((r) => r.legacy !== '1' && (Number(r.resultid) === id || (nameZh && stripWiki(r.result) === nameZh) || (enName && stripWiki(r.result).toLowerCase() === lower(enName))))
      .map(cargoRecipeView);
    return [...cdList, ...cargoList].slice(0, limit);
  }

  /** 某物品作为材料的用途（ crafting-data 反向查；按 itemId 或分组名匹配）。 */
  function usedInRecipes(query, limit = 20) {
    const found = findItems(query, 1)[0];
    if (!found) return [];
    const id = found.id;
    const cdMap = cdById(); const cnMap = cnById();
    const out = [];
    for (const r of cdRecipes()) {
      for (const ing of r.ingredients || []) {
        let hit = ing.itemId === id;
        if (!hit && ing.categoryHint) {
          const memberIds = cdCategories()[ing.categoryHint] || [];
          if (memberIds.includes(id)) hit = true;
        }
        if (hit) {
          const rcn = cnMap.get(r.resultItemId);
          out.push({ source: 'crafting-data', resultZhName: zhDisplayName(rcn), resultEnName: cdMap.get(r.resultItemId)?.name || null, quantity: r.resultQuantity, usedQuantity: ing.quantity, station: r.station || [] });
          break;
        }
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  /** 某物品的掉落来源（Drops 表按 item 英文名匹配）。 */
  function dropsForItem(query, limit = 12) {
    const found = findItems(query, 1)[0];
    if (!found) return [];
    const enName = lower(found.cd?.name || found.cn?.name || '');
    if (!enName) return [];
    return drops().filter((d) => lower(d.item) === enName).slice(0, limit).map((d) => ({
      npc: d.nameraw || d._pageName || null, npcZh: d._pageName || null,
      item: d.item, quantity: d.quantity, rate: d.rate,
      normal: d.normal === '1', expert: d.expert === '1', master: d.master === '1',
    }));
  }

  /** 某怪物的掉落（Drops 表按 nameraw 匹配）。 */
  function dropsForNpc(query, limit = 20) {
    const list = findNpcs(query, 1);
    const npc = list[0];
    if (!npc) return [];
    const raw = lower(npc.nameraw || npc._pageName || '');
    return drops().filter((d) => lower(d.nameraw) === raw || lower(d._pageName) === lower(npc._pageName)).slice(0, limit).map((d) => ({
      item: d.item, quantity: d.quantity, rate: d.rate,
      normal: d.normal === '1', expert: d.expert === '1', master: d.master === '1',
    }));
  }

  function pageView(title) {
    const pages = currentPages();
    const key = Object.keys(pages).find((k) => k === title) || Object.keys(pages).find((k) => lower(k) === lower(title));
    const p = key ? pages[key] : null;
    if (!p) return null;
    return {
      title: key,
      kind: p.kind || null,
      checkedVersion: p.checkedVersion || null,
      fetchedAt: p.fetchedAt || null,
      stats: Array.isArray(p.stats) ? p.stats.map((s) => ({ name: s.name || '', rows: s.rows || [] })) : [],
      recipes: Array.isArray(p.recipes) ? p.recipes.slice(0, 30).map((r) => ({
        result: r.result?.target || null, amount: r.amount || null,
        items: (r.items || []).map((i) => ({ target: i.target, count: i.count })),
        station: r.station || [], used: !!r.used,
      })) : [],
      drops: Array.isArray(p.drops) ? p.drops.slice(0, 20).map((d) => ({ item: d.item?.target || null, quantity: d.quantity, rate: d.rate })) : [],
      sections: Array.isArray(p.sections) ? p.sections.slice(0, 8).map((s) => ({
        title: s.title || '', blocks: (s.blocks || []).slice(0, 6).map((b) => typeof b === 'string' ? b : (Array.isArray(b.content) ? b.content.map((c) => typeof c === 'string' ? c : (c.text || '')).join('') : (b.text || ''))).map((t) => String(t).slice(0, 300)),
      })) : [],
      totalSections: Array.isArray(p.sections) ? p.sections.length : 0,
    };
  }

  function searchTitles(query, limit = 25) {
    const ql = lower(String(query ?? '').trim());
    if (!ql) return { total: 0, matches: [] };
    const all = allTitles();
    const hits = [];
    for (const t of all) {
      if (lower(t).includes(ql)) { hits.push(t); if (hits.length >= limit) break; }
    }
    let total = 0;
    for (const t of all) if (lower(t).includes(ql)) total++;
    return { total, matches: hits };
  }

  function cachedPageTitles(query) {
    const ql = lower(String(query ?? '').trim());
    const keys = Object.keys(currentPages());
    if (!ql) return keys.filter((k) => !k.includes('/')).slice(0, 20);
    const exact = keys.filter((k) => lower(k) === ql);
    const part = keys.filter((k) => lower(k) !== ql && lower(k).includes(ql) && !k.includes('/'));
    return exact.concat(part).slice(0, 12);
  }

  function status() {
    const rows = {};
    for (const [k, rel] of Object.entries(GAMEDATA_FILES)) {
      try { const st = fs.statSync(path.join(root, rel)); rows[k] = { file: rel, exists: true, bytes: st.size }; }
      catch { rows[k] = { file: rel, exists: false, bytes: null }; }
    }
    return {
      root,
      files: rows,
      counts: {
        items: items().length,
        npcs: npcs().length,
        drops: drops().length,
        cargoRecipes: cargoRecipes().length,
        craftingRecipes: cdRecipes().length,
        cachedPages: Object.keys(currentPages()).length,
        titles: allTitles().length,
      },
      note: '离线数据包：crafting-data 1.4.5.7(2026-10-15)、cn-wiki cargo 2025-11-20、current.json 1.4.6.2(2026-12-14)。新版本内容以 current.json / 在线 wiki 为准。',
    };
  }

  function lookup(query, options = {}) {
    const kind = options.kind || 'auto';
    const limit = Math.min(Math.max(Number(options.limit) || 8, 1), 30);
    const q = String(query ?? '').trim();
    if (kind === 'status') return status();
    if (!q) throw new GameDataError('BAD_INPUT', 'query 不能为空（中文名 / 英文名 / 内部名 / 物品数字 ID 都行）');
    if (kind === 'title') return { query: q, ...searchTitles(q, Math.max(limit, 10)) };
    if (kind === 'page') {
      const p = pageView(q);
      if (p) return { query: q, page: p, cachedTitles: cachedPageTitles(q) };
      return { query: q, page: null, note: 'current.json 里没有这篇缓存页（只缓存了 134 篇常用/机制页）；可看 titles 或联网抓 terraria.wiki.gg。', cachedTitles: cachedPageTitles(q), titles: searchTitles(q, 15) };
    }
    if (kind === 'item') {
      const found = findItems(q, limit);
      return {
        query: q, kind, items: found.map(itemView),
        recipes: found[0] ? recipesForItem(q, limit) : [],
        usedIn: found[0] ? usedInRecipes(q, limit) : [],
        drops: found[0] ? dropsForItem(q, limit) : [],
        page: found[0] ? (pageView(found[0].cn?._pageName || '') || null) : null,
      };
    }
    if (kind === 'recipe') {
      const found = findItems(q, 1)[0];
      return { query: q, kind, item: found ? itemView(found) : null, recipes: recipesForItem(q, limit), usedIn: usedInRecipes(q, limit) };
    }
    if (kind === 'npc') {
      const found = findNpcs(q, limit);
      return { query: q, kind, npcs: found.map(npcView), drops: found[0] ? dropsForNpc(found[0].nameraw || found[0]._pageName, limit) : [], page: found[0] ? (pageView(found[0]._pageName || '') || null) : null };
    }
    if (kind === 'drops') {
      const byNpc = dropsForNpc(q, limit);
      const byItem = dropsForItem(q, limit);
      return { query: q, kind, npcDrops: byNpc, itemDrops: byItem };
    }
    // auto：物品/怪物/缓存页/标题/配方/掉落
    const foundItems = findItems(q, Math.min(limit, 6));
    const foundNpcs = findNpcs(q, Math.min(limit, 4));
    const pages = cachedPageTitles(q).map((t) => ({ title: t, ...(pageView(t) || {}) }));
    return {
      query: q, kind: 'auto',
      items: foundItems.map(itemView),
      npcs: foundNpcs.map(npcView),
      pages: pages.slice(0, 4),
      titles: searchTitles(q, 10),
      recipes: foundItems[0] ? recipesForItem(q, limit) : [],
      usedIn: foundItems[0] ? usedInRecipes(q, Math.min(limit, 10)) : [],
      npcDrops: foundNpcs[0] ? dropsForNpc(foundNpcs[0].nameraw || foundNpcs[0]._pageName, limit) : [],
      itemDrops: foundItems[0] ? dropsForItem(q, limit) : [],
    };
  }

  return { root, status, lookup, item: (q, limit) => lookup(q, { kind: 'item', limit }), recipe: (q, limit) => lookup(q, { kind: 'recipe', limit }), npc: (q, limit) => lookup(q, { kind: 'npc', limit }), page: (q) => lookup(q, { kind: 'page' }), title: (q, limit) => lookup(q, { kind: 'title', limit }), drops: (q, limit) => lookup(q, { kind: 'drops', limit }) };
}
