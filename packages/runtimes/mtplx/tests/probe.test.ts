import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createMtplxAdapter } from '../src/index.js';

/**
 * What `mtplx serve --jit` answers: no model resident, `/health` without any
 * mode field, and `/v1/models` listing the whole installed catalogue with
 * `loaded: false`.
 */
const jitServer = async (rows: unknown[]) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      req.url === '/health'
        ? JSON.stringify({ ok: true, model: null, jit: { enabled: true, loaded_model: null } })
        : JSON.stringify({ object: 'list', data: rows }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe('mtplx probe against a --jit server', () => {
  const adapter = createMtplxAdapter({ binary: process.execPath, binaryArgs: ['-e', ''] });

  it('is recognised as MTPLX and serves nothing while no model is loaded', async () => {
    const server = await jitServer([
      { id: 'Vendor/Model-A', loaded: false },
      { id: 'vendor--Model-B', loaded: false },
    ]);
    try {
      const result = await adapter.probe({ url: server.url });
      expect(result.status).toBe('running');
      if (result.status !== 'running') return;
      expect(result.models).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('reports the model that is loaded', async () => {
    const server = await jitServer([
      { id: 'Vendor/Model-A', loaded: false },
      { id: 'Vendor/Model-B', loaded: true },
    ]);
    try {
      const result = await adapter.probe({ url: server.url });
      if (result.status !== 'running') throw new Error(result.status);
      expect(result.models.map((model) => model.id)).toEqual(['Vendor/Model-B']);
    } finally {
      await server.close();
    }
  });
});
