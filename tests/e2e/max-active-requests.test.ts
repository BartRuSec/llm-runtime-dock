import { afterEach, describe, expect, it } from 'vitest';
import { createMtplxAdapter } from '@llm-runtime-dock/adapter-mtplx';
import {
  createAdapterRegistry,
  createDockService,
  createLogger,
  parseConfig,
} from '@llm-runtime-dock/core';
import type { DockService } from '@llm-runtime-dock/core';
import { FAKE_MTPLX, fakeLocation, fixtureCli, freePort, readAll } from '../helpers/env.js';
import { startFakeRuntime, type FakeRuntime } from '../helpers/fake-runtime.js';

/**
 * `max_active_requests` against a real (fake) streaming backend: with a limit
 * of one, the second request is held by the gateway until the first stream has
 * ended, rather than reaching the backend concurrently.
 */

const logger = createLogger({ level: 'error', write: () => {} });

describe('max_active_requests', () => {
  const servers: FakeRuntime[] = [];
  let service: DockService | undefined;

  afterEach(async () => {
    await service?.shutdown();
    for (const server of servers.splice(0)) await server.stop();
  });

  const start = async (limit: string): Promise<void> => {
    const port = await freePort();
    servers.push(
      await startFakeRuntime({
        port,
        model: 'qwen38',
        healthFlavor: 'mtplx',
        streamChunks: 10,
        streamDelayMs: 40,
      }),
    );
    const registry = createAdapterRegistry([
      createMtplxAdapter({ ...fixtureCli(FAKE_MTPLX), logger, startupTimeoutMs: 20_000 }),
    ]);
    const config = parseConfig(
      registry,
      `
runtimes:
  mtplx: { adapter: mtplx, port: ${port} }
models:
  coder:
    runtime: mtplx
    backend_model: qwen38
${limit}
`,
      fakeLocation(),
    );
    service = createDockService({ config, registry, logger, readyTimeoutMs: 20_000 });
  };

  const stream = async (): Promise<{ started: number; ended: number }> => {
    const response = await service!.proxy({
      path: 'chat/completions',
      body: JSON.stringify({ model: 'coder', messages: [], stream: true }),
      headers: {},
      signal: new AbortController().signal,
      requestId: `req-${Math.random()}`,
    });
    const started = Date.now();
    await readAll(response.stream);
    return { started, ended: Date.now() };
  };

  it('holds the second request until the first stream has ended', async () => {
    await start('    max_active_requests: 1');
    const first = stream();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = stream();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(service!.status().queueDepth).toBeGreaterThan(0);
    const [a, b] = await Promise.all([first, second]);
    // The second only got its response once the first had finished.
    expect(b.started).toBeGreaterThanOrEqual(a.ended - 5);
  });

  it('runs both streams at once without a limit', async () => {
    await start('');
    const first = stream();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = stream();
    const [a, b] = await Promise.all([first, second]);
    expect(b.started).toBeLessThan(a.ended);
  });
});
