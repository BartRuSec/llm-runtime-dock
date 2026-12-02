import * as z from 'zod';
import type { OptionSpec, OptionValidationContext, ReservedArg } from '@llm-runtime-dock/core';
import { cliError, expandHome } from '@llm-runtime-dock/core';

/**
 * mlx-serve options.
 *
 * One mlx-serve server holds every model, so the flags cannot differ per entry:
 * they are server-scoped and only take effect when the gateway spawns the
 * server. Which model runs is `backend_model`, loaded by id over HTTP. The two
 * exceptions, `context_window` and `max_tokens`, are per-entry and declared only.
 */
export const MLX_SERVE_OPTION_SPECS: Record<string, OptionSpec> = {
  model_dir: { flag: '--model-dir', description: 'folder of models to serve' },
  ctx_size: { flag: '--ctx-size', description: 'maximum context length' },
  kv_quant: { flag: '--kv-quant', description: 'off | 4 | 8' },
  max_concurrent: { flag: '--max-concurrent' },
  max_resident_models: { flag: '--max-resident-models' },
  max_resident_mem: { flag: '--max-resident-mem', description: 'for example 48GB' },
  // Per-entry and declared only: the server has no per-model flag for either.
  // They tell `lrd apply` what to write into an agent's configuration.
  context_window: {
    flag: '(declared limit)',
    rendersNoFlag: true,
    description: 'context window announced to coding agents; the server cap is ctx_size',
  },
  max_tokens: {
    flag: '(declared limit)',
    rendersNoFlag: true,
    description: 'output limit announced to coding agents',
  },
};

export const MLX_SERVE_SERVER_SCOPED_OPTION_KEYS = [
  'model_dir',
  'ctx_size',
  'kv_quant',
  'max_concurrent',
  'max_resident_models',
  'max_resident_mem',
] as const;

export const MLX_SERVE_RESERVED_ARGS: ReservedArg[] = [
  {
    flags: ['--host'],
    optionKeys: ['host'],
    reason: 'core must know the proxy target and the health-check URL',
    insteadUse: "the entry's `host:` field",
  },
  {
    flags: ['--port'],
    optionKeys: ['port'],
    reason: 'core must know the proxy target and the health-check URL',
    insteadUse: "the entry's `port:` field",
  },
  {
    flags: ['--api-key'],
    optionKeys: ['api_key'],
    reason: 'the gateway never generates or injects upstream credentials',
    insteadUse: "the entry's `auth:` block",
  },
  {
    flags: ['--model'],
    optionKeys: ['model'],
    reason: 'the gateway loads the model over HTTP, so the server must not pin one at startup',
    insteadUse: "the entry's `backend_model:` field",
  },
  {
    flags: ['--serve', '--prompt'],
    optionKeys: ['serve', 'prompt'],
    reason: 'the adapter always starts the HTTP server, and one-shot mode never serves',
    insteadUse: 'nothing; the adapter passes --serve itself',
  },
  {
    flags: ['--dist', '--dist-model', '--dist-coordinator', '--dist-device', '--dist-split'],
    optionKeys: ['dist'],
    reason: 'a model split across two Macs is not one resident model on one endpoint',
    insteadUse: 'a `custom` runtime entry',
  },
  {
    flags: ['--lan-share', '--lan-discover', '--lan-name'],
    optionKeys: ['lan_share', 'lan_discover', 'lan_name'],
    reason: 'LAN sharing adds remote models the gateway cannot account for',
    insteadUse: 'nothing; run mlx-serve yourself and attach to it',
  },
];

const schema = z
  .object({
    model_dir: z.string().min(1).optional(),
    ctx_size: z.number().int().positive().optional(),
    kv_quant: z.enum(['off', '4', '8']).optional(),
    max_concurrent: z.number().int().positive().optional(),
    max_resident_models: z.number().int().positive().optional(),
    context_window: z.number().int().positive().optional(),
    max_tokens: z.number().int().positive().optional(),
    max_resident_mem: z
      .string()
      .regex(/^\d+(MB|GB)$/, 'expected a size such as 48GB')
      .optional(),
  })
  .strict();

export type MlxServeOptions = z.infer<typeof schema>;

export const validateMlxServeOptions = (
  raw: unknown,
  context: OptionValidationContext,
): MlxServeOptions => {
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw cliError('RUNTIME_OPTIONS_INVALID', `models.${context.id}.options: ${detail}`, {
      details: { entry: context.id, adapter: 'mlx-serve' },
    });
  }
  return result.data;
};

/** Render server-scoped options as documented `mlx-serve --serve` flags. */
export const renderMlxServeArgs = (options: MlxServeOptions): string[] => {
  const args: string[] = [];
  if (options.model_dir) args.push('--model-dir', expandHome(options.model_dir));
  if (options.ctx_size !== undefined) args.push('--ctx-size', String(options.ctx_size));
  if (options.kv_quant) args.push('--kv-quant', options.kv_quant);
  if (options.max_concurrent !== undefined) {
    args.push('--max-concurrent', String(options.max_concurrent));
  }
  if (options.max_resident_models !== undefined) {
    args.push('--max-resident-models', String(options.max_resident_models));
  }
  if (options.max_resident_mem) args.push('--max-resident-mem', options.max_resident_mem);
  return args;
};
