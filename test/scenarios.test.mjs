import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAllScenarios, runScenario } from '../src/scenarios.mjs';

test('danger 剧本：34 项不变量全部通过', async () => {
  const result = await runScenario('danger');
  const failed = result.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], failed.map((c) => `${c.name}: ${c.detail}`).join('\n'));
  assert.equal(result.checks.length, 34);
});

test('d2-branch 与 select-offline 剧本全部通过', async () => {
  const [d2, offline] = await Promise.all([
    runScenario('d2-branch'),
    runScenario('select-offline'),
  ]);
  for (const result of [d2, offline]) {
    const failed = result.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, [], failed.map((c) => `${c.name}: ${c.detail}`).join('\n'));
  }
});

test('runAllScenarios 返回三个互斥/补充分支且均成功', async () => {
  const results = await runAllScenarios();
  assert.deepEqual(results.map((r) => r.name), ['danger', 'd2-branch', 'select-offline']);
  assert.ok(results.every((r) => r.ok));
});

test('未知剧本名报错', async () => {
  await assert.rejects(() => runScenario('nope'), /未知剧本/);
});
