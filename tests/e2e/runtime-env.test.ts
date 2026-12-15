import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMtplxAdapter } from '@llm-runtime-dock/adapter-mtplx';
import {
  createAdapterRegistry,
  createDockService,
  createLogger,
  parseConfig,
} from '@llm-runtime-dock/core';
import type { DockService } from '@llm-runtime-dock/core';
import { FAKE_MTPLX, fixtureCli, freePort, tempDir } from '../helpers/env.js';

/**
 * `env` and `env_file` reach the launched backend (§12), `env` winning over the
 * file, and the values never show up in a log line. Synthetic files only.
 */

const SECRET = 'sekret-value-9f3a';

describe('runtime env', () => {
  let dir: ReturnType<typeof tempDir>;
  let service: DockService;
  let lines: string[];

  beforeEach(() => {
    dir = tempDir();
    lines = [];
  });

  afterEach(async () => {
    await service?.shutdown().catch(() => {});
    delete process.env.FAKE_ENV_FILE;
    delete process.env.FAKE_ENV_KEYS;
    dir.cleanup();
  });

  const launch = async (runtimeExtra: string, location = join(dir.path, 'config.yaml')) => {
    const envOut = join(dir.path, 'env.log');
    process.env.FAKE_ENV_FILE = envOut;
    process.env.FAKE_ENV_KEYS = 'LRD_FROM_FILE,LRD_SHARED,LRD_INLINE';
    const logger = createLogger({ level: 'debug', write: (line) => lines.push(line) });
    const registry = createAdapterRegistry([
      createMtplxAdapter({ ...fixtureCli(FAKE_MTPLX), logger, startupTimeoutMs: 20_000 }),
    ]);
    const port = await freePort();
    const config = parseConfig(
      registry,
      `
runtimes:
  mtplx:
    adapter: mtplx
    port: ${port}
${runtimeExtra}
models:
  quality: { runtime: mtplx, backend_model: fake-model }
`,
      { path: location, found: true, candidates: [location], source: 'flag' },
    );
    service = createDockService({ config, registry, logger, readyTimeoutMs: 20_000 });
    await service.switchTo('quality');
    return JSON.parse(readFileSync(envOut, 'utf8').trim().split('\n')[0]!) as Record<
      string,
      string | null
    >;
  };

  it('gives the backend env_file values, with inline env winning', async () => {
    // A relative path: it must resolve against the config file's directory.
    writeFileSync(join(dir.path, 'one.env'), `LRD_FROM_FILE=${SECRET}\nLRD_SHARED=file\n`);
    const seen = await launch(
      `    env: { LRD_SHARED: inline, LRD_INLINE: yes }\n    env_file: one.env`,
    );
    expect(seen).toEqual({ LRD_FROM_FILE: SECRET, LRD_SHARED: 'inline', LRD_INLINE: 'yes' });
  });

  it('never writes a secret value to the log', async () => {
    writeFileSync(join(dir.path, 'one.env'), `LRD_FROM_FILE=${SECRET}\n`);
    await launch(`    env: { LRD_INLINE: ${SECRET} }\n    env_file: one.env`);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('fails the start with the path, not the content, when the file is missing', async () => {
    const missing = join(dir.path, 'missing.env');
    await expect(launch(`    env_file: ${JSON.stringify(missing)}`)).rejects.toMatchObject({
      message: expect.stringContaining(missing),
    });
  });
});
