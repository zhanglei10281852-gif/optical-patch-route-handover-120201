import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Session } from '../src/session.mjs';
import { loadCase } from '../src/case.mjs';
import { main } from '../src/cli.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const bin = join(repoRoot, 'bin', 'optical.mjs');
const example = (name) => join(repoRoot, 'examples', name);

function capture() {
  const out = [];
  const err = [];
  return {
    out, err,
    stdout: { write: (text) => out.push(String(text)) },
    stderr: { write: (text) => err.push(String(text)) },
    text: () => out.join(''),
    errText: () => err.join(''),
  };
}

async function tempState() {
  const dir = await mkdtemp(join(tmpdir(), 'optical-workflow-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('Session 试测产出同测量双头并立即双向关联', async () => {
  const session = new Session({ caseData: await loadCase() });
  const result = session.submitProbe({ from: 'L1', to: 'RX', token: 't9', window: [20, 21] });
  assert.equal(result.correlation.ok, true);
  assert.equal(result.proof.pairKey, 'L1~RX');
  assert.equal(result.proof.ok, true);
});

test('事件日志持久化后，下一位技师重新打开会话能看到确认过的事实与在途申请', async (t) => {
  const { dir, cleanup } = await tempState();
  t.after(cleanup);

  const s1 = await Session.open({ stateDir: dir });
  const to = s1.submitTakeover({ asset: 'display1', to: ['L0', 'RX'], from: ['L0', 'R0'], releasePort: 'R0' });
  assert.equal(to.decision.verdict, 'accept');
  const blocked = s1.submitRelease({ asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  assert.equal(blocked.gate.verdict, 'block');
  await s1.save();

  // 模拟换班：新进程式地重新打开同一日志。
  const s2 = await Session.open({ stateDir: dir });
  const w2 = s2.world();
  assert.equal(w2.applicationsById.get(to.applicationId).status, 'awaiting-peer');
  const rl = w2.applications.filter((a) => a.type === 'release');
  assert.equal(rl.at(-1).status, 'blocked');

  // 设备回报与新布线图进入项目。
  const ready = JSON.parse(await readFile(example('peer-ready-display1.json'), 'utf8'));
  const park = JSON.parse(await readFile(example('peer-park-display1.json'), 'utf8'));
  assert.deepEqual(s2.ingestPayload(ready), { diagrams: [], events: 1 });
  s2.ingestPayload(park);
  await s2.save();

  const s3 = await Session.open({ stateDir: dir });
  const w3 = s3.world();
  assert.equal(w3.applicationsById.get(to.applicationId).status, 'registered');
  assert.equal(w3.portStatus.R0.occupied, false);
  const again = s3.submitRelease({ asset: 'display1', port: 'R0', group: ['L0', 'R0'] });
  assert.equal(again.gate.verdict, 'free');
  await s3.save();

  const s4 = await Session.open({ stateDir: dir });
  const finalRelease = s4.world().applications.filter((a) => a.type === 'release').at(-1);
  assert.equal(finalRelease.status, 'registered');
});

test('CLI analyze 输出完整路径解释与预审结论', async () => {
  const io = capture();
  const code = await main(['analyze'], io);
  assert.equal(code, 0);
  const text = io.text();
  for (const needle of ['同次测量', 't1', 't2', 't3', 'mirrored-unclear', 'OLD_PORT_STILL_LIVE', 'L1↔R1', 'continue-original']) {
    assert.match(text, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `缺少 ${needle}`);
  }
});

test('CLI simulate danger 全部断言通过且退出 0', async () => {
  const io = capture();
  const code = await main(['simulate', 'danger'], io);
  assert.equal(code, 0, io.errText());
  assert.match(io.text(), /全部通过 ✓（34\/34）/);
});

test('CLI 还口被挡时退出码 2，输出阻断码与不抢同一口的办法', async (t) => {
  const { dir, cleanup } = await tempState();
  t.after(cleanup);
  const io = capture();
  const code = await main(['--state', dir, 'submit', 'release', '--port', 'R0', '--asset', 'display1'], io);
  assert.equal(code, 2);
  assert.match(io.text(), /OLD_PORT_STILL_LIVE/);
  assert.match(io.text(), /use-disjoint-row/);
  assert.match(io.text(), /L1↔R1/);
});

test('CLI --json 状态输出可被机器核对', async (t) => {
  const { dir, cleanup } = await tempState();
  t.after(cleanup);
  const io = capture();
  const code = await main(['--state', dir, 'status', '--asset', 'display2', '--pair', 'L1-R1', '--json'], io);
  assert.equal(code, 0, io.errText());
  const payload = JSON.parse(io.text());
  assert.equal(payload.focus.verdict, 'unproven-single-head');
});

test('CLI ingest 新布线图（JSON 模式）返回图 id', async (t) => {
  const { dir, cleanup } = await tempState();
  t.after(cleanup);
  const io = capture();
  const code = await main(['--state', dir, 'ingest', example('new-diagram.json'), '--json'], io);
  assert.equal(code, 0, io.errText());
  const payload = JSON.parse(io.text());
  assert.deepEqual(payload.diagrams, ['workshop-rev3-direct']);
});

test('CLI 无参数显示帮助并返回 0', async () => {
  const io = capture();
  const code = await main([], io);
  assert.equal(code, 0);
  assert.match(io.text(), /optical ——/);
});

test('可执行入口 spawn：剧本通过；危险还口退出码 2', async (t) => {
  const ok = spawnSync(process.execPath, [bin, 'simulate', 'select-offline'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /全部通过 ✓（3\/3）/);

  const { dir, cleanup } = await tempState();
  t.after(cleanup);
  const blocked = spawnSync(
    process.execPath,
    [bin, '--state', dir, 'submit', 'release', '--port', 'R0', '--asset', 'display1'],
    { encoding: 'utf8' },
  );
  assert.equal(blocked.status, 2);
  assert.match(blocked.stdout, /OLD_PORT_STILL_LIVE/);
});
