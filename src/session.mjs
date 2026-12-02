// 本地联调会话：固定的 case 离线事实 + 追加式项目事件日志（JSONL）。
// 技师提交试测/接管/还口，系统做策略闸门、驱动合成光端、记录事件；
// 使用方随时 replay 同一日志核对某路是否接成功或仍依赖另一端动作。

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildWorld } from './world.mjs';
import { checkRelease, checkTakeover } from './policy.mjs';
import { SyntheticOpticalEndpoint } from './synthetic.mjs';
import {
  loadCase,
  normalizeEvent,
  normalizeEvents,
  parseIngestPayload,
} from './case.mjs';

export const DEFAULT_STATE_DIR = '.optical';

export class Session {
  constructor({ caseData, casePath = null, stateDir = null, endpoint = null } = {}) {
    if (!caseData) throw new Error('Session 需要 caseData');
    this.caseData = caseData;
    this.casePath = casePath;
    this.stateDir = stateDir;
    this.logPath = stateDir ? join(stateDir, 'events.jsonl') : null;
    this.events = [];
    this.seq = 0;
    this.endpoint = endpoint ?? new SyntheticOpticalEndpoint({ topology: 'direct' });
  }

  static async open({ casePath, stateDir = DEFAULT_STATE_DIR } = {}) {
    const caseData = await loadCase(casePath);
    const session = new Session({ caseData, casePath: casePath ?? null, stateDir });
    try {
      const text = await readFile(session.logPath, 'utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const ev = JSON.parse(trimmed);
        session.events.push(ev);
        session.seq = Math.max(session.seq, ev.seq ?? 0);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return session;
  }

  async save() {
    if (!this.logPath) return;
    await mkdir(this.stateDir, { recursive: true });
    const lines = this.events.map((e) => JSON.stringify(e));
    await writeFile(this.logPath, `${lines.join('\n')}\n`, 'utf8');
  }

  // 追加一条项目事件（归一化对象）。
  append(event) {
    this.seq += 1;
    const stored = { seq: this.seq, recordedAt: new Date().toISOString(), ...event };
    this.events.push(stored);
    return stored;
  }

  // 导入设备回报/新布线图（已解析的载荷），返回落入日志的事件数。
  ingestPayload(payload, { source = 'ingest' } = {}) {
    const { diagrams, events } = parseIngestPayload(payload);
    for (const diagram of diagrams) {
      this.append({ kind: 'diagram', diagram, source });
    }
    const normalized = normalizeEvents(events, { source });
    for (const ev of normalized) {
      const { seq: _ignored, ...rest } = ev;
      this.append({ ...rest, source: ev.source ?? source });
    }
    return { diagrams: diagrams.map((d) => d.id), events: normalized.length };
  }

  // 直接追加一组已归一化或紧凑数组事件（场景脚本/测试用）。
  ingestEvents(rawEvents, { source = 'report' } = {}) {
    const normalized = normalizeEvents(rawEvents, { source });
    for (const ev of normalized) {
      const { seq: _ignored, ...rest } = ev;
      this.append({ ...rest, source: ev.source ?? source });
    }
    return normalized;
  }

  ingestEvent(raw, { source = 'report' } = {}) {
    const ev = normalizeEvent(raw, { source });
    const { seq: _ignored, ...rest } = ev;
    return this.append(rest);
  }

  world() {
    return buildWorld(this.caseData, this.events);
  }

  nextApplicationId(prefix) {
    let max = 0;
    for (const ev of this.events) {
      const m = /^[A-Z]+-(\d+)$/.exec(ev.id ?? '');
      if (m && ev.id.startsWith(prefix)) max = Math.max(max, Number(m[1]));
    }
    return `${prefix}-${max + 1}`;
  }

  nextProbeToken(world) {
    let max = 0;
    for (const p of world.evidence.reports.map((r) => r.token)) {
      const m = /^t(\d+)$/i.exec(p);
      if (m) max = Math.max(max, Number(m[1]));
    }
    for (const ev of this.events) {
      if (ev.kind === 'probe' && ev.token) {
        const m = /^t(\d+)$/i.exec(ev.token);
        if (m) max = Math.max(max, Number(m[1]));
      }
    }
    return `t${max + 1}`;
  }

  nextWindow(world, pair) {
    let end = 0;
    for (const p of world.evidence.proofs) end = Math.max(end, p.window[1]);
    for (const ev of this.events) {
      if (ev.kind === 'probe' && Array.isArray(ev.window)) end = Math.max(end, ev.window[1]);
    }
    // RX 是分时口：新时段整体排在已有测量之后，避免任何重叠。
    return [end + 1, end + 2];
  }

  clockAt(world) {
    let t = 0;
    for (const e of world.events) t = Math.max(t, Number(e.at ?? 0));
    return t;
  }

  // 技师提交试测：合成光端当场产出同测量双头并关联。
  submitProbe({ from, to, token = null, generation = 'p2', window = null, actor = 'technician' } = {}) {
    if (!from || !to) throw new Error('试测申请需要 --from 与 --to');
    const world = this.world();
    const finalToken = token ?? this.nextProbeToken(world);
    const finalWindow = window ?? this.nextWindow(world, [from, to]);
    const id = this.nextApplicationId('PR');
    const at = this.clockAt(world) + 1;
    this.append({
      kind: 'application',
      id,
      appType: 'probe',
      actor,
      at,
      request: { from, to, token: finalToken, generation, window: finalWindow },
    });
    const records = this.endpoint.probeSession({
      token: finalToken,
      from,
      to,
      generation,
      window: finalWindow,
    });
    for (const rec of records) this.append(rec);
    this.append({
      kind: 'decision',
      applicationId: id,
      verdict: 'accepted',
      code: 'PROBE_DISPATCHED',
      at,
      reason: '合成光端已执行试测并回传两个头记录',
    });
    const after = this.world();
    const report = after.evidence.reports.find((r) => r.token === finalToken);
    return {
      applicationId: id,
      token: finalToken,
      window: finalWindow,
      correlation: report?.pairs?.[0]?.correlation ?? null,
      proof: after.evidence.proofByPair.get([from, to].sort().join('~')) ?? null,
      world: after,
    };
  }

  // 技师提交接管：策略闸门 → 登记申请 → 合成本端落位回报；接收端回报另由 ingest 进入。
  submitTakeover(req, { actor = 'technician' } = {}) {
    const world = this.world();
    const decision = checkTakeover(world, req);
    const id = this.nextApplicationId('TO');
    const at = this.clockAt(world) + 1;
    this.append({
      kind: 'application',
      id,
      appType: 'takeover',
      actor,
      at,
      request: {
        asset: req.asset,
        to: [...req.to],
        from: req.from ? [...req.from] : null,
        releasePort: req.releasePort ?? null,
      },
    });
    this.append({
      kind: 'decision',
      applicationId: id,
      verdict: decision.verdict === 'accept' ? 'accepted' : 'blocked',
      code: decision.code,
      at,
      reasons: decision.reasons,
      warnings: decision.warnings,
      alternatives: decision.alternatives,
    });

    let receipt = null;
    if (decision.verdict === 'accept') {
      this.append({ kind: 'command', applicationId: id, command: 'patch-local-placement', at, target: [...req.to] });
      receipt = this.endpoint.localPlacement({ asset: req.asset, ports: req.to, at });
      this.append(receipt);
    }
    return { applicationId: id, decision, receipt, world: this.world() };
  }

  // 技师提交还口：闸门决定直接挡住还是放行；放行后由合成端/设备 park 回报完成登记。
  submitRelease(req, { actor = 'technician' } = {}) {
    const world = this.world();
    const gate = checkRelease(world, req);
    const id = this.nextApplicationId('RL');
    const at = this.clockAt(world) + 1;
    const groupPorts =
      req.group ??
      world.activeGroups.find((g) => g.ports.includes(req.port) && (!req.asset || g.asset === req.asset))?.ports ??
      world.assets[req.asset]?.uses ??
      (req.port ? [req.port] : null);

    this.append({
      kind: 'application',
      id,
      appType: 'release',
      actor,
      at,
      request: { asset: req.asset ?? null, port: req.port ?? null, ports: req.ports ?? (groupPorts ? [...groupPorts] : null), group: groupPorts ? [...groupPorts] : null },
    });

    const blocked = gate.verdict === 'block';
    this.append({
      kind: 'decision',
      applicationId: id,
      verdict: blocked ? 'blocked' : 'accepted',
      code: gate.code,
      at,
      reason: gate.reason,
      facts: gate.facts,
      requiredBeforeRelease: gate.requiredBeforeRelease ?? [],
      alternatives: gate.alternatives ?? [],
    });

    let park = null;
    if (!blocked && gate.verdict !== 'free') {
      this.append({ kind: 'command', applicationId: id, command: 'return-port-group', at, target: groupPorts });
      if (groupPorts && groupPorts.length === 2) {
        park = this.endpoint.parkGroup({ asset: req.asset ?? world.activeGroups.find((g) => g.ports.includes(req.port))?.asset ?? 'unknown', ports: groupPorts, at });
        this.append(park);
      }
    } else if (!blocked) {
      this.append({ kind: 'application-note', applicationId: id, at, note: '台账中该口已空闲或已有 park 回报，本次申请为登记确认' });
    }
    return { applicationId: id, gate, park, world: this.world() };
  }
}

export async function openSession(options) {
  return Session.open(options);
}
