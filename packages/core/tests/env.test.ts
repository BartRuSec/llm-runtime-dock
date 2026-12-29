import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDotenv, runtimeEnv } from '../src/index.js';
import type { GatewayError } from '../src/index.js';
import { tempDir } from './helpers/stubs.js';

/** Synthetic files only: nothing here reads a real secrets file. */

const caught = (fn: () => unknown): GatewayError => {
  try {
    fn();
  } catch (error) {
    return error as GatewayError;
  }
  throw new Error('nothing was thrown');
};

describe('parseDotenv', () => {
  it('reads plain, exported, quoted, empty and commented lines', () => {
    const parsed = parseDotenv(
      [
        '# a comment',
        '',
        'A=1',
        'export B=two words',
        'C="quoted # not a comment"',
        "D='single'",
        'E=',
        'F=value # trailing comment',
        '  G = spaced',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      A: '1',
      B: 'two words',
      C: 'quoted # not a comment',
      D: 'single',
      E: '',
      F: 'value',
      G: 'spaced',
    });
  });

  it('tolerates CRLF line endings', () => {
    expect(parseDotenv('A=1\r\nB=2\r\n')).toEqual({ A: '1', B: '2' });
  });

  it('names the line and never the content of a bad line', () => {
    const error = caught(() => parseDotenv('A=1\nsupersecretvalue\n', '/x/s.env'));
    expect(error.code).toBe('RUNTIME_ENV_INVALID');
    expect(error.message).toContain('line 2');
    expect(error.message).not.toContain('supersecretvalue');
  });

  it('does not leak the value of an unterminated quote', () => {
    const error = caught(() => parseDotenv('TOKEN="hunter2'));
    expect(error.message).toContain('TOKEN');
    expect(JSON.stringify(error.details)).not.toContain('hunter2');
    expect(error.message).not.toContain('hunter2');
  });
});

describe('runtimeEnv', () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => dir.cleanup());

  const file = (name: string, text: string): string => {
    const path = join(dir.path, name);
    mkdirSync(dir.path, { recursive: true });
    writeFileSync(path, text);
    return path;
  };

  it('layers process.env < env_file (in order) < env', () => {
    const a = file('a.env', 'K=a\nONLY_A=1\nFROM_FILE=file\n');
    const b = file('b.env', 'K=b\n');
    const merged = runtimeEnv(
      { id: 'r', envFiles: [a, b], env: { FROM_FILE: 'inline' } },
      { K: 'proc', BASE: 'x', FROM_FILE: 'proc' },
    );
    expect(merged).toMatchObject({ BASE: 'x', K: 'b', ONLY_A: '1', FROM_FILE: 'inline' });
  });

  it('names only the path when a file is missing', () => {
    const missing = join(dir.path, 'nope.env');
    const error = caught(() => runtimeEnv({ id: 'r', envFiles: [missing], env: {} }, {}));
    expect(error.code).toBe('RUNTIME_ENV_INVALID');
    expect(error.message).toContain(missing);
  });
});
