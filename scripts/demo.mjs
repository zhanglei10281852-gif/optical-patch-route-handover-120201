#!/usr/bin/env node
// 展前联调演示：依次运行三个内置剧本并打印中文过程与断言。
// 用法：node scripts/demo.mjs [danger|d2-branch|select-offline|all]
import { runAllScenarios, runScenario } from '../src/scenarios.mjs';
import { renderScenario } from '../src/render.mjs';

const name = process.argv[2] ?? 'danger';
const results = name === 'all' ? await runAllScenarios() : [await runScenario(name)];

for (const result of results) {
  console.log(renderScenario(result));
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n演示未通过：${failed.map((r) => r.name).join(', ')}`);
  process.exitCode = 1;
} else {
  console.log(`\n全部剧本通过（${results.length} 个）。下一位技师可用 \`optical status\` 接着核对确认过的事实。`);
}
