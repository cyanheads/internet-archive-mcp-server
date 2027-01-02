/**
 * @fileoverview Wayback scheduling at the wire, with the real retry ladder and a virtual clock.
 * @module tests/integration/wayback-pacing.int.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { startCallDeadline } from '@/services/call-deadline.js';
import { paceWayback, waybackQueue } from '@/services/wayback/wayback-pacing.js';
import { getWaybackService, initWaybackService } from '@/services/wayback/wayback-service.js';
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
    const waybackStarts: number[] = [];
    route((request) => {
      if (new URL(request.url).hostname === 'archive.org') {
        return Response.json({ archived_snapshots: {} });
      }
      waybackStarts.push(Date.now() - epoch);
      if (waybackStarts.length === 1) throw error;
      return page();
    });
    const pending = call();
    await vi.runAllTimersAsync();
    expectBusy(await pending, 300);
    initWaybackService({ mcpServerVersion: '0.0.0-test' } as AppConfig, createInMemoryStorage());
    await vi.advanceTimersByTimeAsync(299_000);
    expectBusy(await history(), 1);
    expectBusy(await snapshot(), 1);
    expect(waybackStarts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await snapshot()).isError).toBeFalsy();
    expect(waybackStarts).toEqual([0, 300_000]);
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

const available = (snapUrl: string) =>
  Response.json({
    archived_snapshots: { closest: { url: snapUrl, timestamp, status: '200', available: true } },
  });

it('characterization: closest probe 429 falls back to Availability on call 1 and pauses Wayback routes', async () => {
  const replayUrl = `https://web.archive.org/web/${timestamp}/${url}`;
  route((request) => {
    if (new URL(request.url).hostname === 'archive.org') return available(replayUrl);
    return new Response(null, { status: 429 });
  });
  const first = probe();
  await vi.runAllTimersAsync();
  const res = await first;
  expect(res.isError).toBeFalsy();
  expect(res.structuredContent).toMatchObject({
    snapshots: [{ timestamp, replay_url: replayUrl, statuscode: '200' }],
    notice: expect.stringContaining('Availability API'),
  });
  expectBusy(await history(), 300);
  expectBusy(await snapshot(), 300);
});

it('characterization: closest probe 404 and 403 fail no_snapshot_available without pausing Wayback or calling Availability', async () => {
  for (const status of [404, 403]) {
    http.reset();
    starts.length = 0;
    route(() => new Response(null, { status }));
    const pending = probe();
    await vi.runAllTimersAsync();
    const res = await pending;
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_snapshot_available' },
      },
    });
    expect(http.calls.map((c) => new URL(c.request.url).hostname)).toEqual(['web.archive.org']);
    await vi.advanceTimersByTimeAsync(125);
  }
});

it('falls back to Availability during an active HTTP 429 pause without hitting web.archive.org or altering the pause (#163)', async () => {
  const replayUrl1 = `https://web.archive.org/web/${timestamp}/${url}`;
  const url2 = 'https://example.org/about';
  const replayUrl2 = `https://web.archive.org/web/${timestamp}/${url2}`;
  route((request) => {
    const parsed = new URL(request.url);
    if (parsed.hostname === 'archive.org') {
      const target = parsed.searchParams.get('url') ?? url;
      return available(target === url2 ? replayUrl2 : replayUrl1);
    }
    return new Response(null, { status: 429 });
  });

  const first = probe();
  await vi.runAllTimersAsync();
  const res1 = await first;
  expect(res1.isError).toBeFalsy();
  expect(res1.structuredContent).toMatchObject({
    snapshots: [{ timestamp, replay_url: replayUrl1, statuscode: '200' }],
    notice: expect.stringContaining('Availability API'),
  });

  // Advance 10 s into the 300 s pause (290 s remain).
  await vi.advanceTimersByTimeAsync(10_000);
  const second = runToolContract(iaFindSnapshots, { url: url2, mode: 'closest', timestamp });
  await vi.runAllTimersAsync();
  const res2 = await second;
  expect(res2.isError).toBeFalsy();
  expect(res2.structuredContent).toMatchObject({
    snapshots: [{ timestamp, replay_url: replayUrl2, statuscode: '200' }],
    notice: expect.stringContaining('Availability API'),
  });
  expect(res2.content).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('Availability API') }),
  );
  // Only Call 1 hit web.archive.org; Call 2 went straight to archive.org.
  expect(http.calls.map((c) => new URL(c.request.url).hostname)).toEqual([
    'web.archive.org',
    'archive.org',
    'archive.org',
  ]);
  // Pause was neither shortened nor extended (still 290 s left).
  expectBusy(await history(), 290);
});

it.each([
  ['ECONNREFUSED', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })],
  ['ConnectionRefused', Object.assign(new Error('refused'), { code: 'ConnectionRefused' })],
] as const)(
  'falls back to Availability on %s while keeping the 300 s pause active across routes (#163)',
  async (_label, error) => {
    const replayUrl = `https://web.archive.org/web/${timestamp}/${url}`;
    route((request) => {
      if (new URL(request.url).hostname === 'archive.org') return available(replayUrl);
      throw error;
    });

    const first = probe();
    await vi.runAllTimersAsync();
    const res1 = await first;
    expect(res1.isError).toBeFalsy();
    expect(res1.structuredContent).toMatchObject({
      snapshots: [{ timestamp, replay_url: replayUrl, statuscode: '200' }],
      notice: expect.stringContaining('Availability API'),
    });
    expect(res1.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('Availability API') }),
    );

    // Call 2 during pause falls back with zero requests to web.archive.org.
    const second = probe();
    await vi.runAllTimersAsync();
    const res2 = await second;
    expect(res2.isError).toBeFalsy();
    expect(http.calls.map((c) => new URL(c.request.url).hostname)).toEqual([
      'web.archive.org',
      'archive.org',
      'archive.org',
    ]);
    // Both Wayback routes remain paused for 300 s.
    expectBusy(await history(), 300);
    expectBusy(await snapshot(), 300);
  },
);

it('falls back to Availability on a queue_full shed while time remains (#163)', async () => {
  const release = Promise.withResolvers<void>();
  const replayUrl = `https://web.archive.org/web/${timestamp}/${url}`;
  route(async (request) => {
    if (new URL(request.url).hostname === 'archive.org') return available(replayUrl);
    await release.promise;
    return page();
  });

  // First saturate all 4 active slots, then enqueue 64 waiters to fill shared maxQueueDepth (64).
  const activeControllers = Array.from({ length: 4 }, () => new AbortController());
  const queuedControllers = Array.from({ length: 64 }, () => new AbortController());
  const activeFlood = activeControllers.map(({ signal }) =>
    runToolContract(iaGetSnapshot, { url, timestamp }, { context: { signal } }),
  );
  let queuedFlood: ReturnType<typeof runToolContract>[] = [];
  try {
    await vi.advanceTimersByTimeAsync(500);
    queuedFlood = queuedControllers.map(({ signal }) =>
      runToolContract(iaGetSnapshot, { url, timestamp }, { context: { signal } }),
    );
    await Promise.resolve();
    const res = await probe();
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      snapshots: [{ timestamp, replay_url: replayUrl, statuscode: '200' }],
      notice: expect.stringContaining('Availability API'),
    });
    expect(
      http.calls.filter((c) => new URL(c.request.url).hostname === 'archive.org'),
    ).toHaveLength(1);
  } finally {
    for (const c of queuedControllers) c.abort();
    for (const c of activeControllers) c.abort();
    release.resolve();
    await vi.runAllTimersAsync();
    await Promise.allSettled([...activeFlood, ...queuedFlood]);
  }
});

it('falls back to Availability on a wait_projected shed while time remains (#163)', async () => {
  const release = Promise.withResolvers<void>();
  const replayUrl = `https://web.archive.org/web/${timestamp}/${url}`;
  route(async (request) => {
    if (new URL(request.url).hostname === 'archive.org') return available(replayUrl);
    await release.promise;
    return page();
  });

  // 4 active + 16 queued = 2000 ms projected wait (> 500 ms remaining, yet > 2 ms).
  const controllers = Array.from({ length: 20 }, () => new AbortController());
  const flood = controllers.map(({ signal }) =>
    runToolContract(iaGetSnapshot, { url, timestamp }, { context: { signal } }),
  );
  try {
    await vi.advanceTimersByTimeAsync(500);

    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const endsAt = Date.now() + 500;
    const shortDeadline = {
      budgetSeconds: 0.5,
      requestTimeoutMs: 500,
      remainingMs: () => Math.max(0, endsAt - Date.now()),
      nextTimeoutMs: () => Math.max(0, endsAt - Date.now()),
      assertTimeLeft() {
        if (endsAt - Date.now() <= 1) throw new Error('expired');
      },
      isExpiry: () => false,
    };
    const closest = await getWaybackService().findClosest(url, timestamp, ctx, shortDeadline);
    expect(closest).toMatchObject({
      timestamp,
      snapshotUrl: replayUrl,
      status: '200',
      notice: expect.stringContaining('Availability API'),
    });
  } finally {
    for (const c of controllers) c.abort();
    release.resolve();
    await vi.runAllTimersAsync();
    await Promise.allSettled(flood);
  }
});

it('does not fall back to Availability on a wait_elapsed shed leaving <= 2 ms (#163)', async () => {
  const release = Promise.withResolvers<void>();
  const replayUrl = `https://web.archive.org/web/${timestamp}/${url}`;
  route(async (request) => {
    if (new URL(request.url).hostname === 'archive.org') return available(replayUrl);
    await release.promise;
    return page();
  });

  const held = Promise.all(Array.from({ length: 4 }, snapshot));
  try {
    await vi.advanceTimersByTimeAsync(500);
    const pending = probe();
    await vi.advanceTimersByTimeAsync(55_000);
    const res = await pending;
    expectBusy(res, 55);
    // Zero doomed Availability requests were sent at 2 ms remaining.
    expect(
      http.calls.filter((c) => new URL(c.request.url).hostname === 'archive.org'),
    ).toHaveLength(0);
  } finally {
    release.resolve();
    await vi.runAllTimersAsync();
    await held;
  }
});

it.each([
  ['empty Availability', () => Response.json({ archived_snapshots: {} })],
  ['Availability 429', () => new Response(null, { status: 429, headers: { 'retry-after': '30' } })],
  ['Availability 503', () => new Response('down', { status: 503 })],
  ['Availability 408', () => new Response('timeout', { status: 408 })],
  ['Availability 425', () => new Response('early', { status: 425 })],
  ['Availability HTML', () => new Response('<html><body>overloaded</body></html>')],
  ['Availability error body', () => Response.json({ error: { code: 'timeout' } })],
] as const)(
  'surfaces wayback_busy with remaining retryAfter on %s during a Wayback pause (#163)',
  async (_label, availRespond) => {
    route((request) => {
      if (new URL(request.url).hostname === 'archive.org') return availRespond();
      return new Response(null, { status: 429, headers: { 'retry-after': '90' } });
    });

    // Open a 90 s Wayback pause via snapshot().
    const open = snapshot();
    await vi.runAllTimersAsync();
    await open;
    const before = http.calls.length;

    const pending = probe();
    await vi.runAllTimersAsync();
    const res = await pending;
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'wayback_busy', retryable: true },
      },
    });
    const retryAfter = (res.structuredContent as { error: { data: { retryAfter: number } } }).error
      .data.retryAfter;
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(90);
    // Zero CDX or replay requests reached web.archive.org during the pause.
    expect(
      http.calls.slice(before).filter((c) => new URL(c.request.url).hostname === 'web.archive.org'),
    ).toHaveLength(0);
  },
);

it.each([
  [
    'Availability timeout',
    (request: Request) =>
      new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
      }),
    'availability_unavailable',
  ],
  [
    'Availability network error',
    () => Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
    'availability_unavailable',
  ],
  [
    'Availability 400 refusal',
    () => new Response('bad', { status: 400 }),
    'availability_unavailable',
  ],
  [
    'Availability 403 not served',
    () => new Response('excluded', { status: 403 }),
    'no_snapshot_available',
  ],
  [
    'Availability 410 not served',
    () => new Response('gone', { status: 410 }),
    'no_snapshot_available',
  ],
  [
    'Availability 451 not served',
    () => new Response('legal', { status: 451 }),
    'no_snapshot_available',
  ],
] as const)(
  'preserves %s outcome during a Wayback pause without calling CDX (#163)',
  async (_label, availRespond, expectedReason) => {
    route((request) => {
      if (new URL(request.url).hostname === 'archive.org') return availRespond(request);
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    });

    const open = snapshot();
    await vi.runAllTimersAsync();
    await open;
    const before = http.calls.length;

    const pending = probe();
    await vi.runAllTimersAsync();
    const res = await pending;
    expect(res.structuredContent).toMatchObject({
      error: { data: { reason: expectedReason } },
    });
    expect(
      http.calls.slice(before).filter((c) => new URL(c.request.url).hostname === 'web.archive.org'),
    ).toHaveLength(0);
  },
);

it('propagates caller cancellation during Availability fallback in a Wayback pause (#163)', async () => {
  const controller = new AbortController();
  route((request) => {
    if (new URL(request.url).hostname === 'archive.org') {
      return new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
      });
    }
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  });

  const open = snapshot();
  await vi.runAllTimersAsync();
  await open;

  const pending = runToolContract(
    iaFindSnapshots,
    { url, mode: 'closest', timestamp },
    { context: { signal: controller.signal } },
  );
  await vi.advanceTimersByTimeAsync(100);
  controller.abort(new Error('caller cancelled'));
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
});

it('dispatches required history calls ahead of queued optional revisit follow-ups', async () => {
  const order: Array<{ kind: string; at: number }> = [];
  route((request) => {
    const q = new URL(request.url).searchParams;
    const isFollowUp = !q.has('collapse');
    const target = q.get('url');
    const kind = isFollowUp ? 'optional-followup' : target === url ? 'req-1' : 'req-2';
    order.push({ kind, at: Date.now() - epoch });
    if (kind === 'req-1') {
      return Response.json([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
        [timestamp, url, '-', 'warc/revisit', 'D_UNK'],
      ]);
    }
    if (isFollowUp) {
      return Response.json([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
        ['20190101000000', url, '200', 'text/html', 'D_UNK'],
      ]);
    }
    return Response.json([
      ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
      [timestamp, 'https://example.org/other', '200', 'text/html', 'D_OTHER'],
    ]);
  });

  const h1 = runToolContract(iaFindSnapshots, { url, mode: 'history', status_filter: '200' });
  await vi.advanceTimersByTimeAsync(500);
  const h2 = runToolContract(iaFindSnapshots, {
    url: 'https://example.org/other',
    mode: 'history',
  });
  await vi.runAllTimersAsync();
  expect((await h1).isError).toBeFalsy();
  expect((await h2).isError).toBeFalsy();
  expect(order).toEqual([
    { kind: 'req-1', at: 0 },
    { kind: 'req-2', at: 2500 },
    { kind: 'optional-followup', at: 5000 },
  ]);
});

it('caps concurrent optional exchanges so required replay calls keep shared slot headroom', async () => {
  const releases = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const optStarts: number[] = [];
  const replayStarts: number[] = [];

  route(() => {
    replayStarts.push(Date.now() - epoch);
    return page();
  });

  const ac = new AbortController();
  const opt = (idx: number) =>
    paceWayback(
      'cdx',
      startCallDeadline(ac.signal),
      ac.signal,
      async () => {
        optStarts.push(Date.now() - epoch);
        await releases[idx]!.promise;
        return idx;
      },
      undefined,
      { optional: true },
    );

  // Start 3 slow optional CDX exchanges; at most 2 should occupy shared slots concurrently.
  const o0 = opt(0);
  const o1 = opt(1);
  const o2 = opt(2);
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(optStarts).toEqual([0, 2500]);

    // Required replay calls dispatch immediately on the remaining 2 shared slots!
    const r1 = snapshot();
    const r2 = snapshot();
    await vi.advanceTimersByTimeAsync(250);
    expect((await r1).isError).toBeFalsy();
    expect((await r2).isError).toBeFalsy();
    expect(replayStarts).toEqual([6000, 6125]);

    // Releasing optional slot 0 admits optional 2.
    releases[0]!.resolve();
    await vi.advanceTimersByTimeAsync(2500);
    expect(optStarts).toHaveLength(3);
  } finally {
    for (const r of releases) r.resolve();
    await vi.runAllTimersAsync();
    await Promise.allSettled([o0, o1, o2]);
  }
  expect(await Promise.all([o0, o1, o2])).toEqual([0, 1, 2]);
});

it('optional waiters honor cooldown pauses, caller cancellation, and call deadlines cleanly', async () => {
  // 1) Cooldown pause aborts queued optional revisit follow-up cleanly and preserves verified rows.
  route((request) => {
    const parsed = new URL(request.url);
    if (parsed.pathname.startsWith('/web/')) {
      return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
    }
    return Response.json([
      ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
      [timestamp, url, '200', 'text/html', 'BODY'],
      ['20200102000000', url, '-', 'warc/revisit', 'UNKNOWN'],
    ]);
  });
  const hist = runToolContract(iaFindSnapshots, { url, mode: 'history', status_filter: '200' });
  await vi.advanceTimersByTimeAsync(125);
  const rateLimitTrigger = snapshot();
  await vi.runAllTimersAsync();
  await rateLimitTrigger;
  const histRes = await hist;
  expect(histRes.structuredContent).toMatchObject({
    snapshots: [{ timestamp }],
    notice: expect.stringContaining('wait 60 seconds'),
  });

  // 2) Caller cancellation rejects queued optional waiter without stalling subsequent work.
  await vi.advanceTimersByTimeAsync(65_000);
  const cancelAc = new AbortController();
  const blockRelease = Promise.withResolvers<void>();
  const holderAc = new AbortController();
  const holder = paceWayback(
    'cdx',
    startCallDeadline(holderAc.signal),
    holderAc.signal,
    async () => {
      await blockRelease.promise;
    },
    undefined,
    { optional: true },
  );
  const cancelled = paceWayback(
    'cdx',
    startCallDeadline(cancelAc.signal),
    cancelAc.signal,
    async () => 'never',
    undefined,
    { optional: true },
  );
  try {
    await vi.advanceTimersByTimeAsync(100);
    cancelAc.abort(new Error('cancel optional'));
    await expect(cancelled).rejects.toThrow('cancel optional');
  } finally {
    blockRelease.resolve();
    await vi.runAllTimersAsync();
    await holder;
  }

  // 3) Deadline exhaustion while waiting behind 2 active optional slots sheds with wayback_busy.
  await vi.advanceTimersByTimeAsync(3000);
  const rA = Promise.withResolvers<void>();
  const rB = Promise.withResolvers<void>();
  const a1 = new AbortController();
  const hold1 = paceWayback(
    'cdx',
    startCallDeadline(a1.signal),
    a1.signal,
    async () => {
      await rA.promise;
    },
    undefined,
    { optional: true },
  );
  let hold2: Promise<void> = Promise.resolve();
  try {
    await vi.advanceTimersByTimeAsync(2500);
    hold2 = paceWayback(
      'cdx',
      startCallDeadline(a1.signal),
      a1.signal,
      async () => {
        await rB.promise;
      },
      undefined,
      { optional: true },
    );
    await vi.advanceTimersByTimeAsync(2500);
    const endsAt = Date.now() + 1000;
    const expiring = paceWayback(
      'cdx',
      {
        budgetSeconds: 1,
        requestTimeoutMs: 1000,
        remainingMs: () => Math.max(0, endsAt - Date.now()),
        nextTimeoutMs: () => Math.max(0, endsAt - Date.now()),
        assertTimeLeft() {},
        isExpiry: () => false,
      },
      a1.signal,
      async () => 'never',
      undefined,
      { optional: true },
    ).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await expiring).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'wayback_busy' },
    });
  } finally {
    rA.resolve();
    rB.resolve();
    await vi.runAllTimersAsync();
    await Promise.allSettled([hold1, hold2]);
  }
});

it('dispatches a queued required replay ahead of an earlier-queued optional CDX call when all 4 shared slots are full', async () => {
  const releases = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const dispatchOrder: string[] = [];
  let activeCount = 0;

  route(async (request) => {
    const parsed = new URL(request.url);
    if (parsed.pathname.startsWith('/web/') && activeCount < 4) {
      const idx = activeCount++;
      await releases[idx]!.promise;
      return page();
    }
    dispatchOrder.push(parsed.pathname.startsWith('/web/') ? 'required-replay' : 'optional-cdx');
    return page();
  });

  const holders = Array.from({ length: 4 }, snapshot);
  const ac = new AbortController();
  let opt: Promise<unknown> = Promise.resolve();
  let req5: ReturnType<typeof snapshot> = Promise.resolve({} as never);
  try {
    await vi.advanceTimersByTimeAsync(500);
    // Optional CDX arrives while all 4 shared slots are occupied.
    opt = paceWayback(
      'cdx',
      startCallDeadline(ac.signal),
      ac.signal,
      async () => {
        dispatchOrder.push('optional-cdx');
      },
      undefined,
      { optional: true },
    );
    await vi.advanceTimersByTimeAsync(100);
    // Required replay arrives AFTER the optional call.
    req5 = snapshot();
    await vi.advanceTimersByTimeAsync(100);

    // Release one holder: required replay MUST get the slot ahead of optional CDX!
    releases[0]!.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect((await req5).isError).toBeFalsy();
    expect(dispatchOrder[0]).toBe('required-replay');
  } finally {
    for (const r of releases) r.resolve();
    await vi.runAllTimersAsync();
    await Promise.allSettled([...holders, opt, req5]);
  }
  expect(dispatchOrder).toEqual(['required-replay', 'optional-cdx']);
});

it('admits only one queued optional CDX call per CDX interval so a later required CDX call still jumps ahead of the next optional waiter', async () => {
  const order: string[] = [];
  route((request) => {
    const parsed = new URL(request.url);
    order.push(parsed.searchParams.get('url') ?? 'unknown');
    return Response.json([]);
  });

  // Trigger a required CDX call at t=0, setting the next CDX slot at t=2500.
  const initial = history();
  await vi.advanceTimersByTimeAsync(100);
  await initial;

  // Enqueue two optional CDX calls while the CDX gap is active.
  const ac = new AbortController();
  const opt1 = paceWayback(
    'cdx',
    startCallDeadline(ac.signal),
    ac.signal,
    async () => {
      order.push('opt-1');
    },
    undefined,
    { optional: true },
  );
  const opt2 = paceWayback(
    'cdx',
    startCallDeadline(ac.signal),
    ac.signal,
    async () => {
      order.push('opt-2');
    },
    undefined,
    { optional: true },
  );

  // At t=2500, only opt-1 is admitted; opt-2 stays in optionalQueue for t=5000.
  await vi.advanceTimersByTimeAsync(2500);
  await opt1;
  expect(order).toEqual([url, 'opt-1']);

  // At t=2600, a required CDX call arrives and must beat opt-2 to the t=5000 slot.
  const req2 = runToolContract(iaFindSnapshots, {
    url: 'https://example.org/required-second',
    mode: 'history',
  });
  await vi.runAllTimersAsync();
  expect((await req2).isError).toBeFalsy();
  await opt2;
  expect(order).toEqual([url, 'opt-1', 'https://example.org/required-second', 'opt-2']);
});

it('projects optionalQueue depth for wait_projected bursts and sheds queued optional waiters when required CDX pushes past their deadline', async () => {
  const ac = new AbortController();
  const base = Date.now();

  // 1) 8 optional CDX calls arrive at t=0 with 5 s deadline behind 1 active CDX call.
  const hold = waybackQueue.run(
    'cdx',
    () => 55_000,
    ac.signal,
    async () => {
      await new Promise<void>((r) => setTimeout(r, 100));
      return 'hold';
    },
  );
  const outcomes: Array<{
    idx: number;
    doneAtMs: number;
    shedKind?: string | undefined;
    retryAfter?: number | undefined;
  }> = [];
  const burst = Array.from({ length: 8 }, (_, idx) =>
    waybackQueue
      .run(
        'cdx',
        () => Math.max(0, base + 5_000 - Date.now()),
        ac.signal,
        async () => {
          outcomes.push({ idx, doneAtMs: Date.now() - base });
        },
        { optional: true },
      )
      .catch((err: unknown) => {
        const data = (err as { data?: { shedKind?: string; retryAfter?: number } })?.data;
        outcomes.push({
          idx,
          doneAtMs: Date.now() - base,
          shedKind: data?.shedKind,
          retryAfter: data?.retryAfter,
        });
      }),
  );
  await vi.runAllTimersAsync();
  await Promise.all([hold, ...burst]);
  outcomes.sort((a, b) => a.idx - b.idx);
  expect(outcomes[0]).toEqual({ idx: 0, doneAtMs: 2500 });
  for (const shed of outcomes.slice(1)) {
    expect(shed).toMatchObject({ doneAtMs: 0, shedKind: 'wait_projected', retryAfter: 5 });
  }

  // 2) Queued optional CDX waiter with 4 s deadline is shed immediately at t=2500 when a required CDX call advances nextCdxStart to 5000.
  await vi.advanceTimersByTimeAsync(10_000);
  const epoch2 = Date.now();
  const h1 = waybackQueue.run(
    'cdx',
    () => 55_000,
    ac.signal,
    async () => 'h1',
  );
  await vi.advanceTimersByTimeAsync(100);
  await h1;
  let optShedAt = -1;
  let optShedKind: string | undefined;
  const optWaiter = waybackQueue
    .run(
      'cdx',
      () => Math.max(0, epoch2 + 4_000 - Date.now()),
      ac.signal,
      async () => 'never',
      {
        optional: true,
      },
    )
    .catch((err: unknown) => {
      optShedAt = Date.now() - epoch2;
      optShedKind = (err as { data?: { shedKind?: string } })?.data?.shedKind;
    });
  // Required CDX arrives at t=200 -> runs at t=2500, pushing nextCdxStart to 5000 (> 4000 deadline).
  await vi.advanceTimersByTimeAsync(100);
  const req = waybackQueue.run(
    'cdx',
    () => 55_000,
    ac.signal,
    async () => 'req',
  );
  await vi.runAllTimersAsync();
  await Promise.all([req, optWaiter]);
  expect(optShedKind).toBe('wait_projected');
  expect(optShedAt).toBe(2500);
});

it('rejects expired optional and required CDX calls without burning a 2500 ms CDX interval or 125 ms shared gap', async () => {
  const ac = new AbortController();
  const start = Date.now();
  await expect(
    waybackQueue.run(
      'cdx',
      () => 1,
      ac.signal,
      async () => 'no',
      { optional: true },
    ),
  ).rejects.toMatchObject({ data: { reason: 'pacer_shed', shedKind: 'wait_elapsed' } });
  await expect(
    waybackQueue.run(
      'cdx',
      () => 1,
      ac.signal,
      async () => 'no',
    ),
  ).rejects.toMatchObject({ data: { reason: 'pacer_shed', shedKind: 'wait_elapsed' } });

  let nextRanAt = -1;
  const next = waybackQueue.run(
    'cdx',
    () => 55_000,
    ac.signal,
    async () => {
      nextRanAt = Date.now() - start;
      return 'ok';
    },
  );
  await vi.runAllTimersAsync();
  expect(await next).toBe('ok');
  expect(nextRanAt).toBe(0);
});

it('enforces optionalQueue depth cap of 64 with depth-projected queue_full retryAfter', async () => {
  const ac = new AbortController();
  const release = Promise.withResolvers<void>();
  const hold = waybackQueue.run(
    'cdx',
    () => 500_000,
    ac.signal,
    async () => {
      await release.promise;
      return 'hold';
    },
  );
  const controllers = Array.from({ length: 64 }, () => new AbortController());
  const queued = controllers.map((c) =>
    waybackQueue
      .run(
        'cdx',
        () => 500_000,
        c.signal,
        async () => 'queued',
        { optional: true },
      )
      .catch(() => 'aborted'),
  );
  try {
    await Promise.resolve();
    const err = await waybackQueue
      .run(
        'cdx',
        () => 500_000,
        ac.signal,
        async () => 'overflow',
        { optional: true },
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: {
        reason: 'pacer_shed',
        shedKind: 'queue_full',
        queueDepth: 64,
      },
    });
    expect((err as { data: { retryAfter: number } }).data.retryAfter).toBeGreaterThanOrEqual(160);
  } finally {
    for (const c of controllers) c.abort(new Error('cleanup'));
    release.resolve();
    await vi.runAllTimersAsync();
    await Promise.allSettled([hold, ...queued]);
  }
});

it('paces #162 multi-query rescue and positive-match settlement through the real optional queue while yielding to required history calls', async () => {
  const D_HEAVY = 'D_PACED_HEAVY_000000000000000001';
  const D_SIBLING = 'D_PACED_SIBLING_0000000000000002';
  const order: Array<{ kind: string; at: number }> = [];
  route((request) => {
    const q = new URL(request.url).searchParams;
    const filters = q.getAll('filter');
    const target = q.get('url');
    const dig = filters.find((f) => f.startsWith('digest:'));
    const kind =
      target === 'https://example.org/interleaved'
        ? 'required-interleaved'
        : dig
          ? filters.includes('!mimetype:(?i)warc/revisit')
            ? 'optional-settle'
            : dig.includes(D_HEAVY)
              ? 'optional-followup'
              : 'optional-rescue'
          : filters.some((f) => f.startsWith('!digest:'))
            ? 'optional-exclude-round'
            : 'required-primary';
    order.push({ kind, at: Date.now() - epoch });
    if (kind === 'required-interleaved') {
      return Response.json([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
        ['20210101000000', target, '200', 'text/html', 'D_INT'],
      ]);
    }
    if (kind === 'optional-settle') return Response.json([]);
    if (kind === 'optional-followup') {
      return Response.json([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
        ...Array.from({ length: 1000 }, (_, i) => [
          `20180101${String(i).padStart(6, '0')}`,
          url,
          '301',
          'text/html',
          D_HEAVY,
        ]),
      ]);
    }
    if (kind === 'optional-rescue') {
      return Response.json([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
        ['20190101000000', url, '200', 'text/html', D_SIBLING],
      ]);
    }
    if (kind === 'optional-exclude-round') {
      return Response.json([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
        ['20220301120000', url, '-', 'warc/revisit', D_SIBLING],
        ['20220302120000', url, '-', 'warc/revisit', D_SIBLING],
      ]);
    }
    return Response.json([
      ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
      ['20220301120000', url, '-', 'warc/revisit', D_HEAVY],
      ['20220302120000', url, '-', 'warc/revisit', D_SIBLING],
    ]);
  });

  const hist = runToolContract(iaFindSnapshots, { url, mode: 'history', status_filter: '200' });
  await vi.advanceTimersByTimeAsync(2600);
  // Required call arrives while rescue/settlement optional queries are pending -> must jump ahead!
  const interleaved = runToolContract(iaFindSnapshots, {
    url: 'https://example.org/interleaved',
    mode: 'history',
  });
  await vi.runAllTimersAsync();
  expect((await hist).structuredContent).toMatchObject({
    snapshots: [
      { timestamp: '20220301120000', statuscode: '200', digest: D_SIBLING },
      { timestamp: '20220302120000', statuscode: '200', digest: D_SIBLING },
    ],
  });
  expect((await interleaved).isError).toBeFalsy();
  expect(order.map((e) => e.kind)).toEqual([
    'required-primary',
    'optional-followup',
    'required-interleaved',
    'optional-rescue',
    'optional-settle',
    'optional-exclude-round',
  ]);
  for (let i = 1; i < order.length; i++) {
    expect(order[i]!.at - order[i - 1]!.at).toBeGreaterThanOrEqual(2500);
  }
});
