// 模块四：游戏模组排错机制 —— 读 bridge 目录的日志/状态文件，自动生成「日志说明」报告。
// 只读诊断，不修改任何文件；唯一会写的是用户显式要求的 diagnose-report.md/.json（存在 bridge 目录）。
// 报告里的「检查项」带 code / severity / title / detail / hint / evidence，方便后续照着改。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DIAG_FILES = {
  'hello.json': '模组问候（会话、模式、是否在单人世界、tick、环境版本）',
  'state.json': '游戏状态快照（玩家/世界/背包/事件/回执；模组每 30 tick 写一次）',
  'heartbeat.json': '控制端租约心跳（模组据此判断控制端是否还活着）',
  'cmd.json': '控制端写入的命令包',
  'ack.json': '模组对命令的回执（seq/状态）',
  'seq.txt': '已处理命令的最大序号',
  'audit.log': '审计链（每行 JSON 带哈希，模组校验防篡改）',
  'learn.jsonl': 'LEARNING 模式学习记录',
  'diag.jsonl': '模组诊断事件（暂停/失败/警告；新版本写入）',
  'toolbench.json': '工具台数据（工具/仓库/杀怪/地图）',
  'notebook.json': '调查手记',
  'diary.jsonl': '鲸鱼日记',
  'probe.json': 'DEV 探测输出',
  'scan.json': 'DEV 扫描输出',
  'find.json': 'DEV 搜索输出',
  'chestitems.json': 'DEV 箱子物品导出',
  'recipes.json': 'DEV 配方导出',
  'diagnose-report.md': '最近一次自动生成的排错报告（markdown）',
  'diagnose-report.json': '最近一次自动生成的排错报告（json）',
};

export function defaultBridgeDir() {
  return process.env.TERRARIA_AGENTBRIDGE_DIR
    || path.resolve(process.env.USERPROFILE || process.env.HOME || 'D:\\', 'Documents', 'My Games', 'Terraria', 'tModLoader', 'AgentBridge');
}

/** 暂停原因 / 动作失败原因 / 错误码 的说明表。 */
export const EXPLAIN = {
  pause: {
    manual: { what: '游戏被手动暂停（控制端 pause 或游戏内暂停键/配置面板）', hint: '确认安全后在游戏内输入 /bridge resume（或在「设置 → 键位 → AgentBridge145」里自行绑定的暂停键，默认不绑定）人工恢复；控制器发的 resume 会被模组拒绝。', fix: '无 bug 时：人工恢复即可。' },
    dead: { what: '角色死亡，模组自动暂停', hint: '等复活后人工恢复；先读 state.p 与最近事件看死因。', fix: '若频繁死亡，看 events 里的 damaged / p.hp；考虑先回血或撤离。' },
    'lease-expired': { what: '控制端心跳过期（超过 ttl_ms），模组进入安全暂停', hint: '控制端心跳过期：确认控制器进程还在。重新提交任务会带新的租约，但暂停仍需人工恢复（游戏内 /bridge resume 或自行绑定的暂停键）。', fix: '若经常发生：检查心跳间隔/ttl 配置，或控制器超时预算是否太短（客户端已按实测 tick 速率把墙钟预算最多放大 4 倍）。' },
    'fail-streak-3': { what: '连续 3 次动作失败，模组自动暂停', hint: '查看最近回执的 reason（如 no pickaxe / out of reach）再决定下一步。', fix: '按失败原因修正角色位置/手持物后人工恢复。' },
    'audit-tampered': { what: 'audit.log 长度被外部改动，模组暂停', hint: '这是防篡改保护；不要手改 audit.log。', fix: '若需要继续：归档/删除 audit.log 并重启世界（会丢审计连续性）。' },
    'audit-broken': { what: 'audit.log 哈希链校验失败，模组暂停', hint: '审计链被破坏或文件损坏。', fix: '不要手改 audit.log；归档后重启世界。' },
    'audit-write-failed': { what: '审计写入失败，模组暂停', hint: '检查磁盘空间/目录权限/文件占用。', fix: '释放磁盘或权限后重启世界。' },
    'audit-unreadable': { what: 'audit.log 读取失败，模组暂停', hint: '检查文件占用/权限。', fix: '关闭占用 audit.log 的程序后重启世界。' },
    'receipt-backlog': { what: '回执积压超过 200 条，模组暂停', hint: '可能是任务太大或控制器没来读回执。', fix: '拆小任务；先 stop/clear 再人工恢复。' },
    config: { what: '配置触发暂停（如配置要求暂停/被动模式）', hint: '查看 state/config 与游戏设置。', fix: '按配置调整后人工恢复。' },
    unknown: { what: '未知暂停原因', hint: '看 state.log 与 diag.jsonl。', fix: '把 diag.jsonl 最近若干条贴出来排查。' },
  },
  reason: {
    'not holding pickaxe — select a pickaxe in hotbar 1-0 first': '非 DEV 模式下 mine 要求手持镐。先把镐放进热键栏 0–9 并 select，再 mine（不要直接改 selectedItem）。',
    'no pickaxe': '热键栏 0–9 里没有镐；先把镐放进热键栏。',
    'no tile at target': '目标位置没有可挖的方块（已被挖掉或坐标错）；先读 state 或重新定位。',
    'out of reach': '目标超出够得着的距离；先 goto 靠近或用更近的目标。',
    'not placeable': '该物品不是可放置的方块/墙，或此处不能放置。',
    'no floor': '目标下方没有可站立的方块（挖掘/放置会掉进虚空）。',
    'lava below': '下方是岩浆，放置/挖掘危险，模组拒绝。',
    'no room': '放置空间不足或被挡住。',
    'no path': 'DEV 寻路找不到路径；角色被围住/目标太远/地形未探索。',
    'stuck': '寻路卡住；尝试手动跳/挖开路，或换目标。',
    'no such item': 'ItemID 拼写错误或物品不在游戏里；对照 terraria_lookup 的 internalName 或物品英文名。',
    'not found': '背包/热键栏没有该物品（名称要写 ItemID，如 Wood、Torch）。',
    'bad item': 'ItemID 无效；用 terraria_lookup 查内部名。',
    'no weapon': '手持物不是武器，非 DEV 不能 attack；先在热键栏选武器。',
    'not a weapon — select a weapon in hotbar 1-0 first': '非 DEV 模式下 attack 要求手持武器。',
    'out of ': '物品用完了；先采集合成。',
    'timeout': '动作超时；可能距离太远/被挡/需要多次小步。检查 go 位置与环境。',
    'timeout placing': '放置超时；检查空间、手持物与瞄准距离。',
    'timeout mining': '挖掘超时；检查工具速度、距离与方块是否被保护。',
    'cleared': '清空了队列（正常）。',
    'arrived': '已到达目标附近（正常）。',
    'mined': '挖掘成功（正常）。',
    'placed': '放置成功（正常）。',
    'crafted': '合成成功（正常）。',
    'picked': '拾取成功（正常）。',
    'quickheal': '已触发游戏原生快捷治疗（正常）。',
    'no potion': '背包没有治疗药水；先准备治疗物品。',
  },
  error: {
    BRIDGE_NOT_RUNNING: '找不到 hello.json/state.json：tModLoader 没启动、没进单人世界、或 AgentBridge 模组没启用/目录不对。先确认游戏已进入单人世界，再查 TERRARIA_AGENTBRIDGE_DIR 指向。',
    NO_BRIDGE_DIR: '没有配置 AgentBridge 通讯目录：设置 TERRARIA_AGENTBRIDGE_DIR 或让控制器自动探测用户目录。',
    GAME_NOT_ACTIVE: 'hello.json 显示模组不在运行中的单人世界里（主菜单/退出中/多人模式不支持）。',
    GAME_PAUSED: '模组处于安全暂停；需要人工在游戏内输入 /bridge resume（或在游戏键位设置里自行绑定的暂停键，默认不绑定）恢复。控制器自动 resume 会被拒绝。',
    MODE_LEARNING: '当前是 LEARNING 被动模式，不接受动作；切回 play 模式（游戏内按键或配置）。',
    PLAYER_DEAD: '玩家已死亡；等复活。',
    PRECHECK_FAILED: '发送前本地预检未通过：看 details.preflight.errors（世界边界、暂停、背包快照警告等）。',
    SESSION_CHANGED: '游戏会话已变（退出/重进世界）；重新读取状态后重新提交，旧租约作废。',
    BAD_STATE: 'state.json 暂时不是有效 JSON（模组正在写或文件损坏）；稍后重试。',
    READ_FAILED: '读取桥接文件失败（缺失/权限/被占用）；检查目录与文件占用。',
    WRITE_FAILED: '写桥接文件失败（权限/被占用）；检查目录权限与杀毒软件占用。',
    BAD_ARGS: '工具参数不合 schema；看 tool 的 inputSchema。',
    BAD_OPS: 'ops 必须 1–24 条。',
    BAD_OP: '动作或字段不合法；对照 terraria_do 的 inputSchema / enum。',
    BAD_TIMEOUT: 'timeoutMs 需 200–50000 整数。',
    BAD_TITLE: 'title 需 1–120 字符一行。',
    BAD_CONTROL: 'action 只能是 pause/resume/stop/clear。',
    ITEM_NOT_IN_SNAPSHOT: '背包快照里没有该物品（快照最多滞后 30 tick，刚拾取可忽略）。',
    OUT_OF_WORLD: '坐标超出世界范围；看 state.world.tiles。',
  },
};

function safeReadJson(file) {
  try {
    const txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return { ok: true, value: JSON.parse(txt) };
  } catch (e) {
    return { ok: false, error: e.code === 'ENOENT' ? 'MISSING' : (e.code || 'READ_FAILED'), message: e.message };
  }
}

function readTailLines(file, maxLines) {
  try {
    const txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const lines = txt.split(/\r?\n/).filter((l) => l.trim());
    return { ok: true, total: lines.length, lines: lines.slice(-Math.max(1, maxLines)) };
  } catch (e) {
    return { ok: false, error: e.code === 'ENOENT' ? 'MISSING' : (e.code || 'READ_FAILED'), message: e.message, total: 0, lines: [] };
  }
}

function statFile(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, size: st.size, mtime: new Date(st.mtimeMs).toISOString(), ageMs: Math.max(0, Date.now() - st.mtimeMs) };
  } catch {
    return { exists: false, size: null, mtime: null, ageMs: null };
  }
}

function explainReason(reason) {
  if (!reason) return null;
  const s = String(reason).trim();
  if (EXPLAIN.reason[s]) return EXPLAIN.reason[s];
  const low = s.toLowerCase();
  for (const [k, v] of Object.entries(EXPLAIN.reason)) {
    if (!k || !v) continue;
    const kl = k.toLowerCase();
    if (kl.endsWith(' ')) { if (low.startsWith(kl)) return v; } else if (low.startsWith(kl)) return v;
  }
  return null;
}

function parseAudit(lines) {
  const rows = [];
  let malformed = 0;
  for (const l of lines) {
    try { rows.push(JSON.parse(l)); } catch { malformed++; }
  }
  return { rows, malformed };
}

export function createDiagnostics(options = {}) {
  const now = options.now || (() => Date.now());
  const dataDir = options.dataDir || null;

  function resolveDir(dir) {
    return dir || options.dir || defaultBridgeDir();
  }

  function explain(query) {
    const q = String(query || '').trim();
    if (!q) return { pause: EXPLAIN.pause, error: EXPLAIN.error };
    const low = q.toLowerCase();
    const out = { query: q, matches: [] };
    for (const group of ['pause', 'reason', 'error']) {
      for (const [k, v] of Object.entries(EXPLAIN[group])) {
        if (!k || !v) continue;
        if (typeof v === 'string') {
          if (k.toLowerCase() === low || v.toLowerCase().includes(low)) out.matches.push({ group, code: k, text: v });
        } else if (typeof v === 'object') {
          if (k.toLowerCase() === low || (v.what || '').toLowerCase().includes(low) || (v.hint || '').toLowerCase().includes(low)) out.matches.push({ group, code: k, ...v });
        }
      }
    }
    if (!out.matches.length) {
      const r = explainReason(q);
      if (r) out.matches.push({ group: 'reason', code: q, text: r });
    }
    out.note = out.matches.length ? undefined : '说明表里没有这一条；把原始 reason 和附近 state.log 贴出来人工排查。';
    return out;
  }

  function inspect(dir, opts = {}) {
    const tail = Math.min(Math.max(Number(opts.tail) || 15, 1), 200);
    const root = resolveDir(dir);
    const files = {};
    for (const name of Object.keys(DIAG_FILES)) files[name] = statFile(path.join(root, name));
    const hello = safeReadJson(path.join(root, 'hello.json'));
    const state = safeReadJson(path.join(root, 'state.json'));
    const toolbench = safeReadJson(path.join(root, 'toolbench.json'));
    const heartbeat = safeReadJson(path.join(root, 'heartbeat.json'));
    const cmd = safeReadJson(path.join(root, 'cmd.json'));
    const ack = safeReadJson(path.join(root, 'ack.json'));
    const auditTail = readTailLines(path.join(root, 'audit.log'), tail);
    const auditAll = { total: 0, malformed: 0 };
    if (auditTail.ok) {
      const all = readTailLines(path.join(root, 'audit.log'), 100000);
      const parsed = parseAudit(all.lines);
      auditAll.total = all.total; auditAll.malformed = parsed.malformed;
    }
    const diagTail = readTailLines(path.join(root, 'diag.jsonl'), tail);
    const learnTail = readTailLines(path.join(root, 'learn.jsonl'), Math.min(tail, 10));
    const st = state.ok ? state.value : null;
    const hl = hello.ok ? hello.value : null;
    const issues = [];
    const add = (severity, code, title, detail, hint, fix) => issues.push({ severity, code, title, detail, ...(hint ? { hint } : {}), ...(fix ? { fix } : {}) });

    if (!hello.ok && !state.ok) {
      add('error', 'BRIDGE_NOT_RUNNING', '模组没有在写桥接文件', `目录 ${root} 下找不到 hello.json 和 state.json。`, EXPLAIN.error.BRIDGE_NOT_RUNNING, '先在 tModLoader 进入单人世界并确认 AgentBridge 已启用；核对 TERRARIA_AGENTBRIDGE_DIR 是否指向模组实际目录。');
    } else {
      if (hl && hl.inWorld !== true) add('error', 'GAME_NOT_ACTIVE', '模组不在运行中的单人世界里', `hello.json 的 inWorld=${hl.inWorld}，session=${hl.session}。`, EXPLAIN.error.GAME_NOT_ACTIVE, '回到单人世界或重启世界；多人模式不支持。');
      if (hl && hl.paused) add('warn', 'GAME_PAUSED', `当前处于安全暂停（${hl.pauseReason || 'unknown'}）`, 'hello.json 标记为暂停。', EXPLAIN.pause[hl.pauseReason || 'unknown']?.hint || EXPLAIN.pause.unknown.hint, EXPLAIN.pause[hl.pauseReason || 'unknown']?.fix);
      if (st && st.paused) add('warn', 'GAME_PAUSED', `state 显示安全暂停（${st.pauseReason || 'unknown'}）`, `暂停原因 ${st.pauseReason}，queue=${st.queue}，failStreak=${st.failStreak}。`, EXPLAIN.pause[st.pauseReason || 'unknown']?.hint || EXPLAIN.pause.unknown.hint, EXPLAIN.pause[st.pauseReason || 'unknown']?.fix);
      if (st && st.mode === 'learning') add('info', 'MODE_LEARNING', '当前是 LEARNING 被动模式', 'LEARNING 模式下不接受动作，只学习。', '需要动作时切回 play 模式。');
      if (st && st.p && st.p.dead) add('error', 'PLAYER_DEAD', '玩家已死亡', `hp=${st.p.hp}/${st.p.hpMax}，坐标 ${st.p.x},${st.p.y}。`, '等复活后人工恢复。');
      if (hl && st && hl.session && st.session && hl.session !== st.session) add('warn', 'SESSION_MISMATCH', 'hello.json 与 state.json 的会话不一致', `hello.session=${hl.session}，state.session=${st.session}。`, '模组刚切换世界或文件写入不同步；重新读状态确认。');
      if (files['state.json'].exists && files['state.json'].ageMs > Math.max(15000, 30 * 1000)) {
        add('warn', 'STATE_STALE', 'state.json 超过 30 秒没更新', `最后修改 ${files['state.json'].mtime}（${Math.round(files['state.json'].ageMs / 1000)} 秒前）。`, '游戏可能被暂停（Alt-Tab/Esc 暂停）、世界已退出、或模组主循环卡住。看 diag.jsonl 最近若干条。', '若游戏仍在运行且未暂停，读 diag.jsonl 的 catch 记录与 state.log。');
      }
      if (st && Number.isFinite(st.failStreak) && st.failStreak >= 3) add('warn', 'FAIL_STREAK', '连续失败计数达到 3', `failStreak=${st.failStreak}（达到 3 会自动暂停 fail-streak-3）。`, '先看最近失败回执的 reason。');
      if (st && st.queue > 0 && st.paused) add('info', 'QUEUE_WHILE_PAUSED', '暂停时队列里还有任务', `queue=${st.queue}。`, '恢复前可先 stop/clear 清队列。');
      if (st && Array.isArray(st.receipts) && st.receipts.length >= 160) add('warn', 'RECEIPT_BACKLOG', '回执积压接近上限', `receipts=${st.receipts.length}（超过 200 会触发 receipt-backlog 暂停）。`, '拆小任务、及时查询。');
      if (st && Array.isArray(st.receipts)) {
        const fails = st.receipts.filter((r) => r.status === 'failed' || r.status === 'rejected');
        if (fails.length) {
          const last = fails[fails.length - 1];
          const why = explainReason(last.reason);
          add('info', 'RECENT_FAILURES', `最近有 ${fails.length} 条失败/被拒回执`, `最后失败: ${last.op} → ${last.reason}`, why || '看回执 evidence.checks 与 state.log。');
        }
      }
    }
    if (heartbeat.ok) {
      const hb = heartbeat.value;
      const ttl = Number(hb.ttl_ms);
      const age = files['heartbeat.json'].ageMs;
      if (Number.isFinite(ttl) && ttl > 0 && age > ttl) add('warn', 'HEARTBEAT_STALE', '心跳过期，租约可能已失效', `heartbeat.json 距今 ${age}ms > ttl_ms=${ttl}；模组会安全暂停 lease-expired。`, '控制器可能卡住或已退出；重新提交会写新心跳。');
    }
    if (cmd.ok || ack.ok) {
      const cs = Number(cmd.ok ? cmd.value.seq : NaN);
      const as = Number(ack.ok ? (ack.value.seq ?? ack.value.lastSeq ?? ack.value) : NaN);
      if (Number.isFinite(cs) && Number.isFinite(as) && as < cs) add('warn', 'CMD_UNACKED', '命令还没被模组确认', `cmd.seq=${cs}，ack.seq=${as}。`, '模组可能没在跑（world 没加载）、主循环卡住、或命令被拒绝。', '确认游戏在前台且世界未暂停；看 audit.log / diag.jsonl。');
      if (cmd.ok && ack.ok && cmd.value.session_id && ack.value.session_id && cmd.value.session_id !== ack.value.session_id) add('warn', 'ACK_SESSION_MISMATCH', 'ack 与 cmd 的会话不一致', `cmd.session_id=${cmd.value.session_id}，ack.session_id=${ack.value.session_id}。`, '模组切换世界时会出现；重读状态确认当前会话。');
    }
    if (auditAll.malformed > 0) add('error', 'AUDIT_MALFORMED', `audit.log 有 ${auditAll.malformed} 行不是合法 JSON`, `共 ${auditAll.total} 行。`, '不要手改 audit.log；损坏会触发 audit-broken 暂停。', '归档 audit.log 后重启世界。');
    if (files['toolbench.json'].exists && files['toolbench.json'].ageMs > 30000) add('info', 'TOOLBENCH_STALE', 'toolbench.json 超过 30 秒没更新', `最后修改 ${files['toolbench.json'].mtime}。`, '工具台读数可能过时；可能游戏没在运行。');
    if (diagTail.ok) {
      const recent = diagTail.lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).slice(-5);
      const bad = recent.filter((r) => r && (r.level === 'error' || r.level === 'warn'));
      if (bad.length) add('warn', 'DIAG_EVENTS', `diag.jsonl 最近有 ${bad.length} 条警告/错误`, bad.map((r) => `${r.t || r.type || ''}:${r.msg || r.raw || ''}`).join('；'), '对照上面 code 看原因。', '修改后重跑 terraria_diagnose。');
    }
    if (dataDir) {
      for (const [label, f] of [['items', 'cn-wiki/data/cargo_tables/Items.json'], ['crafting', 'crafting-data/data__recipes.json']]) {
        if (!fs.existsSync(path.join(dataDir, f))) add('info', 'WIKIDATA_MISSING', `资料包缺 ${label}`, path.join(dataDir, f), 'terraria_lookup 会缺对应数据；检查 01-泰拉瑞亚/wiki-data 是否完整。');
      }
    }
    const severityRank = { error: 0, warn: 1, info: 2 };
    issues.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
    const summary = {
      dir: root,
      generatedAt: new Date(now()).toISOString(),
      connected: !!(hl && hl.inWorld === true && !hl.paused),
      session: hl?.session || st?.session || null,
      mode: hl?.mode || st?.mode || null,
      paused: !!(hl?.paused || st?.paused),
      pauseReason: hl?.pauseReason || st?.pauseReason || '',
      env: st?.env || hl?.env || null,
      world: st?.world ? { id: st.world.id, name: st.world.name, dayNum: st.world.dayNum, time: st.world.time, tiles: st.world.tiles, difficulty: st.world.difficulty, hardmode: st.world.hardmode } : null,
      player: st?.p ? { x: st.p.x, y: st.p.y, hp: st.p.hp, hpMax: st.p.hpMax, mp: st.p.mp, mpMax: st.p.mpMax, dead: st.p.dead, held: st.p.held } : null,
      counts: { issues: issues.length, errors: issues.filter((i) => i.severity === 'error').length, warns: issues.filter((i) => i.severity === 'warn').length },
      latestTick: st?.tick ?? hl?.tick ?? null,
    };
    const result = { summary, issues, explain: { pause: Object.keys(EXPLAIN.pause), error: Object.keys(EXPLAIN.error) } };
    if (opts.files !== false) result.files = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, { ...v, note: DIAG_FILES[k] || '' }]));
    if (opts.logs !== false) {
      result.logs = {
        audit: auditTail.ok ? { total: auditTail.total, malformed: auditAll.malformed, tail: auditTail.lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) } : { total: 0, malformed: 0, tail: [] },
        diag: diagTail.ok ? diagTail.lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) : [],
        learn: learnTail.ok ? learnTail.lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) : [],
        stateLog: Array.isArray(st?.log) ? st.log.slice(-tail) : [],
        hello: hl || null,
      };
    }
    if (diagTail.ok) result.diagTail = diagTail.lines;
    return result;
  }

  function reportMarkdown(rep) {
    const L = [];
    const s = rep.summary;
    L.push(`# AgentBridge 排错报告`);
    L.push('');
    L.push(`- 生成时间：${s.generatedAt}`);
    L.push(`- 桥接目录：\`${s.dir}\``);
    L.push(`- 模态：connected=${s.connected}，mode=${s.mode}，paused=${s.paused}${s.pauseReason ? `（${s.pauseReason}）` : ''}，session=${s.session ?? '无'}，tick=${s.latestTick ?? '无'}`);
    if (s.env) L.push(`- 环境：Terraria ${s.env.terraria ?? '?'} / tModLoader ${s.env.tml ?? '?'} / 模组 ${s.env.mod ?? '?'} / 协议 ${s.env.protocol ?? '?'}`);
    if (s.world) L.push(`- 世界：${s.world.name}（id=${s.world.id}，第 ${s.world.dayNum} 天，${s.world.tiles?.[0]}×${s.world.tiles?.[1]}，${s.world.difficulty}，肉山后=${!!s.world.hardmode}）`);
    if (s.player) L.push(`- 角色：(${s.player.x}, ${s.player.y}) HP ${s.player.hp}/${s.player.hpMax} MP ${s.player.mp}/${s.player.mpMax} 手持 ${s.player.held ?? '无'}${s.player.dead ? '（已死亡）' : ''}`);
    L.push(`- 检查：${s.counts.issues} 项（错误 ${s.counts.errors}，警告 ${s.counts.warns}）`);
    L.push('');
    L.push('## 检查项');
    if (!rep.issues.length) L.push('没有发现问题。');
    for (const i of rep.issues) {
      L.push(`### [${i.severity.toUpperCase()}] ${i.code} — ${i.title}`);
      if (i.detail) L.push(`- 现象：${i.detail}`);
      if (i.hint) L.push(`- 解释：${i.hint}`);
      if (i.fix) L.push(`- 处理：${i.fix}`);
      L.push('');
    }
    if (rep.files) {
      L.push('## 文件清单');
      L.push('| 文件 | 存在 | 大小 | 最后修改 | 说明 |');
      L.push('|---|---|---|---|---|');
      for (const [name, f] of Object.entries(rep.files)) L.push(`| ${name} | ${f.exists ? '是' : '否'} | ${f.size ?? '-'} | ${f.mtime ?? '-'} | ${f.note || ''} |`);
      L.push('');
    }
    if (rep.logs) {
      L.push('## 日志摘要');
      L.push(`- audit.log 共 ${rep.logs.audit.total} 行，非法 JSON ${rep.logs.audit.malformed} 行；最近 ${rep.logs.audit.tail.length} 条：`);
      for (const r of rep.logs.audit.tail) L.push('  - ' + JSON.stringify(r));
      if (rep.logs.diag.length) { L.push(`- diag.jsonl 最近 ${rep.logs.diag.length} 条：`); for (const r of rep.logs.diag) L.push('  - ' + JSON.stringify(r)); }
      if (rep.logs.stateLog.length) { L.push(`- state.log 最近 ${rep.logs.stateLog.length} 条：`); for (const r of rep.logs.stateLog) L.push('  - ' + r); }
      L.push('');
    }
    L.push('## 常见原因说明（节选）');
    for (const [k, v] of Object.entries(EXPLAIN.pause)) L.push(`- 暂停 \`${k}\`：${v.what}。处理：${v.hint}`);
    L.push('');
    L.push('_本报告由 dsh-terraria 排错模块自动生成，只读采集，不改动桥接文件。_');
    return L.join('\n');
  }

  function writeReport(dir, report) {
    const root = resolveDir(dir);
    fs.mkdirSync(root, { recursive: true });
    const md = path.join(root, 'diagnose-report.md');
    const js = path.join(root, 'diagnose-report.json');
    fs.writeFileSync(md, reportMarkdown(report), 'utf8');
    fs.writeFileSync(js, JSON.stringify(report, null, 2), 'utf8');
    return { markdown: md, json: js };
  }

  return { resolveDir, inspect, explain, reportMarkdown, writeReport };
}

/** 命令行：node modules/diagnostics/diagnose.mjs [--dir=...] [--write] [--section=all|checks|files|logs|explain] */
export function runCli(argv = process.argv.slice(2)) {
  const args = {};
  for (const a of argv) {
    if (!a.startsWith('--')) continue;
    const [k, ...v] = a.slice(2).split('=');
    args[k] = v.length ? v.join('=') : true;
  }
  const diag = createDiagnostics({ dir: typeof args.dir === 'string' ? args.dir : undefined });
  const dir = diag.resolveDir(args.dir);
  if (args.explain) {
    console.log(JSON.stringify(diag.explain(args.explain), null, 2));
    return 0;
  }
  const rep = diag.inspect(dir, { tail: args.tail ? Number(args.tail) : 15 });
  if (args.write) rep.reportWritten = diag.writeReport(dir, rep);
  if (args.json) console.log(JSON.stringify(rep, null, 2));
  else console.log(diag.reportMarkdown(rep));
  return rep.summary.counts.errors ? 2 : 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try { process.exitCode = runCli(); }
  catch (e) { console.error('[diagnose] ' + (e?.stack || e)); process.exitCode = 1; }
}
