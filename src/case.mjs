// 离线资料与事件归一化。
//
// inputs/case.json 中的事件使用紧凑数组（资料约定），项目内部统一使用对象事件：
//   { seq, kind, at, ...payload }
// 紧凑数组的首元素是事件类型，字段顺序由资料格式固定；对象形式用于项目自己的
// 事件日志与设备回报（可带 end/source 等两端来源标记）。

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const BUNDLED_CASE = fileURLToPath(new URL('../inputs/case.json', import.meta.url));

export const GENERATION_RANK = (generation) => {
  if (typeof generation !== 'string') return 0;
  const match = /^p(\d+)$/i.exec(generation);
  return match ? Number(match[1]) : Number.NaN;
};

export function canonicalPair(ports) {
  if (!Array.isArray(ports) || ports.length !== 2) {
    throw new Error('端口对必须恰好包含两个端口');
  }
  return [...ports].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function pairKey(ports) {
  return canonicalPair(ports).join('~');
}

function asTime(value, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 把 case.json 风格的紧凑数组转成内部事件对象。
export function normalizeArrayEvent(raw, { source = 'input', seq = null } = {}) {
  if (!Array.isArray(raw)) throw new Error('紧凑事件必须是数组');
  const [kind, ...rest] = raw;
  const base = { kind, source, seq };
  switch (kind) {
    case 'mount':
    case 'park': {
      const [asset, a, b, at] = rest;
      if (!asset || !a || !b) throw new Error(`${kind} 事件缺少 asset/端口：${JSON.stringify(raw)}`);
      // 紧凑 mount/park 是整组配线的实物占用/归还报告（两端一起落位），
      // 显式端回报（对象事件 end=local/peer）会在导入时覆盖该标记。
      return { ...base, asset, ports: [a, b], at: asTime(at), end: 'patch' };
    }
    case 'chooseAck':
    case 'detent': {
      const [side, letter, generation, at] = rest;
      if (!side || !letter) throw new Error(`${kind} 事件缺少 side/letter：${JSON.stringify(raw)}`);
      return { ...base, side, letter, generation: generation ?? null, at: asTime(at) };
    }
    case 'peerLost': {
      const [side, at] = rest;
      if (!side) throw new Error(`peerLost 事件缺少 side：${JSON.stringify(raw)}`);
      return { ...base, side, at: asTime(at) };
    }
    case 'probe': {
      const [token, from, to, direction, generation, window, loss] = rest;
      if (!token || !from || !to || !direction) {
        throw new Error(`probe 事件字段不全：${JSON.stringify(raw)}`);
      }
      const win = Array.isArray(window) ? window.map(Number) : [0, 0];
      return {
        ...base,
        token,
        from,
        to,
        direction,
        generation: generation ?? null,
        window: [win[0] ?? 0, win[1] ?? win[0] ?? 0],
        loss: loss === undefined ? null : Number(loss),
        at: asTime(win[0]),
      };
    }
    default:
      // 未知事件类型保留原始载荷，交给上层决定是否忽略，而不是静默丢弃。
      return { ...base, raw: rest };
  }
}

// 对象形式事件：宽容地接受常见别名。
export function normalizeObjectEvent(raw, { source = 'report', seq = null } = {}) {
  if (Array.isArray(raw)) return normalizeArrayEvent(raw, { source, seq });
  if (!raw || typeof raw !== 'object') throw new Error('事件必须是数组或对象');
  const kind = raw.kind ?? raw.type;
  if (!kind) throw new Error('对象事件缺少 kind');
  const ev = { source: raw.source ?? source, seq, ...raw, kind };
  if (raw.at === undefined && raw.time !== undefined) ev.at = asTime(raw.time);
  else ev.at = asTime(raw.at, raw.t);
  if ((kind === 'mount' || kind === 'park') && !ev.ports) {
    if (Array.isArray(raw.pair)) ev.ports = raw.pair;
    else if (raw.a && raw.b) ev.ports = [raw.a, raw.b];
  }
  if (kind === 'probe' && !Array.isArray(ev.window) && Array.isArray(raw.period)) {
    ev.window = raw.period.map(Number);
  }
  return ev;
}

export function normalizeEvent(raw, options = {}) {
  return Array.isArray(raw) ? normalizeArrayEvent(raw, options) : normalizeObjectEvent(raw, options);
}

export function normalizeEvents(list, options = {}) {
  if (!Array.isArray(list)) throw new Error('事件列表必须是数组');
  return list.map((raw, i) => normalizeEvent(raw, { seq: i + 1, ...options }));
}

// 读取并做外层结构校验（资料入口只保证文件与 JSON 外层格式；领域校验在分析时进行）。
export async function loadCase(file = BUNDLED_CASE) {
  const text = await readFile(file, 'utf8');
  if (!text.trim()) throw new Error('case 资料为空');
  const data = JSON.parse(text);
  if (data === null || Array.isArray(data) || typeof data !== 'object') {
    throw new Error('case JSON 应为对象');
  }
  return data;
}

// 资料中的历史与观测是基础事实；controls 是分支脚本，requests 是待预审申请。
export function caseBaseEvents(caseData) {
  return [
    ...normalizeEvents(caseData.history ?? [], { source: 'case-history' }),
    ...normalizeEvents(caseData.observations ?? [], { source: 'case-observation' }),
  ];
}

// 把任意导入资料解析成“布线图 + 事件”两部分。
// 支持：
//   - case 风格对象（含 history/observations）
//   - { diagrams | candidates | diagram, events }
//   - 事件数组 / 单个事件对象 / 紧凑事件数组
export function parseIngestPayload(payload) {
  const diagrams = [];
  const events = [];

  const pushDiagram = (d, fallbackId) => {
    if (Array.isArray(d)) {
      // 直接给 routes 数组
      diagrams.push({ id: fallbackId ?? `diagram-${diagrams.length + 1}`, routes: d });
      return;
    }
    if (!d || typeof d !== 'object') throw new Error('布线图必须是对象或路由数组');
    const routes = d.routes ?? d.map ?? d.connections;
    if (!Array.isArray(routes) || routes.length === 0) {
      throw new Error('布线图缺少非空 routes');
    }
    diagrams.push({ id: d.id ?? fallbackId ?? `diagram-${diagrams.length + 1}`, ...d, routes });
  };

  if (Array.isArray(payload)) {
    // 可能是事件数组，也可能是 routes 数组：元素是二元数组且首项像端口时按路由处理，
    // 否则按事件处理。紧凑事件首项是类型字符串（mount/probe/...）。
    const looksLikeRoutes =
      payload.length > 0 &&
      payload.every(
        (item) =>
          Array.isArray(item) &&
          item.length === 2 &&
          item.every((x) => typeof x === 'string' && /^[L R]/.test(x)),
      );
    if (looksLikeRoutes) pushDiagram(payload, 'ingested-routes');
    else events.push(...payload);
    return { diagrams, events };
  }

  if (!payload || typeof payload !== 'object') throw new Error('导入内容必须是 JSON 对象或数组');

  if (Array.isArray(payload.diagrams)) payload.diagrams.forEach((d, i) => pushDiagram(d, `diagram-${i + 1}`));
  if (payload.diagram) pushDiagram(payload.diagram, 'ingested-diagram');
  if (Array.isArray(payload.candidates)) payload.candidates.forEach((d, i) => pushDiagram(d, d.id ?? `candidate-${i + 1}`));
  if (Array.isArray(payload.routes) && !payload.events) pushDiagram(payload.routes, payload.id ?? 'ingested-routes');
  if (Array.isArray(payload.history)) events.push(...payload.history);
  if (Array.isArray(payload.observations)) events.push(...payload.observations);
  if (Array.isArray(payload.events)) events.push(...payload.events);
  if (payload.kind) events.push(payload);
  if (payload.event) events.push(payload.event);

  if (!diagrams.length && !events.length) {
    throw new Error('导入资料中没有可识别的布线图或事件');
  }
  return { diagrams, events };
}
