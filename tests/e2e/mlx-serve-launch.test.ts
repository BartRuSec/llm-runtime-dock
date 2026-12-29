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
import { startFakeRuntime } from '../helpers/fake-runtime.js';
import { FAKE_MLX_SERVE, fakeLocation, fixtureCli, freePort, tempDir } from '../helpers/env.js';

/**
 * What actually reaches `mlx-serve`: one server per model, started with
 * `--model <dir>`, and stopped to switch.
 *
 * The adapter's own tests assert `serveArgs` and the residency decisions; this
 * runs a real process behind the real service, so the argv, the restart on a
 * switch and the shutdown are all seen end to end.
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
    const registry = createAdapterRegistry([adapter()]);
    const config = parseConfig(
      registry,
      `
runtimes:
  mlx: { adapter: mlx-serve, port: ${port}, options: { model_dir: ${JSON.stringify(dir.path)} } }
models:
  big: { runtime: mlx, backend_model: org/big, options: { kv_quant: '8' }, extra_args: [--drafter, /d/big] }
  small: { runtime: mlx, backend_model: org/small }
`,
      fakeLocation(),
    );
    service = createDockService({ config, registry, logger, readyTimeoutMs: 20_000 });
  });

  afterEach(async () => {
    await service.shutdown().catch(() => {});
    delete process.env.FAKE_ARGV_FILE;
    dir.cleanup();
  });

  const spawns = () =>
    readFileSync(argvPath, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[]);

  it('starts the server on the model, with the gateway owning host and port', async () => {
    await service.switchTo('big');
    expect(spawns()[0]).toEqual([
      '--serve',
      '--model',
      join(dir.path, 'org', 'big'),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--kv-quant',
      '8',
      '--drafter',
      '/d/big',
    ]);
  });

  it('stops the server it spawned when the gateway shuts down', async () => {
    await service.switchTo('big');
    expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);

    await service.shutdown();

    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it('attaches to a server already serving the model and leaves it running', async () => {
    const external = await startFakeRuntime({
      port,
      multi: true,
      mlxServe: true,
      models: ['org/big'],
      loaded: ['org/big'],
    });
    try {
      await service.switchTo('big');
      await service.shutdown();
      expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);
    } finally {
      await external.stop();
    }
  });

  it('refuses to replace a server it did not start that serves another model', async () => {
    const external = await startFakeRuntime({
      port,
      multi: true,
      mlxServe: true,
      models: ['org/small'],
      loaded: ['org/small'],
    });
    try {
      await expect(service.switchTo('big')).rejects.toMatchObject({
        code: 'RUNTIME_START_FAILED',
      });
      expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);
    } finally {
      await external.stop();
    }
  });

  it('restarts the server on the other model when switching, one model resident', async () => {
    await service.switchTo('big');
    await service.switchTo('small');
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`);
    const body = (await response.json()) as { data: Array<{ id: string; state: string }> };
    expect(body.data.filter((row) => row.state === 'ready').map((row) => row.id)).toEqual([
      'org/small',
    ]);
    // One spawn per model: the first server is stopped to free the slot.
    expect(spawns().map((argv) => argv[2])).toEqual([
      join(dir.path, 'org', 'big'),
      join(dir.path, 'org', 'small'),
    ]);
  });
});
