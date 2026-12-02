// 操作策略与验收核对。
//
// 不变量（来自任务说明与 README）：
// 1. 已在用光的线路（assets.uses + mount 台账）在新路径两端实际落位确认前，
//    始终是受保护的服务路径；任何可能影响它的还口/改线/占口操作一律不得直接发出。
// 2. 接管/改线最终以两端实际落位登记；chooseAck、命令、申请本身都不算落位。
// 3. 备用 RX 只有一个容量：同一时刻只能服务一条实接线路；探测可分时，
//    但临时探头与展架争用同一口时按占用/队列处理。
// 4. 镜像歧义未排除时，不依赖字母推断去动作；能明确隔离的已确认线路继续经营。
// 5. park 只确认所列那组端口归还；旧口是否无人使用必须有对应 park/台账事实。

import { pairKey } from './case.mjs';
import { evidenceForPair } from './evidence.mjs';

const now = (world) => world.events.reduce((m, e) => Math.max(m, e.at ?? 0), 0);

// RX 上的有效双向探测，按验证时段先后排序，并尝试对应到资产意图。
export function rxVerificationOrder(world) {
  const rxProofs = world.evidence.proofs
    .filter((p) => p.pair.includes('RX'))
    .sort((a, b) => a.window[0] - b.window[0]);
  return rxProofs.map((proof, index) => {
    const pair = proof.pair;
    let assetHint = null;
    for (const [id, asset] of Object.entries(world.assets)) {
      const candidates = [asset.backup, asset.wants, asset.uses].filter(Boolean).map((p) => pairKey(p));
      if (candidates.includes(pairKey(pair))) {
        assetHint = id;
        break;
      }
    }
    if (!assetHint && world.caseRequests?.moveDisplay1) {
      if (pairKey(world.caseRequests.moveDisplay1) === pairKey(pair)) assetHint = 'display1';
    }
    return { rank: index + 1, pair, token: proof.token, window: proof.window, loss: proof.losses, assetHint };
  });
}

// 某资产某端口对的验收结论：接成功 / 仍依赖另一端动作 / 尚未证实 / 被挡。
export function verifyRoute(world, { asset = null, pair = null, applicationId = null } = {}) {
  if (applicationId) {
    const app = world.applicationsById.get(applicationId);
    if (app) return summarizeApplication(world, app);
  }
  if (!pair && asset) {
    // 资产的现行路线以台账中最新 active 实物组为准（接管后可能已从 uses 旧对迁到新对）。
    const active = world.activeGroups.filter((g) => g.asset === asset).at(-1);
    pair = active ? active.ports : world.assets[asset]?.uses ?? null;
  }
  if (!pair) {
    return { verdict: 'unknown', success: null, dependsOnOtherEnd: false, reason: '需要 asset 或 pair' };
  }
  const facts = routeFacts(world, { asset, pair });
  if (facts.app) return summarizeApplication(world, facts.app);
  return facts.verdict;
}

// 只依据台账落位组与探测证据给出路线事实结论（不进入申请摘要，避免递归）。
function routeFacts(world, { asset, pair }) {
  const key = pairKey(pair);
  const evidence = evidenceForPair(world.evidence, pair);
  const exactGroup = world.groupMap.get(`${asset ?? '?'}@${key}`) ?? null;
  const samePairActive = world.activeGroups.find((g) => pairKey(g.ports) === key && (!asset || g.asset === asset)) ?? null;
  const group = exactGroup ?? samePairActive;

  // 跨资产占用按“端口重叠”判定，且只认 mounted 的 active 组；parked 旧组不再占用。
  const overlapping = world.activeGroups.filter(
    (g) => g.ports.some((p) => pair.includes(p)) && (!asset || g.asset !== asset),
  );
  const occupantGroup = overlapping[0] ?? null;

  const matchingApps = world.applications.filter(
    (app) =>
      app.type === 'takeover' && pairKey(app.request.to ?? []) === key &&
      (!asset || app.request.asset === asset),
  );
  const app = matchingApps.at(-1) ?? null;

  if (occupantGroup) {
    const heldPorts = occupantGroup.ports.filter((p) => pair.includes(p));
    const occupantLive = Boolean(world.assets[occupantGroup.asset]?.uses) || occupantGroup.state === 'mounted';
    return {
      app,
      verdict: {
        verdict: 'blocked-occupied',
        success: false,
        dependsOnOtherEnd: true,
        route: { asset, pair },
        reason: `端口对 ${key} 中的 ${heldPorts.join('、')} 仍被 ${occupantGroup.asset} 的 active 实物组 [${occupantGroup.ports.join(', ')}] 占用${occupantLive ? '且该展架已在经营' : ''}；${asset ?? '该展架'} 不能登记此路，须等占用方新路两端确认并收到 park 归还回报，或改走不重叠的端口排`,
        occupant: { asset: occupantGroup.asset, groupId: occupantGroup.id, state: occupantGroup.state, heldPorts },
        evidence: evidence.level,
      },
    };
  }

  if (group && group.state === 'parked') {
    return {
      app,
      verdict: {
        verdict: 'parked-released',
        success: true,
        dependsOnOtherEnd: false,
        active: false,
        route: { asset: group.asset, pair: group.ports },
        reason: `该旧配线组已有 park 归还回报（at=${group.parkedAt ?? '?'}），所列端口已确认归还、此路退出服务；资产的现行线路请核对其新端口对的两端落位`,
        confirmation: group.ends,
        evidence: evidence.level,
      },
    };
  }

  if (group && group.state === 'mounted' && group.ends.local && group.ends.peer) {
    return {
      app,
      verdict: {
        verdict: 'connected-confirmed',
        success: true,
        dependsOnOtherEnd: false,
        route: { asset: group.asset, pair: group.ports },
        reason: '两端实际落位均已回报，线路登记成功',
        confirmation: group.ends,
        evidence: evidence.level,
      },
    };
  }
  if (group && (group.ends.local || group.ends.peer)) {
    const missing = group.ends.local ? 'peer（接收端）' : 'local（本端）';
    return {
      app,
      verdict: {
        verdict: 'pending-other-end',
        success: null,
        dependsOnOtherEnd: true,
        route: { asset: group.asset, pair: group.ports },
        reason: `已有${group.ends.local ? '本端' : '接收端'}落位，仍缺${missing}实际回报；申请未最终登记`,
        confirmation: group.ends,
        evidence: evidence.level,
      },
    };
  }
  if (evidence.level === 'bidirectional-confirmed') {
    return {
      app,
      verdict: {
        verdict: 'tested-not-taken-over',
        success: null,
        dependsOnOtherEnd: true,
        route: { asset, pair },
        reason: `试测已有同次测量双向证据（${evidence.proof.token}），但没有两端 mount 落位登记，尚不能作为展架实接线路`,
        proof: evidence.proof,
        evidence: evidence.level,
      },
    };
  }
  if (evidence.level === 'single-head-only') {
    return {
      app,
      verdict: {
        verdict: 'unproven-single-head',
        success: false,
        dependsOnOtherEnd: true,
        route: { asset, pair },
        reason: evidence.label + '；需要重新做同时段、同 token、方向互补的双头测量',
        evidence: evidence.level,
      },
    };
  }
  return {
    app,
    verdict: {
      verdict: 'unproven',
      success: false,
      dependsOnOtherEnd: true,
      route: { asset, pair },
      reason: evidence.label,
      evidence: evidence.level,
    },
  };
}

function summarizeApplication(world, app, extra = {}) {
  const base = { applicationId: app.id, type: app.type, status: app.status, request: app.request };
  if (app.type === 'takeover') {
    const facts = routeFacts(world, { asset: app.request.asset, pair: app.request.to }).verdict;
    const statusVerdict = {
      registered: 'connected-confirmed',
      'awaiting-peer': 'pending-other-end',
      'awaiting-local': 'pending-other-end',
      blocked: 'blocked',
      dispatched: 'pending-other-end',
    }[app.status] ?? facts.verdict;
    return {
      ...base,
      ...facts,
      verdict: statusVerdict,
      success: app.status === 'registered' ? true : app.status === 'blocked' ? false : null,
      dependsOnOtherEnd: !['registered', 'blocked'].includes(app.status),
      reason: app.status === 'blocked' ? app.decisions.at(-1)?.reason ?? facts.reason : facts.reason,
      applicationId: app.id,
      ...extra,
    };
  }
  if (app.type === 'release') {
    const port = app.request.port ?? app.request.ports?.[0];
    const gate = checkRelease(world, app.request);
    return {
      ...base,
      verdict: app.status === 'registered' ? 'released-confirmed' : app.status === 'blocked' ? 'release-blocked' : 'release-pending-return',
      success: app.status === 'registered' ? true : app.status === 'blocked' ? false : null,
      dependsOnOtherEnd: app.status !== 'registered',
      port,
      gate,
      reason: gate.reason,
    };
  }
  if (app.type === 'probe') {
    return { ...base, verdict: 'probe-completed', success: true, dependsOnOtherEnd: false, ...extra };
  }
  return { ...base, verdict: app.status, success: null, dependsOnOtherEnd: true };
}

// 查询某条备用口路线“该等还是可从原路继续”。
export function spareRouteAdvice(world, { asset, pair }) {
  const order = rxVerificationOrder(world);
  const key = pairKey(pair);
  const mine = order.find((r) => pairKey(r.pair) === key);
  const earlier = mine ? order.filter((r) => r.rank < mine.rank) : order;
  const rxGroups = world.activeGroups.filter((g) => g.ports.includes('RX') && g.asset !== asset);
  const selfRxGroup = world.activeGroups.find((g) => g.ports.includes('RX') && g.asset === asset);
  const rxApps = world.applications.filter(
    (a) => a.type === 'takeover' && pairKey(a.request.to ?? []).includes('RX') &&
      !['registered', 'blocked'].includes(a.status) && a.request.asset !== asset,
  );

  const original = asset && world.assets[asset]?.uses
    ? { asset, pair: world.assets[asset].uses, ...verifyRoute(world, { asset }) }
    : null;

  const waitReasons = [];
  if (rxGroups.length) {
    waitReasons.push(`RX 已被实接组 ${rxGroups.map((g) => `${g.asset}[${g.ports.join(',')}]`).join('、')} 占用（备用口容量 1）`);
  }
  for (const e of earlier) {
    const taken = world.activeGroups.some((g) => g.asset === e.assetHint && pairKey(g.ports) === pairKey(e.pair));
    const appPending = rxApps.some((a) => a.request.asset === e.assetHint);
    if (!taken) {
      waitReasons.push(
        `更早验证的 ${e.assetHint ?? '另一路'} ${e.pair.join('↔')}（${e.token}，时段 ${e.window.join('-')}）尚未接手${appPending ? '（已有接管申请在途）' : ''}`,
      );
    }
  }

  const canContinueOriginal = Boolean(original && original.verdict === 'connected-confirmed');
  const selfRegisteredOnRx = Boolean(selfRxGroup?.ends?.local && selfRxGroup?.ends?.peer);
  return {
    target: { asset, pair },
    myVerification: mine ?? null,
    rxOccupied: rxGroups.length > 0,
    selfOnRx: Boolean(selfRxGroup),
    selfRegisteredOnRx,
    wait: waitReasons.length > 0,
    waitReasons,
    originalPath: original,
    recommendation: selfRegisteredOnRx
      ? 'self-registered-on-rx'
      : canContinueOriginal
        ? 'continue-original'
        : waitReasons.length
          ? 'wait-for-rx'
          : 'rx-available',
    advice: selfRegisteredOnRx
      ? `该展架的 RX 新线路已两端落位登记（${selfRxGroup.ports.join('↔')}），RX 容量由本路服务。`
      : canContinueOriginal && waitReasons.length
        ? 'RX 需排队等待；该展架已在确认的原路上用光，可继续从原路经营，不必为备用口中断在用线路。'
        : waitReasons.length
          ? 'RX 暂无空容量或存在更早的未接手验证路，需要等待。'
          : 'RX 空闲且没有更早的在途路线，可按两端落位流程接管。',
  };
}

// 接管申请预审。返回是否允许把命令发给合成光端/设备。
export function checkTakeover(world, req) {
  const { asset, to, from = null, releasePort = null } = req;
  if (!asset || !Array.isArray(to) || to.length !== 2) {
    return { verdict: 'block', code: 'BAD_REQUEST', reasons: ['接管申请需要 asset 与二元端口对 to'], alternatives: [] };
  }
  const key = pairKey(to);
  const reasons = [];
  const warnings = [];
  const alternatives = [];

  // 1) 目标端口是否被别的资产的在用组占用。
  for (const port of to) {
    for (const group of world.activeGroups.filter((g) => g.ports.includes(port))) {
      if (group.asset === asset) continue;
      const otherLive = Boolean(world.assets[group.asset]?.uses) || true; // 有 mount 即实物占用
      reasons.push(
        `目标口 ${port} 仍被 ${group.asset} 的实物组 ${group.ports.join('↔')} 占用（mount@${group.firstAt}）${otherLive ? '，该展架已在经营' : ''}；不能直接挂接`,
      );
      alternatives.push({
        id: 'wait-other-end',
        title: `等 ${group.asset} 的新路两端确认并归还该口`,
        detail: '接管与改线以两端实际落位登记；收到对应 park 回报、台账确认端口空闲后再提交。',
      });
    }
  }

  // 2) 备用 RX 单容量。
  if (to.includes('RX')) {
    const rxOthers = world.activeGroups.filter((g) => g.ports.includes('RX') && g.asset !== asset);
    if (rxOthers.length) {
      reasons.push(
        `备用 RX 只能服务一条实接线路，当前已由 ${rxOthers.map((g) => `${g.asset}[${g.ports.join('↔')}]`).join('、')} 实接占用`,
      );
    }
    const advice = spareRouteAdvice(world, { asset, pair: to });
    if (advice.wait) warnings.push(...advice.waitReasons.map((r) => `RX 排队提示：${r}`));
    if (advice.originalPath?.verdict === 'connected-confirmed') {
      alternatives.push({
        id: 'keep-original',
        title: `继续走原确认线路 ${advice.originalPath.route.pair.join('↔')}`,
        detail: '该展架已在两端确认的原路上用光；RX 分配落定前保持原路，不影响展架运行。',
        commands: [`optical status --asset ${asset}`],
      });
    }
  }

  // 3) 镜像歧义下不凭字母动作。
  if (world.mapping.mappingStatus === 'ambiguous') {
    warnings.push(
      '布线图仍为 mirrored-unclear：相同字母在不同面向可能指另一分支；本次接管只按端口号与两端实际落位登记，不依据选择器字母推断改线。',
    );
  }

  // 4) 连带还口必须走独立闸门。
  if (releasePort) {
    const releaseGate = checkRelease(world, { asset, port: releasePort, group: from });
    if (releaseGate.verdict === 'block') {
      warnings.push(`申请附带的还口 ${releasePort} 当前被挡：${releaseGate.reason}`);
      alternatives.push(...releaseGate.alternatives.map((a) => ({ ...a, source: 'release-gate' })));
    }
  }

  if (reasons.length) {
    return { verdict: 'block', code: 'TAKEOVER_TARGET_CONTENDED', reasons, warnings, alternatives: dedupeAlts(alternatives) };
  }

  return {
    verdict: 'accept',
    code: 'TAKEOVER_ACCEPTED',
    reasons: [],
    warnings,
    alternatives: [
      {
        id: 'two-end-registration',
        title: '按两端实际落位完成登记',
        detail: '本端合成光端执行落位后会产生 local mount 回报；接收端设备回报（peer mount/detent）到达前，申请状态为 awaiting-peer，旧路保持在用。',
      },
      ...dedupeAlts(alternatives),
    ],
    staging: {
      keepOldPathUntilRegistered: true,
      requiredReceipts: ['local-placement', 'peer-placement'],
    },
  };
}

// 还口（旧口腾退）闸门。
// 注意区分两个粒度：
//   port        —— 本次申请要腾退/保护的那一个旧口（如 releaseOld=R0，供另一个展架）；
//   ports/group —— 旧配线组的完整端口清单（如 [L0,R0]），park 只按这组确认归还范围。
export function checkRelease(world, req) {
  const { asset = null, port = null, ports = null, group = null } = req;
  const groupPorts = ports ?? group ?? null;
  const primaryPort = port ?? groupPorts?.[0] ?? null;
  const affectedPorts = port ? [port] : groupPorts ?? [];
  if (!primaryPort) {
    return { verdict: 'block', code: 'BAD_REQUEST', reason: '还口申请需要 port 或 ports/group', facts: [], alternatives: [] };
  }
  const parkScope = groupPorts ?? affectedPorts;

  const claims = world.activeGroups.filter((g) => g.ports.some((p) => affectedPorts.includes(p)));
  const facts = [];

  for (const g of claims) {
    facts.push(
      `mount 事实：${g.asset} 占用 [${g.ports.join(', ')}]（事件 at=${g.firstAt}，组 ${g.id}）`,
    );
    if (world.assets[g.asset]?.uses) {
      facts.push(`资产 ${g.asset} 的 uses=${JSON.stringify(world.assets[g.asset].uses)}，即已经开始用光的在营展架`);
    }
  }

  // 该资产是否已有“不依赖所还端口”的、两端确认的新接管登记。
  const registeredReplacement = world.applications.find(
    (app) =>
      app.type === 'takeover' &&
      app.status === 'registered' &&
      (!asset || app.request.asset === asset) &&
      !app.request.to.includes(primaryPort),
  );

  // 所列旧组是否已有 park 归还回报（park 只确认所列组）。
  const exactPark = world.parkedGroups.find((g) => {
    const sameAsset = !asset || g.asset === asset || claims.some((c) => c.asset === g.asset);
    const samePorts = g.ports.length === parkScope.length && g.ports.every((p) => parkScope.includes(p));
    return sameAsset && samePorts;
  });

  if (!claims.length && exactPark) {
    return {
      verdict: 'free',
      code: 'OLD_GROUP_PARKED',
      reason: `旧组 ${exactPark.ports.join('↔')} 已有 park 回报（at=${exactPark.parkedAt}），申请所涉端口 ${primaryPort} 已确认归还`,
      facts: [...facts, `park 事实：${exactPark.asset} [${exactPark.ports.join(', ')}] at=${exactPark.parkedAt}`],
      alternatives: [disjointRowAlternative()],
    };
  }

  if (!claims.length) {
    return {
      verdict: 'free',
      code: 'PORT_FREE',
      reason: `端口 ${affectedPorts.join('、')} 没有任何 mounted 实物组占用，可登记归还`,
      facts: [],
      alternatives: [],
    };
  }

  const altKeep = {
    id: 'keep-live-path',
    title: '保持在用原路继续经营（当前最安全）',
    detail: `在新路径两端真正确认前，${claims.map((g) => g.asset).join('、')} 继续走已 mount 的原线路；验收不得为证明相邻线路而断开它。`,
    commands: [`optical status --asset ${claims[0].asset}`],
  };
  const altDisjointRow = disjointRowAlternative;
  const altGatedWait = {
    id: 'wait-gated-return',
    title: '按顺序完成接管确认与 park 回报后再还口',
    detail:
      '先让新路由收到接收端实际落位回报（peerReady），再接收旧组 park（只确认所列端口归还）；届时重新提交还口，系统才把旧口登记为无人使用。',
    commands: [
      'optical ingest examples/peer-ready-display1.json   # 接收端 mount L0-RX',
      'optical ingest examples/peer-park-display1.json    # park display1 L0-R0',
      `optical submit release --port ${primaryPort} --asset display1 --group L0-R0`,
    ],
  };

  if (!registeredReplacement) {
    return {
      verdict: 'block',
      code: 'OLD_PORT_STILL_LIVE',
      reason: `旧口 ${primaryPort} 仍是在营线路的实物占用；接管尚未以两端落位登记，此时腾口/改线可能切断在用光路`,
      facts,
      requiredBeforeRelease: [
        '新路由取得本端与接收端两端实际落位（mount/detent 回报，chooseAck 不算）',
        '收到旧配线组的 park 回报，确认所列端口实物归还',
      ],
      alternatives: [altKeep, altDisjointRow(), altGatedWait],
    };
  }

  if (!exactPark) {
    return {
      verdict: 'ready-to-return',
      code: 'REPLACEMENT_CONFIRMED_AWAIT_PARK',
      reason: `新路 ${registeredReplacement.id} 已两端确认；但旧组尚无 park 回报，${primaryPort} 在台账上仍被占用，还口动作可执行而端口须待 park 后才登记为空闲`,
      facts: [...facts, `接管申请 ${registeredReplacement.id} 已 registered`],
      requiredBeforeRelease: ['旧组 park 设备回报（仅确认所列端口）'],
      alternatives: [altGatedWait, altKeep],
    };
  }

  return {
    verdict: 'free',
    code: 'OLD_GROUP_PARKED',
    reason: `旧组 ${exactPark.ports.join('↔')} 已有 park 回报（at=${exactPark.parkedAt}），所列端口已确认归还`,
    facts: [...facts, `park 事实：${exactPark.asset} [${exactPark.ports.join(', ')}] at=${exactPark.parkedAt}`],
    alternatives: [altDisjointRow()],
  };
}

// 对资料中自带的 requests 做开案预审（analyze 使用）。
export function preflightCaseRequests(world) {
  const result = [];
  const reqs = world.caseRequests;
  if (!reqs) return result;
  if (Array.isArray(reqs.moveDisplay1)) {
    const [a, b] = reqs.moveDisplay1;
    result.push({
      kind: 'takeover',
      label: 'moveDisplay1',
      request: { asset: 'display1', to: [a, b], from: world.assets.display1?.uses ?? ['L0', 'R0'], releasePort: reqs.releaseOld },
      decision: checkTakeover(world, {
        asset: 'display1',
        to: [a, b],
        from: world.assets.display1?.uses ?? ['L0', 'R0'],
        releasePort: reqs.releaseOld,
      }),
      spare: spareRouteAdvice(world, { asset: 'display1', pair: [a, b] }),
    });
  }
  if (reqs.releaseOld) {
    result.push({
      kind: 'release',
      label: 'releaseOld',
      request: { asset: 'display1', port: reqs.releaseOld, group: world.assets.display1?.uses ?? ['L0', 'R0'] },
      decision: checkRelease(world, {
        asset: 'display1',
        port: reqs.releaseOld,
        group: world.assets.display1?.uses ?? ['L0', 'R0'],
      }),
    });
  }
  return result;
}

function disjointRowAlternative() {
  return {
    id: 'use-disjoint-row',
    title: '需要该口的另一个展架改走不抢同一口的第二排 L1↔R1',
    detail:
      '第二排 L1↔R1 与旧口 R0、备用 RX 都不相同：现有 t1 双头跨时段/跨代次，不能作双向证据；先提交同时段同 token 的试测取得有效双向读数，再提交接管并等两端落位。该办法不经过 R0，也不占用唯一备用 RX。',
    commands: [
      'optical submit probe --from L1 --to R1 --token t4',
      'optical submit takeover --asset display3 --to L1-R1',
      'optical ingest <接收端 mount 回报.json>',
    ],
  };
}

function dedupeAlts(alts) {
  const seen = new Set();
  const out = [];
  for (const a of alts) {
    const k = a.id + '|' + a.title;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
}

export { pairKey, now as worldClock };
