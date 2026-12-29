import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type {
  AcquireOptions,
  AcquireResult,
  Capabilities,
  DeclaredLimits,
  Endpoint,
  HealthStatus,
  IdentityCheck,
  LaunchStep,
  Logger,
  ManagedProcess,
  ModelInfo,
  OptionValidationContext,
  ProbeQuestion,
  ProbeResult,
  ProbeStartResult,
  ProbeStartTarget,
  ProbeTarget,
  ProcessExecutor,
  RuntimeAdapter,
  RuntimeInstance,
  WaitOptions,
} from '@llm-runtime-dock/core';
import {
  createProcessExecutor,
  executableAvailable,
  expandHome,
  gatewayError,
  httpJson,
  joinUrl,
  nullLogger,
  probeHealth,
  resolveAuthValue,
  suggestKeyForServedId,
  waitUntilHealthy,
  waitUntilUnreachable,
  runtimeEnv,
} from '@llm-runtime-dock/core';
import type { MlxServeOptions } from './options.js';
import {
  MLX_SERVE_OPTION_SPECS,
  MLX_SERVE_RESERVED_ARGS,
  MLX_SERVE_SERVER_SCOPED_OPTION_KEYS,
  renderMlxServeArgs,
  validateMlxServeOptions,
} from './options.js';

/**
 * mlx-serve adapter (https://github.com/ddalcu/mlx-serve).
 *
 * One server process per model, as with MTPLX: `mlx-serve --serve --model <dir>`
 * binds every model-specific flag (`--drafter`, `--no-vision`, ...) to the model
 * given at startup, which a headless server that loads models over HTTP cannot
 * do. Freeing the slot therefore means stopping the server. mlx-serve has no
 * `stop` command, so only a process this adapter spawned can be stopped.
 */

export interface MlxServeAdapterOptions {
  /** Executable name or path. */
  readonly binary?: string;
  /**
   * Arguments placed before the runtime's own, for when the executable is a
   * launcher rather than the tool itself — `node script.mjs`. A shebang script is
   * not directly executable on Windows, so this is how a script-based command
   * stays portable.
   */
  readonly binaryArgs?: readonly string[];
  readonly executor?: ProcessExecutor;
  readonly logger?: Logger;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
}

/**
 * One row of `GET /v1/models`. `state` is `ready` (resident), `unloaded` (on
 * disk, loadable) or `remote` (a LAN peer or provider the gateway cannot manage).
 */
interface ModelRow {
  readonly id?: string;
  readonly owned_by?: string;
  readonly loaded?: boolean;
  readonly state?: string;
  readonly capabilities?: string[];
  readonly context_length?: number | null;
}

interface ModelsResponse {
  readonly data?: ModelRow[];
  readonly machine?: unknown;
}

const DEFAULT_PORT = 11234;
/** Where `mlx-serve pull` puts models, and where `--serve` looks without `--model-dir`. */
const defaultModelDir = (): string => join(homedir(), '.mlx-serve', 'models');

/**
 * mlx-serve exposes `serveArgs` beyond the core contract: the spawn argv, which
 * tests assert against so server-scoped options are known to reach the command
 * line.
 */
export interface MlxServeAdapter extends RuntimeAdapter {
  serveArgs(runtime: RuntimeInstance): string[];
  declaredLimits(runtime: RuntimeInstance): DeclaredLimits;
}

export const createMlxServeAdapter = (options: MlxServeAdapterOptions = {}): MlxServeAdapter => {
  const id = 'mlx-serve';
  const modelRelease = 'stop_server' as const;
  const defaultProbeTarget = `http://127.0.0.1:${DEFAULT_PORT}`;
  const optionSpecs = MLX_SERVE_OPTION_SPECS;
  const reservedArgs = MLX_SERVE_RESERVED_ARGS;
  const serverScopedOptionKeys = MLX_SERVE_SERVER_SCOPED_OPTION_KEYS;
  /** Servers this adapter spawned, keyed by `host:port`. */
  const spawned = new Map<string, ManagedProcess>();
  /** The id each running server reported for its model, keyed like `spawned`. */
  const servedIds = new Map<string, string>();
  const binary = options.binary ?? process.env.LRD_MLX_SERVE_BIN ?? 'mlx-serve';
  const binaryArgs = options.binaryArgs ?? [];
  const logger = options.logger ?? nullLogger;
  const executor = options.executor ?? createProcessExecutor(logger);
  const startupTimeoutMs = options.startupTimeoutMs ?? 180_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 15_000;

  const probeQuestions: readonly ProbeQuestion[] = [
    { key: 'host', label: 'host', type: 'string', default: '127.0.0.1' },
    { key: 'port', label: 'port', type: 'number', default: DEFAULT_PORT },
    {
      key: 'api_key_env',
      label: 'environment variable holding the API key (blank for none)',
      type: 'string',
    },
    {
      key: 'start',
      label: 'start the mlx-serve server if it is not running?',
      type: 'confirm',
      default: false,
    },
  ];

  const validateOptions = (raw: unknown, context: OptionValidationContext): MlxServeOptions => {
    return validateMlxServeOptions(raw, context);
  };

  /** Is this body mlx-serve's? `/health` says only `ok`, so `/v1/models` is the fingerprint. */
  const isMlxServe = (body: ModelsResponse): boolean => {
    return (
      (typeof body.machine === 'object' && body.machine !== null) ||
      (body.data ?? []).some((row) => row.owned_by === 'mlx-serve')
    );
  };

  /** `/health` never requires a credential; `/v1/models` may. */
  const probe = async (target: ProbeTarget): Promise<ProbeResult> => {
    // Without the binary this adapter can neither start nor drive a server, so
    // nothing is asked over HTTP.
    if (!(await executableAvailable(executor, binary))) {
      return {
        status: 'not_installed',
        url: target.url,
        detail: `${binary} not found on PATH`,
        executable: binary,
      };
    }

    const health = await probeHealth(joinUrl(target.url, 'health'), {
      timeoutMs: target.timeoutMs ?? 3_000,
    });
    if (health.state === 'unreachable') {
      return { status: 'not_running', url: target.url, detail: health.detail };
    }
    const headers: Record<string, string> = {};
    if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
    const response = await httpJson<ModelsResponse>(joinUrl(target.url, 'v1/models'), {
      headers,
      timeoutMs: target.timeoutMs ?? 5_000,
    });
    if (response.status === 401 || response.status === 403) {
      // Running, credential required. Never reported as "not running".
      return { status: 'auth_required', url: target.url, detail: `HTTP ${response.status}` };
    }
    if (!response.ok || !response.body?.data) {
      return { status: 'not_running', url: target.url, detail: `HTTP ${response.status}` };
    }
    if (!isMlxServe(response.body)) {
      return {
        status: 'foreign_server',
        url: target.url,
        detail: 'a server answered, but /v1/models does not look like mlx-serve',
      };
    }
    return {
      status: 'running',
      url: target.url,
      models: response.body.data
        .filter(
          (row): row is ModelRow & { id: string } =>
            typeof row.id === 'string' && row.state !== 'remote',
        )
        .map((row) => ({
          id: row.id,
          suggestedId: suggestKeyForServedId(row.id),
          contextLength: row.context_length ?? undefined,
          // The server also lists image, audio, video and 3D models, which the
          // gateway cannot route chat requests to. Only a list that omits `chat`
          // says so: an unloaded row carries no `capabilities` at all, and
          // reading that absence as "not a chat model" hid every such model.
          ...(Array.isArray(row.capabilities) && !row.capabilities.includes('chat')
            ? { unusable: 'not a chat model (no chat capability)' }
            : {}),
        })),
    };
  };

  /**
   * Bring the server up for `lrd probe --run` without loading a model (§22).
   *
   * `--serve` over the model directory loads models on demand by name, so nothing is resident at start.
   * The command is foreground, so it is detached and left running: the probe
   * has to be able to return while the server stays up.
   */
  const startServer = async (target: ProbeStartTarget): Promise<ProbeStartResult> => {
    const port = target.port ?? DEFAULT_PORT;
    const url = `http://${target.host}:${port}`;
    const started = await executor.detach({
      command: binary,
      args: [...binaryArgs, ...['--serve', '--host', target.host, '--port', String(port)]],
      env: {},
    });
    try {
      await waitUntilHealthy(joinUrl(url, 'health'), {
        timeoutMs: target.timeoutMs ?? startupTimeoutMs,
      });
    } catch (error) {
      // Never leave a server behind that the caller will not hear about.
      await started.stop(5_000);
      throw error;
    }
    return { url, stop: () => started.stop() };
  };

  /**
   * Attach to a healthy server that already serves this model, or spawn one.
   *
   * A healthy server serving something else holds the resident slot. mlx-serve
   * has no stop command and a process is not stopped by pid or name (neither is
   * portable), so only one this adapter spawned is replaced; a foreign one is
   * refused with the port named, rather than quietly serving the wrong model.
   */
  const acquire = async (
    runtime: RuntimeInstance,
    options: AcquireOptions = {},
  ): Promise<AcquireResult> => {
    const timeoutMs = options.timeoutMs ?? startupTimeoutMs;
    const health = await probeHealth(healthUrl(runtime), { timeoutMs: 3_000 });

    if (health.state !== 'unreachable') {
      await waitUntilHealthy(healthUrl(runtime), { timeoutMs, signal: options.signal });
      const identity = await verifyIdentity(runtime);
      if (identity.ok) {
        logger.info('attached to a running mlx-serve server', {
          event: 'runtime.attached',
          runtime: runtime.id,
          adapter: id,
          model: runtime.backendModel,
        });
        return { ownership: 'attached' };
      }
      if (!ownsServer(runtime)) {
        throw gatewayError(
          'RUNTIME_START_FAILED',
          `a server the gateway did not start is answering on :${port(runtime)} and does not serve "${runtime.backendModel}"`,
          {
            details: {
              runtime: runtime.id,
              adapter: id,
              port: port(runtime),
              serves: [...identity.served],
            },
            hint: `mlx-serve has no stop command, so stop the process listening on port ${port(runtime)} yourself, then retry`,
          },
        );
      }
      await stop(runtime, { ...options, timeoutMs });
    }

    await start(runtime, { ...options, timeoutMs });
    return { ownership: 'spawned' };
  };

  /** For a single-model server, freeing the slot is stopping the process. */
  const release = async (runtime: RuntimeInstance, options: WaitOptions = {}): Promise<void> => {
    if (!ownsServer(runtime)) {
      const health = await probeHealth(healthUrl(runtime), { timeoutMs: 3_000 });
      if (health.state !== 'unreachable') {
        throw gatewayError(
          'RUNTIME_STOP_FAILED',
          `the mlx-serve on :${port(runtime)} was not started by the gateway and has no stop command; the resident slot cannot be freed`,
          {
            details: { runtime: runtime.id, adapter: id, port: port(runtime) },
            hint: `stop the process listening on port ${port(runtime)} yourself`,
          },
        );
      }
    }
    await stop(runtime, options);
  };

  /** Whether a live process this adapter spawned holds the endpoint. */
  const ownsServer = (runtime: RuntimeInstance): boolean => {
    const managed = spawned.get(endpointKey(runtime));
    return managed !== undefined && !managed.hasExited();
  };

  /** The one spawn `start` performs; `launchPlan` previews it with no inherited env. */
  const launchCommand = (runtime: RuntimeInstance, base: NodeJS.ProcessEnv = process.env) => ({
    command: binary,
    args: [...binaryArgs, ...serveArgs(runtime)],
    env: runtimeEnv(runtime, base),
  });

  const launchPlan = (runtime: RuntimeInstance): LaunchStep[] => [
    {
      kind: 'command',
      purpose: 'serve (skipped if a healthy server already serves this model)',
      ...launchCommand(runtime, {}),
    },
  ];

  const start = async (runtime: RuntimeInstance, options: WaitOptions = {}): Promise<void> => {
    const managed = executor.spawn(launchCommand(runtime));
    spawned.set(endpointKey(runtime), managed);

    const ready = waitUntilHealthy(healthUrl(runtime), {
      timeoutMs: options.timeoutMs ?? startupTimeoutMs,
      signal: options.signal,
    }).then(() => 'ready' as const);
    const outcome = await Promise.race([ready, managed.exited]);
    if (outcome !== 'ready') {
      const spawnError = managed.error();
      if (spawnError) {
        throw gatewayError(
          'RUNTIME_START_FAILED',
          `could not run ${binary}: ${spawnError.message}`,
          {
            details: { runtime: runtime.id, adapter: id },
            hint: 'install it, or set an absolute path via the adapter binary option',
          },
        );
      }
      throw gatewayError(
        'RUNTIME_START_FAILED',
        `mlx-serve exited during startup (code ${outcome.code ?? 'null'})`,
        {
          details: {
            runtime: runtime.id,
            adapter: id,
            model: modelPath(runtime),
            detail: managed.logs().slice(-20).join('\n').slice(0, 500),
          },
          hint: `the model is expected at ${modelPath(runtime)}; set options.model_dir on the runtime if it lives elsewhere`,
        },
      );
    }
  };

  /** Stops the process this adapter spawned; a server it did not start is left alone. */
  const stop = async (runtime: RuntimeInstance, options: WaitOptions = {}): Promise<void> => {
    const key = endpointKey(runtime);
    const managed = spawned.get(key);
    if (!managed) return;
    if (!managed.hasExited()) {
      await managed.stop({ timeoutMs: options.timeoutMs ?? shutdownTimeoutMs });
    }
    spawned.delete(key);
    servedIds.delete(key);
    const gone = await waitUntilUnreachable(healthUrl(runtime), {
      timeoutMs: options.timeoutMs ?? shutdownTimeoutMs,
    });
    if (!gone) {
      throw gatewayError(
        'RUNTIME_STOP_FAILED',
        `mlx-serve on :${port(runtime)} is still answering after stop; the resident slot cannot be freed`,
        { details: { runtime: runtime.id, adapter: id, port: port(runtime) } },
      );
    }
  };

  const health = async (runtime: RuntimeInstance): Promise<HealthStatus> => {
    return await probeHealth(healthUrl(runtime), { timeoutMs: 5_000 });
  };

  const waitUntilReady = async (
    runtime: RuntimeInstance,
    options: WaitOptions = {},
  ): Promise<void> => {
    await waitUntilHealthy(healthUrl(runtime), {
      timeoutMs: options.timeoutMs ?? startupTimeoutMs,
      intervalMs: options.intervalMs,
      signal: options.signal,
    });
  };

  const listModels = async (runtime: RuntimeInstance): Promise<ModelInfo[]> => {
    const rows = await modelRows(runtime);
    return rows.map((row) => ({ id: row.id ?? '', loaded: isResident(row) }));
  };

  /**
   * One process serves one model, so "the right model is resident" is "exactly one
   * model is resident and it is this one". Which id the server reports for a model
   * given by `--model <dir>` is its own business, so a server this adapter started
   * with that directory is trusted for it, and the id it answered to is recorded.
   */
  const verifyIdentity = async (runtime: RuntimeInstance): Promise<IdentityCheck> => {
    let resident: string[];
    try {
      resident = residentIds(await modelRows(runtime));
    } catch (error) {
      return { ok: false, served: [], detail: (error as Error).message };
    }
    if (resident.length !== 1) {
      return {
        ok: false,
        served: resident,
        detail:
          resident.length === 0
            ? 'the server is running but has no model loaded'
            : `expected one resident model, found ${resident.length}`,
      };
    }
    const served = resident[0] as string;
    if (!namesModel(runtime, served) && !ownsServer(runtime)) {
      return { ok: false, served: resident, detail: `resident=${served}` };
    }
    servedIds.set(endpointKey(runtime), served);
    return { ok: true, served: resident };
  };

  /** Does a served id name this entry's model: its id, its folder name or its path? */
  const namesModel = (runtime: RuntimeInstance, served: string): boolean => {
    const wanted = runtime.backendModel;
    return (
      served === wanted ||
      served === basename(wanted) ||
      served === modelPath(runtime) ||
      wanted.endsWith(`/${served}`)
    );
  };

  /** What the upstream answers to: what it reported, else the configured reference. */
  const servedModelId = (runtime: RuntimeInstance): string => {
    return servedIds.get(endpointKey(runtime)) ?? runtime.backendModel;
  };

  const capabilities = async (_runtime: RuntimeInstance): Promise<Capabilities> => {
    return { surfaces: ['openai', 'anthropic'], streaming: true };
  };

  const endpoint = async (runtime: RuntimeInstance): Promise<Endpoint> => {
    const value = resolveAuthValue(runtime.auth);
    return {
      baseUrl: joinUrl(origin(runtime), 'v1'),
      ...(value ? { authHeader: { name: 'authorization', value: `Bearer ${value}` } } : {}),
    };
  };

  /** What `lrd apply` tells an agent; nothing here reaches the server's command line. */
  const declaredLimits = (runtime: RuntimeInstance): DeclaredLimits => {
    const options = runtime.options as MlxServeOptions;
    return { context: options.context_window, output: options.max_tokens };
  };

  const requiredExecutables = (_runtime: RuntimeInstance): string[] => {
    return [binary];
  };

  /** `doctor` reports a missing model before a switch fails on it. */
  const requiredPaths = (runtime: RuntimeInstance): string[] => [modelPath(runtime)];

  const logs = (runtime: RuntimeInstance): string[] => {
    return spawned.get(endpointKey(runtime))?.logs() ?? [];
  };

  /**
   * The folder `backend_model` is resolved against: `model_dir`, else mlx-serve's
   * own default. mlx-serve cannot report where its models live, so the default is
   * computed from the home directory (portably) rather than asked for.
   */
  const modelDir = (runtime: RuntimeInstance): string => {
    const configured = (runtime.options as MlxServeOptions).model_dir;
    return configured ? expandHome(configured) : defaultModelDir();
  };

  /** What `--model` is given: the configured name, with a leading `~` expanded. */
  const modelArg = (runtime: RuntimeInstance): string => {
    return runtime.backendModel.startsWith('~')
      ? expandHome(runtime.backendModel)
      : runtime.backendModel;
  };

  /** Where that name lands on disk, for matching the id the server reports. */
  const modelPath = (runtime: RuntimeInstance): string => {
    const arg = modelArg(runtime);
    return isAbsolute(arg) ? arg : join(modelDir(runtime), arg);
  };

  /** The spawn argv; built from configuration only. */
  const serveArgs = (runtime: RuntimeInstance): string[] => {
    return [
      '--serve',
      '--model',
      modelPath(runtime),
      '--host',
      runtime.host,
      '--port',
      String(port(runtime)),
      ...renderMlxServeArgs(runtime.options as MlxServeOptions),
      ...runtime.extraArgs,
    ];
  };

  /** A `remote` row lives on a LAN peer, so it holds no memory here. */
  const isResident = (row: ModelRow): boolean => {
    return row.state === 'ready' || (row.state === undefined && row.loaded === true);
  };

  const residentIds = (rows: readonly ModelRow[]): string[] => {
    return rows.filter(isResident).map((row) => row.id ?? '');
  };

  const modelRows = async (runtime: RuntimeInstance): Promise<ModelRow[]> => {
    const response = await httpJson<ModelsResponse>(joinUrl(origin(runtime), 'v1/models'), {
      headers: authHeaders(runtime),
      timeoutMs: 10_000,
    });
    if (response.status === 401 || response.status === 403) {
      throw gatewayError(
        'UPSTREAM_UNAUTHORIZED',
        `mlx-serve rejected /v1/models (${response.status})`,
        { details: { runtime: runtime.id, adapter: id } },
      );
    }
    return response.body?.data ?? [];
  };

  const authHeaders = (runtime: RuntimeInstance): Record<string, string> => {
    const value = resolveAuthValue(runtime.auth);
    return value ? { authorization: `Bearer ${value}` } : {};
  };

  const port = (runtime: RuntimeInstance): number => {
    return runtime.port ?? DEFAULT_PORT;
  };

  const origin = (runtime: RuntimeInstance): string => {
    return `http://${runtime.host}:${port(runtime)}`;
  };

  const endpointKey = (runtime: RuntimeInstance): string => {
    return `${runtime.host}:${port(runtime)}`;
  };

  const healthUrl = (runtime: RuntimeInstance): string => {
    return joinUrl(origin(runtime), 'health');
  };

  return {
    id,
    modelRelease,
    stopsSpawnedServerOnShutdown: true,
    defaultProbeTarget,
    probeQuestions,
    optionSpecs,
    reservedArgs,
    serverScopedOptionKeys,
    validateOptions,
    probe,
    startServer,
    acquire,
    release,
    start,
    stop,
    health,
    waitUntilReady,
    listModels,
    verifyIdentity,
    servedModelId,
    capabilities,
    endpoint,
    declaredLimits,
    requiredExecutables,
    logs,
    launchPlan,
    requiredPaths,
    serveArgs,
  };
};
