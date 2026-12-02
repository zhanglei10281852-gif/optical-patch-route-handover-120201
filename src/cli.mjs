// optical 命令行：本地联调与接管项目的操作入口。
// 只对接合成光端与事件日志；所有领域规则在 src/* 纯模块中，CLI 只做参数与渲染。

import { readFile } from 'node:fs/promises';
import { Session, DEFAULT_STATE_DIR } from './session.mjs';
import { loadCase } from './case.mjs';
import { renderAnalysis, renderStatus, renderScenario, renderIngestSummary } from './render.mjs';
import { runScenario, runAllScenarios } from './scenarios.mjs';
import { verifyRoute, spareRouteAdvice } from './policy.mjs';

const HELP = `
optical —— 无源光路配线的闭环对测与分路接管（Node.js 22，零外部依赖）

用法：
  node bin/optical.mjs analyze [--case inputs/case.json] [--json]
      从两端序号、选择器实际停位、发光标记与接收读回解释路径，给出证据等级、
      镜像连法结论、占用台账与资料申请预审。

  node bin/optical.mjs status [--state .optical] [--asset display1] [--pair L0-RX] [--json]
      使用方验收视图（verify 为别名）：核对某路接成功（两端落位）还是仍依赖另一端动作；
      不带聚焦参数时列出全部展架与申请台账。

  node bin/optical.mjs submit probe --from L1 --to R1 [--token t4] [--window 9,10]
      提交试测：合成光端产出同 token/同时段/反向互补的双头事件并立即关联。

  node bin/optical.mjs submit takeover --asset display1 --to L0-RX \
      [--from L0-R0] [--release-port R0]
      提交接管申请：过安全闸门后记录申请与决策，驱动合成本端落位；
      接收端回报用 ingest 进入后才登记。被安全闸门挡住时退出码为 2。

  node bin/optical.mjs submit release --port R0 [--asset display1] [--group L0-R0]
      提交还口申请：旧口未证实无人使用前直接阻断并给出不抢同一口的替代办法。

  node bin/optical.mjs ingest <file.json | -> [--state .optical]
      导入新布线图（diagram/diagrams/candidates/routes）或设备回报
      （events/history/observations 或单个事件）；'-' 表示标准输入。

  node bin/optical.mjs simulate [danger|d2-branch|select-offline|all] [--json]
      运行内置分支剧本与断言（默认 danger：危险还口阻断 → 双端接管闭环）。

全局选项：--case <路径>  指定 case 资料（默认内置 inputs/case.json）
          --state <目录>  事件日志目录（默认 .optical，已加入 .gitignore）
          --json          输出结构化 JSON
          -h, --help      显示帮助
`.trim();

function parseFlags(argv) {
  const flags = { _: [], json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') {
      flags.json = true;
    } else if (token === '-h' || token === '--help') {
      flags.help = true;
    } else if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      let key;
      let value;
      if (eq >= 0) {
        key = token.slice(2, eq);
        value = token.slice(eq + 1);
      } else {
        key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      flags[camel(key)] = value;
    } else {
      flags._.push(token);
    }
  }
  return flags;
}

function camel(key) {
  return key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function parsePair(value) {
  if (!value) return null;
  const parts = String(value).split(/[,\-]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) throw new Error(`端口对格式应为 L0-RX 或 L0,RX：${value}`);
  return parts;
}

function parseWindow(value) {
  if (!value) return null;
  const nums = String(value).split(',').map(Number);
  if (nums.length !== 2 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(`时段格式应为 9,10：${value}`);
  }
  return nums;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function worldJson(world) {
  return {
    mapping: world.mapping,
    selector: Object.fromEntries(
      Object.entries(world.selector).map(([side, s]) => [
        side,
        {
          current: s.current ? { letter: s.current.letter, generation: s.current.generation, at: s.current.at } : null,
          ackConfirmed: s.ackConfirmed,
          staleLate: s.staleLate.map((e) => ({ letter: e.letter, generation: e.generation, at: e.at })),
        },
      ]),
    ),
    endpoints: world.endpoints,
    proofs: world.evidence.proofs.map((p) => ({ token: p.token, pair: p.pairKey, window: p.window, ok: p.ok, losses: p.losses })),
    portStatus: world.portStatus,
    applications: world.applications.map((a) => ({
      id: a.id, type: a.type, status: a.status, request: a.request,
      lastDecision: a.decisions.at(-1) ? { verdict: a.decisions.at(-1).verdict, code: a.decisions.at(-1).code, reason: a.decisions.at(-1).reason } : null,
      alternatives: a.decisions.at(-1)?.alternatives ?? [],
    })),
    caseRequests: world.caseRequests,
  };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const writeOut = (text) => stdout.write(`${text}\n`);
  const writeErr = (text) => stderr.write(`${text}\n`);

  const flags = parseFlags(argv);
  if (flags.help || flags._.length === 0) {
    writeOut(HELP);
    return 0;
  }

  const [command, subcommand] = flags._;
  const casePath = flags.case ?? undefined;
  const stateDir = flags.state ?? DEFAULT_STATE_DIR;

  try {
    if (command === 'help') {
      writeOut(HELP);
      return 0;
    }

    if (command === 'analyze') {
      const caseData = await loadCase(casePath);
      const session = new Session({ caseData, casePath: casePath ?? null });
      const world = session.world();
      if (flags.json) writeOut(JSON.stringify({ ok: true, report: worldJson(world) }, null, 2));
      else writeOut(renderAnalysis(world));
      return 0;
    }

    if (command === 'status' || command === 'verify') {
      const session = await Session.open({ casePath, stateDir });
      const world = session.world();
      const focus = {};
      if (flags.asset) focus.asset = flags.asset;
      if (flags.pair || flags.route) focus.pair = parsePair(flags.pair ?? flags.route);
      if (flags.json) {
        const payload = { ok: true, world: worldJson(world) };
        if (focus.asset || focus.pair) {
          payload.focus = verifyRoute(world, focus);
          const pair = focus.pair ?? world.assets[focus.asset]?.backup ?? world.assets[focus.asset]?.uses;
          if (pair?.includes('RX')) payload.rxAdvice = spareRouteAdvice(world, { asset: focus.asset, pair });
        }
        writeOut(JSON.stringify(payload, null, 2));
      } else {
        writeOut(renderStatus(world, focus.asset || focus.pair ? focus : null));
      }
      return 0;
    }

    if (command === 'submit') {
      const session = await Session.open({ casePath, stateDir });
      if (subcommand === 'probe') {
        const result = session.submitProbe({
          from: flags.from,
          to: flags.to,
          token: flags.token ?? null,
          window: parseWindow(flags.window),
          generation: flags.generation ?? 'p2',
        });
        await session.save();
        if (flags.json) {
          writeOut(JSON.stringify({ ok: true, applicationId: result.applicationId, token: result.token, window: result.window, correlation: result.correlation, proof: result.proof ? { pair: result.proof.pairKey, ok: result.proof.ok, losses: result.proof.losses } : null }, null, 2));
        } else {
          writeOut(`试测 ${result.applicationId} 已提交：token=${result.token} 时段[${result.window}]`);
          writeOut(`双向关联：${result.correlation?.ok ? '成立（同 token/源目反向/同时段/方向互补）' : '不成立'}${result.correlation?.blockers?.length ? '；阻断：' + result.correlation.blockers.join('、') : ''}`);
          writeOut(`证据端口对：${result.proof?.pairKey ?? '无'}（ok=${result.proof?.ok ?? 'n/a'}，损耗 ${JSON.stringify(result.proof?.losses ?? [])}）`);
          writeOut('用 `optical status` 核对；设备回报可用 `optical ingest` 进入。');
        }
        return 0;
      }

      if (subcommand === 'takeover') {
        const to = parsePair(flags.to);
        const from = parsePair(flags.from) ?? undefined;
        const result = session.submitTakeover({
          asset: flags.asset,
          to,
          from,
          releasePort: flags.releasePort ?? flags['release-port'] ?? null,
        });
        await session.save();
        const app = result.world.applicationsById.get(result.applicationId);
        const blocked = result.decision.verdict === 'block';
        if (flags.json) {
          writeOut(JSON.stringify({
            ok: !blocked,
            blocked,
            applicationId: result.applicationId,
            status: app.status,
            decision: result.decision,
          }, null, 2));
        } else {
          writeOut(`接管申请 ${result.applicationId}（${flags.asset} → ${to.join('-')}）：${result.decision.verdict}/${result.decision.code}`);
          for (const reason of result.decision.reasons ?? []) writeOut(`  阻断：${reason}`);
          for (const w of result.decision.warnings ?? []) writeOut(`  提示：${w}`);
          if (!blocked) {
            writeOut(`  本端合成光端已落位，申请状态=${app.status}；接收端实际 mount/detent 回报到达后才登记。`);
          }
          for (const alt of result.decision.alternatives ?? []) {
            writeOut(`  替代办法 [${alt.id}] ${alt.title}`);
            writeOut(`    ${alt.detail}`);
            for (const cmd of alt.commands ?? []) writeOut(`    $ ${cmd}`);
          }
        }
        return blocked ? 2 : 0;
      }

      if (subcommand === 'release') {
        const group = parsePair(flags.group) ?? undefined;
        const result = session.submitRelease({
          asset: flags.asset ?? null,
          port: flags.port ?? null,
          group,
        });
        await session.save();
        const app = result.world.applicationsById.get(result.applicationId);
        const blocked = result.gate.verdict === 'block';
        if (flags.json) {
          writeOut(JSON.stringify({ ok: !blocked, blocked, applicationId: result.applicationId, status: app.status, gate: result.gate }, null, 2));
        } else {
          writeOut(`还口申请 ${result.applicationId}（${flags.port ?? group?.join('-')}）：${result.gate.verdict}/${result.gate.code}`);
          writeOut(`  ${result.gate.reason}`);
          for (const f of result.gate.facts ?? []) writeOut(`  事实：${f}`);
          for (const req of result.gate.requiredBeforeRelease ?? []) writeOut(`  登记前需要：${req}`);
          for (const alt of result.gate.alternatives ?? []) {
            writeOut(`  办法 [${alt.id}] ${alt.title}`);
            writeOut(`    ${alt.detail}`);
            for (const cmd of alt.commands ?? []) writeOut(`    $ ${cmd}`);
          }
        }
        return blocked ? 2 : 0;
      }

      writeErr(`未知 submit 子命令：${subcommand}（支持 probe|takeover|release）`);
      return 1;
    }

    if (command === 'ingest') {
      const target = flags._[1];
      if (!target) {
        writeErr('用法：optical ingest <file.json | -> [--state DIR]');
        return 1;
      }
      const session = await Session.open({ casePath, stateDir });
      const text = target === '-' ? await readStdin() : await readFile(target, 'utf8');
      const payload = JSON.parse(text);
      const summary = session.ingestPayload(payload, { source: target === '-' ? 'stdin' : `file:${target}` });
      await session.save();
      if (flags.json) writeOut(JSON.stringify({ ok: true, ...summary }, null, 2));
      else writeOut(renderIngestSummary(summary) + ' 日志：' + session.logPath);
      return 0;
    }

    if (command === 'simulate') {
      const scenarioName = subcommand ?? 'danger';
      if (flags.json) {
        const results = scenarioName === 'all' ? await runAllScenarios() : [await runScenario(scenarioName)];
        writeOut(JSON.stringify(results.map((r) => ({
          name: r.name, title: r.title, ok: r.ok,
          checks: r.checks, steps: r.steps.map((s) => ({ n: s.n, title: s.title, detail: s.detail, data: s.data })),
          final: r.final,
        })), null, 2));
        return results.every((r) => r.ok) ? 0 : 1;
      }
      if (scenarioName === 'all') {
        const results = await runAllScenarios();
        for (const r of results) writeOut(renderScenario(r));
        return results.every((r) => r.ok) ? 0 : 1;
      }
      const result = await runScenario(scenarioName);
      writeOut(renderScenario(result));
      return result.ok ? 0 : 1;
    }

    writeErr(`未知命令：${command}。运行 optical --help 查看用法。`);
    return 1;
  } catch (error) {
    writeErr(`错误：${error.message}`);
    if (flags.json) writeOut(JSON.stringify({ ok: false, error: error.message }, null, 2));
    return 1;
  }
}
