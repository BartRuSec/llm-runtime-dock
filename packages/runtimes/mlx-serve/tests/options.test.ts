import { homedir, tmpdir } from 'node:os';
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

/** mlx-serve's options: per-model flags, plus the runtime-level `model_dir`. */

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
        ctx_size: 32768,
        kv_quant: '8',
        max_concurrent: 2,
        max_resident_models: 2,
        max_resident_mem: '48GB',
      },
      context,
    );
    expect(renderMlxServeArgs(options)).toEqual([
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

  it('keeps model_dir off the command line and declares it as the only server-scoped option', () => {
    const options = validateMlxServeOptions({ model_dir: '/models' }, context);
    expect(renderMlxServeArgs(options)).toEqual([]);
    expect([...MLX_SERVE_SERVER_SCOPED_OPTION_KEYS]).toEqual(['model_dir']);
    expect([...adapter.serverScopedOptionKeys]).toEqual(['model_dir']);
  });

  it('rejects a per-model flag placed on the runtime', () => {
    expect(() =>
      load(
        'runtimes:\n  rt: { adapter: mlx-serve, options: { kv_quant: "8" } }\nmodels:\n  m: { runtime: rt, backend_model: org/coder }',
      ),
    ).toThrow(/configures a model, not the mlx-serve server/);
  });
});

describe('mlx-serve adapter', () => {
  it('starts one server on the model directory, with the user flags after the gateway ones', () => {
    const config = load(
      `runtimes:
  mlx-serve: { adapter: mlx-serve, port: 5678, options: { model_dir: /models } }
models:
  m:
    runtime: mlx-serve
    backend_model: org/coder
    options: { kv_quant: '8' }
    extra_args: [--drafter, /models/org/drafter, --no-vision]`,
    );
    expect(adapter.serveArgs(config.models.get('m')!)).toEqual([
      '--serve',
      '--model',
      join('/models', 'org', 'coder'),
      '--host',
      '127.0.0.1',
      '--port',
      '5678',
      '--kv-quant',
      '8',
      '--drafter',
      '/models/org/drafter',
      '--no-vision',
    ]);
  });

  it('puts a full path on --model: model_dir, else the computed default, else the path given', () => {
    const config = load(
      `runtimes:
  mlx-serve: { adapter: mlx-serve, port: 5678 }
  placed: { adapter: mlx-serve, port: 5679, options: { model_dir: /srv/models } }
models:
  rel: { runtime: mlx-serve, backend_model: Veedy/Muse }
  placed: { runtime: placed, backend_model: Veedy/Muse }
  abs: { runtime: mlx-serve, backend_model: /srv/models/Muse }`,
    );
    const model = (id: string) => adapter.serveArgs(config.models.get(id)!)[2];
    expect(model('rel')).toBe(join(homedir(), '.mlx-serve', 'models', 'Veedy', 'Muse'));
    expect(model('placed')).toBe(join('/srv/models', 'Veedy', 'Muse'));
    expect(model('abs')).toBe('/srv/models/Muse');
    // Nothing depends on the working directory any more.
    const step = adapter.launchPlan!(config.models.get('rel')!)[0];
    expect(step?.kind === 'command' ? step.cwd : 'none').toBeUndefined();
    expect(adapter.requiredPaths!(config.models.get('rel')!)).toEqual([model('rel')]);
  });

  it('frees the slot by stopping the server, and stops what it spawned on shutdown', async () => {
    expect(adapter.modelRelease).toBe('stop_server');
    expect(adapter.stopsSpawnedServerOnShutdown).toBe(true);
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

  it('lets two entries share one runtime, since a switch restarts the server between them', () => {
    expect(() =>
      load(`
runtimes:
  mlx-serve: { adapter: mlx-serve, port: 5678 }
models:
  coder: { runtime: mlx-serve, backend_model: org/coder }
  small: { runtime: mlx-serve, backend_model: org/small }
`),
    ).not.toThrow();
  });

  it('refuses keep_resident on a runtime another entry shares', () => {
    expect(() =>
      load(`
runtimes:
  mlx-serve: { adapter: mlx-serve, port: 5678 }
models:
  coder: { runtime: mlx-serve, backend_model: org/coder, keep_resident: true }
  small: { runtime: mlx-serve, backend_model: org/small }
`),
    ).toThrow(/serves one model per server/);
  });

  it('declares per-entry limits for agents without sending them to the server', () => {
    const config = load(
      'runtimes:\n  mlx-serve: { adapter: mlx-serve, port: 5678 }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder, options: { context_window: 147456, max_tokens: 32768 } }',
    );
    const instance = config.models.get('m')!;
    expect(adapter.declaredLimits(instance)).toEqual({ context: 147456, output: 32768 });
    // mlx-serve has no per-model flag for either, so neither reaches argv.
    expect(adapter.serveArgs(instance).slice(3)).toEqual(['--host', '127.0.0.1', '--port', '5678']);
  });

  it('offers probe --run, started detached because `--serve` is foreground', () => {
    expect(adapter.startServer).toBeDefined();
    expect(adapter.probeQuestions.some((question) => question.key === 'start')).toBe(true);
  });

  it('refuses the flags the gateway owns', () => {
    for (const flag of ['--model']) {
      expect(() =>
        load(
          `runtimes:\n  mlx-serve: { adapter: mlx-serve }\nmodels:\n  m: { runtime: mlx-serve, backend_model: org/coder, extra_args: ["${flag}", "/x"] }`,
        ),
      ).toThrow();
    }
  });
});
