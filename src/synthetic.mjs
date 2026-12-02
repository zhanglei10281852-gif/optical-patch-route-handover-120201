// 合成光端：项目只对接本地合成的光端与事件，不触达真实设备/网络事务。
// 它把技师的试测/接管命令变成确定性的设备事件（双头 probe、本端落位 mount、
// 还口 park），供本地联调与事件回放使用。

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// 确定性损耗读数（整数 dB，与 case 资料的读数风格一致）。
function lossFor(token, from, to, salt = 0) {
  return 1 + (hashString(`${token}|${from}|${to}|${salt}`) % 5); // 1..5
}

export class SyntheticOpticalEndpoint {
  constructor({ topology = 'direct' } = {}) {
    // topology: 'direct' | 'mirrored' | null(全通的联调台)
    this.topology = topology;
    this.routes = new Map();
    if (topology === 'direct') {
      this.routes.set('L0~R0', true);
      this.routes.set('L1~R1', true);
    } else if (topology === 'mirrored') {
      this.routes.set('L0~R1', true);
      this.routes.set('L1~R0', true);
    }
  }

  // 一次试测产生同 token、同时段、反向互补的两个头记录 —— 天然满足双向关联条件。
  probeSession({ token, from, to, generation = 'p2', window, direction = 'forward' }) {
    const pairKey = [from, to].sort().join('~');
    let reachable = true;
    if (this.topology && /^[LR]\d$/.test(from) && /^[LR]\d$/.test(to)) {
      reachable = this.routes.has(pairKey);
    }
    const base = {
      kind: 'probe',
      token,
      generation,
      window: [window[0], window[1]],
      source: 'synthetic-endpoint',
      synthetic: true,
    };
    const forward = {
      ...base,
      from,
      to,
      direction: 'forward',
      loss: reachable ? lossFor(token, from, to, 0) : null,
      ok: reachable,
      at: window[0],
    };
    const back = {
      ...base,
      from: to,
      to: from,
      direction: 'return',
      loss: reachable ? lossFor(token, to, from, 1) : null,
      ok: reachable,
      at: window[0],
    };
    // 与资料一致：正向记录在前、回向记录在后。
    return direction === 'forward' ? [forward, back] : [back, forward];
  }

  // 本端（本地合成光端）执行配线落位后回报的 mount（带 end 标记）。
  localPlacement({ asset, ports, at, end = 'local' }) {
    return {
      kind: 'mount',
      asset,
      ports: [...ports],
      at,
      end,
      source: 'synthetic-local-end',
      synthetic: true,
    };
  }

  // 执行实物归还，回报 park；只携带所还组的两个端口（不扩大确认范围）。
  parkGroup({ asset, ports, at }) {
    return {
      kind: 'park',
      asset,
      ports: [...ports],
      at,
      source: 'synthetic-local-end',
      synthetic: true,
    };
  }

  // 选择器命令阶段事件：收到命令只产生 chooseAck；真实停位由 detent 回报。
  selectCommand({ side, letter, generation, at, online = true }) {
    const ack = {
      kind: 'chooseAck',
      side,
      letter,
      generation,
      at,
      end: side,
      source: 'synthetic-selector',
      synthetic: true,
    };
    if (!online) return { ack, detent: null };
    const detent = { ...ack, kind: 'detent' };
    return { ack, detent };
  }
}
