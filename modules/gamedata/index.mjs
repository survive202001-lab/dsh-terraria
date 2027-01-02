// 模块三：游戏资料说明 —— MCP 工具定义（离线泰拉瑞亚 Wiki / 合成数据查询）。
// 只读本地数据包，不产生任何游戏动作；数据目录缺文件时返回明确错误而不是猜。
import { createGameData, GameDataError, GAMEDATA_FILES, defaultWikiDataDir, stripWiki } from './gamedata.mjs';
export { createGameData, GameDataError, GAMEDATA_FILES, defaultWikiDataDir, stripWiki };

const LOOKUP_KINDS = ['auto', 'status', 'item', 'recipe', 'npc', 'drops', 'page', 'title'];

export function createGamedataTools(gamedata) {
  return [
    {
      name: 'terraria_lookup',
      description: '查泰拉瑞亚游戏资料（离线数据包：1.4.5.7 合成数据 + 中文维基 cargo 表 2025-11-20 + 134 篇常用/机制缓存页，含 1.4.6.2 页面）。只读本地 wiki-data，不碰游戏、不联网。query 可给中文名 / 英文名 / 内部名 / 物品数字 ID。kind：auto 综合（物品、怪物、缓存页、标题、配方、用途、掉落一起给）；status 看数据文件是否齐全与数据时点；item 物品详情+合成配方+可作为材料的用途+掉落来源+缓存页；recipe 只看配方与用途；npc 怪物属性+掉落+缓存页；drops 掉落查询（按怪或按物品）；page 取 current.json 里的缓存页（属性表/配方/掉落/章节文本）；title 在 27099 条页面标题里搜标题。新版本（1.4.6.2）内容优先看 page，旧 cargo 表可能没有。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 120, description: '中文名 / 英文名 / 内部名 / 物品数字 ID；kind=status 时可省略' },
          kind: { type: 'string', enum: LOOKUP_KINDS },
          limit: { type: 'integer', minimum: 1, maximum: 30 },
        },
        additionalProperties: false,
      },
      run: async (args) => gamedata.lookup(args.query || '', { kind: args.kind || 'auto', limit: args.limit }),
    },
  ];
}

/** 把 GameDataError 转成和 BridgeError 一样的 {error, message, details} 形状，供 server.mjs 统一处理。 */
export function isGameDataError(e) {
  return e && e.name === 'GameDataError';
}
