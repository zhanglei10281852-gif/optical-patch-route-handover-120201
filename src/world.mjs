// 世界状态：把 case 基础事实与项目事件日志归约成只读快照。
// 事件溯源：同一份事件序列永远得到同一个 World；下一位技师可凭日志接着经营。

import {
  GENERATION_RANK,
  canonicalPair,
  caseBaseEvents,
  pairKey,
} from './case.mjs';
import { correlateProbes, evaluateCandidates } from './evidence.mjs';

const SIDES = ['near', 'far'];

function rankGeneration(gen) {
  const n = GENERATION_RANK(gen);
  return Number.isFinite(n) ? n : -1;
}

function pickCurrentDetent(detents) {
  if (!detents.length) return { current: null, superseded: [] };
  const sorted = [...detents].sort((a, b) => {
    const ga = rankGeneration(a.generation);
    const gb = rankGeneration(b.generation);
    if (ga !== gb) return ga - gb;
    if (a.at !== b.at) return a.at - b.at;
    return a.seq - b.seq;
  });
  return { current: sorted[sorted.length - 1], superseded: sorted.slice(0, -1) };
}

function latestByAt(events) {
  if (!events.length) return null;
  return [...events].sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.seq - b.seq).at(-1);
}

export function buildWorld(caseData = null, extraEvents = []) {
  const baseEvents = caseData ? caseBaseEvents(caseData) : [];
  // order 是归约顺序：资料基础事实（history 后 observations）在前，项目日志事件在后。
  const allEvents = [
    ...baseEvents.map((e, i) => ({ ...e, order: i, base: true })),
    ...extraEvents.map((e, i) => ({ ...e, order: baseEvents.length + i })),
  ].sort((a, b) => a.order - b.order);

  const probeEvents = allEvents.filter((e) => e.kind === 'probe');
  const evidence = correlateProbes(probeEvents);

  // 布线图：资料 candidates + 日志中的 diagram 事件（新布线图进入项目）。
  const diagrams = [
    ...((caseData?.candidates ?? []).map((c) => ({ ...c, origin: 'case' }))),
    ...allEvents
      .filter((e) => e.kind === 'diagram' && e.diagram)
      .map((e) => ({ ...e.diagram, origin: e.source ?? 'ingested' })),
  ];
  const labels = caseData?.labels ?? null;
  const faces = caseData?.faces ?? null;
  const mapping = evaluateCandidates(diagrams, evidence, { labels });

  // ---- 选择器实际停位（detent 才是落位事实；chooseAck 只是命令回执）----
  const selector = {};
  for (const side of SIDES) {
    const detents = allEvents.filter((e) => e.kind === 'detent' && e.side === side);
    const acks = allEvents.filter((e) => e.kind === 'chooseAck' && e.side === side);
    const { current, superseded } = pickCurrentDetent(detents);
    const latestAck = latestByAt(acks);
    const ackConfirmed =
      !!latestAck &&
      !!current &&
      latestAck.letter === current.letter &&
      (latestAck.generation ?? null) === (current.generation ?? null);
    selector[side] = {
      detents,
      acks,
      current,
      latestAck,
      ackConfirmed,
      superseded,
      // 迟到的旧代次停位（如 controls.late 的 p1/A@2）不得回退现行停位。
      staleLate: superseded.filter(
        (d) => current && rankGeneration(d.generation) < rankGeneration(current.generation),
      ),
    };
  }

  // ---- 设备在线情况：peerLost 是掉线事实；该侧的 detent/chooseAck 或带端落位
  //      回报表示设备仍在报告/恢复通信。probe 是光路测量，不计入设备通道状态。 ----
  const endpoints = {};
  for (const side of SIDES) {
    const losses = allEvents.filter((e) => e.kind === 'peerLost' && e.side === side);
    const lastLoss = latestByAt(losses);
    const reports = allEvents.filter((e) => {
      if (e.kind === 'detent' || e.kind === 'chooseAck') return e.side === side;
      if (e.kind === 'endpointReady') return e.side === side || e.end === side;
      if (e.kind === 'mount' || e.kind === 'park' || e.kind === 'placement') {
        return e.end === side || e.end === 'patch' || e.source === side;
      }
      return false;
    });
    const lastReport = latestByAt(reports);
    const online = !lastLoss || (lastReport && (lastReport.at ?? 0) >= (lastLoss.at ?? 0));
    endpoints[side] = { online: Boolean(online), lastLoss, lastReport };
  }

  // ---- 实物占用台账（mount/park 表示实物占用及归还）----
  const groups = new Map(); // groupId -> group
  const portOwners = new Map(); // port -> { groupId, asset, at, seq }

  const groupIdOf = (asset, ports) => `${asset}@${pairKey(ports)}`;

  for (const ev of allEvents) {
    if (ev.kind === 'mount') {
      const id = groupIdOf(ev.asset, ev.ports);
      let group = groups.get(id);
      if (!group) {
        group = {
          id,
          asset: ev.asset,
          ports: canonicalPair(ev.ports),
          state: 'mounted',
          mounts: [],
          parks: [],
          ends: {},
          firstAt: ev.at ?? 0,
        };
        groups.set(id, group);
      }
      group.mounts.push(ev);
      group.state = 'mounted';
      const end = ev.end ?? 'patch';
      group.ends[end] = { at: ev.at ?? 0, seq: ev.seq };
      if (end === 'patch') {
        group.ends.local = group.ends.local ?? { at: ev.at ?? 0, seq: ev.seq };
        group.ends.peer = group.ends.peer ?? { at: ev.at ?? 0, seq: ev.seq };
      }
      for (const port of group.ports) {
        portOwners.set(port, { groupId: id, asset: ev.asset, at: ev.at ?? 0, seq: ev.seq });
      }
    } else if (ev.kind === 'park') {
      const id = groupIdOf(ev.asset, ev.ports);
      let group = groups.get(id);
      if (!group) {
        // 先有归还回报而没有本日志中的 mount（基础资料里的占用可能更早）：仍登记该组。
        group = {
          id,
          asset: ev.asset,
          ports: canonicalPair(ev.ports),
          state: 'parked',
          mounts: [],
          parks: [],
          ends: {},
          firstAt: ev.at ?? 0,
        };
        groups.set(id, group);
      }
      group.parks.push(ev);
      group.state = 'parked';
      group.parkedAt = ev.at ?? 0;
      // park 只确认所列那组实物端口的归还：仅清理确属本组的端口占用；
      // 若端口已被更新的 mount 组接管（如同名 L0 被新配线组占用），不得误清。
      group.portReleases = group.ports.map((port) => {
        const owner = portOwners.get(port);
        if (owner && owner.groupId === id) {
          portOwners.delete(port);
          return { port, released: true };
        }
        return { port, released: false, heldBy: owner?.groupId ?? null };
      });
    } else if (ev.kind === 'placement') {
      // 单端落位回报：{ asset, end:'local'|'peer', port, pair? }
      const ports = ev.pair ?? [ev.port, ev.otherPort].filter(Boolean);
      if (ports.length === 2) {
        const id = groupIdOf(ev.asset, ports);
        let group = groups.get(id);
        if (!group) {
          group = {
            id,
            asset: ev.asset,
            ports: canonicalPair(ports),
            state: 'mounted',
            mounts: [],
            parks: [],
            ends: {},
            firstAt: ev.at ?? 0,
          };
          groups.set(id, group);
        }
        group.ends[ev.end] = { at: ev.at ?? 0, seq: ev.seq };
        group.state = 'mounted';
        if (ev.end === 'local') for (const p of group.ports) portOwners.set(p, { groupId: id, asset: ev.asset, at: ev.at ?? 0, seq: ev.seq });
      }
    }
  }

  const activeGroups = [...groups.values()].filter((g) => g.state === 'mounted');
  const parkedGroups = [...groups.values()].filter((g) => g.state === 'parked');

  const portStatus = {};
  for (const port of caseData?.labels?.ports ?? []) {
    const owner = portOwners.get(port) ?? null;
    const activeHere = activeGroups.filter((g) => g.ports.includes(port));
    portStatus[port] = {
      port,
      owner: owner ? { asset: owner.asset, groupId: owner.groupId } : null,
      activeGroups: activeHere.map((g) => g.id),
      occupied: activeHere.length > 0,
    };
  }

  // ---- 申请与决策（项目工作流事件）----
  const applications = new Map();
  for (const ev of allEvents) {
    if (ev.kind === 'application') {
      applications.set(ev.id, {
        id: ev.id,
        type: ev.appType,
        actor: ev.actor ?? 'technician',
        at: ev.at ?? 0,
        request: ev.request ?? {},
        decisions: [],
        trace: [],
        status: 'submitted',
      });
    }
    const app = ev.applicationId ? applications.get(ev.applicationId) : null;
    if (app) {
      if (ev.kind === 'decision') app.decisions.push(ev);
      if (ev.kind === 'command') app.trace.push(ev);
      if (ev.kind === 'application-note') app.trace.push(ev);
    }
  }
  reconcileApplications(applications, { groups, activeGroups, evidence });

  return {
    caseData,
    events: allEvents,
    baseEvents,
    extraEvents,
    evidence,
    diagrams: mapping.evaluated,
    diagramCandidates: diagrams,
    mapping,
    labels,
    selector,
    endpoints,
    groups: [...groups.values()],
    groupMap: groups,
    activeGroups,
    parkedGroups,
    portStatus,
    assets: caseData?.assets ?? {},
    caseRequests: caseData?.requests ?? null,
    localArt: caseData?.localArt ?? null,
    applications: [...applications.values()],
    applicationsById: applications,
    controls: caseData?.controls ?? null,
  };
}

// 根据两端实际落位与 park 回报，把申请推进到最终登记状态。
function reconcileApplications(applications, { groups }) {
  const findGroup = (asset, ports) => {
    const key = `${asset}@${canonicalPair(ports).join('~')}`;
    return groups.get(key) ?? null;
  };

  for (const app of applications.values()) {
    if (app.type === 'takeover') {
      const { asset, to } = app.request;
      const group = findGroup(asset, to);
      const hasLocal = group?.ends?.local;
      const hasPeer = group?.ends?.peer;
      const lastDecision = app.decisions.at(-1);
      if (lastDecision?.verdict === 'blocked') {
        app.status = 'blocked';
      } else if (group && hasLocal && hasPeer) {
        app.status = 'registered';
        app.registeredAt = Math.max(hasLocal.at ?? 0, hasPeer.at ?? 0);
        app.confirmation = { local: hasLocal, peer: hasPeer };
      } else if (group && hasLocal) {
        app.status = 'awaiting-peer';
        app.confirmation = { local: hasLocal, peer: null };
      } else if (group && hasPeer) {
        app.status = 'awaiting-local';
        app.confirmation = { local: null, peer: hasPeer };
      } else {
        app.status = 'dispatched';
      }
    } else if (app.type === 'release') {
      const { asset, ports, port } = app.request;
      const wantedPorts = ports ?? (port ? [port] : []);
      const matchingPark = [...groups.values()].find(
        (g) =>
          g.state === 'parked' &&
          g.asset === asset &&
          wantedPorts.every((p) => g.ports.includes(p)),
      );
      const lastDecision = app.decisions.at(-1);
      if (lastDecision?.verdict === 'blocked') {
        app.status = 'blocked';
      } else if (matchingPark) {
        app.status = 'registered';
        app.registeredAt = matchingPark.parkedAt;
        app.parkGroup = matchingPark.id;
      } else {
        app.status = 'pending-return';
      }
    } else if (app.type === 'probe') {
      app.status = 'completed';
    } else if (app.type === 'select') {
      // 选择命令本身不改变停位；状态由 status/策略层对照 detent 事实给出。
      app.status = app.decisions.at(-1)?.verdict === 'blocked' ? 'blocked' : 'command-recorded';
    }
  }
}

// 资产当前经营线路（uses 是已在用光的事实；wants/backup 是意图）。
export function assetRoutes(world) {
  const out = {};
  for (const [id, asset] of Object.entries(world.assets)) {
    out[id] = {
      id,
      inService: Array.isArray(asset.uses) ? asset.uses : null,
      wants: asset.wants ?? null,
      backup: asset.backup ?? null,
      liveGroups: world.activeGroups.filter((g) => g.asset === id).map((g) => ({
        id: g.id,
        ports: g.ports,
        ends: Object.keys(g.ends),
      })),
    };
  }
  return out;
}

export function findActiveGroupForPort(world, port) {
  return world.activeGroups.filter((g) => g.ports.includes(port));
}
