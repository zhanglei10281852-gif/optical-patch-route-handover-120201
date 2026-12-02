// 分支剧本：把 inputs/case.json 中的 controls（互为分支的设备回报）与任务说明中的
// 危险序列编排成可执行、可断言的本地联调剧本。simulate 命令、npm run demo 与测试共用。

import { loadCase, normalizeEvent } from './case.mjs';
import { Session } from './session.mjs';
import { spareRouteAdvice, checkTakeover, checkRelease, verifyRoute } from './policy.mjs';

function makeChecks() {
  const checks = [];
  return {
    add(name, ok, detail = '') {
      checks.push({ name, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    },
    list: checks,
    get allOk() {
      return checks.every((c) => c.ok);
    },
  };
}

function step(steps, title, detail = '', data = undefined) {
  const s = { n: steps.length + 1, title, detail, data };
  steps.push(s);
  return s;
}

// 注入资料 controls 中的一条紧凑控制事件，并标注它来自哪一端的设备回报。
function injectControl(session, control, { end = 'peer', source = 'peer-device-report' } = {}) {
  const ev = normalizeEvent(control, { source });
  return session.append({ ...ev, end, source });
}

export async function runDangerScenario({ caseData = null } = {}) {
  const data = caseData ?? (await loadCase());
  const session = new Session({ caseData: data });
  const steps = [];
  const checks = makeChecks();

  // 1) 开案：证据与歧义现状。
  const w0 = session.world();
  step(steps, '开案归约：只读资料中的历史与观测', 't1 双头跨时段/跨代次；t2、t3 为同时段双向证据；镜像连法保持歧义。', {
    mapping: w0.mapping.mappingStatus,
    selectorNear: w0.selector.near.current && { letter: w0.selector.near.current.letter, generation: w0.selector.near.current.generation, at: w0.selector.near.current.at },
  });
  const t1 = w0.evidence.reports.find((r) => r.token === 't1');
  checks.add('t1 不能作为双向证据（时段不符）', t1?.pairs.length === 0 && t1.records.length === 2,
    t1 ? t1.singles?.length ?? 0 : 'missing t1');
  checks.add('t2 L1↔RX 双向确认', Boolean(w0.evidence.proofByPair.get('L1~RX')?.ok));
  checks.add('t3 L0↔RX 双向确认', Boolean(w0.evidence.proofByPair.get('L0~RX')?.ok));
  checks.add('direct/mirrored 均未被硬证据排除', w0.mapping.mappingStatus === 'ambiguous' && w0.mapping.evaluated.every((c) => c.status === 'consistent'));
  checks.add('近端选择器现行停位为 B / p2（detent 而非 chooseAck）',
    w0.selector.near.current?.letter === 'B' && w0.selector.near.current?.generation === 'p2' && w0.selector.near.ackConfirmed);
  checks.add('display1 已在 L0-R0 实物占用且在营',
    w0.portStatus.R0.occupied && w0.portStatus.R0.owner?.asset === 'display1' && w0.assets.display1.uses.join('-') === 'L0-R0');

  // 2) 技师查询“另一路”：d1 的 L0-RX（t3，后验证）该等待还是可走原路。
  const advice = spareRouteAdvice(w0, { asset: 'display1', pair: ['L0', 'RX'] });
  step(steps, '查询 display1 备用路 L0↔RX 的处境',
    `t3 是第 ${advice.myVerification?.rank} 个验证的 RX 路；系统建议：${advice.advice}`, advice);
  checks.add('t3 被识别为第二验证的 RX 路', advice.myVerification?.rank === 2 && advice.myVerification.token === 't3');
  checks.add('识别出更早的 t2 / display2 L1-RX 尚未接手', advice.wait && advice.waitReasons.some((r) => r.includes('t2') && r.includes('display2')));
  checks.add('display1 原 L0-R0 是两端确认的在营线路', advice.originalPath?.verdict === 'connected-confirmed');
  checks.add('结论为可从原路继续（continue-original）', advice.recommendation === 'continue-original');

  // 3) 技师仍启动 d1 接管（申请被接受，合成本端落位，接收端未确认）。
  const takeover = session.submitTakeover({ asset: 'display1', to: ['L0', 'RX'], from: ['L0', 'R0'], releasePort: 'R0' });
  const w1 = takeover.world;
  const toApp = w1.applicationsById.get(takeover.applicationId);
  step(steps, '提交接管 display1：L0-R0 → L0-RX',
    `申请 ${takeover.applicationId} 通过闸门；合成光端回传本端 local mount；状态 ${toApp.status}，等待接收端。`,
    { decision: takeover.decision.code, status: toApp.status });
  checks.add('接管申请被接受', takeover.decision.verdict === 'accept');
  checks.add('本端落位后申请为 awaiting-peer', toApp.status === 'awaiting-peer' && Boolean(toApp.confirmation.local) && !toApp.confirmation.peer);
  checks.add('新组 L0-RX 已在台账挂接（RX 容量被本端动作占用）', w1.portStatus.RX.occupied && w1.portStatus.RX.owner?.asset === 'display1');
  checks.add('旧组 L0-R0 仍 active，R0 仍被在用线路占用', w1.portStatus.R0.occupied && w1.activeGroups.some((g) => g.id === 'display1@L0~R0'));

  // 4) 接收端未确认时，操作人员申请把旧口 R0 腾给另一个展架 —— 必须挡住。
  const release = session.submitRelease({ asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  const rlApp = release.world.applicationsById.get(release.applicationId);
  step(steps, '趁接收端未确认申请还旧口 R0（给另一个展架）',
    `申请 ${release.applicationId} 被闸门挡住：${release.gate.reason}`, release.gate);
  checks.add('还口被阻断（OLD_PORT_STILL_LIVE）', release.gate.verdict === 'block' && release.gate.code === 'OLD_PORT_STILL_LIVE');
  checks.add('被挡申请留痕为 blocked 且未发出 park/拆除命令', rlApp.status === 'blocked' && !session.events.some((e) => e.kind === 'park'));
  const altIds = release.gate.alternatives.map((a) => a.id);
  checks.add('给出“保持原路”办法', altIds.includes('keep-live-path'));
  checks.add('给出“不抢同一口”的第二排 L1-R1 办法', altIds.includes('use-disjoint-row'));
  checks.add('给出“确认后按 park 再还口”的合规路径', altIds.includes('wait-gated-return'));

  // 5) 设备回报进入：接收端确认 d1 新路（controls.peerReadyDisplay1 分支事件）。
  injectControl(session, data.controls.peerReadyDisplay1, { end: 'peer' });
  const w2 = session.world();
  const toApp2 = w2.applicationsById.get(takeover.applicationId);
  step(steps, '设备回报：peerReadyDisplay1（接收端 mount L0-RX @7）',
    '两端实际落位齐备，接管登记成功；但旧组尚未 park，R0 台账上仍占用。', { status: toApp2.status });
  checks.add('接收端回报后接管登记为 registered', toApp2.status === 'registered' && Boolean(toApp2.confirmation.peer));
  checks.add('验收核对 d1 L0-RX 为 connected-confirmed',
    (() => {
      const v = verifyRoute(w2, { asset: 'display1', pair: ['L0', 'RX'] });
      return v.verdict === 'connected-confirmed' && v.success === true;
    })());
  checks.add('旧组未 park 前 R0 仍占用', w2.portStatus.R0.occupied);

  // 6) 旧组归还回报（controls.peerPark）。
  injectControl(session, data.controls.peerPark, { end: 'peer' });
  const w3 = session.world();
  const oldGroup = w3.groupMap.get('display1@L0~R0');
  step(steps, '设备回报：peerPark（park display1 L0-R0 @8）',
    'park 只确认所列 L0/R0 组归还；R0 空闲，L0 被新组 L0-RX 继续占用，RX 不受 park 影响。',
    { oldState: oldGroup.state, releases: oldGroup.portReleases });
  checks.add('旧组状态 parked', oldGroup.state === 'parked');
  checks.add('R0 确认为空闲', w3.portStatus.R0.occupied === false);
  checks.add('L0 仍由新接管组占用（不被 park 误清）', w3.portStatus.L0.occupied && w3.portStatus.L0.owner?.groupId === 'display1@L0~RX');
  checks.add('RX 仍属 display1 新线路（park 不扩大范围）', w3.portStatus.RX.occupied && w3.portStatus.RX.owner?.groupId === 'display1@L0~RX');

  // 7) 重新提交还口：与既有 park 对账后登记完成。
  const release2 = session.submitRelease({ asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  const rl2 = release2.world.applicationsById.get(release2.applicationId);
  step(steps, '确认齐备后重新提交还口 R0',
    `闸门结论 ${release2.gate.code}；申请 ${release2.applicationId} 状态 ${rl2.status}。`, release2.gate);
  checks.add('再次还口判定为 free（OLD_GROUP_PARKED）', release2.gate.verdict === 'free');
  checks.add('还口申请按 park 事实登记 registered', rl2.status === 'registered');

  // 8) 不抢同一口的办法：第二排先做新的同测量试测，再提交接管（不触 R0）。
  const probe = session.submitProbe({ from: 'L1', to: 'R1', token: 't4', window: [9, 10] });
  const w4 = probe.world;
  step(steps, '替代办法落地：对第二排 L1↔R1 做新的双头试测（t4）',
    `t4 同 token/同时段/反向互补，双向关联 ${probe.correlation?.ok ? '成立' : '不成立'}；随后可对 display3 提交不经过 R0 的接管。`,
    { token: probe.token, correlationOk: probe.correlation?.ok, mapping: w4.mapping.mappingStatus });
  checks.add('新试测 t4 构成有效双向证据', probe.correlation?.ok === true && probe.proof?.ok === true);
  const altTakeover = checkTakeover(w4, { asset: 'display3', to: ['L1', 'R1'] });
  checks.add('display3 走 L1-R1 不与在用口冲突，接管可提交', altTakeover.verdict === 'accept');
  checks.add('新硬证据可把 direct 连法与 mirrored 区分开（项目具备后续消解能力）', w4.mapping.mappingStatus === 'resolved-direct');

  // 9) 迟到的旧代次停位不得回退现行事实。
  injectControl(session, data.controls.late, { source: 'late-arrival-report' });
  const w5 = session.world();
  step(steps, '迟到事件：controls.late（detent near A p1 @2）',
    '旧代次 p1 的 A 停位晚到，只入审计历史；现行停位仍是 p2/B。', {});
  checks.add('迟到 p1/A 不改变现行停位', w5.selector.near.current?.letter === 'B' && w5.selector.near.current?.generation === 'p2');
  checks.add('迟到事件被标记为被取代的旧停位', w5.selector.near.staleLate.some((d) => d.letter === 'A' && d.generation === 'p1'));

  // 10) 事件日志可回放，下一位技师拿到同样确认过的事实。
  const replay = new Session({ caseData: data });
  replay.events = JSON.parse(JSON.stringify(session.events));
  const w6 = replay.world();
  checks.add('日志回放得到相同登记状态',
    w6.applicationsById.get(takeover.applicationId)?.status === 'registered' &&
    w6.portStatus.R0.occupied === false &&
    w6.selector.near.current?.letter === 'B');

  return {
    name: 'danger',
    title: '危险还口阻断与双端接管闭环',
    ok: checks.allOk,
    steps,
    checks: checks.list,
    final: summarizeWorld(w5),
    session,
  };
}

export async function runD2BranchScenario({ caseData = null } = {}) {
  const data = caseData ?? (await loadCase());
  const session = new Session({ caseData: data });
  const steps = [];
  const checks = makeChecks();

  const w0 = session.world();
  const advice = spareRouteAdvice(w0, { asset: 'display2', pair: ['L1', 'RX'] });
  step(steps, '分支 B：先验证的 display2 备用路 L1-RX（t2）申请接管',
    `t2 排名第 1；建议：${advice.advice}`, advice);
  checks.add('display2 L1-RX 是第一验证路且无更早排队', advice.myVerification?.rank === 1 && advice.wait === false);

  const to = session.submitTakeover({ asset: 'display2', to: ['L1', 'RX'], from: ['L1', 'R1'] });
  const app = to.world.applicationsById.get(to.applicationId);
  checks.add('d2 接管接受并等待接收端', to.decision.verdict === 'accept' && app.status === 'awaiting-peer');

  injectControl(session, data.controls.peerReady, { end: 'peer' });
  // 本分支使用 peerReady（mount display2 L1-RX @7），与 danger 分支的
  // peerReadyDisplay1（mount display1 L0-RX）是资料声明的互斥分支。
  const w1 = session.world();
  const app2 = w1.applicationsById.get(to.applicationId);
  step(steps, '设备回报：peerReady（mount display2 L1-RX @7）', '第一路完成两端登记，RX 由 display2 实接。', { status: app2.status });
  checks.add('display2 L1-RX 登记成功', app2.status === 'registered');
  checks.add('RX 容量被 display2 占用', w1.portStatus.RX.owner?.asset === 'display2');

  // 另一路（d1 L0-RX）再申请时必须被容量闸门挡住，并建议回原路。
  const blocked = checkTakeover(w1, { asset: 'display1', to: ['L0', 'RX'], from: ['L0', 'R0'] });
  step(steps, '此时 display1 再申请 RX：单备用口容量冲突', blocked.reasons.join('；'), blocked);
  checks.add('第二路 RX 接管被阻断（SPARE_RX）', blocked.verdict === 'block' && blocked.code === 'TAKEOVER_TARGET_CONTENDED' && blocked.reasons.some((r) => r.includes('RX')));
  const adviceD1 = spareRouteAdvice(w1, { asset: 'display1', pair: ['L0', 'RX'] });
  checks.add('系统建议 display1 从原 L0-R0 继续', adviceD1.recommendation === 'continue-original' && adviceD1.originalPath?.verdict === 'connected-confirmed');

  // 本分支没有 d1 的 peerReadyDisplay1 / peerPark，R0 仍受保护。
  const rel = checkRelease(w1, { asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  checks.add('d1 旧口 R0 在本分支仍被挡', rel.verdict === 'block' && rel.code === 'OLD_PORT_STILL_LIVE');

  injectControl(session, data.controls.late, { source: 'late-arrival-report' });
  checks.add('分支 B 同样忽略迟到旧停位', session.world().selector.near.current?.letter === 'B');

  return {
    name: 'd2-branch',
    title: '分支 B：先验证路先接手，另一路回原路',
    ok: checks.allOk,
    steps,
    checks: checks.list,
    final: summarizeWorld(session.world()),
    session,
  };
}

export async function runSelectOfflineScenario({ caseData = null } = {}) {
  const data = caseData ?? (await loadCase());
  const session = new Session({ caseData: data });
  const steps = [];
  const checks = makeChecks();

  // 远端设备掉线期间收到选择命令：只有 chooseAck，没有 detent。
  const { ack, detent } = session.endpoint.selectCommand({ side: 'far', letter: 'B', generation: 'p2', at: 9, online: false });
  session.append(ack);
  step(steps, '远端掉线时收到 far→B 选择命令回执', 'chooseAck 只是命令回执；无 detent，停位不得视为已切换。', { ack });
  let w = session.world();
  checks.add('掉线期间没有 detent，远端现行停位为空', w.selector.far.current === null);
  checks.add('chooseAck 未被 detent 确认', w.selector.far.ackConfirmed === false);

  // 设备恢复后真实停位回报到达。
  const realDetent = { kind: 'detent', side: 'far', letter: 'B', generation: 'p2', at: 10, end: 'far', source: 'device-report' };
  session.append(realDetent);
  w = session.world();
  step(steps, '设备回报 far detent B/p2 @10', '实际落位到达后，选择事实才成立，下一位技师可据此经营。', { current: w.selector.far.current });
  checks.add('detent 到达后远端停位确认为 B/p2', w.selector.far.current?.letter === 'B' && w.selector.far.ackConfirmed === true);

  return {
    name: 'select-offline',
    title: '掉线命令不等于切换：以 detent 为准并可交接',
    ok: checks.allOk,
    steps,
    checks: checks.list,
    final: summarizeWorld(w),
    session,
  };
}

function summarizeWorld(w) {
  return {
    mapping: w.mapping.mappingStatus,
    selectorNear: w.selector.near.current && `${w.selector.near.current.letter}/${w.selector.near.current.generation}`,
    ports: Object.fromEntries(Object.entries(w.portStatus).map(([p, s]) => [p, s.occupied ? s.owner?.asset ?? 'occupied' : 'free'])),
    applications: w.applications.map((a) => ({ id: a.id, type: a.type, status: a.status })),
    proofs: w.evidence.proofs.map((p) => ({ token: p.token, pair: p.pairKey, ok: p.ok })),
  };
}

export async function runScenario(name, options = {}) {
  if (name === 'danger') return runDangerScenario(options);
  if (name === 'd2-branch') return runD2BranchScenario(options);
  if (name === 'select-offline') return runSelectOfflineScenario(options);
  throw new Error(`未知剧本：${name}（可选 danger / d2-branch / select-offline / all）`);
}

export async function runAllScenarios(options = {}) {
  const danger = await runDangerScenario(options);
  const d2 = await runD2BranchScenario(options);
  const offline = await runSelectOfflineScenario(options);
  return [danger, d2, offline];
}
