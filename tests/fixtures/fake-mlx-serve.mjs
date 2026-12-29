#!/usr/bin/env node
// Stands in for the `mlx-serve` CLI. It has no subcommand for serving: the
// flags alone start the server, exactly as with the real thing.
//
//   mlx-serve --serve [--model DIR] --host H --port P
//
// With `--model DIR` the server serves that one model, resident from the start and
// named by the last two path segments (`Org/Name`); without it, FAKE_MODELS.

import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);

function flag(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.env.FAKE_ARGV_FILE) {
  appendFileSync(process.env.FAKE_ARGV_FILE, `${JSON.stringify(argv)}\n`);
}

if (argv.includes('--serve')) {
  process.env.FAKE_MULTI = '1';
  process.env.FAKE_API_FLAVOR = 'mlx-serve';
  process.env.FAKE_HOST = flag('--host') ?? '127.0.0.1';
  process.env.FAKE_PORT = flag('--port') ?? '0';
  // A spawned mlx-serve discovers models under its model directory. The fixture
  // takes that list from FAKE_MODELS, which it inherits from whatever started it.
  process.env.FAKE_MODELS = process.env.FAKE_MODELS ?? '';
  const modelDir = flag('--model');
  if (modelDir) {
    const id = modelDir.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
    process.env.FAKE_MODELS = id;
    process.env.FAKE_LOADED = id;
  }
  await import(fileURLToPath(new URL('./fake-runtime.mjs', import.meta.url)));
} else {
  process.stderr.write(`unknown arguments: ${argv.join(' ')}\n`);
  process.exit(2);
}
