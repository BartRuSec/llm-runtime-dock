import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeAdapter } from '@llm-runtime-dock/core';
import { runCli } from '../src/index.js';

/** `doctor` reports a path an adapter says the entry needs, as an error when it is missing. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lrd-paths-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const adapter = (paths: string[]): RuntimeAdapter =>
  ({
    id: 'stub',
    modelRelease: 'stop_server',
    optionSpecs: {},
    reservedArgs: [],
    serverScopedOptionKeys: [],
    defaultProbeTarget: 'http://127.0.0.1:8000',
    probeQuestions: [],
    validateOptions: (options: unknown) => options,
    health: async () => ({ state: 'unreachable' }),
    requiredPaths: () => paths,
  }) as unknown as RuntimeAdapter;

const doctor = async (paths: string[]) => {
  const config = join(dir, 'config.yaml');
  writeFileSync(
    config,
    'server: { host: 127.0.0.1, port: 8787 }\nruntimes:\n  stub: { adapter: stub, port: 8000 }\nmodels:\n  m: { runtime: stub, backend_model: Model-A }\n',
  );
  const out: string[] = [];
  const code = await runCli({
    argv: ['doctor', '--no-color', '--config', config],
    adapters: [adapter(paths)],
    agents: [],
    stdout: (line) => out.push(line),
    stderr: (line) => out.push(line),
  });
  return { code, report: out.join('\n') };
};

describe('lrd doctor required paths', () => {
  it('is ok for a path that exists', async () => {
    const present = join(dir, 'models');
    mkdirSync(present);
    const { report } = await doctor([present]);
    expect(report).toContain(`models.m: path ${present} found`);
  });

  it('is an error for a path that is missing', async () => {
    const missing = join(dir, 'nope');
    const { code, report } = await doctor([missing]);
    expect(report).toContain(`models.m: path ${missing} not found`);
    expect(code).not.toBe(0);
  });
});
