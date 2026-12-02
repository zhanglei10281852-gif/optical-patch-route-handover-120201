// 证据推理：
// 1. probe 双头只有在同一 token、源/目的互为反向、方向互补、时段完全相符时，
//    才可作为同一次测量的双向证据（README 明示的四条关联条件）。
// 2. 字母在不同面向（faceA/faceB）上的槽位可能镜像反转，同一个 B 可能指向
//    另一条实际分支。
// 3. 候选布线图只被“有效双向主端口探测”或导入的布线图/回报约束；
//    部分观测不足时保留歧义，由策略层采取保守动作。

import { canonicalPair, pairKey } from './case.mjs';

const DIRECTION_PAIRS = new Set(['forward|return', 'return|forward']);

// 评估两条 probe 记录能否构成同一次测量的双向证据。
export function pairCorrelation(a, b) {
  const blockers = [];
  if (a.token !== b.token) blockers.push('token-mismatch');

  const endpointsReverse = a.from === b.to && a.to === b.from;
  if (!endpointsReverse) blockers.push('endpoint-not-reversed');

  const dirKey = `${a.direction}|${b.direction}`;
  const directionComplement = DIRECTION_PAIRS.has(dirKey);
  if (!directionComplement) blockers.push('direction-not-complementary');

  const sameWindow =
    Array.isArray(a.window) &&
    Array.isArray(b.window) &&
    a.window[0] === b.window[0] &&
    a.window[1] === b.window[1];
  if (!sameWindow) blockers.push('window-mismatch');

  const sameGeneration = a.generation === b.generation;
  if (!sameGeneration) blockers.push('generation-mismatch');

  // 双向关联的硬性条件是 README 列出的四条；代次不一致是额外质量警告，
  // 在本资料中 t1 已因时段不符而失败，t2/t3 全部一致。
  const hardOk =
    a.token === b.token && endpointsReverse && directionComplement && sameWindow;
  return {
    ok: hardOk,
    bidirectional: hardOk && sameGeneration,
    hardOk,
    sameGeneration,
    blockers,
    hardBlockers: blockers.filter((x) => x !== 'generation-mismatch'),
  };
}

// 把一组 probe 事件整理成 token 报告：每个 token 下的记录、候选配对与结论。
export function correlateProbes(probeEvents) {
  const byToken = new Map();
  for (const rec of probeEvents) {
    if (rec.kind !== 'probe') continue;
    if (!byToken.has(rec.token)) byToken.set(rec.token, []);
    byToken.get(rec.token).push(rec);
  }

  const reports = [];
  const proofs = [];
  const singles = [];

  for (const [token, records] of [...byToken.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const pairs = [];
    const tokenSingles = [];
    const tokenProofs = [];
    const paired = new Set();
    for (let i = 0; i < records.length; i += 1) {
      for (let j = i + 1; j < records.length; j += 1) {
        const corr = pairCorrelation(records[i], records[j]);
        if (corr.hardOk) {
          pairs.push({ a: records[i], b: records[j], correlation: corr });
          paired.add(i);
          paired.add(j);
          if (corr.bidirectional) {
            const pair = canonicalPair([records[i].from, records[i].to]);
            const heads = [records[i], records[j]];
            const ok = heads.every((r) => r.ok !== false && r.loss !== null && r.loss !== undefined);
            const proof = {
              token,
              pair,
              pairKey: pair.join('~'),
              window: records[i].window,
              generation: records[i].generation,
              losses: [records[i].loss, records[j].loss],
              directions: [records[i].direction, records[j].direction],
              records: heads,
              complete: true,
              ok,
            };
            proofs.push(proof);
            tokenProofs.push(proof);
          }
        }
      }
    }
    records.forEach((rec, i) => {
      if (!paired.has(i)) {
        const item = { token, record: rec, reason: explainUnpaired(rec, records, pairs) };
        singles.push(item);
        tokenSingles.push(item);
      }
    });
    reports.push({ token, records, pairs, proofs: tokenProofs, singles: tokenSingles });
  }

  // 同一端口对可能有多次有效测量，保留最新（按窗口结束时间）的一条作为现行证据。
  const proofByPair = new Map();
  for (const proof of proofs) {
    const existing = proofByPair.get(proof.pairKey);
    if (!existing || proof.window[1] >= existing.window[1]) proofByPair.set(proof.pairKey, proof);
  }

  return { reports, proofs, proofByPair, singles };
}

function explainUnpaired(rec, allRecords, pairs) {
  const sameTokenOthers = allRecords.filter((r) => r !== rec);
  if (!sameTokenOthers.length) return 'token 下只有一个发光/接收头，无法构成双向测量';
  const candidate = sameTokenOthers[0];
  const corr = pairCorrelation(rec, candidate);
  if (corr.blockers.length) {
    return `与同 token 的另一头不能关联：${corr.blockers.join('、')}`;
  }
  if (pairs.length === 0) return '缺少互补方向的另一头';
  return '未进入有效配对';
}

// 字母 → 面向槽位 → 编号端口。
// 资料中 L 排对应本地/近端面 faceA，R 排对应远端/远端面 faceB（由 localArt 与
// history 的 near/far 用法印证）；导入布线图可用 faces 覆盖该对应。
export function letterToPort(labels, face, letter, faces = null) {
  const faceLabels = labels?.[face];
  if (!Array.isArray(faceLabels)) return null;
  const slot = faceLabels.indexOf(letter);
  if (slot < 0) return null;
  const rowPrefix = faces?.[face] ?? (face === 'faceA' ? 'L' : face === 'faceB' ? 'R' : null);
  return {
    face,
    letter,
    slot,
    rowPrefix,
    port: rowPrefix ? `${rowPrefix}${slot}` : null,
    printedLabel: faceLabels[slot],
  };
}

// 给出某停位在两个面下各自指向的实际端口，直观看出镜像同义不同支。
export function explainLetterAcrossFaces(labels, letter, faces = null) {
  return {
    letter,
    nearFace: letterToPort(labels, 'faceA', letter, faces),
    farFace: letterToPort(labels, 'faceB', letter, faces),
    sameBranch:
      letterToPort(labels, 'faceA', letter, faces)?.port ===
      letterToPort(labels, 'faceB', letter, faces)?.port,
  };
}

function routeSet(diagram) {
  return new Set((diagram.routes ?? []).map((r) => pairKey(r)));
}

// 候选布线图约束求解。
// 硬约束来源：
//   - 有效双向 probe 且两端都是主排端口（L*/R*，不含备用 RX）：该端口对必须是某条路由；
//   - 导入布线图本身就是候选，不做互相排除。
// 只有单向读回、跨时段/跨代次的假配对、以及 RX 临时探测都不用于排除主排连法。
export function evaluateCandidates(candidates, evidence, { labels = null } = {}) {
  const mainPort = (p) => p.every((port) => /^[LR]\d+$/.test(port));
  const positiveProofs = evidence.proofs.filter((p) => mainPort(p.pair) && p.ok !== false);
  const negativeProofs = evidence.proofs.filter((p) => mainPort(p.pair) && p.ok === false);
  const evaluated = candidates.map((diagram) => {
    const routes = routeSet(diagram);
    const contradictions = [];
    const supports = [];
    for (const proof of positiveProofs) {
      if (routes.has(proof.pairKey)) {
        supports.push({ pair: proof.pairKey, token: proof.token, window: proof.window });
      } else {
        contradictions.push({
          pair: proof.pairKey,
          token: proof.token,
          window: proof.window,
          reason: `有效双向测量 ${proof.token} 证明 ${proof.pairKey} 连通且有读回，该图路由为 ${[...routes].join(', ')}`,
        });
      }
    }
    for (const proof of negativeProofs) {
      if (routes.has(proof.pairKey)) {
        contradictions.push({
          pair: proof.pairKey,
          token: proof.token,
          window: proof.window,
          reason: `同次双向测量 ${proof.token} 在 ${proof.pairKey} 两端均无接收读回，排除包含该路由的连法`,
        });
      }
    }
    const status = contradictions.length ? 'contradicted' : 'consistent';
    return {
      id: diagram.id,
      routes: diagram.routes,
      status,
      supports,
      contradictions,
    };
  });

  const consistent = evaluated.filter((c) => c.status === 'consistent');
  let mappingStatus;
  if (consistent.length === 0) mappingStatus = 'no-candidate';
  else if (consistent.length === 1) mappingStatus = `resolved-${consistent[0].id}`;
  else mappingStatus = 'ambiguous';

  return {
    evaluated,
    mappingStatus,
    hardProofPairs: positiveProofs.map((p) => p.pairKey),
    failedProofPairs: negativeProofs.map((p) => p.pairKey),
  };
}

// 汇总某条端口对的证据等级，供状态查询与验收核对。
export function evidenceForPair(evidence, pair) {
  const key = pairKey(pair);
  const proof = evidence.proofByPair.get(key);
  if (proof) {
    return {
      level: 'bidirectional-confirmed',
      label: '同次测量双向证据已确认',
      proof,
    };
  }
  const singles = evidence.singles.filter((s) => pairKey([s.record.from, s.record.to]) === key);
  if (singles.length) {
    return {
      level: 'single-head-only',
      label: '只有单向读回/跨测量头，不能作为双向证据',
      singles,
    };
  }
  return { level: 'none', label: '没有该端口对的探测证据' };
}
