import { describe, expect, it } from 'vitest';
import { createAdapterRegistry, createLogger, createScheduler, parseConfig } from '../src/index.js';
import type { Lease, RuntimeInstance } from '../src/index.js';
import { createStubAdapter, testLocation } from './helpers/stubs.js';

/** `max_active_requests`: a gateway-side, per-entry concurrency cap (FIFO). */

const logger = createLogger({ level: 'error', write: () => {} });

const harness = (modelA: string, modelB = '') => {
  const registry = createAdapterRegistry([createStubAdapter({ id: 'stub' })]);
  const config = parseConfig(
    registry,
    `
runtimes:
  r1: { adapter: stub, port: 9001 }
  r2: { adapter: stub, port: 9002 }
models:
  a: { runtime: r1, backend_model: model-a${modelA} }
  b: { runtime: r2, backend_model: model-b${modelB} }
`,
    testLocation(),
  );
  const scheduler = createScheduler({ registry, logger, drainTimeoutMs: 2_000 });
  return { scheduler, config, model: (id: string): RuntimeInstance => config.models.get(id)! };
};

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

const track = (promise: Promise<Lease>) => {
  const state: { lease?: Lease; error?: unknown } = {};
  promise.then(
    (lease) => (state.lease = lease),
    (error) => (state.error = error),
  );
  return state;
};

describe('max_active_requests', () => {
  it('blocks the second request until the first lease is released', async () => {
    const { scheduler, model } = harness(', max_active_requests: 1');
    const first = await scheduler.acquire(model('a'));
    const second = track(scheduler.acquire(model('a')));
    await tick();
    expect(second.lease).toBeUndefined();
    expect(scheduler.status().queueDepth).toBe(1);
    expect(scheduler.status().resident?.activeRequests).toBe(1);
    first.release();
    await tick();
    expect(second.lease).toBeDefined();
    expect(scheduler.status().queueDepth).toBe(0);
    second.lease!.release();
  });

  it('runs requests in parallel when no limit is set', async () => {
    const { scheduler, model } = harness('');
    const leases = await Promise.all([1, 2, 3].map(() => scheduler.acquire(model('a'))));
    expect(scheduler.status().resident?.activeRequests).toBe(3);
    for (const lease of leases) lease.release();
  });

  it('admits up to the limit and queues the rest in FIFO order', async () => {
    const { scheduler, model } = harness(', max_active_requests: 2');
    const order: number[] = [];
    const leases: Lease[] = [];
    const request = (n: number) =>
      scheduler.acquire(model('a')).then((lease) => {
        order.push(n);
        leases.push(lease);
      });
    const all = [1, 2, 3, 4].map(request);
    await tick();
    expect(order).toEqual([1, 2]);
    leases[0]!.release();
    await tick();
    expect(order).toEqual([1, 2, 3]);
    leases[1]!.release();
    await tick();
    expect(order).toEqual([1, 2, 3, 4]);
    await Promise.all(all);
    for (const lease of leases.slice(2)) lease.release();
  });

  it('keeps the limits of two entries independent', async () => {
    const { scheduler, model } = harness(', max_active_requests: 1', ', max_active_requests: 3');
    const a = await scheduler.acquire(model('a'));
    a.release();
    const b1 = await scheduler.acquire(model('b'));
    const b2 = await scheduler.acquire(model('b'));
    const b3 = await scheduler.acquire(model('b'));
    expect(scheduler.status().resident?.activeRequests).toBe(3);
    for (const lease of [b1, b2, b3]) lease.release();
  });

  it('rejects a waiter whose client aborts while it waits for capacity', async () => {
    const { scheduler, model } = harness(', max_active_requests: 1');
    const first = await scheduler.acquire(model('a'));
    const controller = new AbortController();
    const second = track(scheduler.acquire(model('a'), { signal: controller.signal }));
    const third = track(scheduler.acquire(model('a')));
    await tick();
    controller.abort();
    await tick();
    expect(second.error).toBeDefined();
    expect(scheduler.status().queueDepth).toBe(1);
    first.release();
    await tick();
    expect(third.lease).toBeDefined();
    third.lease!.release();
    expect(scheduler.status().resident?.activeRequests).toBe(0);
  });
});

describe('max_active_requests schema', () => {
  it.each(['0', '-1', '1.5'])('rejects %s', (value) => {
    const registry = createAdapterRegistry([createStubAdapter({ id: 'stub' })]);
    expect(() =>
      parseConfig(
        registry,
        `
runtimes:
  r1: { adapter: stub, port: 9001 }
models:
  a: { runtime: r1, backend_model: m, max_active_requests: ${value} }
`,
        testLocation(),
      ),
    ).toThrow(/max_active_requests/);
  });
});
