// 模块四：游戏模组排错机制 —— 装配与 MCP 工具定义（诊断报告 / 日志说明 / 原因解释）。
// 不修改桥接文件；writeReport=true 时在桥接目录生成 diagnose-report.md/.json（自动日志说明）。
import { createDiagnostics, defaultBridgeDir, DIAG_FILES, EXPLAIN } from './diagnose.mjs';

export { createDiagnostics, defaultBridgeDir, DIAG_FILES, EXPLAIN };

const SECTIONS = ['overview', 'checks', 'files', 'logs', 'explain', 'all'];

export function createDiagnosticsTools({ dir, dataDir } = {}) {
  const diag = createDiagnostics({ dir, dataDir });
  return [
    {
      name: 'terraria_diagnose',
      description: '自动排错（只读，不产生游戏动作）：读桥接目录里的 hello/state/heartbeat/cmd/ack/toolbench/audit.log/diag.jsonl 等文件，自动生成「日志说明」与检查项（连接状态、安全暂停原因、租约是否过期、state 是否过期、命令是否未被确认、audit 链是否损坏、玩家死亡、失败回执、资料包是否齐全等），并解释常见暂停原因/动作失败原因/错误码。section：overview（摘要+检查项，默认）、checks（只看检查项）、files（文件清单与新鲜度）、logs（audit/diag/learn/state.log 尾部）、explain（原因说明表；query 指定某条原因或错误码）、all（全部）。writeReport=true 时把 markdown+json 报告写到桥接目录（diagnose-report.md / diagnose-report.json），方便后续照着改。',
      inputSchema: {
        type: 'object',
        properties: {
          section: { type: 'string', enum: SECTIONS },
          query: { type: 'string', maxLength: 200, description: 'explain 的查询词：暂停原因（如 lease-expired）、动作失败 reason（如 no pickaxe）或错误码（如 GAME_PAUSED）' },
          tail: { type: 'integer', minimum: 1, maximum: 200, description: '日志尾部取多少行，默认 15' },
          writeReport: { type: 'boolean', description: 'true 时在桥接目录生成 diagnose-report.md/.json（覆盖上一份）' },
        },
        additionalProperties: false,
      },
      run: async (args) => {
        const section = args.section || 'overview';
        if (section === 'explain') return { ...diag.explain(args.query || ''), knownPause: Object.keys(EXPLAIN.pause), knownError: Object.keys(EXPLAIN.error) };
        const rep = diag.inspect(diag.resolveDir(dir), { tail: args.tail || 15 });
        if (section === 'checks') return { summary: rep.summary, issues: rep.issues };
        if (section === 'files') return { summary: rep.summary, files: rep.files };
        if (section === 'logs') return { summary: rep.summary, logs: rep.logs };
        if (section === 'overview') {
          const out = { summary: rep.summary, issues: rep.issues, pauseReport: { pause: Object.keys(EXPLAIN.pause), error: Object.keys(EXPLAIN.error) } };
          if (args.writeReport) out.reportWritten = diag.writeReport(diag.resolveDir(dir), rep);
          return out;
        }
        if (args.writeReport) rep.reportWritten = diag.writeReport(diag.resolveDir(dir), rep);
        return rep;
      },
    },
  ];
}
