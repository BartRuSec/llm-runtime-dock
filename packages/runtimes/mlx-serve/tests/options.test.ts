import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry, parseConfig } from '@llm-runtime-dock/core';
import type { ConfigLocation } from '@llm-runtime-dock/core';
import { createMlxServeAdapter } from '../src/index.js';
import {
  MLX_SERVE_SERVER_SCOPED_OPTION_KEYS,
  renderMlxServeArgs,
  validateMlxServeOptions,
} from '../src/options.js';

/** mlx-serve's spawn-mode options, which are server-scoped rather than per-model. */

const location = (): ConfigLocation => ({
  path: join(tmpdir(), 'mlx-serve.yaml'),
  found: true,
  candidates: [],
  source: 'flag',
});
const adapter = createMlxServeAdapter({ binary: 'mlx-serve' });
const load = (yaml: string) => parseConfig(createAdapterRegistry([adapter]), yaml, location());
const context = { id: 'entry', runtimeId: 'rt', entry: {}, runtimeEntry: {} };

describe('mlx-serve options', () => {
  it('renders the documented server flags', () => {
    const options = validateMlxServeOptions(
      {
        model_dir: '/models',
        ctx_size: 32768,
        kv_quant: '8',
        max_concurrent: 2,
        max_resident_models: 2,
        max_resident_mem: '48GB',
      },
      context,
    );
    expect(renderMlxServeArgs(options)).toEqual([
      '--model-dir',
      '/models',
      '--ctx-size',
      '32768',
      '--kv-quant',
      '8',
      '--max-concurrent',
      '2',
      '--max-resident-models',
      '2',
      '--max-resident-mem',
      '48GB',
    ]);
  });

  it('rejects an undocumented KV quantization', () => {
    expect(() => validateMlxServeOptions({ kv_quant: '2' }, context)).toThrowError(
      expect.objectContaining({ namespace: 'cli' }),
    );
  });

  it('rejects a memory cap that is not a size', () => {
    expect(() => validateMlxServeOptions({ max_resident_mem: 'lots' }, context)).toThrowError(
      expect.objectContaining({ namespace: 'cli' }),
    );
  });

  it('declares every option as server-scoped, because entries share one server', () => {
    expect([...MLX_SERVE_SERVER_SCOPED_OPTION_KEYS].sort()).toEqual([
      'ctx_size',
      'kv_quant',
      'max_concurrent',
      'max_resident_mem',
      'max_resident_models',
      'model_dir',
    ]);
    expect([...adapter.serverScopedOptionKeys].sort()).toEqual(
      [...MLX_SERVE_SERVER_SCOPED_OPTION_KEYS].sort(),
    );
  });
});

describe('mlx-serve adapter', () => {
  it('spawns with --serve, host and port, and never pins a model', () => {
    const config = load(
      'runtimes:\n  mlx-serve: { adapter: mlx-serve, port: 5678, options: { model_dir: /models } }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder }',
    );
    expect(adapter.serveArgs(config.models.get('m')!)).toEqual([
      '--serve',
      '--host',
      '127.0.0.1',
      '--port',
      '5678',
      '--model-dir',
      '/models',
    ]);
  });

  it('frees the slot by unloading, leaving the server up', async () => {
    expect(adapter.modelRelease).toBe('unload_model');
    const config = load(
      'runtimes:\n  mlx-serve: { adapter: mlx-serve, port: 5678 }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder }',
    );
    const instance = config.models.get('m')!;
    expect(adapter.servedModelId(instance)).toBe('org/coder');
    expect((await adapter.endpoint(instance)).baseUrl).toBe('http://127.0.0.1:5678/v1');
    expect((await adapter.capabilities(instance)).surfaces).toEqual(['openai', 'anthropic']);
    // One constant per package, read by both the probe target and the
    // `runtime.port ?? DEFAULT_PORT` fallback, so the two cannot drift apart.
    expect(adapter.defaultProbeTarget).toBe('http://127.0.0.1:11234');
    const unset = load(
      'runtimes:\n  mlx-serve: { adapter: mlx-serve }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder }',
    ).models.get('m')!;
    expect(adapter.serveArgs(unset)).toContain('11234');
  });

  it('lets two entries share one endpoint when their server options agree', () => {
    expect(() =>
      load(`
runtimes:
  mlx-serve: { adapter: mlx-serve, port: 5678, options: { kv_quant: '8' } }
models:
  coder: { runtime: mlx-serve, backend_model: org/coder }
  small: { runtime: mlx-serve, backend_model: org/small }
`),
    ).not.toThrow();
  });

  it('declares per-entry limits for agents without sending them to the server', () => {
    const config = load(
      'runtimes:\n  mlx-serve: { adapter: mlx-serve, port: 5678 }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder, options: { context_window: 147456, max_tokens: 32768 } }',
    );
    const instance = config.models.get('m')!;
    expect(adapter.declaredLimits(instance)).toEqual({ context: 147456, output: 32768 });
    // mlx-serve has no per-model flag for either, so neither reaches argv.
    expect(adapter.serveArgs(instance)).toEqual([
      '--serve',
      '--host',
      '127.0.0.1',
      '--port',
      '5678',
    ]);
  });

  it('offers no probe --start, because there is no daemon-style start command', () => {
    expect(adapter.startServer).toBeUndefined();
    expect(adapter.probeQuestions.some((question) => question.key === 'start')).toBe(false);
  });

  it('refuses the flags the gateway owns', () => {
    expect(() =>
      load(
        'runtimes:\n  mlx-serve: { adapter: mlx-serve, extra_args: ["--model", "/x"] }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder }',
      ),
    ).toThrow();
  });
});
