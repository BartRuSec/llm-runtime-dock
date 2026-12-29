import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry, parseConfig } from '@llm-runtime-dock/core';
import type { ConfigLocation, ProcessExecutor, RunSpec } from '@llm-runtime-dock/core';
import { createLmStudioAdapter } from '../src/index.js';

/** `launchPlan` is `lrd command`'s preview; it must not drift from what `lms` is asked to run. */

const location = (): ConfigLocation => ({
  path: join(tmpdir(), 'lms-launch.yaml'),
  found: true,
  candidates: [],
  source: 'flag',
});

describe('lm-studio launchPlan', () => {
  it('previews the server start and the load, matching the argv `start` runs', async () => {
    const ran: RunSpec[] = [];
    const executor: ProcessExecutor = {
      run: async (spec) => {
        ran.push(spec);
        return { code: 1, signal: null, stdout: '', stderr: '' };
      },
      spawn: () => {
        throw new Error('lms is never spawned as a long-lived process');
      },
      detach: async () => ({ pid: undefined, stop: async () => {} }),
      which: async () => true,
    };
    const adapter = createLmStudioAdapter({ binary: 'lms', executor });
    const config = parseConfig(
      createAdapterRegistry([adapter]),
      'runtimes:\n  lms: { adapter: lm-studio, port: 1234, env: { LAUNCH_MARK: abc } }\nmodels:\n  m: { runtime: lms, backend_model: vendor/model, options: { gpu: max } }\n',
      location(),
    );
    const runtime = config.models.get('m')!;

    const plan = adapter.launchPlan!(runtime);
    expect(plan.map((step) => step.kind)).toEqual(['command', 'command']);
    const [server, load] = plan;
    if (server?.kind !== 'command' || load?.kind !== 'command') throw new Error('unexpected plan');

    expect(server.command).toBe('lms');
    expect(server.args).toEqual(['server', 'start', '--port', '1234']);
    expect(load.args).toEqual(adapter.loadArgs(runtime));
    expect(load.env).toMatchObject({ LAUNCH_MARK: 'abc' });
    expect(Object.keys(load.env!)).not.toContain('PATH');

    // What `start` actually asks lms to run, with the status probe filtered out.
    await adapter.start(runtime).catch(() => undefined);
    const started = ran.find((spec) => spec.args.includes('start'));
    expect(started?.args).toEqual(server.args);
  });
});
