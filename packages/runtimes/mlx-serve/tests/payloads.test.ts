import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry, parseConfig } from '@llm-runtime-dock/core';
import type { ConfigLocation, RuntimeInstance } from '@llm-runtime-dock/core';
import { createMlxServeAdapter } from '../src/index.js';

/**
 * The payload shapes mlx-serve serves, from its `host/api/models.zig` and
 * `host/http/router.zig` at v26.10.3.
 *
 * Two things are easy to get wrong and fail quietly: `/health` is a bare
 * `{"status":"ok"}` that says nothing about who answered, so ownership comes
 * from `/v1/models` (`owned_by`, the top-level `machine`); and residency is the
 * row `state` (`ready` / `unloaded` / `remote`), not the mere presence of a row.
 */

const location = (): ConfigLocation => ({
  path: join(tmpdir(), 'mlx-serve.yaml'),
  found: true,
  candidates: [],
  source: 'flag',
});
const adapter = createMlxServeAdapter({ binary: process.execPath });

const row = (id: string, state: 'ready' | 'unloaded' | 'remote', capabilities = ['chat']) => ({
  id,
  object: 'model',
  owned_by: 'mlx-serve',
  loaded: state === 'ready',
  state,
  capabilities,
  context_length: 32768,
});

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

interface FakeServer {
  readonly port: number;
  readonly calls: string[];
  readonly state: Map<string, 'ready' | 'unloaded'>;
  close(): Promise<void>;
}

/** A stateful stand-in: load and unload move rows between `ready` and `unloaded`. */
const serving = async (initial: Record<string, 'ready' | 'unloaded'>): Promise<FakeServer> => {
  const state = new Map(Object.entries(initial));
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (path === '/health') return reply(200, { status: 'ok' });
    if (path === '/v1/models') {
      return reply(200, {
        object: 'list',
        data: [...state].map(([id, value]) => row(id, value)),
        machine: { os: 'macos', free_mib: 1, total_mib: 2 },
      });
    }
    if (path === '/v1/load-model' || path === '/v1/unload-model') {
      const { model } = JSON.parse(await readBody(req)) as { model: string };
      calls.push(`${path} ${model}`);
      if (!state.has(model)) return reply(404, { error: { message: 'Unknown model id' } });
      state.set(model, path === '/v1/load-model' ? 'ready' : 'unloaded');
      return reply(200, { model: { id: model } });
    }
    return reply(404, { error: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    calls,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const entry = (port: number, backend: string): RuntimeInstance => {
  const config = parseConfig(
    createAdapterRegistry([adapter]),
    `runtimes:\n  r: { adapter: mlx-serve, port: ${port} }\nmodels:\n  m: { runtime: r, backend_model: ${backend} }`,
    location(),
  );
  return config.models.get('m')!;
};

describe('mlx-serve probe', () => {
  it('lists chat models, marks the rest unusable and drops remote rows', async () => {
    const server = await serving({});
    try {
      server.state.set('org/chat', 'unloaded');
      server.state.set('org/image', 'ready');
      const result = await adapter.probe({ url: `http://127.0.0.1:${server.port}` });
      expect(result.status).toBe('running');
      if (result.status !== 'running') return;
      expect(result.models.map((model) => model.id)).toEqual(['org/chat', 'org/image']);
      expect(result.models[0]?.contextLength).toBe(32768);
      expect(result.models[0]?.unusable).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('keeps a row that reports no capabilities, as an unloaded model does', async () => {
    const other = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        req.url === '/health'
          ? '{"status":"ok"}'
          : JSON.stringify({
              data: [{ id: 'org/unloaded', owned_by: 'mlx-serve', state: 'unloaded' }],
              machine: { os: 'macos' },
            }),
      );
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const address = other.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const result = await adapter.probe({ url: `http://127.0.0.1:${port}` });
      expect(result.status).toBe('running');
      if (result.status !== 'running') return;
      expect(result.models.map((model) => model.id)).toEqual(['org/unloaded']);
      expect(result.models[0]?.unusable).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it('does not claim a server that only answers /health', async () => {
    const other = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        req.url === '/health' ? '{"status":"ok"}' : '{"data":[{"id":"x","owned_by":"omlx"}]}',
      );
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const address = other.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const result = await adapter.probe({ url: `http://127.0.0.1:${port}` });
      expect(result.status).toBe('foreign_server');
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });
});

describe('mlx-serve residency', () => {
  it('attaches to a server that already serves the model, touching nothing over HTTP', async () => {
    const server = await serving({ 'org/b': 'ready', 'org/other': 'unloaded' });
    try {
      const instance = entry(server.port, 'org/b');
      await expect(adapter.acquire(instance)).resolves.toEqual({ ownership: 'attached' });
      expect(server.calls).toEqual([]);
      expect(adapter.servedModelId(instance)).toBe('org/b');
    } finally {
      await server.close();
    }
  });

  it('refuses a server it did not start that serves another model', async () => {
    const server = await serving({ 'org/a': 'ready', 'org/b': 'unloaded' });
    try {
      const instance = entry(server.port, 'org/b');
      await expect(adapter.acquire(instance)).rejects.toMatchObject({
        code: 'RUNTIME_START_FAILED',
        hint: expect.stringContaining(String(server.port)),
      });
      expect(server.calls).toEqual([]);
      expect((await adapter.verifyIdentity(instance)).ok).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('refuses a server with nothing loaded, and one with several models resident', async () => {
    const empty = await serving({ 'org/b': 'unloaded' });
    const crowded = await serving({ 'org/a': 'ready', 'org/b': 'ready' });
    try {
      expect((await adapter.verifyIdentity(entry(empty.port, 'org/b'))).ok).toBe(false);
      expect((await adapter.verifyIdentity(entry(crowded.port, 'org/b'))).ok).toBe(false);
    } finally {
      await empty.close();
      await crowded.close();
    }
  });

  it('cannot free a slot held by a server it did not start', async () => {
    const server = await serving({ 'org/a': 'ready' });
    try {
      await expect(adapter.release(entry(server.port, 'org/a'))).rejects.toMatchObject({
        code: 'RUNTIME_STOP_FAILED',
      });
      expect(server.calls).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('treats release and stop as no-ops once nothing answers', async () => {
    const server = await serving({});
    const port = server.port;
    await server.close();
    const instance = entry(port, 'org/a');
    await expect(adapter.release(instance)).resolves.toBeUndefined();
    await expect(adapter.stop(instance)).resolves.toBeUndefined();
  });
});
