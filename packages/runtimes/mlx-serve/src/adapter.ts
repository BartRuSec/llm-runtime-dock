import type {
  AcquireOptions,
  AcquireResult,
  Capabilities,
  DeclaredLimits,
  Endpoint,
  HealthStatus,
  IdentityCheck,
  Logger,
  ManagedProcess,
  ModelInfo,
  OptionValidationContext,
  ProbeQuestion,
  ProbeResult,
  ProbeStartResult,
  ProbeStartTarget,
  ResidencyContext,
  ProbeTarget,
  ProcessExecutor,
  RuntimeAdapter,
  RuntimeInstance,
  WaitOptions,
} from '@llm-runtime-dock/core';
import {
  createProcessExecutor,
  executableAvailable,
  gatewayError,
  httpJson,
  joinUrl,
  nullLogger,
  probeHealth,
  resolveAuthValue,
  suggestKeyForServedId,
  waitUntilHealthy,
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
 * One server holds every model it has discovered, loads them on demand by id and
 * evicts the least recently used past `--max-resident-models` (3 by default). It
 * has no `stop` command and no daemon-style `start`, so the HTTP endpoints
 * `/v1/load-model` and `/v1/unload-model` are the lifecycle mechanism, and the
 * gateway confirms exactly one model is resident before reporting ready.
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
  readonly loadTimeoutMs?: number;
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
  const modelRelease = 'unload_model' as const;
  const defaultProbeTarget = `http://127.0.0.1:${DEFAULT_PORT}`;
  const optionSpecs = MLX_SERVE_OPTION_SPECS;
  const reservedArgs = MLX_SERVE_RESERVED_ARGS;
  const serverScopedOptionKeys = MLX_SERVE_SERVER_SCOPED_OPTION_KEYS;
  /** Servers this adapter spawned, keyed by `host:port`, since entries share one. */
  const spawned = new Map<string, ManagedProcess>();
  const binary = options.binary ?? process.env.LRD_MLX_SERVE_BIN ?? 'mlx-serve';
  const binaryArgs = options.binaryArgs ?? [];
  const logger = options.logger ?? nullLogger;
  const executor = options.executor ?? createProcessExecutor(logger);
  const startupTimeoutMs = options.startupTimeoutMs ?? 180_000;
  const loadTimeoutMs = options.loadTimeoutMs ?? 300_000;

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

  const acquire = async (
    runtime: RuntimeInstance,
    options: AcquireOptions = {},
  ): Promise<AcquireResult> => {
    const timeoutMs = options.timeoutMs ?? startupTimeoutMs;
    const health = await probeHealth(healthUrl(runtime), { timeoutMs: 3_000 });
    let ownership: AcquireResult['ownership'];

    if (health.state === 'unreachable') {
      await start(runtime, { ...options, timeoutMs });
      ownership = 'spawned';
    } else {
      // A second server would duplicate model memory, so never spawn alongside a
      // healthy one.
      ownership = 'attached';
      await waitUntilHealthy(healthUrl(runtime), { timeoutMs, signal: options.signal });
    }

    await loadModel(runtime);
    await enforceSingleResident(runtime, options.keepLoaded ?? []);
    return { ownership };
  };

  /** Unloading is enough; the server is normally the user's and stays up. */
  const release = async (runtime: RuntimeInstance): Promise<void> => {
    await unloadModel(runtime, runtime.backendModel);
  };

  const start = async (runtime: RuntimeInstance, options: WaitOptions = {}): Promise<void> => {
    const managed = executor.spawn({
      command: binary,
      args: [...binaryArgs, ...serveArgs(runtime)],
      env: runtimeEnv(runtime),
    });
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
            detail: managed.logs().slice(-20).join('\n').slice(0, 500),
          },
        },
      );
    }
  };

  /** Only used on gateway shutdown for a server the gateway itself spawned. */
  const stop = async (runtime: RuntimeInstance): Promise<void> => {
    const key = endpointKey(runtime);
    const managed = spawned.get(key);
    if (!managed) return;
    await managed.stop({ timeoutMs: 15_000 });
    spawned.delete(key);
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
   * Identity and residency in one answer: mlx-serve loads on request, so "the
   * right model is loaded" is not enough — anything the gateway did not ask for
   * is a second resident model. `keepLoaded` names the entries another config
   * entry keeps resident on purpose, which are expected rather than stray.
   */
  const verifyIdentity = async (
    runtime: RuntimeInstance,
    options: ResidencyContext = {},
  ): Promise<IdentityCheck> => {
    const allowed = new Set([runtime.backendModel, ...(options.keepLoaded ?? [])]);
    const resident = residentIds(await modelRows(runtime));
    const ok =
      resident.includes(runtime.backendModel) && resident.every((entry) => allowed.has(entry));
    return {
      ok,
      served: resident,
      detail: ok ? undefined : `resident=${resident.join(',')}`,
    };
  };

  const servedModelId = (runtime: RuntimeInstance): string => {
    return runtime.backendModel;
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

  const logs = (runtime: RuntimeInstance): string[] => {
    return spawned.get(endpointKey(runtime))?.logs() ?? [];
  };

  /** The spawn argv. Server-scoped options only take effect here. */
  const serveArgs = (runtime: RuntimeInstance): string[] => {
    return [
      '--serve',
      '--host',
      runtime.host,
      '--port',
      String(port(runtime)),
      ...renderMlxServeArgs(runtime.options as MlxServeOptions),
      ...runtime.extraArgs,
    ];
  };

  /**
   * `POST /v1/load-model` blocks until loading completes, so it is the readiness
   * primitive rather than something to poll around. `default: true` is never
   * sent: it would re-point requests that omit `model` at this entry.
   */
  const loadModel = async (runtime: RuntimeInstance): Promise<void> => {
    const response = await httpJson<unknown>(joinUrl(origin(runtime), 'v1/load-model'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders(runtime) },
      body: JSON.stringify({ model: runtime.backendModel }),
      timeoutMs: loadTimeoutMs,
    });
    if (response.status === 404) {
      // A discovery error, distinct from a load failure.
      throw gatewayError(
        'RUNTIME_MODEL_MISMATCH',
        `mlx-serve does not know a model called "${runtime.backendModel}"`,
        {
          details: { runtime: runtime.id, adapter: id, model: runtime.backendModel },
          hint: 'run `lrd probe mlx-serve` to see what the server actually serves',
        },
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw gatewayError(
        'UPSTREAM_UNAUTHORIZED',
        `mlx-serve rejected the load request (${response.status})`,
        {
          details: { runtime: runtime.id, adapter: id },
          hint: "supply the credential through the entry's auth block",
        },
      );
    }
    if (!response.ok) {
      throw gatewayError(
        'RUNTIME_START_FAILED',
        `mlx-serve failed to load "${runtime.backendModel}" (HTTP ${response.status})`,
        { details: { runtime: runtime.id, adapter: id, detail: response.text.slice(0, 300) } },
      );
    }
  };

  /** Idempotent upstream: an unknown or already-unloaded model is a benign no-op. */
  const unloadModel = async (runtime: RuntimeInstance, modelId: string): Promise<void> => {
    const response = await httpJson<unknown>(joinUrl(origin(runtime), 'v1/unload-model'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders(runtime) },
      body: JSON.stringify({ model: modelId }),
      timeoutMs: 60_000,
    });
    if (response.ok || response.status === 404) return;
    throw gatewayError(
      'RUNTIME_UNLOAD_FAILED',
      `mlx-serve failed to unload "${modelId}" (HTTP ${response.status})`,
      {
        details: { runtime: runtime.id, adapter: id, detail: response.text.slice(0, 300) },
      },
    );
  };

  /**
   * Because mlx-serve auto-loads on request and keeps up to three models, it can
   * hold several. That would break the one-resident-model rule quietly, so
   * residency is confirmed explicitly: the target loaded, nothing else resident,
   * strays unloaded. `keepLoaded` widens "nothing else" to the models another
   * entry keeps resident on this same server.
   */
  const enforceSingleResident = async (
    runtime: RuntimeInstance,
    keepLoaded: readonly string[],
  ): Promise<void> => {
    const allowed = new Set([runtime.backendModel, ...keepLoaded]);
    const strays = residentIds(await modelRows(runtime)).filter((entry) => !allowed.has(entry));

    for (const stray of strays) {
      logger.warn('unloading a stray mlx-serve model to keep one resident', {
        event: 'slot.enforce_single',
        adapter: id,
        runtime: runtime.id,
        stray,
      });
      await unloadModel(runtime, stray);
    }

    const resident = residentIds(await modelRows(runtime));
    if (!resident.includes(runtime.backendModel)) {
      throw gatewayError(
        'RUNTIME_MODEL_MISMATCH',
        `mlx-serve reports "${runtime.backendModel}" as not loaded after an explicit load`,
        { details: { runtime: runtime.id, adapter: id, served: resident } },
      );
    }
    const unexpected = resident.filter((entry) => !allowed.has(entry));
    if (unexpected.length > 0) {
      throw gatewayError(
        'RUNTIME_UNLOAD_FAILED',
        `mlx-serve still has ${unexpected.length} unexpected model(s) resident; refusing to report ready`,
        { details: { runtime: runtime.id, adapter: id, served: resident } },
      );
    }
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
    serveArgs,
  };
};
