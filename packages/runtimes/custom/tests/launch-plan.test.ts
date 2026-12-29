import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry, parseConfig } from '@llm-runtime-dock/core';
import type { ConfigLocation, ProcessExecutor, SpawnSpec } from '@llm-runtime-dock/core';
import { createCustomAdapter } from '../src/index.js';

/** `launchPlan` is `lrd command`'s preview; it must not drift from what `start` spawns. */

const location = (): ConfigLocation => ({
  path: join(tmpdir(), 'custom-launch.yaml'),
  found: true,
  candidates: [],
  source: 'flag',
});

const STOP = new Error('spawn intercepted');

describe('custom launchPlan', () => {
  it('matches the spawn `start` performs: command, cwd, env and shell', async () => {
    const spawned: SpawnSpec[] = [];
    const executor: ProcessExecutor = {
      run: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
      spawn: (spec) => {
        spawned.push(spec);
        throw STOP;
      },
      detach: async () => ({ pid: undefined, stop: async () => {} }),
      which: async () => true,
    };
    const adapter = createCustomAdapter({ executor });
    const config = parseConfig(
      createAdapterRegistry([adapter]),
      `runtimes:
  legacy:
    adapter: custom
    env: { OUTER: one }
    process:
      start: { command: [some-runtime, serve, --port, "8100"] }
      stop: { command: [some-runtime, stop] }
      cwd: /srv/runtime
      env: { INNER: two }
    health: { url: "http://127.0.0.1:8100/health" }
    model_discovery: { url: "http://127.0.0.1:8100/v1/models" }
    endpoint: { url: "http://127.0.0.1:8100/v1" }
models:
  legacy: { runtime: legacy, backend_model: some-model-7b }
`,
      location(),
    );
    const runtime = config.models.get('legacy')!;

    const [step] = adapter.launchPlan!(runtime);
    if (step?.kind !== 'command') throw new Error('expected a command step');

    await expect(adapter.start(runtime)).rejects.toBe(STOP);
    expect(step.command).toBe(spawned[0]!.command);
    expect(step.args).toEqual(spawned[0]!.args);
    expect(step.cwd).toBe('/srv/runtime');
    expect(spawned[0]!.cwd).toBe('/srv/runtime');
    expect(step.shell).toBe(false);
    expect(step.env).toEqual({ OUTER: 'one', INNER: 'two' });
  });
});
