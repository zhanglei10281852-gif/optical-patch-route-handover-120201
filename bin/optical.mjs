#!/usr/bin/env node
// optical CLI 可执行入口。
import { main } from '../src/cli.mjs';

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    console.error(error?.stack ?? error.message);
    process.exitCode = 1;
  });
