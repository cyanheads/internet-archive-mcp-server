/**
 * @fileoverview Wayback scheduling at the wire, with the real retry ladder and a virtual clock.
 * @module tests/integration/wayback-pacing.int.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { initWaybackService } from '@/services/wayback/wayback-service.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const http = createFetchMock();
const duration = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return { ...actual, createHistogram: () => ({ record: duration }) };
});
const url = 'https://example.org/';
const timestamp = '20200101000000';
const page = () =>
  new Response('<p>archived page</p>', { headers: { 'content-type': 'text/html' } });
const snapshot = () => runToolContract(iaGetSnapshot, { url, timestamp });
const history = () => runToolContract(iaFindSnapshots, { url, mode: 'history' });
const probe = () => runToolContract(iaFindSnapshots, { url, mode: 'closest', timestamp });
const starts: number[] = [];
let epoch = 0;

function route(respond: Exclude<FetchMockResponder, Response>) {
  http.route({
    match: () => true,
    respond(request) {
      starts.push(Date.now() - epoch);
      return respond(request);
    },
  });
}

beforeEach(() => {
  // Start beyond any previous process-wide cooldown, even after replacing the service.
  epoch += 3_600_000;
  vi.useFakeTimers({ now: epoch });
  initWaybackService({ mcpServerVersion: '0.0.0-test' } as AppConfig, createInMemoryStorage());
  starts.length = 0;
  duration.mockClear();
  http.install();
});

afterEach(() => {
  http.restore();
  http.reset();
  vi.useRealTimers();
});

it('retries a reset but returns a captured 429 as an archived error, without a live rate limit', async () => {
  route(() => {
    if (starts.length === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    if (starts.length === 2)
      return new Response('archived', {
        status: 429,
        headers: { 'memento-datetime': 'Wed, 01 Jan 2020 00:00:00 GMT' },
      });
    return page();
  });
  const first = snapshot();
  await vi.runAllTimersAsync();
  expect((await first).structuredContent).toMatchObject({
    error: { data: { reason: 'no_snapshot_available' } },
  });
  const next = snapshot();
  await vi.advanceTimersByTimeAsync(125);
  expect((await next).isError).toBeFalsy();
  expect(starts).toHaveLength(3);
});

function expectBusy(result: Awaited<ReturnType<typeof runToolContract>>, seconds: number) {
  expect(result.structuredContent).toMatchObject({
    error: {
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'wayback_busy', retryable: true, retryAfter: seconds },
    },
  });
  expect(result.content).toContainEqual(
    expect.objectContaining({
      text: expect.stringContaining(`Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`),
    }),
  );
}

it.each([
  ['Bun', snapshot, Object.assign(new Error(), { code: 'ECONNREFUSED' })],
  [
    'Node',
    history,
    new TypeError('fetch failed', {
      cause: new Error('network', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) }),
    }),
  ],
  ['legacy Bun', probe, Object.assign(new Error(), { code: 'ConnectionRefused' })],
] as const)(
  'stops after the first %s refusal and pauses both routes across services',
  async (_, call, error) => {
    route(() => {
      if (starts.length === 1) throw error;
      return page();
    });
    const pending = call();
    await vi.runAllTimersAsync();
    expectBusy(await pending, 300);
    initWaybackService({ mcpServerVersion: '0.0.0-test' } as AppConfig, createInMemoryStorage());
    await vi.advanceTimersByTimeAsync(299_000);
    expectBusy(await history(), 1);
    expectBusy(await snapshot(), 1);
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await snapshot()).isError).toBeFalsy();
    expect(starts).toEqual([0, 300_000]);
  },
);

it('admits 65 of 66 simultaneous callers at eight starts per second and sheds the last', async () => {
  route(page);
  const pending = Promise.all(Array.from({ length: 66 }, snapshot));
  await vi.runAllTimersAsync();
  const results = await pending;
  expect(starts).toEqual(Array.from({ length: 65 }, (_, i) => i * 125));
  expect(results.filter((r) => !r.isError)).toHaveLength(65);
  expectBusy(results[65]!, 9);
});

it('holds concurrency through the body and releases queued and active cancellations', async () => {
  route((request) =>
    starts.length > 4
      ? page()
      : new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener('abort', () =>
                controller.error(request.signal.reason),
              );
            },
          }),
          { headers: { 'content-type': 'text/html' } },
        ),
  );
  const controllers = Array.from({ length: 5 }, () => new AbortController());
  const pending = controllers.map(({ signal }) =>
    runToolContract(iaGetSnapshot, { url, timestamp }, { context: { signal } }),
  );
  const tail = snapshot();
  await vi.advanceTimersByTimeAsync(1000);
  expect(starts).toEqual([0, 125, 250, 375]);
  controllers[4]!.abort(new Error('cancel queued'));
  for (const controller of controllers.slice(0, 4)) controller.abort();
  await vi.runAllTimersAsync();
  for (const result of await Promise.all(pending)) {
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  }
  expect((await tail).isError).toBeFalsy();
  expect(starts).toEqual([0, 125, 250, 375, 1000]);
});

it('paces each CDX redirect and rejects work beyond the same 55 second deadline', async () => {
  route((request) => new Response(null, { status: 302, headers: { location: request.url } }));
  const pending = history();
  await vi.runAllTimersAsync();
  expect(starts).toEqual(Array.from({ length: 22 }, (_, i) => i * 2500));
  expectBusy(await pending, 3);
});

it('paces the unmodified text read and re-enters the queue on a zero-delay retry', async () => {
  route(() => {
    if (starts.length === 1)
      return new Response('retry', { status: 503, headers: { 'retry-after': '0' } });
    return new Response('text', { headers: { 'content-type': 'text/plain' } });
  });
  const pending = snapshot();
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({ text: 'text' });
  expect(starts).toEqual([0, 125, 250]);
  expect(http.calls[2]?.request.url).toContain('id_/');
});

it('sheds a queued request before its 25 s fallback window ends with all four slots held', async () => {
  const release = Promise.withResolvers<void>();
  route(async (request) => {
    if (new URL(request.url).hostname === 'archive.org')
      return Response.json({ archived_snapshots: {} });
    await release.promise;
    return page();
  });
  const held = Promise.all(Array.from({ length: 4 }, snapshot));
  await vi.advanceTimersByTimeAsync(500);
  const pending = runToolContract(iaGetSnapshot, { url, timestamp: '' });
  await vi.advanceTimersByTimeAsync(25_000);
  expectBusy(await pending, 25);
  release.resolve();
  await vi.runAllTimersAsync();
  expect((await held).every((r) => !r.isError)).toBe(true);
  expect(starts).toEqual([0, 125, 250, 375, 500]);
});

it('paces a HEAD to GET fallback, its redirect, and the CDX fallback independently of Availability', async () => {
  route((request) => {
    if (request.method === 'HEAD') return new Response(null, { status: 405 });
    if (starts.length === 2)
      return new Response(null, {
        status: 302,
        headers: { location: '/web/20210101000000/https://example.org/' },
      });
    if (starts.length === 3) return new Response(null, { status: 503 });
    if (new URL(request.url).hostname === 'archive.org')
      return Response.json({ archived_snapshots: {} });
    return Response.json([]);
  });
  const pending = probe();
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({
    error: { data: { reason: 'no_snapshot_available' } },
  });
  expect(starts).toEqual([0, 125, 250, 250, 375]);
  expect(
    duration.mock.calls.map(([seconds, attrs]) => [seconds, attrs['http.response.status_code']]),
  ).toEqual([
    [0, 405],
    [0, 302],
    [0, 503],
  ]);
});

it('sheds a queued request when a live HTTP 429 closes the gate and keeps the original recovery', async () => {
  route(() => new Response(null, { status: 429, headers: { 'retry-after': '90' } }));
  const first = snapshot();
  const queued = history();
  const behind = history();
  await vi.runAllTimersAsync();
  expect((await first).structuredContent).toMatchObject({
    error: { data: { reason: 'content_fetch_failed', retryAfter: 90 } },
  });
  expectBusy(await queued, 90);
  expectBusy(await behind, 90);
  expect(starts).toEqual([0]);
});

it('keeps CDX starts spaced after the shared queue has held up both requests', async () => {
  const release = Promise.withResolvers<void>();
  route(async (request) => {
    if (new URL(request.url).pathname.startsWith('/cdx/')) return Response.json([]);
    await release.promise;
    return page();
  });
  const pending = Promise.all([
    snapshot(),
    snapshot(),
    snapshot(),
    snapshot(),
    history(),
    history(),
  ]);
  await vi.advanceTimersByTimeAsync(3000);
  expect(starts).toEqual([0, 125, 250, 375]);
  release.resolve();
  await vi.runAllTimersAsync();
  expect((await pending).slice(0, 4).every((r) => !r.isError)).toBe(true);
  expect(starts).toHaveLength(6);
  expect(starts[4]).toBe(3000);
  expect(starts[5]! - starts[4]!).toBeGreaterThanOrEqual(2500);
});

it('uses the remainder of one 25 s fallback budget after waiting and following a CDX redirect', async () => {
  route((request) => {
    if (new URL(request.url).hostname === 'archive.org')
      return Response.json({ archived_snapshots: {} });
    if (starts.length === 2)
      return new Response(null, { status: 307, headers: { location: '/cdx/next' } });
    return new Promise((_, reject) =>
      request.signal.addEventListener('abort', () => reject(request.signal.reason)),
    );
  });
  const pending = runToolContract(iaGetSnapshot, { url, timestamp: '' });
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({
    error: { data: { reason: 'content_fetch_failed' } },
  });
  expect(starts).toEqual([0, 0, 2500]);
  expect(Date.now() - epoch).toBe(25_000);
});

it.each(['https://other.test/path', 'https://user@web.archive.org/cdx/next'])(
  'keeps a CDX redirect to %s off the wire',
  async (location) => {
    route(() => new Response(null, { status: 302, headers: { location } }));
    const pending = history();
    await vi.runAllTimersAsync();
    expect((await pending).structuredContent).toMatchObject({
      error: { data: { reason: 'cdx_unavailable', retryable: false } },
    });
    expect(starts).toEqual([0]);
  },
);

it('reports the wait on both surfaces and preserves known rows when an optional digest request is refused', async () => {
  route(() => {
    if (starts.length > 1) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    return Response.json([
      ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
      [timestamp, url, '200', 'text/html', 'BODY'],
      ['20200102000000', url, '-', 'warc/revisit', 'UNKNOWN'],
    ]);
  });
  const pending = runToolContract(iaFindSnapshots, { url, mode: 'history', status_filter: '200' });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    snapshots: [{ timestamp }],
    notice: expect.stringContaining('wait 300 seconds'),
  });
  expect(result.content).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('wait 300 seconds') }),
  );
  expect(starts).toEqual([0, 2500]);
  expectBusy(await snapshot(), 300);
});

it('discloses a live rate limit during optional time-group recovery on the verified page', async () => {
  route(() => {
    if (starts.length === 3)
      return new Response(null, { status: 429, headers: { 'retry-after': '45' } });
    if (starts.length === 2) return Response.json([]);
    return Response.json([
      ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
      [timestamp, url, '200', 'text/html', 'BODY'],
      ['20200102000000', url, '-', 'warc/revisit', 'UNKNOWN'],
    ]);
  });
  const pending = runToolContract(iaFindSnapshots, { url, mode: 'history', status_filter: '200' });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    snapshots: [{ timestamp }],
    notice: expect.stringContaining('wait 45 seconds'),
  });
  expect(result.content).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('wait 45 seconds') }),
  );
  expectBusy(await snapshot(), 45);
  expect(starts).toEqual([0, 2500, 5000]);
});

it('keeps Availability independent and stops on a refusal in its CDX fallback', async () => {
  route((request) => {
    if (new URL(request.url).hostname === 'archive.org')
      return Response.json({ archived_snapshots: {} });
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  });
  const latest = () => runToolContract(iaGetSnapshot, { url, timestamp: '' });
  expectBusy(await latest(), 300);
  expectBusy(await latest(), 300);
  expect(http.calls.map((c) => new URL(c.request.url).hostname)).toEqual([
    'archive.org',
    'web.archive.org',
    'archive.org',
  ]);
});

it('still retries a refusal on the independent Availability API four times', async () => {
  route(() => {
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  });
  const pending = runToolContract(iaGetSnapshot, { url, timestamp: '' });
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({
    error: { data: { reason: 'content_fetch_failed' } },
  });
  expect(starts).toHaveLength(4);
});
