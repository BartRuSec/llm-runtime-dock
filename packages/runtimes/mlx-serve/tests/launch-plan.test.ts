import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry, parseConfig } from '@llm-runtime-dock/core';
import type { ConfigLocation, ProcessExecutor, SpawnSpec } from '@llm-runtime-dock/core';
import { createMlxServeAdapter } from '../src/index.js';

/** `launchPlan` is `lrd command`'s preview; it must not drift from what `start` spawns. */

const location = (): ConfigLocation => ({
  path: join(tmpdir(), 'mlx-serve-launch.yaml'),
  found: true,
  candidates: [],
  source: 'flag',
});

const STOP = new Error('spawn intercepted');

/** Records the one spawn `start` performs, then aborts before any health wait. */
const recording = () => {
  const spawned: SpawnSpec[] = [];
  const executor: ProcessExecutor = {
    run: async () => ({ code: 1, signal: null, stdout: '', stderr: '' }),
    spawn: (spec) => {
      spawned.push(spec);
      throw STOP;
    },
    detach: async () => ({ pid: undefined, stop: async () => {} }),
    which: async () => true,
  };
  return { executor, spawned };
};

describe('mlx-serve launchPlan', () => {
  it('matches the spawn `start` performs, and carries config env without the process env', async () => {
    const { executor, spawned } = recording();
    const adapter = createMlxServeAdapter({ binary: 'mlx-serve', binaryArgs: ['--x'], executor });
    const config = parseConfig(
      createAdapterRegistry([adapter]),
      `runtimes:\n  rt: { adapter: mlx-serve, port: 8000, env: { LAUNCH_MARK: abc } }\nmodels:\n  m: { runtime: rt, backend_model: vendor/model }\n`,
      location(),
    );
    const runtime = config.models.get('m')!;

    const plan = adapter.launchPlan!(runtime);
    const command = plan[0]!;
    expect(command.kind).toBe('command');
    if (command.kind !== 'command') return;

    await expect(adapter.start(runtime)).rejects.toBe(STOP);
    expect(command.command).toBe(spawned[0]!.command);
    expect(command.args).toEqual(spawned[0]!.args);
    expect(command.cwd).toBe(spawned[0]!.cwd);
    expect(spawned[0]!.env).toMatchObject(command.env!);
    expect(command.env).toMatchObject({ LAUNCH_MARK: 'abc' });
    expect(Object.keys(command.env!)).not.toContain('PATH');
    // One command and nothing else: the model is on its command line, not loaded over HTTP.
    expect(plan).toHaveLength(1);
    expect(command.args).toContain('--model');
  });
});
