import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCase } from '../src/case.mjs';
import { buildWorld, assetRoutes } from '../src/world.mjs';

const caseData = await loadCase();
const world = buildWorld(caseData, []);

test('基础世界：选择器以 detent 为现行停位，chooseAck 被确认', () => {
  const near = world.selector.near;
  assert.equal(near.current.letter, 'B');
  assert.equal(near.current.generation, 'p2');
  assert.equal(near.current.at, 4);
  assert.equal(near.latestAck.letter, 'B');
  assert.equal(near.ackConfirmed, true);
});

test('peerLost 使远端通道标记掉线，且远端没有 detent 事实', () => {
  assert.equal(world.endpoints.far.online, false);
  assert.equal(world.endpoints.far.lastLoss.at, 3);
  assert.equal(world.selector.far.current, null);
});

test('台账：display1 旧组 L0-R0 占用两端，其余主端口空闲，RX 无实接组', () => {
  assert.equal(world.portStatus.L0.occupied, true);
  assert.equal(world.portStatus.R0.occupied, true);
  assert.equal(world.portStatus.L0.owner.asset, 'display1');
  assert.equal(world.portStatus.R0.owner.asset, 'display1');
  assert.equal(world.portStatus.L1.occupied, false);
  assert.equal(world.portStatus.R1.occupied, false);
  assert.equal(world.portStatus.RX.occupied, false);
  assert.equal(world.activeGroups.length, 1);
  assert.equal(world.activeGroups[0].id, 'display1@L0~R0');
});

test('迟到的 p1/A detent 经日志进入后不回退现行 p2/B', () => {
  const late = caseData.controls.late;
  const w = buildWorld(caseData, [
    { kind: 'detent', side: 'near', letter: 'A', generation: 'p1', at: 2, source: 'late' },
  ]);
  assert.equal(w.selector.near.current.letter, 'B');
  assert.equal(w.selector.near.current.generation, 'p2');
  assert.ok(w.selector.near.staleLate.some((e) => e.letter === 'A' && e.generation === 'p1'));
});

test('新的 peer mount 与旧组 park 按组记账：park 只清本组端口，L0 被新组接管时不误清', () => {
  const w = buildWorld(caseData, [
    { kind: 'mount', asset: 'display1', ports: ['L0', 'RX'], at: 7, end: 'local' },
    { kind: 'mount', asset: 'display1', ports: ['L0', 'RX'], at: 7, end: 'peer' },
    { kind: 'park', asset: 'display1', ports: ['L0', 'R0'], at: 8, end: 'peer' },
  ]);
  const oldGroup = w.groupMap.get('display1@L0~R0');
  const newGroup = w.groupMap.get('display1@L0~RX');
  assert.equal(oldGroup.state, 'parked');
  assert.equal(newGroup.state, 'mounted');
  assert.deepEqual(newGroup.ends.local && Object.keys(newGroup.ends).sort(), ['local', 'peer']);
  assert.equal(w.portStatus.R0.occupied, false, 'R0 随旧组 park 释放');
  assert.equal(w.portStatus.L0.occupied, true, 'L0 被新组 L0-RX 继续占用');
  assert.equal(w.portStatus.L0.owner.groupId, 'display1@L0~RX');
  assert.equal(w.portStatus.RX.occupied, true);
  const releaseL0 = oldGroup.portReleases.find((r) => r.port === 'L0');
  assert.equal(releaseL0.released, false);
  assert.equal(releaseL0.heldBy, 'display1@L0~RX');
});

test('assetRoutes 区分 uses/wants/backup 与台账实接组', () => {
  const routes = assetRoutes(world);
  assert.deepEqual(routes.display1.inService, ['L0', 'R0']);
  assert.deepEqual(routes.display2.wants, ['L1', 'R1']);
  assert.deepEqual(routes.display2.backup, ['L1', 'RX']);
  assert.equal(routes.display1.liveGroups.length, 1);
  assert.equal(routes.display2.liveGroups.length, 0);
});

test('导入新布线图事件后进入候选集合', () => {
  const w = buildWorld(caseData, [
    { kind: 'diagram', diagram: { id: 'rev-x', routes: [['L0', 'R1'], ['L1', 'R0']] } },
  ]);
  assert.ok(w.diagramCandidates.some((c) => c.id === 'rev-x'));
});
