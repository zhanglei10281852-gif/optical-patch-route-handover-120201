import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCase, normalizeEvents, parseIngestPayload } from '../src/case.mjs';
import {
  correlateProbes,
  pairCorrelation,
  letterToPort,
  explainLetterAcrossFaces,
  evaluateCandidates,
} from '../src/evidence.mjs';

const caseData = await loadCase();
const probes = normalizeEvents(caseData.observations, { source: 'test' });
const evidence = correlateProbes(probes);

test('t1 两头同 token 但时段/代次不同，不能关联为双向证据', () => {
  const t1 = evidence.reports.find((r) => r.token === 't1');
  assert.equal(t1.records.length, 2);
  assert.equal(t1.pairs.length, 0, '没有任何满足硬条件的配对');
  assert.equal(t1.proofs.length, 0);
  assert.equal(t1.singles.length, 2);
  const reason = t1.singles[0].reason;
  assert.match(reason, /window-mismatch/);
  assert.match(reason, /generation-mismatch/);

  const [fwd, ret] = t1.records;
  const corr = pairCorrelation(fwd, ret);
  assert.equal(corr.hardOk, false);
  assert.equal(corr.bidirectional, false);
  assert.deepEqual(corr.hardBlockers, ['window-mismatch']);
});

test('t2 与 t3 是同次测量的有效双向证据，且按端口对索引', () => {
  for (const token of ['t2', 't3']) {
    const report = evidence.reports.find((r) => r.token === token);
    assert.equal(report.proofs.length, 1, token);
    assert.equal(report.proofs[0].complete, true);
    assert.equal(report.proofs[0].ok, true);
  }
  assert.ok(evidence.proofByPair.get('L1~RX'));
  assert.ok(evidence.proofByPair.get('L0~RX'));
  assert.equal(evidence.proofs.length, 2);
});

test('同 token 但源目不反向、方向不互补也不能关联', () => {
  const a = { kind: 'probe', token: 'x', from: 'L1', to: 'RX', direction: 'forward', window: [1, 2], generation: 'p2', loss: 1 };
  const b = { kind: 'probe', token: 'x', from: 'L1', to: 'RX', direction: 'forward', window: [1, 2], generation: 'p2', loss: 1 };
  const corr = pairCorrelation(a, b);
  assert.equal(corr.hardOk, false);
  assert.ok(corr.blockers.includes('endpoint-not-reversed'));
  assert.ok(corr.blockers.includes('direction-not-complementary'));
});

test('字母在镜像两面指向不同端口：B=近 L1 / 远 R0', () => {
  const labels = caseData.labels;
  const nearB = letterToPort(labels, 'faceA', 'B');
  const farB = letterToPort(labels, 'faceB', 'B');
  assert.equal(nearB.port, 'L1');
  assert.equal(farB.port, 'R0');
  const nearA = letterToPort(labels, 'faceA', 'A');
  const farA = letterToPort(labels, 'faceB', 'A');
  assert.equal(nearA.port, 'L0');
  assert.equal(farA.port, 'R1');
  const cross = explainLetterAcrossFaces(labels, 'B');
  assert.equal(cross.sameBranch, false);
});

test('资料的两个候选在缺少有效主端口双向探测时都保持一致（mirrored-unclear）', () => {
  const result = evaluateCandidates(caseData.candidates, evidence, { labels: caseData.labels });
  assert.equal(result.mappingStatus, 'ambiguous');
  assert.deepEqual(result.evaluated.map((c) => c.status), ['consistent', 'consistent']);
  assert.deepEqual(result.hardProofPairs, []); // RX 探测不约束 L/R 候选
});

test('有效 L1-R1 双向探测会排除 mirrored，解析为 direct', () => {
  const extra = normalizeEvents([
    ['probe', 't4', 'L1', 'R1', 'forward', 'p2', [9, 10], 2],
    ['probe', 't4', 'R1', 'L1', 'return', 'p2', [9, 10], 2],
  ]);
  const ev2 = correlateProbes([...probes, ...extra]);
  const result = evaluateCandidates(caseData.candidates, ev2);
  assert.equal(result.mappingStatus, 'resolved-direct');
  const mirrored = result.evaluated.find((c) => c.id === 'mirrored');
  assert.equal(mirrored.status, 'contradicted');
  assert.match(mirrored.contradictions[0].reason, /t4/);
});

test('同次双向无读回（失败测量）可排除包含该路由的候选', () => {
  const extra = normalizeEvents([
    { kind: 'probe', token: 't5', from: 'L1', to: 'R1', direction: 'forward', generation: 'p2', window: [11, 12], loss: null, ok: false },
    { kind: 'probe', token: 't5', from: 'R1', to: 'L1', direction: 'return', generation: 'p2', window: [11, 12], loss: null, ok: false },
  ]);
  const ev2 = correlateProbes(extra);
  const result = evaluateCandidates(caseData.candidates, ev2);
  assert.equal(result.evaluated.find((c) => c.id === 'direct').status, 'contradicted');
  assert.equal(result.evaluated.find((c) => c.id === 'mirrored').status, 'consistent');
  assert.deepEqual(result.failedProofPairs, ['L1~R1']);
});

test('parseIngestPayload 识别布线图、事件数组与单事件信封', () => {
  const a = parseIngestPayload({ diagrams: [{ id: 'd1', routes: [['L0', 'R0']] }], events: [['park', 'x', 'L0', 'R0', 1]] });
  assert.equal(a.diagrams.length, 1);
  assert.equal(a.events.length, 1);

  const b = parseIngestPayload([['mount', 'd', 'L0', 'RX', 7], ['park', 'd', 'L0', 'R0', 8]]);
  assert.equal(b.diagrams.length, 0);
  assert.equal(b.events.length, 2);

  const c = parseIngestPayload([['L0', 'R0'], ['L1', 'R1']]);
  assert.equal(c.diagrams.length, 1);
  assert.deepEqual(c.diagrams[0].routes, [['L0', 'R0'], ['L1', 'R1']]);

  assert.throws(() => parseIngestPayload({}), /没有可识别/);
});
