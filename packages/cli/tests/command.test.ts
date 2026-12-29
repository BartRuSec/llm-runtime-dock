import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaunchStep, RuntimeAdapter } from '@llm-runtime-dock/core';
import { runCli } from '../src/index.js';

/** `lrd command <model>`: a dry run that only reads config and asks the adapter for a plan. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lrd-command-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const steps: LaunchStep[] = [
  {
    kind: 'command',
    purpose: 'serve',
    command: 'stub-bin',
    args: ['serve', '--name', "it's here"],
    env: { PLAIN: 'visible', STUB_API_KEY: 'sk-secret', MY_CRED: 'x', OTHER_TOKEN: 'y' },
    cwd: '/srv/stub',
  },
  { kind: 'note', text: 'model is loaded over HTTP' },
];

let calls = 0;
const stubAdapter = (id: string, withPlan: boolean): RuntimeAdapter =>
  ({
    id,
    modelRelease: 'stop_server',
    optionSpecs: {},
    reservedArgs: [],
    serverScopedOptionKeys: [],
    defaultProbeTarget: 'http://127.0.0.1:8000',
    probeQuestions: [],
    validateOptions: (options: unknown) => options,
    // Anything that would spawn or talk to a server is a failure here.
    start: () => {
      calls += 1;
      throw new Error('start must not be called');
    },
    acquire: () => {
      calls += 1;
      throw new Error('acquire must not be called');
    },
    ...(withPlan ? { launchPlan: () => steps } : {}),
  }) as unknown as RuntimeAdapter;

const config = (): string => {
  const path = join(dir, 'config.yaml');
  writeFileSync(
    path,
    'server: { host: 127.0.0.1, port: 8787 }\nruntimes:\n  stub: { adapter: stub, port: 8000, auth: { api_key_env: STUB_API_KEY } }\n  bare: { adapter: bare, port: 8001 }\nmodels:\n  served: { runtime: stub, backend_model: Model-A }\n  plain: { runtime: bare, backend_model: Model-B }\n',
  );
  return path;
};

const harness = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    run: (argv: string[]) =>
      runCli({
        argv,
        adapters: [stubAdapter('stub', true), stubAdapter('bare', false)],
        agents: [],
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }),
  };
};

describe('lrd command', () => {
  it('prints a paste-ready line, masks credentials and spawns nothing', async () => {
    calls = 0;
    const h = harness();
    const code = await h.run(['command', 'served', '--no-color', '--config', config()]);

    expect(code).toBe(0);
    const text = h.out.join('\n');
    expect(text).toContain(
      "cd /srv/stub && PLAIN=visible STUB_API_KEY='***' MY_CRED='***' OTHER_TOKEN='***' stub-bin serve --name 'it'\\''s here'",
    );
    expect(text).toContain('model is loaded over HTTP');
    for (const secret of ['sk-secret', 'MY_CRED=x', 'OTHER_TOKEN=y']) {
      expect(text).not.toContain(secret);
    }
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/\u001b/);
    expect(text).toMatch(/^[\u0020-\u007e\n]*$/);
    expect(calls).toBe(0);
  });

  it('returns the steps as JSON with env masked', async () => {
    const h = harness();
    const code = await h.run(['command', 'served', '--json', '--config', config()]);

    expect(code).toBe(0);
    const body = JSON.parse(h.out.join('\n')) as {
      model: string;
      adapter: string;
      steps: Array<{ kind: string; env?: Record<string, string> }>;
    };
    expect(body.model).toBe('served');
    expect(body.adapter).toBe('stub');
    expect(body.steps.map((step) => step.kind)).toEqual(['command', 'note']);
    expect(body.steps[0]!.env).toEqual({
      PLAIN: 'visible',
      STUB_API_KEY: '***',
      MY_CRED: '***',
      OTHER_TOKEN: '***',
    });
  });

  it('refuses an unknown model, naming the configured ones', async () => {
    const h = harness();
    const code = await h.run(['command', 'nope', '--config', config()]);

    expect(code).not.toBe(0);
    expect(h.err.join('\n')).toContain('unknown model id "nope"');
    expect(h.err.join('\n')).toContain('served');
  });

  it('says so when the adapter cannot describe its launch', async () => {
    const h = harness();
    const code = await h.run(['command', 'plain', '--config', config()]);

    expect(code).not.toBe(0);
    expect(h.err.join('\n')).toContain('cannot describe its launch command');
  });
});
