import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMlxServeAdapter } from '@llm-runtime-dock/adapter-mlx-serve';
import {
  createAdapterRegistry,
  createDockService,
  createLogger,
  parseConfig,
} from '@llm-runtime-dock/core';
import type { DockService } from '@llm-runtime-dock/core';
import { FAKE_MLX_SERVE, fakeLocation, fixtureCli, freePort, tempDir } from '../helpers/env.js';

/**
 * What actually reaches `mlx-serve` and what it is asked to do over HTTP.
 *
 * The adapter's own tests assert `serveArgs` and the payload shapes; this runs a
 * real process behind the real service, so the argv, the load call and the
 * one-resident-model rule are all seen end to end.
 */

const logger = createLogger({ level: 'error', write: () => {} });

describe('mlx-serve end to end', () => {
  let dir: ReturnType<typeof tempDir>;
  let argvPath: string;
  let service: DockService;
  let port: number;
  const adapter = () =>
    createMlxServeAdapter({ ...fixtureCli(FAKE_MLX_SERVE), logger, startupTimeoutMs: 20_000 });

  beforeEach(async () => {
    dir = tempDir();
    argvPath = join(dir.path, 'argv.log');
    port = await freePort();
    process.env.FAKE_ARGV_FILE = argvPath;
    process.env.FAKE_MODELS = 'org/big,org/small';
    const registry = createAdapterRegistry([adapter()]);
    const config = parseConfig(
      registry,
      `
runtimes:
  mlx: { adapter: mlx-serve, port: ${port}, options: { kv_quant: '8' } }
models:
  big: { runtime: mlx, backend_model: org/big }
  small: { runtime: mlx, backend_model: org/small }
`,
      fakeLocation(),
    );
    service = createDockService({ config, registry, logger, readyTimeoutMs: 20_000 });
  });

  afterEach(async () => {
    await service.shutdown().catch(() => {});
    // Shutdown releases models, not the mlx-serve server it spawned, so the
    // fixture has to be shut down here or it outlives the run.
    await fetch(`http://127.0.0.1:${port}/__shutdown`).catch(() => {});
    delete process.env.FAKE_ARGV_FILE;
    delete process.env.FAKE_MODELS;
    dir.cleanup();
  });

  it('starts the server from flags alone, with the gateway owning host and port', async () => {
    await service.switchTo('big');
    const argv = readFileSync(argvPath, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[])[0];
    expect(argv).toEqual([
      '--serve',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--kv-quant',
      '8',
    ]);
  });

  it('leaves exactly one model resident across a switch, on one server', async () => {
    await service.switchTo('big');
    await service.switchTo('small');
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`);
    const body = (await response.json()) as { data: Array<{ id: string; state: string }> };
    expect(body.data.filter((row) => row.state === 'ready').map((row) => row.id)).toEqual([
      'org/small',
    ]);
    // One spawn only: the server is shared and stays up between the two entries.
    const spawns = readFileSync(argvPath, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    expect(spawns).toHaveLength(1);
  });
});
