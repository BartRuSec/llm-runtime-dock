import { readFileSync } from 'node:fs';
import { gatewayError } from '../errors.js';
import type { RuntimeInstance } from '../types.js';

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse dotenv text: `KEY=VAL`, `export KEY=VAL`, `#` comments, `'..'` and
 * `".."` values. `source` is only a label for errors.
 *
 * An error names the file, the line number and — when it has one — the key. It
 * never quotes the line, because the line is the secret.
 */
export const parseDotenv = (text: string, source = 'env file'): Record<string, string> => {
  const out: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const body = line.replace(/^export\s+/, '');
    const eq = body.indexOf('=');
    const key = eq === -1 ? '' : body.slice(0, eq).trim();
    if (!KEY.test(key)) {
      throw gatewayError('RUNTIME_ENV_INVALID', `${source}: line ${index + 1} is not KEY=VALUE`, {
        details: { path: source, line: index + 1 },
      });
    }
    let value = body.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2) {
      const close = value.indexOf(quote, 1);
      if (close === -1) {
        throw gatewayError(
          'RUNTIME_ENV_INVALID',
          `${source}: line ${index + 1} has an unterminated quote for ${key}`,
          { details: { path: source, line: index + 1, key } },
        );
      }
      value = value.slice(1, close);
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    out[key] = value;
  });
  return out;
};

/**
 * The environment a runtime's process is launched with, lowest precedence first:
 * `process.env`, then each `env_file` in order, then the inline `env`. Adapter
 * reserved variables are layered on top by the adapter itself.
 *
 * The files are read here, at process start, so a secret never lives in the
 * config object. A missing or unreadable file is a `RUNTIME_ENV_INVALID` naming
 * the path only.
 */
export const runtimeEnv = (
  runtime: Pick<RuntimeInstance, 'id' | 'env' | 'envFiles'>,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) merged[key] = value;
  }
  for (const path of runtime.envFiles) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      throw gatewayError('RUNTIME_ENV_INVALID', `env_file cannot be read: ${path}`, {
        details: { runtime: runtime.id, path },
        hint: 'check the env_file path of this runtime; a relative path is read from the config file directory',
      });
    }
    Object.assign(merged, parseDotenv(text, path));
  }
  return Object.assign(merged, runtime.env);
};
