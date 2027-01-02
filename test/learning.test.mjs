import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseLearn, kindOf, extractPaths, summarizeLearn, readLearn, renderPathsMarkdown, syncLearn, LearningError } from '../modules/interaction/learning.mjs';

const line = (o) => JSON.stringify({ session: 's1', t: 0, ts: '10:00:00.000', x: 1600, y: 800, vx: 0, vy: 0, left: 0, right: 0, jump: 0, down: 0, use: 0, use_tile: 0, mouse_left: 0, mouse_right: 0, mouse_x: 1600, mouse_y: 800, held: 'CopperShortsword', ...o });

test('学习回放：动作分类、切段、点击事件与会话统计', () => {
  const rows = [
    line({ t: 10 }),
    line({ t: 12, left: 1, x: 1584 }),
    line({ t: 14, left: 1, x: 1568 }),
    line({ t: 16, jump: 1, x: 1552, y: 780 }),
    line({ t: 18, jump: 1, x: 1540, y: 770 }),
    line({ t: 100, use: 1, mouse_left: 1, held: 'SpiritFlame', mouse_x: 200, mouse_y: 40 }),
    line({ t: 102, use: 1, mouse_left: 1, held: 'SpiritFlame', mouse_x: 200, mouse_y: 40 }),
    line({ t: 104, use_tile: 1, mouse_right: 1, held: 'SpiritFlame', mouse_x: 201, mouse_y: 40 }),
    line({ t: 106, use_tile: 1, mouse_right: 1, held: 'SpiritFlame', mouse_x: 201, mouse_y: 40 }),
    line({ t: 200, session: 's2', right: 1, held: 'CopperPickaxe' }),
    line({ t: 202, session: 's2', right: 1, held: 'CopperPickaxe', x: 1640 }),
  ];
  const samples = parseLearn(rows);
  assert.equal(samples.length, 11);
  assert.equal(kindOf(samples[1]), 'walk_left');
  assert.equal(kindOf(samples[3]), 'jump');
  assert.equal(kindOf(samples[5]), 'use');
  assert.equal(kindOf(samples[7]), 'interact');

  const episodes = extractPaths(samples);
  assert.equal(episodes.length, 6); // idle, walk_left, jump, use, interact, walk_right
  assert.deepEqual(episodes.map((e) => e.kind), ['idle', 'walk_left', 'jump', 'use', 'interact', 'walk_right']);
  const walk = episodes[1];
  assert.equal(walk.dxTiles, -1); // 段内 1584 -> 1568 px = -1 tile
  assert.equal(walk.keys.left, 2);
  const use = episodes[3];
  assert.equal(use.held, 'SpiritFlame');
  assert.deepEqual(use.clicks, [{ t: 100, ts: '10:00:00.000', button: 'left', tileX: 200, tileY: 40, held: 'SpiritFlame' }]);
  const interact = episodes[4];
  assert.equal(interact.clicks[0].button, 'right');
  assert.equal(interact.clicks[0].tileX, 201);

  const s = summarizeLearn(samples);
  assert.equal(s.totals.sessions, 2);
  assert.equal(s.totals.samples, 11);
  assert.equal(s.totals.episodes, 6);
  assert.equal(s.sessions[0].session, 's1');
  assert.equal(s.sessions[0].samples, 9);
  assert.equal(s.sessions[1].keys.right, 2);
  assert.equal(s.sessions[0].held[0].name, 'CopperShortsword');

  // session 过滤与 limit
  assert.deepEqual(extractPaths(samples, { session: 's2' }).map((e) => e.kind), ['walk_right']);
  assert.equal(extractPaths(samples, { limit: 2 }).length, 2);
});

test('学习回放：坏行跳过、缺文件报错、sync 写出 json+md', () => {
  assert.deepEqual(parseLearn(['not json', '', '{"t":1}', line({ t: 1 })]).length, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-learn-'));
  assert.throws(() => readLearn(dir), (e) => e instanceof LearningError && e.code === 'NO_LEARN_FILE');
  fs.writeFileSync(path.join(dir, 'learn.jsonl'), [line({ t: 1 }), line({ t: 3, left: 1, x: 1584 })].join('\n') + '\n', 'utf8');
  const r = syncLearn(dir);
  assert.equal(r.totals.sessions, 1);
  assert.ok(fs.existsSync(path.join(dir, 'learned-paths.json')));
  const md = fs.readFileSync(path.join(dir, 'learned-paths.md'), 'utf8');
  assert.ok(md.includes('## 会话一览'));
  assert.ok(md.includes('向左走'));
  const learned = JSON.parse(fs.readFileSync(path.join(dir, 'learned-paths.json'), 'utf8'));
  assert.equal(learned.episodes.length, 2);
  assert.ok(renderPathsMarkdown(summarizeLearn(readLearn(dir).samples), learned.episodes).includes('tick'));
});
