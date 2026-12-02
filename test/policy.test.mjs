import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCase } from '../src/case.mjs';
import { buildWorld } from '../src/world.mjs';
import {
  checkRelease,
  checkTakeover,
  spareRouteAdvice,
  verifyRoute,
  preflightCaseRequests,
  rxVerificationOrder,
} from '../src/policy.mjs';

const caseData = await loadCase();
const base = () => buildWorld(caseData, []);

const takeoverAppEvents = (statusStage) => {
  // statusStage: 'local' | 'peer'
  const events = [
    { kind: 'application', id: 'TO-1', appType: 'takeover', at: 7, actor: 'tech',
      request: { asset: 'display1', to: ['L0', 'RX'], from: ['L0', 'R0'], releasePort: 'R0' } },
    { kind: 'decision', applicationId: 'TO-1', verdict: 'accepted', code: 'TAKEOVER_ACCEPTED', at: 7 },
    { kind: 'mount', asset: 'display1', ports: ['L0', 'RX'], at: 7, end: 'local' },
  ];
  if (statusStage === 'peer') {
    events.push({ kind: 'mount', asset: 'display1', ports: ['L0', 'RX'], at: 7, end: 'peer' });
  }
  return events;
};

test('基线：R0 是在营 display1 的实物占用，还口直接阻断并给出三类办法', () => {
  const gate = checkRelease(base(), { asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  assert.equal(gate.verdict, 'block');
  assert.equal(gate.code, 'OLD_PORT_STILL_LIVE');
  assert.match(gate.reason, /在用光路/);
  assert.ok(gate.facts.some((f) => f.includes('mount') && f.includes('L0, R0')));
  const ids = gate.alternatives.map((a) => a.id);
  assert.deepEqual(ids.sort(), ['keep-live-path', 'use-disjoint-row', 'wait-gated-return'].sort());
  const disjoint = gate.alternatives.find((a) => a.id === 'use-disjoint-row');
  assert.match(disjoint.title + disjoint.detail, /L1↔R1/);
  assert.ok(disjoint.commands.some((c) => c.includes('submit probe --from L1 --to R1')));
});

test('接管已启动但接收端未确认时，R0 仍被挡（危险序列核心）', () => {
  const w = buildWorld(caseData, takeoverAppEvents('local'));
  const app = w.applicationsById.get('TO-1');
  assert.equal(app.status, 'awaiting-peer');
  const gate = checkRelease(w, { asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  assert.equal(gate.verdict, 'block');
  assert.equal(gate.code, 'OLD_PORT_STILL_LIVE');
  assert.ok(gate.requiredBeforeRelease.some((r) => r.includes('两端实际落位')));
});

test('新路双端确认后、旧组 park 前：还口可执行但端口仍登记占用（ready-to-return）', () => {
  const w = buildWorld(caseData, takeoverAppEvents('peer'));
  assert.equal(w.applicationsById.get('TO-1').status, 'registered');
  const gate = checkRelease(w, { asset: 'display1', port: 'R0' });
  assert.equal(gate.verdict, 'ready-to-return');
  assert.equal(gate.code, 'REPLACEMENT_CONFIRMED_AWAIT_PARK');
  assert.equal(w.portStatus.R0.occupied, true);
});

test('旧组 park 回报后：R0 判定空闲；按 port+group 核对得到 OLD_GROUP_PARKED', () => {
  const w = buildWorld(caseData, [
    ...takeoverAppEvents('peer'),
    { kind: 'park', asset: 'display1', ports: ['L0', 'R0'], at: 8, end: 'peer' },
  ]);
  assert.equal(checkRelease(w, { asset: 'display1', port: 'R0' }).verdict, 'free');
  const groupGate = checkRelease(w, { asset: 'display1', port: 'R0', ports: ['L0', 'R0'] });
  assert.equal(groupGate.code, 'OLD_GROUP_PARKED');
  assert.match(groupGate.reason, /park/);

  // 反过来：若申请要把整组 [L0,R0] 都腾退（不指定 R0），L0 仍被新组 L0-RX 经营，
  // 系统必须继续挡住，不能因旧组 park 就误清 L0。
  const wholeGroup = checkRelease(w, { asset: 'display1', ports: ['L0', 'R0'] });
  assert.equal(wholeGroup.verdict, 'block');
  assert.equal(wholeGroup.code, 'OLD_PORT_STILL_LIVE');
  assert.ok(wholeGroup.facts.some((f) => f.includes('display1 占用 [L0, RX]')));
});

test('基线接管 d1→L0-RX 可受理，但带 RX 排队与镜像歧义警告，并建议保留原路', () => {
  const decision = checkTakeover(base(), { asset: 'display1', to: ['L0', 'RX'], from: ['L0', 'R0'], releasePort: 'R0' });
  assert.equal(decision.verdict, 'accept');
  assert.ok(decision.warnings.some((w) => w.includes('t2') && w.includes('display2')));
  assert.ok(decision.warnings.some((w) => w.includes('mirrored-unclear')));
  assert.ok(decision.alternatives.some((a) => a.id === 'keep-original'));
  assert.deepEqual(decision.staging.requiredReceipts, ['local-placement', 'peer-placement']);
});

test('RX 已被另一展架实接时，第二路 RX 接管被容量闸门阻断', () => {
  const w = buildWorld(caseData, [
    { kind: 'application', id: 'TO-2', appType: 'takeover', at: 7, request: { asset: 'display2', to: ['L1', 'RX'] } },
    { kind: 'decision', applicationId: 'TO-2', verdict: 'accepted', code: 'TAKEOVER_ACCEPTED' },
    { kind: 'mount', asset: 'display2', ports: ['L1', 'RX'], at: 7, end: 'local' },
    { kind: 'mount', asset: 'display2', ports: ['L1', 'RX'], at: 7, end: 'peer' },
  ]);
  const decision = checkTakeover(w, { asset: 'display1', to: ['L0', 'RX'] });
  assert.equal(decision.verdict, 'block');
  assert.equal(decision.code, 'TAKEOVER_TARGET_CONTENDED');
  assert.ok(decision.reasons.some((r) => r.includes('RX') && r.includes('display2')));
});

test('向在营 display1 的 R0 挂接新展架会被目标口占用阻断', () => {
  const decision = checkTakeover(base(), { asset: 'display3', to: ['L0', 'R0'] });
  assert.equal(decision.verdict, 'block');
  assert.ok(decision.reasons.some((r) => r.includes('R0') && r.includes('display1')));
});

test('畸形接管请求被拒绝', () => {
  assert.equal(checkTakeover(base(), { asset: 'x', to: ['L0'] }).code, 'BAD_REQUEST');
  assert.equal(checkRelease(base(), {}).code, 'BAD_REQUEST');
});

test('RX 验证顺序与 wait/continue-original 查询', () => {
  const w = base();
  const order = rxVerificationOrder(w);
  assert.deepEqual(order.map((r) => r.token), ['t2', 't3']);
  assert.deepEqual(order.map((r) => r.assetHint), ['display2', 'display1']);

  const d1 = spareRouteAdvice(w, { asset: 'display1', pair: ['L0', 'RX'] });
  assert.equal(d1.myVerification.rank, 2);
  assert.equal(d1.wait, true);
  assert.equal(d1.recommendation, 'continue-original');
  assert.equal(d1.originalPath.verdict, 'connected-confirmed');

  const d2 = spareRouteAdvice(w, { asset: 'display2', pair: ['L1', 'RX'] });
  assert.equal(d2.myVerification.rank, 1);
  assert.equal(d2.wait, false);
  assert.equal(d2.recommendation, 'rx-available');
});

test('验收核对：d1 原路成功；d2 主路只有异次单头；d2 备用路试测未接手', () => {
  const w = base();
  const live = verifyRoute(w, { asset: 'display1', pair: ['L0', 'R0'] });
  assert.equal(live.verdict, 'connected-confirmed');
  assert.equal(live.success, true);

  const primary = verifyRoute(w, { asset: 'display2', pair: ['L1', 'R1'] });
  assert.equal(primary.verdict, 'unproven-single-head');
  assert.equal(primary.success, false);
  assert.equal(primary.dependsOnOtherEnd, true);

  const backup = verifyRoute(w, { asset: 'display2', pair: ['L1', 'RX'] });
  assert.equal(backup.verdict, 'tested-not-taken-over');
  assert.equal(backup.dependsOnOtherEnd, true);

  // display3 想要的 L0-R0 正被在营 display1 占用：不能把别人的成功路线算成它接成功。
  const d3 = verifyRoute(w, { asset: 'display3', pair: ['L0', 'R0'] });
  assert.equal(d3.verdict, 'blocked-occupied');
  assert.equal(d3.success, false);
  assert.equal(d3.occupant.asset, 'display1');
});

test('资料 requests 预审包含 takeover 受理与 release 阻断', () => {
  const preflight = preflightCaseRequests(base());
  const byKind = Object.fromEntries(preflight.map((i) => [i.label, i]));
  assert.equal(byKind.moveDisplay1.decision.verdict, 'accept');
  assert.equal(byKind.releaseOld.decision.verdict, 'block');
  assert.equal(byKind.releaseOld.decision.code, 'OLD_PORT_STILL_LIVE');
  assert.ok(byKind.moveDisplay1.spare.recommendation === 'continue-original');
});

test('申请驱动的验收结论随两端落位推进：awaiting-peer → registered', () => {
  const wLocal = buildWorld(caseData, takeoverAppEvents('local'));
  const v1 = verifyRoute(wLocal, { applicationId: 'TO-1' });
  assert.equal(v1.verdict, 'pending-other-end');
  assert.equal(v1.status, 'awaiting-peer');

  const wPeer = buildWorld(caseData, takeoverAppEvents('peer'));
  const v2 = verifyRoute(wPeer, { applicationId: 'TO-1' });
  assert.equal(v2.verdict, 'connected-confirmed');
  assert.equal(v2.success, true);
});

test('接管闭环后：旧对 L0-R0 判为 parked-released；asset -only 查询指向现行新对', () => {
  const w = buildWorld(caseData, [
    ...takeoverAppEvents('peer'),
    { kind: 'park', asset: 'display1', ports: ['L0', 'R0'], at: 8, end: 'peer' },
  ]);
  const oldPair = verifyRoute(w, { asset: 'display1', pair: ['L0', 'R0'] });
  assert.equal(oldPair.verdict, 'parked-released');
  assert.equal(oldPair.active, false);

  const current = verifyRoute(w, { asset: 'display1' });
  assert.equal(current.route.pair.join('~'), 'L0~RX');
  assert.equal(current.verdict, 'connected-confirmed');
});
