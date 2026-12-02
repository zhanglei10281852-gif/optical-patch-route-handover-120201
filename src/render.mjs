// 终端中文报告渲染（纯函数，便于测试与 CLI 复用）。

import { pairKey } from './case.mjs';
import { explainLetterAcrossFaces } from './evidence.mjs';
import { preflightCaseRequests, rxVerificationOrder, spareRouteAdvice, verifyRoute } from './policy.mjs';

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    // 粗略的全角/CJK 宽度判定，足够终端表格对齐。
    w += code > 0x2e80 ? 2 : 1;
  }
  return w;
}

function pad(str, width) {
  const s = String(str);
  const gap = Math.max(0, width - displayWidth(s));
  return s + ' '.repeat(gap);
}

function table(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ''))),
  );
  const fmt = (row) => row.map((cell, i) => pad(cell ?? '', widths[i])).join('  ').trimEnd();
  return [fmt(headers), widths.map((w) => '─'.repeat(w)).join('──') , ...rows.map(fmt)].join('\n');
}

const OK = '✓';
const NO = '✗';
const WAIT = '…';

export function renderAnalysis(world) {
  const out = [];
  const push = (...lines) => out.push(...lines);

  push('════════════════════════════════════════════════════════');
  push(' 无源光路配线 · 闭环对测与接管 —— 开案路径解释');
  push('════════════════════════════════════════════════════════');
  push('资料：inputs/case.json（离线合成光端与事件，无真实网络事务）');
  push('');

  // 1) 两端序号与面向
  push('【1】两端序号与面向（编号与面向分别给出）');
  const portRows = Object.entries(world.portStatus).map(([p, s]) => [
    p,
    s.occupied ? `占用：${s.owner?.asset}（${s.owner?.groupId}）` : '空闲',
  ]);
  push(table(['端口', '台账状态'], portRows));
  push('');
  push('字母在两个面的槽位映射（镜像装配后同一字母可能指另一分支）：');
  for (const letter of ['A', 'B']) {
    const m = explainLetterAcrossFaces(world.labels, letter, world.caseData?.faces ?? null);
    push(
      `  字母 ${letter}：本地面 faceA → 槽 ${m.nearFace?.slot} = ${m.nearFace?.port ?? '?'}；` +
        `远端面 faceB → 槽 ${m.farFace?.slot} = ${m.farFace?.port ?? '?'}；` +
        (m.sameBranch ? '两端指向同一端口排。' : '⚠ 同一字母在两端指向不同实际分支。'),
    );
  }
  push('');

  // 2) 选择器实际停位 / 掉线与命令
  push('【2】选择器实际停位、命令回执与设备在线');
  for (const side of ['near', 'far']) {
    const s = world.selector[side];
    const cur = s.current
      ? `detent 实际停位 ${s.current.letter} / 代次 ${s.current.generation} / t=${s.current.at}`
      : '没有 detent 实际停位事实';
    const ack = s.latestAck
      ? `chooseAck 回执 ${s.latestAck.letter}/${s.latestAck.generation}@${s.latestAck.at}（${s.ackConfirmed ? '已被 detent 确认' : '未被 detent 确认，不等于切换发生'}）`
      : '无 chooseAck';
    const ep = world.endpoints[side];
    push(`  ${side} 端：${cur}`);
    push(`           ${ack}`);
    push(`           设备通道：${ep.online ? '在线/有回报' : `掉线（最近 peerLost@${ep.lastLoss?.at ?? '?'}）`}`);
    for (const stale of s.staleLate) {
      push(`           ${NO} 迟到旧停位 detent ${stale.letter}/${stale.generation}@${stale.at} 已被现行代次事实取代，不回退状态`);
    }
  }
  push('');

  // 3) 发光标记与接收读回：双向关联
  push('【3】发光标记（probe 源）与接收读回 —— 同次测量才是双向证据');
  const probeRows = [];
  for (const report of world.evidence.reports) {
    const validProof = report.proofs[0];
    if (validProof) {
      probeRows.push([
        report.token,
        report.records.map((r) => `${r.from}→${r.to}/${r.direction}/${r.generation}/窗[${r.window}]/${r.loss ?? '无读回'}`).join('；'),
        `${OK} 双向成立（${validProof.pairKey}，损耗 ${validProof.losses.join('/')}）`,
      ]);
    } else {
      const reasons = report.records
        .map((r) => `${r.from}→${r.to} ${r.direction} 窗[${r.window}] ${r.generation} 损耗${r.loss ?? '无'}`)
        .join('；');
      const blocker = report.singles[0]?.reason ?? '双头不能关联';
      probeRows.push([report.token, reasons, `${NO} 非双向证据：${blocker}`]);
    }
  }
  push(table(['token', '头记录（源→目的/方向/代次/时段/损耗）', '关联结论'], probeRows));
  push('');
  push(`  有效双向证据端口对：${[...world.evidence.proofByPair.keys()].join('、') || '无'}`);
  const rxOrder = rxVerificationOrder(world);
  if (rxOrder.length) {
    push('  备用 RX 分时验证顺序（单口容量 1，探测时段互不重叠）：');
    for (const r of rxOrder) {
      push(`    #${r.rank} ${r.token} ${r.pair.join('↔')} 窗[${r.window.join(',')}] 损耗 ${r.loss.join('/')} ↔ 资产提示 ${r.assetHint ?? '未对应'}`);
    }
  }
  push('');

  // 4) 候选连法
  push('【4】候选布线图与镜像装配结论');
  for (const c of world.diagrams) {
    push(`  ${c.status === 'contradicted' ? NO : OK} 候选 ${c.id}：${c.routes.map((r) => r.join('↔')).join('，')} —— ${c.status}`);
    for (const x of c.contradictions) push(`      ${NO} ${x.reason}`);
    for (const x of c.supports) push(`      ${OK} 支持证据 ${x.pair}（${x.token}）`);
  }
  push(`  综合映射状态：${world.mapping.mappingStatus}${world.localArt?.mode ? `（资料 localArt.mode=${world.localArt.mode}）` : ''}`);
  if (world.mapping.mappingStatus === 'ambiguous') {
    push('  → 部分观测不足以排除 direct/mirrored；系统不凭字母推断动作，已确认的隔离线路继续经营。');
  }
  push('');

  // 5) 资产经营
  push('【5】展架资产与当前经营线路');
  const assetRows = [];
  for (const [id, a] of Object.entries(world.assets)) {
    const live = world.activeGroups.filter((g) => g.asset === id).map((g) => `${g.ports.join('-')}(${Object.keys(g.ends).join('/')})`);
    assetRows.push([
      id,
      a.uses ? `在用 ${a.uses.join('-')}` : '—',
      a.wants ? `想要 ${a.wants.join('-')}` : '—',
      a.backup ? `备用 ${a.backup.join('-')}` : '—',
      live.join('；') || '无 mount 组',
    ]);
  }
  push(table(['展架', 'uses 在用', 'wants 目标', 'backup 备用', '台账实接组'], assetRows));
  push('');

  // 6) 资料自带申请预审
  push('【6】资料内申请（requests）的开案预审');
  const preflight = preflightCaseRequests(world);
  for (const item of preflight) {
    const d = item.decision;
    const mark = d.verdict === 'block' ? NO : d.verdict === 'free' ? OK : WAIT;
    push(`  ${mark} [${item.kind}] ${item.label} → ${d.verdict} / ${d.code}`);
    if (d.reason) push(`      ${d.reason}`);
    if (item.spare?.advice) push(`      RX 处境：${item.spare.advice}（建议 ${item.spare.recommendation}）`);
    for (const r of d.reasons ?? []) push(`      原因：${r}`);
    for (const w of d.warnings ?? []) push(`      提示：${w}`);
    for (const alt of d.alternatives ?? []) {
      push(`      替代办法 [${alt.id}] ${alt.title}`);
      push(`        ${alt.detail}`);
      for (const cmd of alt.commands ?? []) push(`        $ ${cmd}`);
    }
  }
  push('');
  push('【7】可执行的联调入口');
  push('  optical status --json                 核对各路由接成功还是仍等另一端');
  push('  optical simulate danger               回放完整危险还口阻断→双端接管闭环');
  push('  optical submit probe --from L1 --to R1 --token t4');
  push('  optical submit takeover --asset display1 --to L0-RX --release-port R0');
  push('  optical ingest <设备回报或新布线图.json>');
  return out.join('\n');
}

export function renderStatus(world, focus = null) {
  const out = [];
  const push = (...lines) => out.push(...lines);
  push('════════ 线路与申请核对（使用方验收视图）════════');

  if (focus?.asset || focus?.pair) {
    const v = verifyRoute(world, focus);
    push(renderVerdict(v));
    const pair = focus.pair ?? world.assets[focus.asset]?.backup ?? world.assets[focus.asset]?.uses;
    if (pair?.includes('RX') && v.verdict !== 'connected-confirmed') {
      const advice = spareRouteAdvice(world, { asset: focus.asset, pair });
      push('');
      push(`RX 备用口调度：${advice.advice}`);
      push(`  等待=${advice.wait}；建议=${advice.recommendation}`);
      for (const r of advice.waitReasons) push(`  · ${r}`);
    } else if (pair?.includes('RX')) {
      const advice = spareRouteAdvice(world, { asset: focus.asset, pair });
      push('');
      push(`RX 备用口调度：${advice.advice}（建议=${advice.recommendation}）`);
    }
  } else {
    for (const [id, asset] of Object.entries(world.assets)) {
      // 优先展示该资产台账上最新的 active 实接组（接管后可能已迁到新对）。
      const activeGroup = world.activeGroups.filter((g) => g.asset === id).at(-1);
      const target = activeGroup?.ports ?? asset.wants ?? asset.uses;
      const v = verifyRoute(world, { asset: id, pair: target });
      push(renderVerdict(v));
    }
    push('');
    push('申请台账：');
    if (!world.applications.length) push('  （本会话尚无技师提交的申请；analyze 展示资料预审）');
    for (const app of world.applications) {
      const last = app.decisions.at(-1);
      push(`  · ${app.id} [${app.type}] ${JSON.stringify(app.request)} → ${app.status}${last ? `（${last.verdict}/${last.code}）` : ''}`);
    }
  }

  push('');
  push('端口台账：');
  for (const [p, s] of Object.entries(world.portStatus)) {
    push(`  ${pad(p, 4)} ${s.occupied ? `占用 ${s.owner?.asset} @ ${s.owner?.groupId}` : '空闲'}`);
  }
  push('');
  push(`选择器：near=${world.selector.near.current ? `${world.selector.near.current.letter}/${world.selector.near.current.generation}` : '无 detent'}；` +
    `far=${world.selector.far.current ? `${world.selector.far.current.letter}/${world.selector.far.current.generation}` : '无 detent'}`);
  return out.join('\n');
}

function renderVerdict(v) {
  const icon = v.success === true ? OK : v.success === false ? NO : WAIT;
  const lines = [`${icon} ${v.route?.asset ? v.route.asset + ' ' : ''}${v.route?.pair ? v.route.pair.join('↔') : ''} —— ${verdictText(v.verdict)}`];
  if (v.reason) lines.push(`    ${v.reason}`);
  if (v.dependsOnOtherEnd) lines.push('    仍依赖另一端动作：是（以两端实际落位回报为准）');
  if (v.confirmation) {
    lines.push(`    落位回执：local=${v.confirmation.local ? `@${v.confirmation.local.at}` : '无'}，peer=${v.confirmation.peer ? `@${v.confirmation.peer.at}` : '无'}`);
  }
  return lines.join('\n');
}

function verdictText(verdict) {
  return {
    'connected-confirmed': '接成功：两端实际落位已登记',
    'pending-other-end': '接管在途：仍缺另一端确认',
    'awaiting-peer': '接管在途：等待接收端确认',
    'awaiting-local': '接管在途：等待本端确认',
    'registered': '已登记（两端确认）',
    'tested-not-taken-over': '试测通过但尚未接手（无实接登记）',
    'unproven-single-head': '证据不足：只有单向/异次读回',
    'unproven': '尚未证实',
    'blocked': '申请被安全闸门挡住',
    'blocked-occupied': '端口对被其他在营展架占用，需等待归还',
    'release-blocked': '还口被挡：旧口未证实无人使用',
    'released-confirmed': '还口成功：park 回报已登记',
    'parked-released': '旧组已 park 归还，该端口对退出服务',
    'release-pending-return': '还口在途：等待 park 回报',
    'probe-completed': '试测完成',
    'command-recorded': '命令已记录，落位待回报',
    unknown: '无法判定',
  }[verdict] ?? verdict;
}

export function renderScenario(result) {
  const out = [];
  const push = (...lines) => out.push(...lines);
  push('════════ 本地联调剧本：' + result.title + '（' + result.name + '）════════');
  for (const s of result.steps) {
    push(`\n[步骤 ${s.n}] ${s.title}`);
    if (s.detail) push(`  ${s.detail}`);
    if (s.data !== undefined && s.data !== null && Object.keys(s.data).length) {
      push(`  数据：${JSON.stringify(s.data, null, 0)}`);
    }
  }
  push('\n──────── 断言 ────────');
  for (const c of result.checks) {
    push(`${c.ok ? OK : NO} ${c.name}${c.detail ? ` —— ${c.detail}` : ''}`);
  }
  push(`\n结果：${result.ok ? '全部通过 ✓' : '存在失败 ✗'}（${result.checks.filter((c) => c.ok).length}/${result.checks.length}）`);
  push('最终台账：' + JSON.stringify(result.final));
  return out.join('\n');
}

export function renderIngestSummary(summary) {
  return `已导入：布线图 ${summary.diagrams.join(', ') || '无'}；事件 ${summary.events} 条。`;
}

export { pairKey };
