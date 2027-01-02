/**
 * @fileoverview Tests for WaybackService lookups — fetchHistory's CDX trailer handling
 * (a truncated query must surface its resume key and must not emit the trailer rows
 * as capture records), findClosest's Availability-then-CDX resolution, the declared
 * reason an upstream 5xx, timeout, or network error surfaces as, and the recovery hint each service-thrown
 * reason forwards from the calling tool's error contract.
 * @module tests/services/wayback-service.test
 */

import '../helpers/immediate-wayback.js';
import type { Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithTimeout = vi.fn();

/**
 * Pass-through retry by default — one attempt, on the caller's signal, with no deadline — and
 * a test flips `real` to run the framework's retry loop. Async like the real loop, so a throw
 * inside an attempt arrives as a rejection.
 */
const retryMode = { real: false };

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  type Attempt = Parameters<Parameters<typeof actual.withRetry>[0]>[0];
  return {
    ...actual,
    fetchWithTimeout: (...args: Parameters<typeof fetchWithTimeout>) => fetchWithTimeout(...args),
    withRetry: async <T>(
      fn: (attempt: Attempt) => Promise<T>,
      options?: Parameters<typeof actual.withRetry>[1],
    ): Promise<T> =>
      await (retryMode.real
        ? actual.withRetry(fn, options)
        : fn({
            signal: options?.signal ?? new AbortController().signal,
            remainingMs: Number.POSITIVE_INFINITY,
          })),
  };
});

import { getServerConfig } from '@/config/server-config.js';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { startCallDeadline } from '@/services/call-deadline.js';
import {
  cdxMatchType,
  type FetchHistoryParams,
  WaybackService,
} from '@/services/wayback/wayback-service.js';

type LookupErrors = typeof iaFindSnapshots.errors | typeof iaGetSnapshot.errors;

const CDX_HEADER = ['timestamp', 'statuscode', 'mimetype', 'original', 'digest', 'length'];

/** One CDX capture row, in the column order the service requests. */
const capture = (timestamp: string): string[] => [
  timestamp,
  '200',
  'text/html',
  'http://www.example.com:80/',
  'UY3I2DT2AMWAY6DECFCFYMT5ZOTFHUCH',
  '481',
];

const RESUME_KEY = 'eJxLzs_VSa1IzC3ISdXUVzAyMDAyMDMwAUILAzMAf1cHkA';

/** A CDX response body as the API serializes it. */
const cdxResponse = (rows: unknown[][]): Response =>
  ({ text: async () => JSON.stringify(rows) }) as Response;

/**
 * The service as a handler drives it: each call runs under its own call deadline, started as
 * the call begins — on the fake clock when a test has installed one.
 */
const buildService = () => {
  const svc = new WaybackService(
    { mcpServerVersion: '0.0.0-test' } as AppConfig,
    {} as StorageService,
  );
  return {
    fetchContent: (snapshotUrl: string, ctx: Context) =>
      svc.fetchContent(snapshotUrl, ctx, startCallDeadline(ctx.signal)),
    fetchHistory: (params: FetchHistoryParams, ctx: Context) =>
      svc.fetchHistory(params, ctx, startCallDeadline(ctx.signal)),
    findClosest: (url: string, timestamp: string | undefined, ctx: Context) =>
      svc.findClosest(url, timestamp, ctx, startCallDeadline(ctx.signal)),
    findLatestAvailable: (url: string, ctx: Context) =>
      svc.findLatestAvailable(url, ctx, startCallDeadline(ctx.signal)),
  };
};

const fetchHistory = (limit: number) => {
  const svc = buildService();
  const ctx = createMockContext({ errors: iaFindSnapshots.errors });
  return svc.fetchHistory({ url: 'example.com', limit }, ctx);
};

/** The declared recovery string for `reason` on a definition's error contract. */
const declaredRecovery = (
  errors: readonly { reason: string; recovery: string }[] | undefined,
  reason: string,
): string => {
  const entry = errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`contract declares no ${reason}`);
  return entry.recovery;
};

/** An Availability API JSON body as a 200 response. */
const availability = (body: unknown): Response => Response.json(body);

/** An Availability API 200 carrying `text` verbatim. */
const availabilityText = (text: string): Response =>
  new Response(text, { headers: { 'content-type': 'text/html' } });

/** An Availability API 200 whose own lookup timed out, as the API sends it. */
const AVAILABILITY_TIMED_OUT = {
  archived_snapshots: {},
  error: { code: 'timeout', message: 'client timeout at 5.0 seconds' },
};

/** A CDX body the service reads as text. */
const cdxText = (text: string): Response => ({ text: async () => text }) as Response;

/** A CDX closest-query body: header row, then `[timestamp, original, statuscode]` rows. */
const cdxClosest = (...rows: [string, string, string][]): Response =>
  cdxText(JSON.stringify([['timestamp', 'original', 'statuscode'], ...rows]));

/**
 * The error the real `fetchWithTimeout` throws when the upstream answers `status` —
 * produced by running the framework helper against a stubbed `fetch`, so its shape is
 * the one production code sees, not a hand-built imitation.
 */
const upstreamError = async (
  status: number,
  headers: ResponseInit['headers'] = {},
): Promise<McpError> => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  const http = createFetchMock([
    { match: () => true, respond: new Response('Temporarily Offline', { status, headers }) },
  ]);
  http.install();
  try {
    await actual.fetchWithTimeout(
      'https://web.archive.org/cdx/search/cdx',
      5_000,
      createMockContext(),
    );
  } catch (err) {
    return err as McpError;
  } finally {
    http.restore();
  }
  throw new Error(`fetchWithTimeout did not throw for HTTP ${status}`);
};

/** The `Timeout` the real `fetchWithTimeout` throws when the upstream never answers. */
const upstreamTimeout = async (): Promise<McpError> => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) =>
        new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        }),
    },
  ]);
  http.install();
  try {
    await actual.fetchWithTimeout('https://web.archive.org/cdx/search/cdx', 5, createMockContext());
  } catch (err) {
    return err as McpError;
  } finally {
    http.restore();
  }
  throw new Error('fetchWithTimeout did not time out');
};

/** The `ServiceUnavailable` the real `fetchWithTimeout` throws when the connection is refused. */
const upstreamNetworkError = async (): Promise<McpError> => {
  const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
    '@cyanheads/mcp-ts-core/utils',
  );
  const http = createFetchMock([
    { match: () => true, respond: () => Promise.reject(new TypeError('fetch failed')) },
  ]);
  http.install();
  try {
    await actual.fetchWithTimeout(
      'https://web.archive.org/cdx/search/cdx',
      5_000,
      createMockContext(),
    );
  } catch (err) {
    return err as McpError;
  } finally {
    http.restore();
  }
  throw new Error('fetchWithTimeout did not fail');
};

/** What a failed or timed-out CDX fallback must say, whichever tool asked. */
const FALLBACK_INCOMPLETE = {
  message: expect.stringMatching(/Availability API found no capture.*CDX .*did not complete/),
  hint: expect.stringContaining('history mode'),
};

/** The route a lookup that could not answer names: history mode, then the exact-timestamp read. */
const NO_LOOKUP_ROUTE =
  /history mode, passing from and to around the timestamp, then read one with ia_get_snapshot and its exact 14-digit timestamp/;

/** What a lookup says when the Availability API failed and its CDX fallback did not answer either. */
const LOOKUP_FAILED = {
  message: expect.stringMatching(
    /^The closest-capture lookup for \S+ near \d+ did not complete: Availability API .+ The CDX closest-capture check it fell back to did not complete either: /,
  ),
  hint: expect.stringMatching(NO_LOOKUP_ROUTE),
};

/** The URL the service requested on call `n` (0-based). */
const requestedUrl = (n: number): URL => new URL(fetchWithTimeout.mock.calls[n]?.[0] as string);

const FALLBACK_NOTICE =
  'The Wayback replay did not return a capture, so this lookup fell back to the Availability API (and CDX), which prefers 2xx captures; a nearer non-2xx capture may exist.';

/** Prevents any direct-`fetch` replay probe in this file from reaching the network. */
const replayHttp = createFetchMock();

const routeReplayUnavailable = () => {
  replayHttp.reset();
  replayHttp.route({
    match: (r) => r.method === 'HEAD' && r.url.startsWith('https://web.archive.org/web/'),
    respond: () => new Response(null, { status: 503 }),
  });
};

beforeAll(() => replayHttp.install());
afterAll(() => replayHttp.restore());

beforeEach(() => {
  replayHttp.reset();
  fetchWithTimeout.mockReset();
  fetchWithTimeout.mockImplementation((url: string) =>
    Promise.reject(new Error(`unmocked fetch: ${url}`)),
  );
});

afterEach(() => {
  retryMode.real = false;
  vi.useRealTimers();
});

describe('WaybackService.fetchHistory CDX trailer handling', () => {
  it('returns every capture and no resume key when the query is not truncated', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20020524041628'), capture('20020528114741')]),
    );

    const result = await fetchHistory(10);

    expect(result.records).toHaveLength(2);
    expect(result.records.map((r) => r.timestamp)).toEqual(['20020524041628', '20020528114741']);
    expect(result.resumeKey).toBeUndefined();
  });

  it('extracts the resume key when CDX separates it with a zero-length row', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([
        CDX_HEADER,
        capture('20020524041628'),
        capture('20020528114741'),
        [],
        [RESUME_KEY],
      ]),
    );

    const result = await fetchHistory(2);

    expect(result.resumeKey).toBe(RESUME_KEY);
    expect(result.records).toHaveLength(2);
    expect(result.records.map((r) => r.timestamp)).toEqual(['20020524041628', '20020528114741']);
  });

  it('extracts the resume key when the separator row holds a single empty string', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20020524041628'), [''], [RESUME_KEY]]),
    );

    const result = await fetchHistory(1);

    expect(result.resumeKey).toBe(RESUME_KEY);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.timestamp).toBe('20020524041628');
  });

  it('never emits a trailer row as a capture record', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20020524041628'), [], [RESUME_KEY]]),
    );

    const result = await fetchHistory(1);

    expect(result.records.map((r) => r.timestamp)).not.toContain('');
    expect(result.records.map((r) => r.timestamp)).not.toContain(RESUME_KEY);
  });

  it('forwards a resume key back to CDX as the resumeKey query parameter', async () => {
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20020524041628')]));

    const svc = buildService();
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    await svc.fetchHistory({ url: 'example.com', limit: 1, resumeKey: RESUME_KEY }, ctx);

    expect(fetchWithTimeout).toHaveBeenCalledWith(
      expect.stringContaining(`resumeKey=${encodeURIComponent(RESUME_KEY)}`),
      expect.any(Number),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('WaybackService exact collapsed continuation', () => {
  it('names filters alongside a raw wildcard key without a store and never asks for lookahead (#103)', async () => {
    const ctx = createMockContext();
    Reflect.deleteProperty(ctx, 'state');
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20200201000000'), [], [RESUME_KEY]]),
    );
    const result = await buildService().fetchHistory(
      { url: '*.example.org', from: '2020', collapse: 'urlkey', limit: 1 },
      ctx,
    );
    expect(result.resumeKey).toBe(RESUME_KEY);
    expect(result.notice).toContain('collapse "urlkey", from "2020"');
    expect(result.notice).toContain('can omit the row');
    expect(requestedUrl(0).searchParams.get('limit')).toBe('1');
  });

  it('preserves original-limit raw paging when a legacy context has no state', async () => {
    const ctx = createMockContext();
    Reflect.deleteProperty(ctx, 'state');
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), [], [RESUME_KEY]]),
    );
    const result = await buildService().fetchHistory({ url: 'example.com', limit: 1 }, ctx);
    expect(result.resumeKey).toBe(RESUME_KEY);
    expect(result.notice).toContain('can omit captures');
    expect(requestedUrl(0).searchParams.get('limit')).toBe('1');
  });

  it.each([
    new TypeError('programmer error'),
    new McpError(JsonRpcErrorCode.ValidationError, 'invalid storage input'),
  ])('propagates non-operational storage error %s without a fallback', async (error) => {
    const ctx = createMockContext();
    vi.spyOn(ctx.state, 'set').mockRejectedValue(error);
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]),
    );
    await expect(buildService().fetchHistory({ url: 'example.com', limit: 1 }, ctx)).rejects.toBe(
      error,
    );
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('does not degrade cancellation during the cursor write to a raw success', async () => {
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });
    vi.spyOn(ctx.state, 'set').mockImplementation(async () => {
      controller.abort();
      throw new McpError(JsonRpcErrorCode.InternalError, 'storage interrupted');
    });
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]),
    );
    await expect(
      buildService().fetchHistory({ url: 'example.com', limit: 1 }, ctx),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each([JsonRpcErrorCode.ServiceUnavailable, JsonRpcErrorCode.Timeout])(
    'runs the lookahead and the original-limit fallback after storage error %s under one call deadline',
    async (code) => {
      vi.useFakeTimers();
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const ctx = createMockContext();
      vi.spyOn(ctx.state, 'set').mockRejectedValue(new McpError(code, 'store unavailable'));
      fetchWithTimeout.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 40_000);
        return cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]);
      });
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, capture('20000101000000'), [], [RESUME_KEY]]),
      );
      try {
        const result = await buildService().fetchHistory({ url: 'example.com', limit: 1 }, ctx);
        expect(result.resumeKey).toBe(RESUME_KEY);
        expect(result.notice).toContain('storage is unavailable');
        expect([
          requestedUrl(0).searchParams.get('limit'),
          requestedUrl(1).searchParams.get('limit'),
        ]).toEqual(['2', '1']);
        // The fallback gets what the lookahead left of the 55 s call deadline.
        expect(fetchWithTimeout.mock.calls.map((c) => c[1])).toEqual([55_000, 15_000]);
        expect(timeout).not.toHaveBeenCalled();
        for (const call of fetchWithTimeout.mock.calls) expect(call[3].signal).toBe(ctx.signal);
      } finally {
        timeout.mockRestore();
      }
    },
  );

  it('keeps the verified page and names the exhausted deadline when only key recovery ran out of time', async () => {
    vi.useFakeTimers();
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    vi.spyOn(ctx.state, 'set').mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'store unavailable'),
    );
    fetchWithTimeout.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 55_000);
      return cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]);
    });

    const result = await buildService().fetchHistory({ url: 'example.com', limit: 1 }, ctx);
    expect(result.records.map((r) => r.timestamp)).toEqual(['20000101000000']);
    expect(result.resumeKey).toBeUndefined();
    expect(result.notice).toContain('55 s call deadline');
    expect(result.notice).toContain('no continuation');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each([
    ...Array.from({ length: 14 }, (_, i) => `timestamp:${i + 1}`),
    // CDX lists only the first capture in range under timestamp:0 and reads an N above 14 as 14.
    'timestamp:0',
    'timestamp:15',
    'timestamp:20',
    'timestamp:99',
    'digest',
    'urlkey',
  ])(
    'uses lookahead for collapse %s, without leaking equal-timestamp/trailer rows',
    async (collapse) => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          capture('20000101000000'),
          capture('20000101000000'),
          [''],
          [RESUME_KEY],
        ]),
      );
      const result = await buildService().fetchHistory(
        { url: 'example.com?q=x', limit: 1, collapse },
        ctx,
      );
      expect(result.records).toHaveLength(1);
      expect(result.resumeKey).toMatch(/^ia-history-v1\//);
      expect(result.notice).toBeUndefined();
      expect(Object.fromEntries(requestedUrl(0).searchParams)).toMatchObject({
        collapse,
        limit: '2',
      });
      const stored = await ctx.state.get(result.resumeKey!);
      expect(stored).toMatchObject({ nextTimestamp: '20000101000000', collapse });
    },
  );

  it('reads a * inside the url as part of one exact URL, paging it through a server cursor', async () => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]),
    );

    const result = await buildService().fetchHistory({ url: 'example.com/a*b', limit: 1 }, ctx);

    expect(result.resumeKey).toMatch(/^ia-history-v1\//);
    expect(result.notice).toBeUndefined();
    expect(requestedUrl(0).searchParams.get('limit')).toBe('2');
  });

  const WILDCARD_NOTICE =
    'CDX raw continuation pages a wildcard url and can omit the row at each page boundary or return it as a later capture of the same URL; a limit that holds the whole listing (up to 10,000 rows) avoids both.';
  const URLKEY_ORIGINAL_ONLY_NOTICE =
    'Filtered urlkey listings match original captures only (excluding warc/revisit recaptures), so dates and counts may omit later recaptures.';
  const WILDCARD_URLKEY_FILTERED_NOTICE = `${WILDCARD_NOTICE} ${URLKEY_ORIGINAL_ONLY_NOTICE}`;
  const LEGACY_NOTICE =
    'CDX raw continuation can omit captures at page boundaries. Restarting without resume_key pages an exact URL through server resume keys, which omit none on a stable index.';

  it.each([
    ['a domain wildcard', { url: '*.example.com', resumeKey: RESUME_KEY }, WILDCARD_NOTICE],
    ['a prefix', { url: 'example.com/*', resumeKey: RESUME_KEY }, WILDCARD_NOTICE],
    [
      'a prefix under digest',
      { url: 'example.com/*', collapse: 'digest', resumeKey: RESUME_KEY },
      WILDCARD_NOTICE,
    ],
    [
      'a prefix under urlkey',
      { url: 'example.com/*', collapse: 'urlkey', resumeKey: RESUME_KEY },
      WILDCARD_NOTICE,
    ],
    ['an exact URL', { resumeKey: RESUME_KEY }, LEGACY_NOTICE],
  ])('pages %s from a raw CDX key with its notice', async (_label, options, notice) => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), [], [RESUME_KEY]]),
    );
    const first = await buildService().fetchHistory(
      { url: 'example.com', limit: 1, ...options },
      createMockContext(),
    );
    expect(first.resumeKey).toBe(RESUME_KEY);
    expect(first.notice).toBe(notice);
    expect(requestedUrl(0).searchParams.get('limit')).toBe('1');
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20000201000000')]));
    const final = await buildService().fetchHistory(
      { url: 'example.com', limit: 5, ...options, resumeKey: first.resumeKey },
      createMockContext(),
    );
    expect(final.notice).toBe(notice);
    expect(final.resumeKey).toBeUndefined();
    expect(requestedUrl(1).searchParams.get('resumeKey')).toBe(RESUME_KEY);
  });

  it('adds no notice to a wildcard page CDX closed without a key', async () => {
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20000101000000')]));

    const result = await buildService().fetchHistory(
      { url: 'example.com/*', collapse: 'urlkey', limit: 5 },
      createMockContext(),
    );

    expect(result).toEqual({ records: [expect.objectContaining({ timestamp: '20000101000000' })] });
  });

  it('continues a wildcard url from a CDX key it did not issue with the parameters as sent, binding none', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), [], ['NEXT_RAW_KEY']]),
    );

    const result = await buildService().fetchHistory(
      {
        url: 'example.com/*',
        collapse: 'urlkey',
        from: '2015',
        statusFilter: '404',
        limit: 1,
        resumeKey: RESUME_KEY,
      },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );

    expect(result).toEqual({
      records: [expect.objectContaining({ timestamp: '20000101000000' })],
      resumeKey: 'NEXT_RAW_KEY',
      notice: WILDCARD_URLKEY_FILTERED_NOTICE,
    });
    expect(Object.fromEntries(requestedUrl(0).searchParams)).toMatchObject({
      url: 'example.com/*',
      collapse: 'urlkey',
      from: '2015',
      filter: 'statuscode:404',
      limit: '1',
      resumeKey: RESUME_KEY,
    });
    expect(requestedUrl(0).searchParams.has('to')).toBe(false);
  });

  it('continues an exact-URL cursor stored without a mimetype filter, sending the status filter alone', async () => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const key = `ia-history-v1/${crypto.randomUUID()}`;
    await ctx.state.set(key, {
      url: 'example.com',
      collapse: 'timestamp:8',
      from: '2015',
      statusFilter: '200',
      nextTimestamp: '20150601000000',
    });
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20150601000000')]));

    const result = await buildService().fetchHistory(
      { url: 'example.com', limit: 5, resumeKey: key },
      ctx,
    );

    expect(result).toEqual({
      records: [expect.objectContaining({ timestamp: '20150601000000' })],
    });
    expect(requestedUrl(0).searchParams.getAll('filter')).toEqual(['statuscode:(200|-)']);
    expect(Object.fromEntries(requestedUrl(0).searchParams)).toMatchObject({
      from: '20150601000000',
      collapse: 'timestamp:8',
      limit: '26',
    });
  });

  it('binds legacy cursors to oldest and rejects a conflicting direction before HTTP', async () => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const resumeKey = `ia-history-v1/${crypto.randomUUID()}`;
    const url = 'example.com';
    await ctx.state.set(resumeKey, {
      url,
      collapse: 'timestamp:8',
      nextTimestamp: '20150601000000',
    });
    const svc = buildService();
    await expect(svc.fetchHistory({ url, resumeKey, order: 'newest' }, ctx)).rejects.toMatchObject({
      data: { reason: 'resume_key_conflict' },
    });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER]));
    await svc.fetchHistory({ url, resumeKey, order: 'oldest' }, ctx);
    expect(requestedUrl(0).searchParams.get('from')).toBe('20150601000000');
    expect(requestedUrl(0).searchParams.has('sort')).toBe(false);
  });

  it.each(['example.com', 'example.com/docs/*'])(
    'repeats direction or path scope during raw-key recovery for %s',
    async (url) => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      vi.spyOn(ctx.state, 'set').mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'storage down'),
      );
      const a = capture('20150403000000');
      const b = capture('20150401000000');
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, [], ['RAW']]));
      const exact = url === 'example.com';
      const result = await buildService().fetchHistory(
        {
          url,
          order: exact ? 'newest' : 'oldest',
          limit: 1,
          statusFilter: '200',
          mimetypeFilter: 'text/html',
          to: '2015',
        },
        ctx,
      );
      expect(result.resumeKey).toBe('RAW');
      expect(result.notice).toContain(exact ? 'order "newest"' : 'order "oldest"');
      for (const index of [0, 1]) {
        const q = requestedUrl(index).searchParams;
        expect(q.get('sort')).toBe(exact ? 'reverse' : null);
        expect(q.get('to')).toBe('2015');
        expect(q.getAll('filter')).toEqual(
          exact
            ? ['statuscode:(200|-)', 'mimetype:(?i)(?:text/html(?:$|;)|warc/revisit)']
            : [
                'statuscode:200',
                'mimetype:(?i)text/html(?:$|;)',
                'urlkey:[^)]*\\)/docs(?:$|[/?]).*',
              ],
        );
      }
    },
  );

  it('expires tenant-scoped cursors after one hour through the real serialized store', async () => {
    vi.useFakeTimers();
    const ctx = createMockContext({ tenantId: 'a', errors: iaFindSnapshots.errors });
    const other = createMockContext({ tenantId: 'b', errors: iaFindSnapshots.errors });
    const storage = createInMemoryStorage();
    for (const context of [ctx, other]) {
      vi.spyOn(context.state, 'set').mockImplementation((key, value, options) =>
        storage.set(key, value, context, options),
      );
      vi.spyOn(context.state, 'get').mockImplementation(
        async <T>(key: string, schema?: z.ZodType<T>): Promise<T | null> => {
          const value = await storage.get<T>(key, context);
          return value === null || !schema ? value : schema.parse(value);
        },
      );
    }
    const svc = buildService();
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]),
    );
    const first = await svc.fetchHistory({ url: 'example.com', limit: 1 }, ctx);
    const stored = await ctx.state.get<{ nextTimestamp: string }>(first.resumeKey!);
    stored!.nextTimestamp = 'mutated';
    expect(await ctx.state.get(first.resumeKey!)).toMatchObject({
      nextTimestamp: '20000201000000',
    });
    await expect(
      svc.fetchHistory({ url: 'example.com', resumeKey: first.resumeKey }, other),
    ).rejects.toMatchObject({ data: { reason: 'invalid_resume_key' } });
    await vi.advanceTimersByTimeAsync(3_600_001);
    await expect(
      svc.fetchHistory({ url: 'example.com', resumeKey: first.resumeKey }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_resume_key' },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('falls back at the original limit when the real store is at capacity, preserving row boundaries', async () => {
    const ctx = createMockContext();
    const storage = createInMemoryStorage({ maxEntries: 0 });
    vi.spyOn(ctx.state, 'set').mockImplementation((key, value, options) =>
      storage.set(key, value, ctx, options),
    );
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([
        CDX_HEADER,
        capture('20000101000000'),
        capture('20000201000000'),
        [],
        ['WRONG_AFTER_LOOKAHEAD'],
      ]),
    );
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, capture('20000101000000'), [], [RESUME_KEY]]),
    );
    const result = await buildService().fetchHistory({ url: 'example.com', limit: 1 }, ctx);
    expect(result.resumeKey).toBe(RESUME_KEY);
    expect(result.notice).toContain('storage is unavailable');
    expect(result.records).toHaveLength(1);
    expect([
      requestedUrl(0).searchParams.get('limit'),
      requestedUrl(1).searchParams.get('limit'),
    ]).toEqual(['2', '1']);
  });

  /** Each field a server cursor binds, and the ia_find_snapshots input a conflict names. */
  const BOUND_FIELDS = [
    ['url', 'url'],
    ['collapse', 'collapse'],
    ['from', 'from'],
    ['to', 'to'],
    ['statusFilter', 'status_filter'],
    ['mimetypeFilter', 'mimetype_filter'],
  ] as const;

  it.each(BOUND_FIELDS)(
    'rejects explicit conflicting %s, naming %s, without another HTTP request',
    async (field, name) => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const svc = buildService();
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]),
      );
      const first = await svc.fetchHistory({ url: 'example.com', limit: 1 }, ctx);
      await expect(
        svc.fetchHistory(
          { url: 'example.com', resumeKey: first.resumeKey, [field]: 'conflict' },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `resume_key conflicts with ${name}.`,
        data: {
          reason: 'resume_key_conflict',
          recovery: { hint: declaredRecovery(iaFindSnapshots.errors, 'resume_key_conflict') },
        },
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the lookahead and resumes inclusively with omitted filters and changing limit', async () => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const svc = buildService();
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([
        CDX_HEADER,
        capture('20000101000000'),
        capture('20000201000000'),
        capture('20000301000000'),
        [],
        [RESUME_KEY],
      ]),
    );
    const first = await svc.fetchHistory(
      {
        url: 'example.com',
        limit: 2,
        collapse: 'timestamp:6',
        from: '2000',
        to: '2001',
        statusFilter: '200',
      },
      ctx,
    );
    expect(first.records.map((r) => r.timestamp)).toEqual(['20000101000000', '20000201000000']);
    expect(first.resumeKey).toMatch(/^ia-history-v1\//);
    expect(requestedUrl(0).searchParams.get('limit')).toBe('23');
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20000301000000')]));
    const next = await svc.fetchHistory(
      { url: 'example.com', limit: 5, resumeKey: first.resumeKey },
      ctx,
    );
    expect(next.records.map((r) => r.timestamp)).toEqual(['20000301000000']);
    expect(next.resumeKey).toBeUndefined();
    expect(Object.fromEntries(requestedUrl(1).searchParams)).toMatchObject({
      from: '20000301000000',
      to: '2001',
      filter: 'statuscode:(200|-)',
      collapse: 'timestamp:6',
      limit: '26',
    });
    expect(requestedUrl(1).searchParams.has('resumeKey')).toBe(false);
  });

  describe('a mimetype filter (#81)', () => {
    it.each([
      ['application/pdf', 'mimetype:(?i)(?:application/pdf(?:$|;)|warc/revisit)'],
      ['image/svg+xml', 'mimetype:(?i)(?:image/svg\\+xml(?:$|;)|warc/revisit)'],
      [
        'application/vnd.ms-excel',
        'mimetype:(?i)(?:application/vnd\\.ms-excel(?:$|;)|warc/revisit)',
      ],
      ['unk', 'mimetype:(?i)(?:unk(?:$|;)|warc/revisit)'],
      ['x-a^b$c/d', 'mimetype:(?i)(?:x-a\\^b\\$c/d(?:$|;)|warc/revisit)'],
    ])('sends %s beside the status filter as a second filter: %s', async (mimetype, sent) => {
      fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20000101000000')]));

      await buildService().fetchHistory(
        { url: 'example.com', statusFilter: '200', mimetypeFilter: mimetype, limit: 5 },
        createMockContext({ errors: iaFindSnapshots.errors }),
      );

      expect(requestedUrl(0).searchParams.getAll('filter')).toEqual(['statuscode:(200|-)', sent]);
    });

    it('percent-encodes the escaped media type, its + included, and sends no status filter it was not given', async () => {
      fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20000101000000')]));

      await buildService().fetchHistory(
        { url: 'example.com/*', mimetypeFilter: 'image/svg+xml', limit: 5 },
        createMockContext({ errors: iaFindSnapshots.errors }),
      );

      const sent = fetchWithTimeout.mock.calls[0]?.[0] as string;
      expect(sent).toContain(
        'filter=mimetype%3A%28%3Fi%29image%2Fsvg%5C%2Bxml%28%3F%3A%24%7C%3B%29',
      );
      expect(requestedUrl(0).searchParams.getAll('filter')).toEqual([
        'mimetype:(?i)image/svg\\+xml(?:$|;)',
      ]);
    });

    it('binds the filter in an exact-URL cursor and sends it again on resume_key alone', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const svc = buildService();
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, capture('20000101000000'), capture('20000201000000')]),
      );
      const first = await svc.fetchHistory(
        { url: 'example.com', mimetypeFilter: 'application/pdf', limit: 1 },
        ctx,
      );
      expect(await ctx.state.get(first.resumeKey!)).toEqual({
        url: 'example.com',
        collapse: 'timestamp:8',
        mimetypeFilter: 'application/pdf',
        nextTimestamp: '20000201000000',
      });

      fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20000201000000')]));
      const next = await svc.fetchHistory(
        { url: 'example.com', mimetypeFilter: 'application/pdf', resumeKey: first.resumeKey },
        ctx,
      );

      expect(next.records.map((r) => r.timestamp)).toEqual(['20000201000000']);
      expect(requestedUrl(1).searchParams.getAll('filter')).toEqual([
        'mimetype:(?i)(?:application/pdf(?:$|;)|warc/revisit)',
      ]);
    });
  });

  describe('a wildcard url through a server cursor (#81)', () => {
    /** A first page's query that sets every field a cursor binds. */
    const QUERY = {
      url: 'example.com/*',
      collapse: 'urlkey',
      from: '2015',
      to: '2016',
      statusFilter: '200',
      mimetypeFilter: 'application/pdf',
    } as const;

    /** What every page of `QUERY` asks CDX for, page size and key aside. */
    const SENT = {
      url: 'example.com/*',
      collapse: 'urlkey',
      from: '2015',
      to: '2016',
    };
    const SENT_FILTERS = ['statuscode:200', 'mimetype:(?i)application/pdf(?:$|;)'];

    const a = capture('20151109000000');
    const b = capture('20150102000000');
    const c = capture('20150404000000');
    const d = capture('20150303000000');
    const timestamps = (page: { records: { timestamp: string }[] }) =>
      page.records.map((r) => r.timestamp);

    it('returns a carried final record without HTTP, with no seek by timestamp (#103)', async () => {
      const ctx = createMockContext();
      const svc = buildService();
      fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b]));
      const first = await svc.fetchHistory({ ...QUERY, limit: 1 }, ctx);
      expect(timestamps(first)).toEqual(['20151109000000']);
      expect(first.resumeKey).toMatch(/^ia-history-v1\//);
      expect(first.notice).toBe(WILDCARD_URLKEY_FILTERED_NOTICE);
      const last = await svc.fetchHistory(
        { url: QUERY.url, limit: 1, resumeKey: first.resumeKey },
        ctx,
      );
      expect(timestamps(last)).toEqual(['20150102000000']);
      expect(last.resumeKey).toBeUndefined();
      expect(last.notice).toBe(WILDCARD_URLKEY_FILTERED_NOTICE);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('uses one spare row past the remaining slots at every page size, including an empty keyed page (#103)', async () => {
      const ctx = createMockContext();
      const svc = buildService();
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, [], ['EMPTY']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b, [''], ['ONE']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, c, [], ['TWO']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, d]));
      const empty = await svc.fetchHistory({ ...QUERY, limit: 2 }, ctx);
      expect(empty.records).toEqual([]);
      expect(empty.resumeKey).toMatch(/^ia-history-v1\//);
      const next = (resumeKey: string | undefined, limit: number) =>
        svc.fetchHistory({ url: QUERY.url, resumeKey, limit }, ctx);
      const first = await next(empty.resumeKey, 1);
      const second = await next(first.resumeKey, 1);
      const last = await next(second.resumeKey, 2);
      expect([first, second, last].map(timestamps)).toEqual([
        ['20151109000000'],
        ['20150102000000'],
        ['20150404000000', '20150303000000'],
      ]);
      expect(last.resumeKey).toBeUndefined();
      expect([0, 1, 2, 3].map((n) => Object.fromEntries(requestedUrl(n).searchParams))).toEqual([
        expect.objectContaining({ ...SENT, limit: '3' }),
        expect.objectContaining({ ...SENT, limit: '2', resumeKey: 'EMPTY' }),
        expect.objectContaining({ ...SENT, limit: '1', resumeKey: 'ONE' }),
        expect.objectContaining({ ...SENT, limit: '2', resumeKey: 'TWO' }),
      ]);
    });

    it.each([1, 2])(
      'loses cursor storage after a carried row at limit %i without losing a row (#103)',
      async (limit) => {
        const ctx = createMockContext();
        const svc = buildService();
        fetchWithTimeout
          .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b, [], ['ONE']]))
          .mockResolvedValueOnce(
            cdxResponse([CDX_HEADER, ...[c, d].slice(0, limit), [], ['TOO_FAR']]),
          )
          .mockResolvedValueOnce(cdxResponse([CDX_HEADER, c, [], ['TWO']]));
        const first = await svc.fetchHistory({ ...QUERY, limit: 1 }, ctx);
        vi.spyOn(ctx.state, 'set').mockRejectedValue(
          new McpError(JsonRpcErrorCode.ServiceUnavailable, 'store unavailable'),
        );
        const result = await svc.fetchHistory(
          { url: QUERY.url, limit, resumeKey: first.resumeKey },
          ctx,
        );
        expect(timestamps(result)).toEqual(
          limit === 1 ? ['20150102000000'] : ['20150102000000', '20150404000000'],
        );
        expect(result.resumeKey).toBe(limit === 1 ? 'ONE' : 'TWO');
        expect(result.notice).toContain('mimetype_filter "application/pdf"');
        expect(result.notice).toContain(WILDCARD_NOTICE);
        expect(fetchWithTimeout).toHaveBeenCalledTimes(limit === 1 ? 2 : 3);
        if (limit === 2)
          expect(Object.fromEntries(requestedUrl(2).searchParams)).toMatchObject({
            ...SENT,
            resumeKey: 'ONE',
            limit: '1',
          });
      },
    );

    it.each([
      requestCancelled('cancelled'),
      new DOMException('aborted', 'AbortError'),
      new TypeError('programmer error'),
      new McpError(JsonRpcErrorCode.ValidationError, 'invalid input'),
    ])('propagates %s during raw key recovery', async (error) => {
      const ctx = createMockContext();
      vi.spyOn(ctx.state, 'set').mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'offline'),
      );
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b]))
        .mockRejectedValueOnce(error);
      await expect(buildService().fetchHistory({ ...QUERY, limit: 1 }, ctx)).rejects.toBe(error);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it('retains the carried and visible rows if the next raw key would point past a different page', async () => {
      const ctx = createMockContext();
      const svc = buildService();
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b, [], ['ONE']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, c, d, [], ['TOO_FAR']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, d, [], ['CHANGED']]));
      const first = await svc.fetchHistory({ ...QUERY, limit: 1 }, ctx);
      vi.spyOn(ctx.state, 'set').mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'offline'),
      );
      const page = await svc.fetchHistory(
        { url: QUERY.url, limit: 2, resumeKey: first.resumeKey },
        ctx,
      );
      expect(timestamps(page)).toEqual(['20150102000000', '20150404000000']);
      expect(page.resumeKey).toBeUndefined();
      expect(page.notice).toContain('no continuation');
      expect(page.notice).toContain('mimetype_filter "application/pdf"');
      expect(page.notice).toContain(WILDCARD_NOTICE);
    });

    it('re-queries from the start on a first-page outage and names no key if there is none (#103)', async () => {
      const ctx = createMockContext();
      vi.spyOn(ctx.state, 'set').mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'unavailable'),
      );
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a, b]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, a]));
      const page = await buildService().fetchHistory({ ...QUERY, limit: 1 }, ctx);
      expect(timestamps(page)).toEqual(['20151109000000']);
      expect(page.resumeKey).toBeUndefined();
      expect(page.notice).not.toEqual(expect.stringContaining('pass it with'));
      expect(page.notice).toContain('another capture');
      expect(page.notice).toContain('no continuation');
      expect([0, 1].map((n) => requestedUrl(n).searchParams.get('limit'))).toEqual(['2', '1']);
    });

    it('stores the query beside CDX’s key, so resume_key alone continues the same listing to its end', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const svc = buildService();
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20150101000000'), [], ['RAW_1']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20150201000000'), [], ['RAW_2']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20150301000000')]));

      const first = await svc.fetchHistory({ ...QUERY, limit: 1 }, ctx);
      expect(first).toEqual({
        records: [expect.objectContaining({ timestamp: '20150101000000' })],
        resumeKey: expect.stringMatching(/^ia-history-v1\/[0-9a-f-]{36}$/),
        notice: WILDCARD_URLKEY_FILTERED_NOTICE,
      });
      expect(await ctx.state.get(first.resumeKey!)).toEqual({
        ...QUERY,
        cdxResumeKey: 'RAW_1',
      });

      const second = await svc.fetchHistory(
        { url: 'example.com/*', limit: 2, resumeKey: first.resumeKey },
        ctx,
      );
      expect(second.resumeKey).toMatch(/^ia-history-v1\//);
      expect(second.resumeKey).not.toBe(first.resumeKey);
      expect(second.notice).toBe(WILDCARD_URLKEY_FILTERED_NOTICE);
      expect(await ctx.state.get(second.resumeKey!)).toEqual({
        ...QUERY,
        cdxResumeKey: 'RAW_2',
      });

      const last = await svc.fetchHistory({ ...QUERY, resumeKey: second.resumeKey }, ctx);
      expect(last).toEqual({
        records: [expect.objectContaining({ timestamp: '20150301000000' })],
        notice: WILDCARD_URLKEY_FILTERED_NOTICE,
      });

      expect([0, 1, 2].map((n) => requestedUrl(n).searchParams.getAll('filter'))).toEqual([
        SENT_FILTERS,
        SENT_FILTERS,
        SENT_FILTERS,
      ]);
      expect([0, 1, 2].map((n) => Object.fromEntries(requestedUrl(n).searchParams))).toEqual([
        expect.objectContaining({ ...SENT, limit: '2' }),
        expect.objectContaining({ ...SENT, limit: '3', resumeKey: 'RAW_1' }),
        expect.objectContaining({ ...SENT, limit: '101', resumeKey: 'RAW_2' }),
      ]);
      expect(requestedUrl(0).searchParams.has('resumeKey')).toBe(false);
    });

    it('stores the collapse it applied when none was sent, and continues under it', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const svc = buildService();
      fetchWithTimeout
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20150101000000'), [], ['RAW_1']]))
        .mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20150201000000')]));

      const first = await svc.fetchHistory({ url: '*.example.com', limit: 1 }, ctx);
      expect(await ctx.state.get(first.resumeKey!)).toEqual({
        url: '*.example.com',
        collapse: 'timestamp:8',
        cdxResumeKey: 'RAW_1',
      });
      await svc.fetchHistory(
        { url: '*.example.com', collapse: 'timestamp:8', resumeKey: first.resumeKey },
        ctx,
      );

      expect(Object.fromEntries(requestedUrl(1).searchParams)).toMatchObject({
        collapse: 'timestamp:8',
        resumeKey: 'RAW_1',
      });
      expect(requestedUrl(1).searchParams.has('filter')).toBe(false);
    });

    it.each(BOUND_FIELDS)(
      'rejects a conflicting %s, naming %s, without another HTTP request',
      async (field, name) => {
        const ctx = createMockContext({ errors: iaFindSnapshots.errors });
        const svc = buildService();
        fetchWithTimeout.mockResolvedValueOnce(
          cdxResponse([CDX_HEADER, capture('20150101000000'), [], ['RAW_1']]),
        );
        const first = await svc.fetchHistory({ ...QUERY, limit: 1 }, ctx);

        await expect(
          svc.fetchHistory(
            { url: 'example.com/*', resumeKey: first.resumeKey, [field]: 'conflict' },
            ctx,
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: `resume_key conflicts with ${name}.`,
          data: { reason: 'resume_key_conflict' },
        });
        expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
      },
    );

    it('returns CDX’s key with the fields to send beside it when the cursor cannot be stored, in one request', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      vi.spyOn(ctx.state, 'set').mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'store unavailable'),
      );
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, capture('20150101000000'), [], ['RAW_1']]),
      );

      const result = await buildService().fetchHistory({ ...QUERY, limit: 1 }, ctx);

      expect(result).toEqual({
        records: [expect.objectContaining({ timestamp: '20150101000000' })],
        resumeKey: 'RAW_1',
        notice: `History cursor storage is unavailable, so resume_key is CDX's own key, which holds no query: pass it with the same url and collapse "urlkey", from "2015", to "2016", status_filter "200", mimetype_filter "application/pdf". ${WILDCARD_URLKEY_FILTERED_NOTICE}`,
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(requestedUrl(0).searchParams.get('limit')).toBe('2');
    });

    it('does not degrade a cancellation during the cursor write to a success carrying CDX’s key', async () => {
      const controller = new AbortController();
      const ctx = createMockContext({ signal: controller.signal });
      vi.spyOn(ctx.state, 'set').mockImplementation(async () => {
        controller.abort();
        throw new McpError(JsonRpcErrorCode.InternalError, 'storage interrupted');
      });
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, capture('20150101000000'), [], ['RAW_1']]),
      );

      await expect(
        buildService().fetchHistory({ url: 'example.com/*', limit: 1 }, ctx),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });
  });

  describe('a digest cursor (#69)', () => {
    /** The second the resumed pages below resume at. */
    const SECOND = '20150716092504';

    /** A CDX row at `timestamp` whose content has `digest`. */
    const version = (timestamp: string, digest: string): string[] => [
      timestamp,
      '200',
      'text/html',
      'http://example.com/',
      digest,
      '1',
    ];

    /** A server cursor resuming a 2015 digest listing at `SECOND`, stored as the service stores one. */
    const storeCursor = async (
      ctx: Context,
      digestResume: { digest: string; returned: number },
    ): Promise<string> => {
      const key = `ia-history-v1/${crypto.randomUUID()}`;
      await ctx.state.set(key, {
        url: 'example.com',
        collapse: 'digest',
        from: '2015',
        nextTimestamp: SECOND,
        digestResume,
      });
      return key;
    };

    it('stores the lookahead’s digest and the rows at its second the page returned', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          version('20150101000000', 'A'),
          version(SECOND, 'B'),
          version(SECOND, 'C'),
          version('20150801000000', 'D'),
        ]),
      );

      const result = await buildService().fetchHistory(
        { url: 'example.com', collapse: 'digest', from: '2015', limit: 2 },
        ctx,
      );

      expect(result.records.map((r) => r.digest)).toEqual(['A', 'B']);
      expect(await ctx.state.get(result.resumeKey!)).toEqual({
        url: 'example.com',
        collapse: 'digest',
        from: '2015',
        nextTimestamp: SECOND,
        digestResume: { digest: 'C', returned: 1 },
      });
      expect(requestedUrl(0).searchParams.get('limit')).toBe('3');
    });

    it.each([
      ['the lookahead first', 0, [['L', SECOND], ['M'], ['N']], ['L', 'M']],
      [
        'a capture the unpaged listing collapsed, ahead of the lookahead in its second',
        0,
        [['P', SECOND], ['L', SECOND], ['M'], ['N']],
        ['L', 'M'],
      ],
      [
        'rows earlier pages returned at the second, behind a collapsed capture',
        2,
        [['P', SECOND], ['Q', SECOND], ['R', SECOND], ['L', SECOND], ['M']],
        ['L', 'M'],
      ],
      [
        'rows earlier pages returned at the second, with no collapsed capture',
        2,
        [['Q', SECOND], ['R', SECOND], ['L', SECOND], ['M']],
        ['L', 'M'],
      ],
      [
        'a second whose digests run L, Q, L, resuming on the second L',
        1,
        [['L', SECOND], ['Q', SECOND], ['L', SECOND], ['M']],
        ['L', 'M'],
      ],
      [
        'rows at the second that carry neither digest, kept',
        0,
        [['Y', SECOND], ['Z', SECOND], ['M']],
        ['Y', 'Z'],
      ],
      ['a range CDX now lists nothing for', 0, [], []],
    ] as const)(
      'resumes past what CDX re-lists ahead of the lookahead: %s',
      async (_label, returned, listed, expected) => {
        const ctx = createMockContext({ errors: iaFindSnapshots.errors });
        const key = await storeCursor(ctx, { digest: 'L', returned });
        fetchWithTimeout.mockResolvedValueOnce(
          cdxResponse([
            CDX_HEADER,
            ...listed.map(([digest, at], i) => version(at ?? `2015080${i}000000`, digest)),
          ]),
        );

        const result = await buildService().fetchHistory(
          { url: 'example.com', limit: 2, resumeKey: key },
          ctx,
        );

        expect(result.records.map((r) => r.digest)).toEqual(expected);
        expect(Object.fromEntries(requestedUrl(0).searchParams)).toMatchObject({
          collapse: 'digest',
          from: SECOND,
          limit: String(2 + 1 + returned + 1),
        });
        expect(requestedUrl(0).searchParams.has('resumeKey')).toBe(false);
      },
    );

    it('drops only the rows CDX still lists at the second when it lists fewer than earlier pages returned there', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const key = await storeCursor(ctx, { digest: 'L', returned: 2 });
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          version(SECOND, 'Q'),
          version('20150801000000', 'M'),
          version('20150802000000', 'N'),
          version('20150803000000', 'O'),
        ]),
      );

      const result = await buildService().fetchHistory(
        { url: 'example.com', limit: 2, resumeKey: key },
        ctx,
      );

      expect(result.records.map((r) => r.digest)).toEqual(['M', 'N']);
      expect(requestedUrl(0).searchParams.get('limit')).toBe('6');
    });

    it('counts the rows returned at one second across the pages resumed at it', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const svc = buildService();
      // The unpaged listing at SECOND is Q, R, S, after a capture P it collapsed; Q was returned.
      const atSecond = [
        version(SECOND, 'P'),
        version(SECOND, 'Q'),
        version(SECOND, 'R'),
        version(SECOND, 'S'),
        version('20150801000000', 'U'),
      ];
      fetchWithTimeout.mockResolvedValue(cdxResponse([CDX_HEADER, ...atSecond]));
      let key = await storeCursor(ctx, { digest: 'R', returned: 1 });
      const pages: (string | undefined)[] = [];
      for (const expected of [
        { digest: 'S', returned: 2 },
        { digest: 'U', returned: 0 },
      ]) {
        const page = await svc.fetchHistory({ url: 'example.com', limit: 1, resumeKey: key }, ctx);
        pages.push(...page.records.map((r) => r.digest));
        expect(await ctx.state.get(page.resumeKey!)).toMatchObject({ digestResume: expected });
        key = page.resumeKey!;
      }

      expect(pages).toEqual(['R', 'S']);
    });

    it('falls back after a storage error at the original limit plus the rows the page dropped', async () => {
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const key = await storeCursor(ctx, { digest: 'L', returned: 0 });
      vi.spyOn(ctx.state, 'set').mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'store unavailable'),
      );
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          version(SECOND, 'P'),
          version(SECOND, 'L'),
          version('20150801000000', 'M'),
          version('20150802000000', 'N'),
        ]),
      );
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          version(SECOND, 'P'),
          version(SECOND, 'L'),
          version('20150801000000', 'M'),
          [],
          [RESUME_KEY],
        ]),
      );

      const result = await buildService().fetchHistory(
        { url: 'example.com', limit: 2, resumeKey: key },
        ctx,
      );

      expect(result.records.map((r) => r.digest)).toEqual(['L', 'M']);
      expect(result.resumeKey).toBe(RESUME_KEY);
      // The cursor's query, original from included, and not the seek bound sent to CDX.
      expect(result.notice).toBe(
        `History cursor storage is unavailable, so resume_key is CDX's own key, which holds no query: pass it with the same url and collapse "digest", from "2015". ${LEGACY_NOTICE}`,
      );
      expect(requestedUrl(1).searchParams.get('from')).toBe(SECOND);
      expect([
        requestedUrl(0).searchParams.get('limit'),
        requestedUrl(1).searchParams.get('limit'),
      ]).toEqual(['4', '3']);
    });

    it('binds collapse and expires after one hour through the real serialized store', async () => {
      vi.useFakeTimers();
      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const storage = createInMemoryStorage();
      vi.spyOn(ctx.state, 'set').mockImplementation((k, value, options) =>
        storage.set(k, value, ctx, options),
      );
      vi.spyOn(ctx.state, 'get').mockImplementation(
        async <T>(k: string, schema?: z.ZodType<T>): Promise<T | null> => {
          const value = await storage.get<T>(k, ctx);
          return value === null || !schema ? value : schema.parse(value);
        },
      );
      const svc = buildService();
      fetchWithTimeout.mockResolvedValue(
        cdxResponse([CDX_HEADER, version(SECOND, 'P'), version(SECOND, 'L')]),
      );
      const first = await svc.fetchHistory(
        { url: 'example.com', collapse: 'digest', limit: 1 },
        ctx,
      );

      await expect(
        svc.fetchHistory(
          { url: 'example.com', collapse: 'timestamp:8', resumeKey: first.resumeKey },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'resume_key_conflict' },
      });
      const next = await svc.fetchHistory(
        { url: 'example.com', collapse: 'digest', resumeKey: first.resumeKey },
        ctx,
      );
      expect(next.records.map((r) => r.digest)).toEqual(['L']);
      await vi.advanceTimersByTimeAsync(3_600_001);
      await expect(
        svc.fetchHistory({ url: 'example.com', resumeKey: first.resumeKey }, ctx),
      ).rejects.toMatchObject({ data: { reason: 'invalid_resume_key' } });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    });
  });
});

describe('WaybackService reads no rows only from a CDX list of rows (#72)', () => {
  it.each([
    ['an empty list', '[]\n'],
    ['a header row alone', JSON.stringify([CDX_HEADER])],
  ])('fetchHistory reads %s as no rows on a complete page', async (_label, body) => {
    fetchWithTimeout.mockResolvedValueOnce(cdxText(body));

    await expect(fetchHistory(10)).resolves.toEqual({ records: [] });
  });

  it.each([[], ['']].map((separator) => ({ separator })))(
    'drops the unpaired separator $separator after a revisit (#106)',
    async ({ separator }) => {
      fetchWithTimeout.mockResolvedValueOnce(
        cdxResponse([
          ['original', 'timestamp', 'statuscode'],
          ['https://example.org/record', '20190909000000', '-'],
          separator,
        ]),
      );
      const page = await fetchHistory(2);
      expect(page.records).toEqual([
        expect.objectContaining({
          original: 'https://example.org/record',
          timestamp: '20190909000000',
          statuscode: '-',
        }),
      ]);
      expect(page.records[0]).not.toHaveProperty('length');
    },
  );

  it.each([
    { rows: [['original']] },
    { rows: [['timestamp'], ['20150101000000']] },
    { rows: [CDX_HEADER, capture('2015010100000X')] },
    { rows: [CDX_HEADER, capture('2015010100000')] },
    { rows: [CDX_HEADER, ['20150101000000', '200']] },
    { rows: [CDX_HEADER, [], capture('20150101000000')] },
    { rows: [CDX_HEADER, capture('20150101000000'), capture(''), [], [RESUME_KEY]] },
  ])('rejects malformed history before storing a cursor (#106) $rows', async ({ rows }) => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const store = vi.spyOn(ctx.state, 'set');
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse(rows));
    await expect(
      buildService().fetchHistory({ url: 'example.com/*', limit: 1 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'cdx_unavailable' } });
    expect(store).not.toHaveBeenCalled();
  });

  it('fetchHistory keeps the resume key of a page that holds no rows', async () => {
    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, [], [RESUME_KEY]]));

    const result = await fetchHistory(10);

    expect(result.records).toEqual([]);
    expect(result.resumeKey).toBe(RESUME_KEY);
    expect(result.notice).toContain('can omit captures');
  });

  it.each([
    ['an object', '{}'],
    ['null', 'null'],
    ['a string', '"rows"'],
    ['a number', '5'],
    ['a list holding something other than a row', '[null]'],
    [
      'rows followed by something other than a row',
      JSON.stringify([CDX_HEADER, capture('20020524041628'), 'x']),
    ],
    [
      'a row holding a cell that is not a string',
      JSON.stringify([CDX_HEADER, [20020524041628, ...capture('20020524041628').slice(1)]]),
    ],
    ['a header holding a null', JSON.stringify([[...CDX_HEADER.slice(0, 5), null]])],
  ])(
    'fetchHistory fails a body that is %s as cdx_unavailable with the ia_find_snapshots hint',
    async (_label, body) => {
      fetchWithTimeout.mockResolvedValueOnce(cdxText(body));

      await expect(fetchHistory(10)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'CDX API returned JSON that is not a list of rows.',
        data: {
          reason: 'cdx_unavailable',
          recovery: { hint: declaredRecovery(iaFindSnapshots.errors, 'cdx_unavailable') },
        },
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    },
  );

  describe('the closest-capture CDX fallback', () => {
    beforeEach(routeReplayUnavailable);
    const lookup = (errors: LookupErrors) =>
      buildService().findClosest('example.com', '20200101', createMockContext({ errors }));

    it.each([
      ['ia_find_snapshots', iaFindSnapshots.errors],
      ['ia_get_snapshot', iaGetSnapshot.errors],
    ] as const)(
      'fails a body that is not a list of rows after an empty Availability answer as cdx_unavailable, never a miss, under %s',
      async (_name, errors) => {
        fetchWithTimeout
          .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
          .mockResolvedValueOnce(cdxText('{}'));

        await expect(lookup(errors)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message:
            'The Availability API found no capture of example.com near 20200101, and the CDX closest-capture check did not complete: CDX API returned JSON that is not a list of rows.',
          data: { reason: 'cdx_unavailable', recovery: { hint: FALLBACK_INCOMPLETE.hint } },
        });
        expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
      },
    );

    it('keeps availability_unavailable when the Availability API failed and the fallback body is not a list of rows', async () => {
      fetchWithTimeout
        .mockRejectedValueOnce(await upstreamError(503))
        .mockResolvedValueOnce(cdxText('{}'));

      await expect(lookup(iaFindSnapshots.errors)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: LOOKUP_FAILED.message,
        data: {
          reason: 'availability_unavailable',
          status: 503,
          recovery: { hint: LOOKUP_FAILED.hint },
        },
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    });
  });
});

describe('cdxMatchType reads a url as CDX does (#69)', () => {
  it.each([
    ['an exact URL', 'example.com/docs/', 'exact'],
    ['a * inside the URL, which CDX matches literally', 'iana.org/domains/res*rved', 'exact'],
    [
      'a calendar URL read as itself',
      'https://web.archive.org/web/2*/http://example.com/',
      'exact',
    ],
    ['a trailing *', 'info.cern.ch/hypertext/WWW/Summary*', 'prefix'],
    ['a trailing /*', 'example.com/*', 'prefix'],
    ['a leading *.', '*.example.com', 'domain'],
    ['a leading *. and a trailing *', '*.example.com/*', 'domain'],
  ] as const)('%s: %s is %s', (_label, url, matchType) => {
    expect(cdxMatchType(url)).toBe(matchType);
  });
});

describe('WaybackService.findClosest resolution', () => {
  beforeEach(routeReplayUnavailable);
  const findClosest = (
    url: string,
    timestamp: string | undefined,
    errors: LookupErrors = iaFindSnapshots.errors,
  ) => buildService().findClosest(url, timestamp, createMockContext({ errors }));

  it('asks both sources for the latest capture when there is no timestamp, naming none', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(cdxClosest());

    await expect(findClosest('example.com', undefined, iaGetSnapshot.errors)).rejects.toMatchObject(
      {
        code: JsonRpcErrorCode.NotFound,
        message: 'No snapshot available for example.com.',
        data: { reason: 'no_snapshot_available', url: 'example.com' },
      },
    );
    expect(requestedUrl(0).searchParams.has('timestamp')).toBe(false);
    expect(requestedUrl(0).searchParams.get('url')).toBe('example.com');
    // CDX reads a blank closest as the latest capture.
    expect(requestedUrl(1).searchParams.get('closest')).toBe('');
    expect(requestedUrl(1).searchParams.get('sort')).toBe('closest');

    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockRejectedValueOnce(await upstreamError(503));
    const err = (await findClosest('example.com', undefined, iaGetSnapshot.errors).catch(
      (e: unknown) => e,
    )) as McpError;
    expect(err.message).toMatch(/^The Availability API found no capture of example\.com, and /);
    expect(JSON.stringify({ message: err.message, data: err.data })).not.toContain('undefined');
  });

  it('returns the Availability capture with an https replay URL, in one request', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      availability({
        archived_snapshots: {
          closest: {
            url: 'http://web.archive.org/web/20200101231047/https://example.com/',
            timestamp: '20200101231047',
            status: '200',
            available: true,
          },
        },
      }),
    );

    await expect(findClosest('example.com', '20200101')).resolves.toEqual({
      snapshotUrl: 'https://web.archive.org/web/20200101231047/https://example.com/',
      timestamp: '20200101231047',
      status: '200',
      notice: FALLBACK_NOTICE,
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(requestedUrl(0).origin + requestedUrl(0).pathname).toBe(
      'https://archive.org/wayback/available',
    );
  });

  it('falls back to a CDX closest query when the Availability API answers empty', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(
        cdxClosest(
          ['20200101231916', 'https://www.nasa.gov/', '200'],
          ['20200101230622', 'http://nasa.gov/', '301'],
        ),
      );

    await expect(findClosest('nasa.gov', '20200101')).resolves.toEqual({
      snapshotUrl: 'https://web.archive.org/web/20200101231916/https://www.nasa.gov/',
      timestamp: '20200101231916',
      status: '200',
      notice: FALLBACK_NOTICE,
    });

    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    const cdx = requestedUrl(1);
    expect(cdx.origin + cdx.pathname).toBe('https://web.archive.org/cdx/search/cdx');
    expect(cdx.searchParams.get('url')).toBe('nasa.gov');
    expect(cdx.searchParams.get('closest')).toBe('20200101');
    expect(cdx.searchParams.get('sort')).toBe('closest');
    expect(cdx.searchParams.get('output')).toBe('json');
  });

  it('prefers the nearest 200 capture over nearer redirects and revisits', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(
        cdxClosest(
          ['20200101230622', 'http://nasa.gov/', '301'],
          ['20200101222024', 'https://www.nasa.gov/', '-'],
          ['20200101215134', 'https://www.nasa.gov/', '200'],
          ['20200102030753', 'https://www.nasa.gov/', '200'],
        ),
      );

    await expect(findClosest('nasa.gov', '20200101')).resolves.toMatchObject({
      timestamp: '20200101215134',
      status: '200',
    });
  });

  it('counts a revisit as 200 in the CDX closest window only when its digest matches a 200 and no non-200 row (#136)', async () => {
    const p1 = 'https://www.irs.gov/pub/irs-pdf/p1.pdf';
    const dPdf = 'IT65GEMZULF5YK2C5KS5Q2WE2QRLO7UM';
    const dEmpty = '3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ';
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'digest'],
          ['20261218023517', p1, '-', dPdf],
          ['20261212011551', p1, '200', dPdf],
          ['20261019060338', 'http://www.irs.gov/pub/irs-pdf/p1.pdf', '301', dEmpty],
        ]),
      );

    await expect(findClosest(p1, '20261219')).resolves.toMatchObject({
      timestamp: '20261218023517',
      status: '200',
      snapshotUrl: `https://web.archive.org/web/20261218023517/${p1}`,
    });
    expect(requestedUrl(1).searchParams.get('fl')).toBe('timestamp,original,statuscode,digest');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);

    // Ambiguous digest (both 200 and 301 in the 10-row window): skip the revisit, pick the 200.
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'digest'],
          ['20261218023517', p1, '-', dEmpty],
          ['20261212011551', p1, '200', dEmpty],
          ['20261019060338', p1, '301', dEmpty],
          ['20261015102312', p1, '200', dPdf],
        ]),
      );

    await expect(findClosest(p1, '20261219')).resolves.toMatchObject({
      timestamp: '20261212011551',
      status: '200',
    });
  });

  it('takes the nearest capture of any status when none nearby is a 200', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(
        cdxClosest(
          ['20200101235909', 'https://example.com', '-'],
          ['20200102000147', 'http://example.com/', '301'],
        ),
      );

    await expect(findClosest('example.com', '20200101')).resolves.toEqual({
      snapshotUrl: 'https://web.archive.org/web/20200101235909/https://example.com',
      timestamp: '20200101235909',
      status: '-',
      notice: FALLBACK_NOTICE,
    });
  });

  it.each([
    'https://wayback.archive.org/web/20200101231047/https://example.com/',
    'http://wayback.archive.org/web/20200101231047/https://example.com/',
  ])(
    'uses an Availability capture on the alias host, %s, in its web.archive.org form, in one request',
    async (url) => {
      fetchWithTimeout.mockResolvedValueOnce(
        availability({
          archived_snapshots: {
            closest: { url, timestamp: '20200101231047', status: '200', available: true },
          },
        }),
      );

      await expect(findClosest('example.com', '20200101')).resolves.toEqual({
        snapshotUrl: 'https://web.archive.org/web/20200101231047/https://example.com/',
        timestamp: '20200101231047',
        status: '200',
        notice: FALLBACK_NOTICE,
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    },
  );

  it('falls back to CDX when the Availability URL is not a Wayback replay URL', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(
        availability({
          archived_snapshots: {
            closest: { url: 'https://evil.example/x', timestamp: '20200101000000', status: '200' },
          },
        }),
      )
      .mockResolvedValueOnce(cdxClosest(['20200101000100', 'https://example.com/', '200']));

    await expect(findClosest('example.com', '2020')).resolves.toMatchObject({
      snapshotUrl: 'https://web.archive.org/web/20200101000100/https://example.com/',
    });
  });

  it('surfaces cdx_unavailable when the fallback CDX query answers with an HTML page', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockResolvedValueOnce(cdxText('<html><body>Temporarily Offline</body></html>'));

    await expect(findClosest('example.com', '20200101')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: FALLBACK_INCOMPLETE.message,
      data: { reason: 'cdx_unavailable', recovery: { hint: FALLBACK_INCOMPLETE.hint } },
    });
  });

  it('gives the CDX fallback one attempt under a deadline shorter than the request timeout', async () => {
    const timedOut = await upstreamTimeout();
    retryMode.real = true;
    vi.useFakeTimers();
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockRejectedValue(timedOut);

    const pending = findClosest('github.com', '20180101').catch((err: unknown) => err);
    await vi.runAllTimersAsync();
    const err = (await pending) as McpError;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: FALLBACK_INCOMPLETE.message,
      data: { reason: 'cdx_unavailable', recovery: { hint: FALLBACK_INCOMPLETE.hint } },
    });
    expect(err.cause).toMatchObject({ message: 'CDX API timed out after 25 s.' });
    expect((err.cause as McpError).cause).toBe(timedOut);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    const [availabilityTimeout, cdxDeadline] = fetchWithTimeout.mock.calls.map((c) => c[1]);
    expect(availabilityTimeout).toBe(30_000);
    expect(cdxDeadline).toBe(25_000);
  });

  it('never reports a failed CDX fallback as no_snapshot_available', async () => {
    retryMode.real = true;
    vi.useFakeTimers();
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockRejectedValue(await upstreamError(503));

    const pending = buildService()
      .findClosest('example.com', '20200101', createMockContext({ errors: iaGetSnapshot.errors }))
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    const err = (await pending) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.reason).not.toBe('no_snapshot_available');
    expect(err).toMatchObject({
      message: FALLBACK_INCOMPLETE.message,
      data: { recovery: { hint: FALLBACK_INCOMPLETE.hint } },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it('passes a caller cancellation during the CDX fallback through untouched', async () => {
    const cancelled = requestCancelled(
      'fetch GET https://web.archive.org/cdx/search/cdx was aborted.',
    );
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockRejectedValueOnce(cancelled);

    await expect(findClosest('example.com', '20200101')).rejects.toBe(cancelled);
  });

  it('never falls back when the caller cancels the Availability request', async () => {
    const cancelled = requestCancelled(
      'fetch GET https://archive.org/wayback/available was aborted.',
    );
    fetchWithTimeout.mockRejectedValueOnce(cancelled);

    await expect(findClosest('example.com', '20200101')).rejects.toBe(cancelled);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });
});

describe('WaybackService upstream 5xx surfaces as a declared reason (#26)', () => {
  beforeEach(routeReplayUnavailable);
  const findErrors = iaFindSnapshots.errors;
  const cdxHint = declaredRecovery(findErrors, 'cdx_unavailable');

  it('fetchWithTimeout throws a status-mapped McpError on a 5xx, never returning the response', async () => {
    const err = await upstreamError(503, { 'retry-after': '7' });
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { statusCode: 503, retryAfter: 7, errorSource: 'FetchHttpError' },
    });
    expect(err.data?.reason).toBeUndefined();
  });

  it.each([500, 502, 503])('maps a CDX history %i onto cdx_unavailable', async (status) => {
    fetchWithTimeout.mockRejectedValueOnce(await upstreamError(status));

    await expect(
      buildService().fetchHistory(
        { url: 'example.com' },
        createMockContext({ errors: findErrors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'cdx_unavailable', status, recovery: { hint: cdxHint } },
    });
  });

  it('maps a CDX history 504, which the framework classifies as Timeout, onto cdx_unavailable', async () => {
    const gateway = await upstreamError(504);
    expect(gateway.code).toBe(JsonRpcErrorCode.Timeout);
    fetchWithTimeout.mockRejectedValueOnce(gateway);

    await expect(
      buildService().fetchHistory(
        { url: 'example.com' },
        createMockContext({ errors: findErrors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'cdx_unavailable', status: 504, recovery: { hint: cdxHint } },
    });
  });

  it('keeps the Retry-After, the 501 retryability, and the cause on the reclassified error', async () => {
    const limited = await upstreamError(503, { 'retry-after': '7' });
    fetchWithTimeout.mockRejectedValueOnce(limited);
    const ctx = createMockContext({ errors: findErrors });
    const err = (await buildService()
      .fetchHistory({ url: 'example.com' }, ctx)
      .catch((e: unknown) => e)) as McpError;
    expect(err.data).toMatchObject({ reason: 'cdx_unavailable', retryAfter: 7 });
    expect(err.cause).toBe(limited);

    fetchWithTimeout.mockRejectedValueOnce(await upstreamError(501));
    await expect(buildService().fetchHistory({ url: 'example.com' }, ctx)).rejects.toMatchObject({
      data: { reason: 'cdx_unavailable', retryable: false },
    });
  });

  it('maps a CDX 4xx onto cdx_unavailable a retry cannot fix, without the upstream body', async () => {
    const missing = await upstreamError(404);
    expect(missing.data).toHaveProperty('body', 'Temporarily Offline');
    fetchWithTimeout.mockRejectedValueOnce(missing);

    const err = (await buildService()
      .fetchHistory({ url: 'example.com' }, createMockContext({ errors: findErrors }))
      .catch((e: unknown) => e)) as McpError;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'cdx_unavailable',
        status: 404,
        retryable: false,
        recovery: { hint: expect.stringContaining('check url, from, to, and resume_key') },
      },
    });
    expect(err.data).not.toHaveProperty('body');
    expect(err.data).not.toHaveProperty('responseBody');
    expect(err.cause).toBe(missing);
  });

  it('maps a CDX 403 onto no_snapshot_available naming the looked-up URL', async () => {
    fetchWithTimeout.mockRejectedValueOnce(await upstreamError(403));

    const err = (await buildService()
      .fetchHistory({ url: 'excluded.example.com' }, createMockContext({ errors: findErrors }))
      .catch((e: unknown) => e)) as McpError;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('does not serve captures of excluded.example.com (HTTP 403'),
      data: { reason: 'no_snapshot_available', status: 403 },
    });
    expect(err.data).not.toHaveProperty('body');
  });

  it('leaves a caller cancellation untouched', async () => {
    const cancelled = requestCancelled(
      'fetch GET https://web.archive.org/cdx/search/cdx was aborted.',
    );
    fetchWithTimeout.mockRejectedValueOnce(cancelled);

    await expect(
      buildService().fetchHistory(
        { url: 'example.com' },
        createMockContext({ errors: findErrors }),
      ),
    ).rejects.toBe(cancelled);
  });

  it('maps an Availability 5xx whose CDX fallback fails too onto availability_unavailable under ia_find_snapshots', async () => {
    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(503))
      .mockRejectedValueOnce(await upstreamError(502));

    await expect(
      buildService().findClosest(
        'example.com',
        '20200101',
        createMockContext({ errors: findErrors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: LOOKUP_FAILED.message,
      data: {
        reason: 'availability_unavailable',
        status: 503,
        recovery: { hint: LOOKUP_FAILED.hint },
      },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it('maps a 5xx from the fallback CDX query onto cdx_unavailable', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
      .mockRejectedValueOnce(await upstreamError(502));

    await expect(
      buildService().findClosest(
        'example.com',
        '20200101',
        createMockContext({ errors: findErrors }),
      ),
    ).rejects.toMatchObject({
      message: FALLBACK_INCOMPLETE.message,
      data: { reason: 'cdx_unavailable', recovery: { hint: FALLBACK_INCOMPLETE.hint } },
    });
  });

  it('retries a CDX 503 through the real retry loop and surfaces the reason only on exhaustion', async () => {
    retryMode.real = true;
    vi.useFakeTimers();
    const unavailable = await upstreamError(503);
    fetchWithTimeout.mockImplementation(() => Promise.reject(unavailable));

    const pending = buildService()
      .fetchHistory({ url: 'example.com' }, createMockContext({ errors: findErrors }))
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'cdx_unavailable', retryAttempts: 4, recovery: { hint: cdxHint } },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('still fails a 501 fast through the real retry loop', async () => {
    retryMode.real = true;
    vi.useFakeTimers();
    const unimplemented = await upstreamError(501);
    fetchWithTimeout.mockImplementation(() => Promise.reject(unimplemented));

    const pending = buildService()
      .fetchHistory({ url: 'example.com' }, createMockContext({ errors: findErrors }))
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({ data: { reason: 'cdx_unavailable', retryable: false } });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('answers a CDX 429 after one request with a wait hint, not four retries', async () => {
    retryMode.real = true;
    vi.useFakeTimers();
    const limited = await upstreamError(429);
    fetchWithTimeout.mockImplementation(() => Promise.reject(limited));

    const pending = buildService()
      .fetchHistory({ url: 'example.com' }, createMockContext({ errors: findErrors }))
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    const err = (await pending) as McpError;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'cdx_unavailable',
        status: 429,
        recovery: { hint: expect.stringMatching(/rate-limit.*wait several minutes/i) },
      },
    });
    expect(err.data).not.toHaveProperty('retryable');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('names the Retry-After wait in the 429 hint when the upstream sends one', async () => {
    fetchWithTimeout.mockRejectedValueOnce(await upstreamError(429, { 'retry-after': '120' }));

    const err = (await buildService()
      .fetchHistory({ url: 'example.com' }, createMockContext({ errors: findErrors }))
      .catch((e: unknown) => e)) as McpError;
    expect(err).toMatchObject({
      data: {
        reason: 'cdx_unavailable',
        retryAfter: 120,
        recovery: { hint: expect.stringContaining('wait 120 seconds') },
      },
    });
    expect(err.data).not.toHaveProperty('retryable');
  });

  it('answers an Availability 429 after one request, then one CDX attempt, under availability_unavailable', async () => {
    retryMode.real = true;
    vi.useFakeTimers();
    const limited = await upstreamError(429);
    fetchWithTimeout.mockImplementation(() => Promise.reject(limited));

    const pending = buildService()
      .findClosest('example.com', '20200101', createMockContext({ errors: findErrors }))
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    const err = (await pending) as McpError;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: LOOKUP_FAILED.message,
      data: {
        reason: 'availability_unavailable',
        status: 429,
        recovery: { hint: expect.stringMatching(/rate-limiting.*wait several minutes, then/) },
      },
    });
    expect(err.data).not.toHaveProperty('retryable');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    expect(requestedUrl(1).hostname).toBe('web.archive.org');
  });

  it.each([
    ['an HTML page', '<html><body>Temporarily Offline</body></html>'],
    ['unparseable JSON', '{"url": "example.com", "archived_snap'],
  ])(
    'maps an Availability 200 carrying %s, then a failed fallback, onto availability_unavailable',
    async (_name, body) => {
      fetchWithTimeout
        .mockResolvedValueOnce(availabilityText(body))
        .mockResolvedValueOnce(cdxText('<html><body>Temporarily Offline</body></html>'));

      const err = (await buildService()
        .findClosest('example.com', '20200101', createMockContext({ errors: findErrors }))
        .catch((e: unknown) => e)) as McpError;

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: LOOKUP_FAILED.message,
        data: { reason: 'availability_unavailable', recovery: { hint: LOOKUP_FAILED.hint } },
      });
      expect(err.code).not.toBe(JsonRpcErrorCode.ValidationError);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    },
  );

  it('retries an Availability HTML page as CDX’s HTML case is retried, then falls back once', async () => {
    retryMode.real = true;
    vi.useFakeTimers();
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve(availabilityText('<html><body>Temporarily Offline</body></html>')),
    );

    const pending = buildService()
      .findClosest('example.com', '20200101', createMockContext({ errors: findErrors }))
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: LOOKUP_FAILED.message,
      data: { reason: 'availability_unavailable', retryAttempts: 4 },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(5);
    expect(requestedUrl(4).hostname).toBe('web.archive.org');
  });
});

describe('WaybackService timeouts and network errors (#31)', () => {
  beforeEach(routeReplayUnavailable);
  const findErrors = iaFindSnapshots.errors;

  /** Runs `call` through the real retry loop under fake timers, returning what it threw. */
  const failure = async (call: () => Promise<unknown>): Promise<McpError> => {
    retryMode.real = true;
    vi.useFakeTimers();
    const pending = call().then(
      () => {
        throw new Error('expected a failure');
      },
      (err: unknown) => err as McpError,
    );
    await vi.runAllTimersAsync();
    return pending;
  };

  const history = () =>
    buildService().fetchHistory({ url: 'example.com' }, createMockContext({ errors: findErrors }));

  it('answers a CDX history timeout after one request as cdx_unavailable, without retryable', async () => {
    const timedOut = await upstreamTimeout();
    fetchWithTimeout.mockImplementation(() => Promise.reject(timedOut));

    const err = await failure(history);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'CDX API timed out after 30 s.',
      data: {
        reason: 'cdx_unavailable',
        recovery: { hint: declaredRecovery(findErrors, 'cdx_unavailable') },
      },
    });
    expect(err.data).not.toHaveProperty('retryable');
    expect(err.data).not.toHaveProperty('retryAttempts');
    expect(err.cause).toBe(timedOut);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('retries a CDX network error four times, then surfaces cdx_unavailable', async () => {
    const unreachable = await upstreamNetworkError();
    expect(unreachable.data?.errorSource).toBe('FetchNetworkErrorWrapper');
    fetchWithTimeout.mockImplementation(() => Promise.reject(unreachable));

    const err = await failure(history);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'CDX API could not be reached (network error, 4 attempts).',
      data: { reason: 'cdx_unavailable', retryAttempts: 4 },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('answers an Availability timeout after one request and never falls back to CDX', async () => {
    fetchWithTimeout.mockRejectedValue(await upstreamTimeout());

    const err = await failure(() =>
      buildService().findClosest(
        'example.com',
        '20200101',
        createMockContext({ errors: findErrors }),
      ),
    );

    expect(err).toMatchObject({
      message: 'Availability API timed out after 30 s.',
      data: { reason: 'availability_unavailable' },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(requestedUrl(0).hostname).toBe('archive.org');
  });

  it('answers a replay timeout after one request as a reason-less ServiceUnavailable', async () => {
    fetchWithTimeout.mockRejectedValue(await upstreamTimeout());

    const err = await failure(() =>
      buildService().fetchContent(
        'https://web.archive.org/web/20200104000551/example.com',
        createMockContext({ errors: iaGetSnapshot.errors }),
      ),
    );

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Wayback Machine timed out after 30 s.',
    });
    expect(err.data?.reason).toBeUndefined();
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('follows paced replay and CDX redirects manually, capturing Memento-Datetime only for replay', async () => {
    // Declared, so both runtimes read it as HTML: Node's Response gives a bare string body
    // text/plain, which routes the capture to its id_ form, while Bun gives it no type.
    fetchWithTimeout.mockResolvedValueOnce(
      new Response('<p>page</p>', { headers: { 'content-type': 'text/html' } }),
    );
    await buildService().fetchContent(
      'https://web.archive.org/web/20200104000551/example.com',
      createMockContext({ errors: iaGetSnapshot.errors }),
    );
    expect(fetchWithTimeout.mock.calls[0]?.[3]).toMatchObject({
      redirect: 'manual',
      errorHeaders: ['memento-datetime', 'location'],
    });

    fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20200101000000')]));
    await fetchHistory(1);
    expect(fetchWithTimeout.mock.calls[1]?.[3]).toMatchObject({
      redirect: 'manual',
      errorHeaders: ['location'],
    });

    fetchWithTimeout.mockResolvedValueOnce(availability({ archived_snapshots: {} }));
    fetchWithTimeout.mockResolvedValueOnce(
      cdxClosest(['20200101000000', 'http://example.com/', '200']),
    );
    await buildService().findClosest(
      'example.com',
      '20200101',
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(fetchWithTimeout.mock.calls[2]?.[3]).not.toHaveProperty('errorHeaders');
    expect(fetchWithTimeout.mock.calls[2]?.[3]).not.toHaveProperty('redirect');
    expect(fetchWithTimeout.mock.calls[3]?.[3]).toMatchObject({
      redirect: 'manual',
      errorHeaders: ['location'],
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('leaves a caller-side deadline as the fetch threw it, after one request', async () => {
    const deadline = new McpError(JsonRpcErrorCode.Timeout, "timed out on the caller's signal.", {
      errorSource: 'FetchSignalTimeout',
    });
    fetchWithTimeout.mockRejectedValue(deadline);

    expect(await failure(history)).toBe(deadline);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });
});

describe('WaybackService.findClosest falls back to CDX when the Availability API fails (#53)', () => {
  beforeEach(routeReplayUnavailable);
  const findErrors = iaFindSnapshots.errors;
  const lookup = (
    errors: LookupErrors = findErrors,
    ctx: Context = createMockContext({ errors }),
  ) => buildService().findClosest('example.com', '20200101', ctx);
  const CDX_CAPTURE = () => cdxClosest(['20200101231916', 'https://example.com/', '200']);
  const RESOLVED = {
    snapshotUrl: 'https://web.archive.org/web/20200101231916/https://example.com/',
    timestamp: '20200101231916',
    status: '200',
    notice: FALLBACK_NOTICE,
  };

  /** Each failed answer that falls back, as the fetch layer throws or returns it. */
  const failedAnswers: [string, () => Promise<Response>][] = [
    ['a 429', async () => Promise.reject(await upstreamError(429))],
    ['a 500', async () => Promise.reject(await upstreamError(500))],
    ['a 503', async () => Promise.reject(await upstreamError(503))],
    ['a 504', async () => Promise.reject(await upstreamError(504))],
    ['a 408', async () => Promise.reject(await upstreamError(408))],
    ['a 425', async () => Promise.reject(await upstreamError(425))],
    ['an HTML page', async () => availabilityText('<html><body>Temporarily Offline</body></html>')],
    ['unparseable JSON', async () => availabilityText('{"url": "example.com", "archived_snap')],
    ['an error in place of a capture', async () => availability(AVAILABILITY_TIMED_OUT)],
  ];

  it.each(failedAnswers)(
    'resolves through one CDX closest query after %s',
    async (_label, answer) => {
      fetchWithTimeout.mockImplementationOnce(answer).mockResolvedValueOnce(CDX_CAPTURE());

      await expect(lookup()).resolves.toEqual(RESOLVED);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
      expect(requestedUrl(0).hostname).toBe('archive.org');
      const cdx = requestedUrl(1);
      expect(cdx.origin + cdx.pathname).toBe('https://web.archive.org/cdx/search/cdx');
      expect(cdx.searchParams.get('closest')).toBe('20200101');
    },
  );

  describe('an Availability answer carrying an error in place of a capture', () => {
    it.each([
      [AVAILABILITY_TIMED_OUT, ' (its own lookup timed out)'],
      [{ archived_snapshots: {}, error: 'overloaded' }, ''],
    ])(
      'is a failed answer: availability_unavailable when the CDX fallback fails too (%j)',
      async (body, why) => {
        fetchWithTimeout
          .mockResolvedValueOnce(availability(body))
          .mockRejectedValueOnce(await upstreamError(503));

        await expect(lookup()).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: `The closest-capture lookup for example.com near 20200101 did not complete: Availability API answered with an error${why} in place of a capture. The CDX closest-capture check it fell back to did not complete either: CDX API returned HTTP 503.`,
          data: {
            reason: 'availability_unavailable',
            recovery: { hint: expect.stringMatching(/^Retry later, or list nearby captures/) },
          },
        });
        expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
      },
    );

    it('falls back at once, without the retries a 5xx gets', async () => {
      retryMode.real = true;
      vi.useFakeTimers();
      const start = Date.now();
      fetchWithTimeout
        .mockResolvedValueOnce(availability(AVAILABILITY_TIMED_OUT))
        .mockResolvedValueOnce(CDX_CAPTURE());

      await expect(lookup()).resolves.toEqual(RESOLVED);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
      expect(Date.now() - start).toBe(0);
    });

    it('keeps a usable capture the same answer names', async () => {
      fetchWithTimeout.mockResolvedValueOnce(
        availability({
          ...AVAILABILITY_TIMED_OUT,
          archived_snapshots: {
            closest: {
              url: 'http://web.archive.org/web/20200101231916/https://example.com/',
              timestamp: '20200101231916',
              status: '200',
            },
          },
        }),
      );

      await expect(lookup()).resolves.toEqual(RESOLVED);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ['ia_find_snapshots', iaFindSnapshots.errors],
    ['ia_get_snapshot', iaGetSnapshot.errors],
  ] as const)(
    'answers a 429 whose CDX fallback is empty as no_snapshot_available with the %s hint',
    async (_name, errors) => {
      fetchWithTimeout
        .mockRejectedValueOnce(await upstreamError(429))
        .mockResolvedValueOnce(cdxClosest());

      await expect(lookup(errors)).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'No snapshot available for example.com near 20200101.',
        data: {
          reason: 'no_snapshot_available',
          recovery: { hint: declaredRecovery(errors, 'no_snapshot_available') },
        },
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['ia_find_snapshots', iaFindSnapshots.errors],
    ['ia_get_snapshot', iaGetSnapshot.errors],
  ] as const)(
    'keeps availability_unavailable, the 429 and its wait, when the CDX fallback fails too, under %s',
    async (_name, errors) => {
      const limited = await upstreamError(429, { 'retry-after': '120' });
      fetchWithTimeout
        .mockRejectedValueOnce(limited)
        .mockRejectedValueOnce(await upstreamError(503));

      const err = (await lookup(errors).catch((e: unknown) => e)) as McpError;

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: LOOKUP_FAILED.message,
        data: {
          reason: 'availability_unavailable',
          status: 429,
          retryAfter: 120,
          recovery: { hint: expect.stringMatching(/rate-limiting.*wait 120 seconds, then list/) },
        },
      });
      expect(err.message).toContain('Availability API returned HTTP 429 (rate limited).');
      expect(err.message).toContain('CDX API returned HTTP 503.');
      expect(err.message).not.toMatch(/found no capture/);
      expect(err.data?.recovery).toMatchObject({ hint: LOOKUP_FAILED.hint });
      expect(err.data).not.toHaveProperty('retryable');
      expect(err.cause).toMatchObject({ data: { reason: 'cdx_unavailable', status: 503 } });
    },
  );

  it('names the CDX wait when only the fallback was rate-limited, and the Availability status', async () => {
    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(503))
      .mockRejectedValueOnce(await upstreamError(429, { 'retry-after': '60' }));

    const err = (await lookup().catch((e: unknown) => e)) as McpError;

    expect(err).toMatchObject({
      message: LOOKUP_FAILED.message,
      data: {
        reason: 'availability_unavailable',
        status: 503,
        retryAfter: 60,
        recovery: { hint: expect.stringMatching(/rate-limiting.*wait 60 seconds, then list/) },
      },
    });
  });

  it('promises no retry only when neither source can answer this request', async () => {
    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(503))
      .mockRejectedValueOnce(await upstreamError(400));
    const refusedFallback = (await lookup().catch((e: unknown) => e)) as McpError;
    expect(refusedFallback.data).not.toHaveProperty('retryable');
    expect(refusedFallback.data?.recovery).toMatchObject({
      hint: expect.stringMatching(/^Retry later, or list nearby captures/),
    });

    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(501))
      .mockRejectedValueOnce(await upstreamError(400));
    const refusedBoth = (await lookup().catch((e: unknown) => e)) as McpError;
    expect(refusedBoth.data).toMatchObject({
      reason: 'availability_unavailable',
      retryable: false,
      recovery: { hint: expect.stringMatching(/^A retry will not help; list nearby captures/) },
    });
  });

  it('points a lookup with no timestamp at history mode from a recent year, oldest first', async () => {
    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(503))
      .mockRejectedValueOnce(await upstreamError(503));
    const ctx = createMockContext({ errors: findErrors });

    const err = (await buildService()
      .findClosest('example.com', undefined, ctx)
      .catch((e: unknown) => e)) as McpError;

    expect(err.data?.recovery).toMatchObject({
      hint: 'Retry later, or list captures with ia_find_snapshots in history mode and status_filter "200", from a recent year (rows run oldest first; pass an earlier year when none are listed), then read one with ia_get_snapshot and its exact 14-digit timestamp, which needs no lookup.',
    });
  });

  it.each([120, 0])(
    'keeps a 5xx Retry-After of %i seconds when neither source was rate-limited',
    async (seconds) => {
      fetchWithTimeout
        .mockRejectedValueOnce(await upstreamError(503, { 'retry-after': String(seconds) }))
        .mockRejectedValueOnce(await upstreamError(503));

      const err = (await lookup().catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({
        reason: 'availability_unavailable',
        status: 503,
        retryAfter: seconds,
        recovery: { hint: expect.stringMatching(/^Retry later, or list nearby captures/) },
      });
    },
  );

  it('names the first rate-limited answer’s wait when both sources were rate-limited', async () => {
    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(429, { 'retry-after': '120' }))
      .mockRejectedValueOnce(await upstreamError(429, { 'retry-after': '60' }));

    const err = (await lookup().catch((e: unknown) => e)) as McpError;

    expect(err.data).toMatchObject({
      reason: 'availability_unavailable',
      status: 429,
      retryAfter: 120,
      recovery: { hint: expect.stringMatching(/wait 120 seconds, then list nearby captures/) },
    });
  });

  it('passes a caller-side deadline that fires during the CDX fallback through untouched', async () => {
    const controller = new AbortController();
    const ctx = createMockContext({ errors: findErrors, signal: controller.signal });
    const deadline = await upstreamTimeout();
    fetchWithTimeout
      .mockRejectedValueOnce(await upstreamError(503))
      .mockImplementationOnce(async () => {
        controller.abort(new DOMException('client deadline', 'TimeoutError'));
        throw deadline;
      });

    await expect(lookup(findErrors, ctx)).rejects.toBe(deadline);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a timeout', () => upstreamTimeout()],
    ['a network error', () => upstreamNetworkError()],
  ])('never falls back after %s, which is no answer at all', async (_label, failure) => {
    fetchWithTimeout.mockRejectedValueOnce(await failure());

    await expect(lookup()).rejects.toMatchObject({ data: { reason: 'availability_unavailable' } });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each([400, 404, 403, 410, 451])('never falls back after a %i refusal', async (status) => {
    fetchWithTimeout.mockRejectedValueOnce(await upstreamError(status));

    const err = (await lookup().catch((e: unknown) => e)) as McpError;

    expect(err.data?.reason).toBe(
      [403, 410, 451].includes(status) ? 'no_snapshot_available' : 'availability_unavailable',
    );
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('never falls back after the caller left, whatever the abort looked like', async () => {
    const controller = new AbortController();
    const ctx = createMockContext({ errors: findErrors, signal: controller.signal });
    fetchWithTimeout.mockImplementationOnce(async () => {
      controller.abort(new DOMException('client deadline', 'TimeoutError'));
      throw await upstreamError(503);
    });

    await expect(lookup(findErrors, ctx)).rejects.toMatchObject({
      data: { reason: 'availability_unavailable', status: 503 },
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  describe('under the call deadline: 55 s, or the request timeout when longer', () => {
    it('gives the CDX attempt what remains of it when less than 25 s does', async () => {
      vi.useFakeTimers();
      fetchWithTimeout
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 40_000);
          throw await upstreamError(503);
        })
        .mockResolvedValueOnce(CDX_CAPTURE());

      await expect(lookup()).resolves.toEqual(RESOLVED);
      expect(fetchWithTimeout.mock.calls.map((c) => c[1])).toEqual([30_000, 15_000]);
    });

    it('sends no CDX request once it has passed, still reporting the 429 and its wait', async () => {
      vi.useFakeTimers();
      fetchWithTimeout.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 55_000);
        throw await upstreamError(429, { 'retry-after': '60' });
      });

      const err = (await lookup().catch((e: unknown) => e)) as McpError;

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message:
          'The closest-capture lookup for example.com near 20200101 did not complete: Availability API returned HTTP 429 (rate limited). No time remained for the CDX closest-capture check within the 55 s call deadline.',
        data: {
          reason: 'availability_unavailable',
          status: 429,
          retryAfter: 60,
          recovery: { hint: expect.stringMatching(/wait 60 seconds, then list nearby captures/) },
        },
      });
      expect(err.message).not.toMatch(/timed out/);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('sends no CDX request after an empty answer that used it up, failing as cdx_unavailable', async () => {
      vi.useFakeTimers();
      fetchWithTimeout.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 56_000);
        return availability({ archived_snapshots: {} });
      });

      await expect(lookup()).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message:
          'The Availability API found no capture of example.com near 20200101, and no time remained for the CDX closest-capture check within the 55 s call deadline.',
        data: { reason: 'cdx_unavailable', recovery: { hint: FALLBACK_INCOMPLETE.hint } },
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('still sends the CDX request once the caller has left, so the cancellation stays one', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const ctx = createMockContext({ errors: findErrors, signal: controller.signal });
      const cancelled = requestCancelled(
        'fetch GET https://web.archive.org/cdx/search/cdx was aborted.',
      );
      fetchWithTimeout
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 56_000);
          controller.abort();
          return availability({ archived_snapshots: {} });
        })
        .mockRejectedValueOnce(cancelled);

      await expect(lookup(findErrors, ctx)).rejects.toBe(cancelled);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    });

    it('arms the deadline on the Availability retry loop, threading its signal into each attempt', async () => {
      retryMode.real = true;
      vi.useFakeTimers();
      const ctx = createMockContext({ errors: findErrors });
      fetchWithTimeout.mockRejectedValueOnce(await upstreamError(503)).mockResolvedValueOnce(
        availability({
          archived_snapshots: {
            closest: {
              url: 'http://web.archive.org/web/20200101231916/https://example.com/',
              timestamp: '20200101231916',
              status: '200',
            },
          },
        }),
      );

      const pending = lookup(findErrors, ctx);
      await vi.runAllTimersAsync();

      await expect(pending).resolves.toEqual(RESOLVED);
      const signals = fetchWithTimeout.mock.calls.map(
        (c) => (c[3] as { signal: AbortSignal }).signal,
      );
      expect(signals).toHaveLength(2);
      for (const signal of signals) expect(signal).not.toBe(ctx.signal);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('adds no request or timer to a healthy Availability answer', async () => {
      retryMode.real = true;
      vi.useFakeTimers();
      const start = Date.now();
      fetchWithTimeout.mockResolvedValueOnce(
        availability({
          archived_snapshots: {
            closest: {
              url: 'http://web.archive.org/web/20200101231916/https://example.com/',
              timestamp: '20200101231916',
              status: '200',
            },
          },
        }),
      );

      await expect(lookup()).resolves.toEqual(RESOLVED);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(Date.now() - start).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('falls back with what remains when the deadline cuts short the Availability 5xx retries', async () => {
      retryMode.real = true;
      vi.useFakeTimers();
      fetchWithTimeout
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 54_800);
          throw await upstreamError(503);
        })
        .mockResolvedValueOnce(CDX_CAPTURE());

      await expect(lookup()).resolves.toEqual(RESOLVED);
      expect(fetchWithTimeout.mock.calls.map((c) => c[1])).toEqual([30_000, 200]);
    });

    it('reports an Availability refusal that completed as the deadline ran out as the refusal, never falling back', async () => {
      retryMode.real = true;
      vi.useFakeTimers();
      const start = Date.now();
      const refusal = await upstreamError(400);
      // An attempt that ignores its signal and answers the 400 as the deadline fires.
      fetchWithTimeout.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(refusal), 55_000);
          }),
      );

      const pending = lookup().catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const err = (await pending) as McpError;

      expect(Date.now() - start).toBe(55_000);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Availability API returned HTTP 400.',
        data: {
          reason: 'availability_unavailable',
          status: 400,
          retryable: false,
          recovery: {
            hint: 'The Availability API refused this request with HTTP 400, so repeating it unchanged will not help; check url and timestamp.',
          },
        },
      });
      expect(err.message).not.toMatch(/call deadline/);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('bounds the CDX attempt by a request timeout shorter than 25 s', async () => {
      const config = getServerConfig();
      const configured = config.requestTimeoutMs;
      config.requestTimeoutMs = 10_000;
      try {
        fetchWithTimeout
          .mockRejectedValueOnce(await upstreamError(503))
          .mockResolvedValueOnce(CDX_CAPTURE());

        await expect(lookup()).resolves.toEqual(RESOLVED);
        expect(fetchWithTimeout.mock.calls.map((c) => c[1])).toEqual([10_000, 10_000]);
      } finally {
        config.requestTimeoutMs = configured;
      }
    });

    it('promises a retry, not a refusal, when an empty answer left no time for the CDX check', async () => {
      vi.useFakeTimers();
      fetchWithTimeout.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 56_000);
        return availability({ archived_snapshots: {} });
      });

      const err = (await lookup().catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({
        reason: 'cdx_unavailable',
        recovery: { hint: expect.stringMatching(/^Retry later, or list nearby captures/) },
      });
      expect(err.data).not.toHaveProperty('retryable');
    });
  });
});

describe('WaybackService service-thrown reasons carry the caller’s recovery hint', () => {
  const closestCallers = [
    ['ia_find_snapshots', iaFindSnapshots.errors],
    ['ia_get_snapshot', iaGetSnapshot.errors],
  ] as const;

  it('declares different no_snapshot_available hints on the two calling tools', () => {
    expect(declaredRecovery(iaFindSnapshots.errors, 'no_snapshot_available')).not.toBe(
      declaredRecovery(iaGetSnapshot.errors, 'no_snapshot_available'),
    );
  });

  describe.each(closestCallers)('findClosest under the %s contract', (_name, errors) => {
    beforeEach(routeReplayUnavailable);
    const hint = declaredRecovery(errors, 'no_snapshot_available');

    it('forwards the hint when neither the Availability API nor CDX has a capture', async () => {
      fetchWithTimeout
        .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
        .mockResolvedValueOnce(cdxClosest());

      await expect(
        buildService().findClosest('example.com', '19900101', createMockContext({ errors })),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'No snapshot available for example.com near 19900101.',
        data: {
          reason: 'no_snapshot_available',
          url: 'example.com',
          timestamp: '19900101',
          recovery: { hint },
        },
      });
    });

    it('forwards the hint when CDX answers with an empty body', async () => {
      fetchWithTimeout
        .mockResolvedValueOnce(availability({ archived_snapshots: {} }))
        .mockResolvedValueOnce(cdxText('[]'));

      await expect(
        buildService().findClosest('example.com', '19900101', createMockContext({ errors })),
      ).rejects.toMatchObject({ data: { reason: 'no_snapshot_available', recovery: { hint } } });
    });

    it('forwards the hint when the only Availability URL is not a Wayback replay URL', async () => {
      fetchWithTimeout
        .mockResolvedValueOnce(
          availability({
            archived_snapshots: {
              closest: {
                url: 'https://evil.example/x',
                timestamp: '20200101000000',
                status: '200',
              },
            },
          }),
        )
        .mockResolvedValueOnce(cdxClosest());

      await expect(
        buildService().findClosest('example.com', '2020', createMockContext({ errors })),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'no_snapshot_available',
          url: 'example.com',
          timestamp: '2020',
          recovery: { hint },
        },
      });
    });
  });

  describe('fetchHistory under the ia_find_snapshots contract', () => {
    const errors = iaFindSnapshots.errors;
    const hint = declaredRecovery(errors, 'cdx_unavailable');

    it('forwards the hint when CDX answers with an HTML page', async () => {
      fetchWithTimeout.mockResolvedValueOnce(cdxText('<!DOCTYPE html><html><body>busy</body>'));

      await expect(
        buildService().fetchHistory({ url: 'example.com' }, createMockContext({ errors })),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'CDX API returned HTML — likely overloaded.',
        data: { reason: 'cdx_unavailable', recovery: { hint } },
      });
    });

    it('forwards the hint when the CDX body is unparseable', async () => {
      fetchWithTimeout.mockResolvedValueOnce(cdxText('[["timestamp"'));

      await expect(
        buildService().fetchHistory({ url: 'example.com' }, createMockContext({ errors })),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'CDX API returned unparseable response.',
        data: { reason: 'cdx_unavailable', recovery: { hint } },
      });
    });

    it('keeps the hint on the error the real retry loop surfaces after exhaustion', async () => {
      retryMode.real = true;
      vi.useFakeTimers();
      fetchWithTimeout.mockImplementation(() =>
        Promise.resolve(cdxText('<html><body>overloaded</body></html>')),
      );

      const pending = buildService()
        .fetchHistory({ url: 'example.com' }, createMockContext({ errors }))
        .catch((err: unknown) => err);
      await vi.runAllTimersAsync();

      expect(await pending).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'cdx_unavailable', retryAttempts: 4, recovery: { hint } },
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
    });
  });

  describe('findClosest replay-first and findLatestAvailable (#111)', () => {
    it('findLatestAvailable queries Availability without touching the replay and omits notice', async () => {
      fetchWithTimeout.mockResolvedValueOnce(
        availability({
          archived_snapshots: {
            closest: {
              url: 'http://web.archive.org/web/20250527224418/https://example.com/',
              timestamp: '20250527224418',
              status: '200',
              available: true,
            },
          },
        }),
      );

      const ctx = createMockContext({ errors: iaGetSnapshot.errors });
      const result = await buildService().findLatestAvailable('https://example.com/', ctx);

      expect(result).toStrictEqual({
        snapshotUrl: 'https://web.archive.org/web/20250527224418/https://example.com/',
        timestamp: '20250527224418',
        status: '200',
      });
      expect(replayHttp.calls).toHaveLength(0);
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(requestedUrl(0).searchParams.has('timestamp')).toBe(false);
    });

    it('findClosest propagates caller abort and FetchSignalTimeout from the replay HEAD without falling back', async () => {
      replayHttp.route({
        match: () => true,
        respond: (req) =>
          new Promise((_, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason));
          }),
      });

      const caller = new AbortController();
      const callerCtx = createMockContext({
        errors: iaFindSnapshots.errors,
        signal: caller.signal,
      });
      const pendingCaller = buildService().findClosest('https://example.com/', '2020', callerCtx);
      caller.abort(new Error('stopped'));
      await expect(pendingCaller).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        data: { errorSource: 'FetchAborted' },
      });

      const deadline = new AbortController();
      const deadlineCtx = createMockContext({
        errors: iaFindSnapshots.errors,
        signal: deadline.signal,
      });
      const pendingDeadline = buildService().findClosest(
        'https://example.com/',
        '2020',
        deadlineCtx,
      );
      deadline.abort(new DOMException('caller timed out', 'TimeoutError'));
      await expect(pendingDeadline).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { errorSource: 'FetchSignalTimeout' },
      });
      expect(fetchWithTimeout).not.toHaveBeenCalled();
    });

    it('findClosest falls back on a 200 direct short-URL answer whose Memento-Datetime is unparseable', async () => {
      replayHttp.route({
        match: () => true,
        respond: () =>
          new Response(null, { status: 200, headers: { 'memento-datetime': 'not-a-date' } }),
      });
      fetchWithTimeout.mockResolvedValueOnce(
        availability({
          archived_snapshots: {
            closest: {
              url: 'http://web.archive.org/web/20200101120000/https://example.com/',
              timestamp: '20200101120000',
              status: '200',
            },
          },
        }),
      );

      const result = await buildService().findClosest(
        'https://example.com/',
        '20200101',
        createMockContext({ errors: iaFindSnapshots.errors }),
      );
      expect(result).toStrictEqual({
        snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com/',
        timestamp: '20200101120000',
        status: '200',
        notice: FALLBACK_NOTICE,
      });
    });

    it('findClosest returns an archived 304 carrying Memento-Datetime immediately without falling back', async () => {
      const target = 'https://web.archive.org/web/20200101120000/https://example.com/';
      replayHttp.route({
        match: target,
        respond: () =>
          new Response(null, {
            status: 304,
            headers: { 'memento-datetime': 'Wed, 01 Jan 2020 12:00:00 GMT' },
          }),
      });

      const result = await buildService().findClosest(
        'https://example.com/',
        '20200101120000',
        createMockContext({ errors: iaFindSnapshots.errors }),
      );
      expect(result).toStrictEqual({
        snapshotUrl: target,
        timestamp: '20200101120000',
        status: '304',
      });
      expect(fetchWithTimeout).not.toHaveBeenCalled();
    });

    it.each([
      ['AbortError', JsonRpcErrorCode.RequestCancelled, 'FetchAborted'],
      ['TimeoutError', JsonRpcErrorCode.Timeout, 'FetchSignalTimeout'],
    ] as const)(
      'fetchReplay surfaces caller %s triggered during non-2xx body cancel as %s instead of FetchHttpError',
      async (kind, expectedCode, expectedSource) => {
        const ac = new AbortController();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('not found'));
          },
          cancel() {
            ac.abort(new DOMException(`caller ${kind}`, kind));
          },
        });
        replayHttp.route({
          match: () => true,
          respond: () => new Response(stream, { status: 404 }),
        });

        const ctx = createMockContext({ signal: ac.signal, errors: iaGetSnapshot.errors });
        const svc = new WaybackService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          {} as StorageService,
        );
        await expect(
          svc.fetchContent(
            'https://web.archive.org/web/20200101120000/https://example.com/',
            ctx,
            startCallDeadline(ac.signal),
            { asArchived: true },
          ),
        ).rejects.toMatchObject({
          code: expectedCode,
          data: { errorSource: expectedSource },
        });
      },
    );

    it('fetchReplay defers timeout unref until withBodyDeadline takes ownership of a streamed response', async () => {
      const unrefSpy = vi.fn();
      const realSetTimeout = globalThis.setTimeout;
      let releaseFetch!: (res: Response) => void;
      const pendingFetch = new Promise<Response>((resolve) => {
        releaseFetch = resolve;
      });
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = realSetTimeout(fn, ms, ...args);
        if (ms === getServerConfig().requestTimeoutMs) {
          handle.unref = () => {
            unrefSpy();
            return handle;
          };
        }
        return handle;
      }) as typeof globalThis.setTimeout);

      try {
        replayHttp.route({ match: () => true, respond: () => pendingFetch });
        const ac = new AbortController();
        const ctx = createMockContext({ signal: ac.signal, errors: iaGetSnapshot.errors });
        const svc = new WaybackService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          {} as StorageService,
        );
        const call = svc.fetchContent(
          'https://web.archive.org/web/20200101120000/https://example.com/',
          ctx,
          startCallDeadline(ac.signal),
          { asArchived: true },
        );
        await Promise.resolve();
        expect(unrefSpy).not.toHaveBeenCalled();

        releaseFetch(
          new Response('<p>ok</p>', {
            status: 200,
            headers: {
              'content-type': 'text/html',
              'memento-datetime': 'Wed, 01 Jan 2020 12:00:00 GMT',
            },
          }),
        );
        const content = await call;
        expect(content.text).toBe('ok');
        expect(unrefSpy).toHaveBeenCalledTimes(1);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    it('findClosest names the Wayback replay rather than Availability when the call deadline expires during probeReplay', async () => {
      vi.useFakeTimers();
      try {
        replayHttp.route({
          match: () => true,
          respond: (req) =>
            new Promise((_, reject) => {
              req.signal.addEventListener('abort', () => reject(req.signal.reason));
            }),
        });
        const ac = new AbortController();
        const ctx = createMockContext({ signal: ac.signal, errors: iaFindSnapshots.errors });
        vi.setSystemTime(0);
        const deadline = {
          budgetSeconds: 55,
          requestTimeoutMs: 55_000,
          remainingMs: () => Math.max(0, 55_000 - Date.now()),
          nextTimeoutMs: () => Math.max(0, 55_000 - Date.now()),
          assertTimeLeft() {
            if (55_000 - Date.now() <= 1) {
              throw new McpError(JsonRpcErrorCode.Timeout, 'expired', {
                reason: 'retry_deadline_exceeded',
              });
            }
          },
          isExpiry(err: unknown) {
            return (
              err instanceof McpError &&
              (err.data?.errorSource === 'FetchTimeout' ||
                err.data?.reason === 'retry_deadline_exceeded')
            );
          },
        };
        const svc = new WaybackService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          {} as StorageService,
        );
        const pending = svc
          .findClosest('https://example.com/', '20200101', ctx, deadline)
          .catch((err: unknown) => err);
        await vi.advanceTimersByTimeAsync(55_000);
        const err = await pending;
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'availability_unavailable' },
        });
        expect((err as McpError).message).toContain('Wayback replay');
        expect((err as McpError).message).not.toContain('Availability API did not answer');
        expect(fetchWithTimeout).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('findClosest maps a short-URL archived 403/410/451 with unparseable Memento-Datetime as 404 without NOT_SERVED_HINT', async () => {
      for (const status of [403, 410, 451]) {
        replayHttp.reset();
        replayHttp.route({
          match: 'https://web.archive.org/web/2020/https://example.com/',
          respond: () =>
            new Response(null, { status, headers: { 'memento-datetime': 'bad-date' } }),
        });
        const ctx = createMockContext({ errors: iaFindSnapshots.errors });
        const err = await buildService()
          .findClosest('https://example.com/', '2020', ctx)
          .catch((e: unknown) => e);
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'no_snapshot_available' },
        });
        expect((err as McpError).message).not.toContain('does not serve');
        expect((err as McpError).data?.recovery).not.toMatchObject({
          hint: expect.stringContaining('excluded'),
        });
      }
    });
  });
});

describe('queryCdx percent-encodes * as %2A in outbound CDX query strings (#137)', () => {
  it.each([
    ['directory prefix /*', 'https://www.epa.gov/climate-change/*', 'urlkey'],
    ['broad prefix *', 'https://www.nps.gov/yose/learn*', 'urlkey'],
    ['domain wildcard *.', '*.example.com', 'urlkey'],
    ['literal mid-URL *', 'https://example.com/a*b', 'timestamp:8'],
  ] as const)(
    'encodes every * as %2A in raw URL and filter regexes for %s while decoding unchanged',
    async (_label, targetUrl, collapse) => {
      fetchWithTimeout.mockResolvedValueOnce(cdxResponse([CDX_HEADER, capture('20200101000000')]));

      await buildService().fetchHistory(
        {
          url: targetUrl,
          collapse,
          statusFilter: '200',
          mimetypeFilter: 'text/html',
          limit: 5,
        },
        createMockContext({ errors: iaFindSnapshots.errors }),
      );

      const rawUrl = fetchWithTimeout.mock.calls[0]?.[0] as string;
      const queryPart = rawUrl.slice(rawUrl.indexOf('?') + 1);
      expect(queryPart).not.toContain('*');
      expect(queryPart).toContain('%2A');
      const parsed = new URL(rawUrl);
      expect(parsed.searchParams.get('url')).toBe(targetUrl);
    },
  );
});

describe('exact-URL revisit resolution in fetchHistory (#136)', () => {
  const P1 = 'https://www.irs.gov/pub/irs-pdf/p1.pdf';
  const D_PDF = 'IT65GEMZULF5YK2C5KS5Q2WE2QRLO7UM';

  it('returns the latest revisit capture with resolved statuscode "200" in 1 CDX request for the p1.pdf repro', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([
        CDX_HEADER,
        ['20261218023517', '-', 'warc/revisit', P1, D_PDF, '953'],
        ['20261212011551', '200', 'application/pdf', P1, D_PDF, '276543'],
        ['20261201043028', '-', 'warc/revisit', P1, D_PDF, '957'],
        ['20261111164228', '200', 'application/pdf', P1, D_PDF, '276542'],
        [],
        [RESUME_KEY],
      ]),
    );

    const result = await buildService().fetchHistory(
      { url: P1, order: 'newest', to: '20261219', statusFilter: '200', limit: 1 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );

    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(requestedUrl(0).searchParams.getAll('filter')).toEqual(['statuscode:(200|-)']);
    expect(result.records).toEqual([
      {
        timestamp: '20261218023517',
        statuscode: '200',
        mimetype: 'warc/revisit',
        original: P1,
        digest: D_PDF,
        length: '953',
      },
    ]);
    expect(result.resumeKey).toMatch(/^ia-history-v1\//);
    expect(result.notice).toBeUndefined();
  });

  it('reuses settled digests across repeat rounds and excludes only confirmed mismatches before collapse', async () => {
    const D_EMPTY = '3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ';
    const D_301 = 'REDIRECTDIGEST000000000000000001';
    const D_MISSING = 'MISSINGDIGEST0000000000000000002';
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, D_PDF, '953'],
          ['20261217000000', '-', 'warc/revisit', P1, D_301, '512'],
          ['20261216000000', '-', 'warc/revisit', P1, D_EMPTY, '512'],
          ['20261215000000', '-', 'warc/revisit', P1, D_MISSING, '512'],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20261212011551', P1, '200', 'application/pdf', D_PDF],
          ['20261110000000', P1, '301', 'text/html', D_301],
          ['20261019060338', P1, '302', 'unk', D_EMPTY],
          ['20261018060338', P1, '301', 'text/plain', D_EMPTY],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, D_PDF, '953'],
          ['20261216000000', '-', 'warc/revisit', P1, D_EMPTY, '512'],
          ['20261215000000', '-', 'warc/revisit', P1, D_MISSING, '512'],
        ]),
      )
      .mockResolvedValueOnce(cdxResponse([]));

    const result = await buildService().fetchHistory(
      {
        url: P1,
        order: 'newest',
        from: '20261215',
        to: '20261219',
        statusFilter: '200',
        mimetypeFilter: 'application/pdf',
        limit: 5,
      },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );

    // Round 0 primary + Round 0 follow-up (settles D_PDF, D_301, D_EMPTY, D_MISSING)
    // + Round 1 primary (!digest:D_301; reuses settled cache with 0 follow-ups) + originals recovery.
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
    expect(requestedUrl(3).searchParams.getAll('filter')).toEqual([
      'statuscode:200',
      'mimetype:(?i)application/pdf(?:$|;)',
    ]);
    expect(
      requestedUrl(2)
        .searchParams.getAll('filter')
        .filter((f) => f.startsWith('!digest:')),
    ).toEqual([`!digest:${D_301}`]);
    const followUpParams = requestedUrl(1).searchParams;
    expect(followUpParams.get('fl')).toBe('timestamp,original,statuscode,mimetype,digest');
    expect(followUpParams.has('from')).toBe(false);
    expect(followUpParams.has('to')).toBe(false);
    expect(followUpParams.has('collapse')).toBe(false);
    expect(followUpParams.getAll('filter')).toEqual([
      `digest:(${D_PDF}|${D_301}|${D_EMPTY}|${D_MISSING})`,
      '!statuscode:-',
    ]);
    expect(result.records).toEqual([
      {
        timestamp: '20261218023517',
        statuscode: '200',
        mimetype: 'warc/revisit',
        original: P1,
        digest: D_PDF,
        length: '953',
      },
    ]);
    // D_301 is a clean non-match; D_EMPTY (multi-status) and D_MISSING count as 2 unresolved.
    expect(result.notice).toBe(
      '2 revisit captures could not be resolved against the filter (missing or ambiguous original capture metadata) and were omitted. The time grouping may hide matching captures behind omitted revisits. Narrow the date range or try collapse "timestamp:14".',
    );
  });

  it('preserves mimetype_filter "warc/revisit" without resolving its type away, both alone and with status_filter', async () => {
    // Alone: no revisit resolution, no over-fetch, verbatim warc/revisit filter.
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([CDX_HEADER, ['20261218023517', '-', 'warc/revisit', P1, D_PDF, '953']]),
    );
    const alone = await buildService().fetchHistory(
      { url: P1, mimetypeFilter: 'warc/revisit', limit: 2 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(requestedUrl(0).searchParams.getAll('filter')).toEqual([
      'mimetype:(?i)warc/revisit(?:$|;)',
    ]);
    expect(requestedUrl(0).searchParams.get('limit')).toBe('3');
    expect(alone.records[0]).toMatchObject({ statuscode: '-', mimetype: 'warc/revisit' });

    // With status_filter "200": resolves status via follow-up while keeping mimetype "warc/revisit".
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, ['20261218023517', '-', 'warc/revisit', P1, D_PDF, '953']]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20261212011551', P1, '200', 'application/pdf', D_PDF],
        ]),
      );
    const withStatus = await buildService().fetchHistory(
      { url: P1, statusFilter: '200', mimetypeFilter: 'warc/revisit', limit: 2 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
    expect(requestedUrl(1).searchParams.getAll('filter')).toEqual([
      'statuscode:(200|-)',
      'mimetype:(?i)warc/revisit(?:$|;)',
    ]);
    expect(withStatus.records).toEqual([
      expect.objectContaining({
        timestamp: '20261218023517',
        statuscode: '200',
        mimetype: 'warc/revisit',
      }),
    ]);
  });

  it('caps follow-up digests at 30 and counts overflow digests as unresolved in notice', async () => {
    const revisitRows = Array.from({ length: 32 }, (_, i) => [
      `202601010000${String(i + 10).padStart(2, '0')}`,
      '-',
      'warc/revisit',
      P1,
      `DIGEST_${String(i).padStart(2, '0')}`,
      '500',
    ]);
    fetchWithTimeout
      .mockResolvedValueOnce(cdxResponse([CDX_HEADER, ...revisitRows]))
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20250101000000', P1, '200', 'application/pdf', 'DIGEST_00'],
        ]),
      )
      .mockResolvedValueOnce(cdxResponse([]));

    const result = await buildService().fetchHistory(
      { url: P1, statusFilter: '200', limit: 50 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );

    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
    expect(requestedUrl(2).searchParams.getAll('filter')).toEqual(['statuscode:200']);
    const digestFilter = requestedUrl(1)
      .searchParams.getAll('filter')
      .find((f) => f.startsWith('digest:'))!;
    expect(digestFilter.split('|')).toHaveLength(30);
    expect(digestFilter).not.toContain('DIGEST_30');
    expect(digestFilter).not.toContain('DIGEST_31');
    expect(result.records).toHaveLength(1);
    expect(result.notice).toContain('31 revisit captures could not be resolved');
    expect(result.notice).toContain('per-page digest lookup cap was reached');
  });

  it('degrades transient follow-up failures to unresolved with notice while rethrowing caller cancellation', async () => {
    // Transient 429 on follow-up: keep already-verified non-revisit row and disclose omitted revisit.
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, 'D_UNKNOWN', '953'],
          ['20261212011551', '200', 'application/pdf', P1, D_PDF, '276543'],
        ]),
      )
      .mockRejectedValueOnce(await upstreamError(429));

    const degraded = await buildService().fetchHistory(
      { url: P1, statusFilter: '200', limit: 5 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(degraded.records.map((r) => r.timestamp)).toEqual(['20261212011551']);
    expect(degraded.notice).toBe(
      '1 revisit capture could not be resolved against the filter (the digest lookup failed) and was omitted. The time grouping may hide matching captures behind omitted revisits. Narrow the date range or try collapse "timestamp:14". CDX API returned HTTP 429 (rate limited). Please wait several minutes before retrying.',
    );

    // Caller cancellation during follow-up: must propagate, never degrade.
    const controller = new AbortController();
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, ['20261218023517', '-', 'warc/revisit', P1, 'D_UNKNOWN', '953']]),
      )
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(requestCancelled('aborted'));
      });

    await expect(
      buildService().fetchHistory(
        { url: P1, statusFilter: '200', limit: 5 },
        createMockContext({ errors: iaFindSnapshots.errors, signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('preserves typed cancellation during the original-only recovery', async () => {
    const controller = new AbortController();
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, ['20261218023517', '-', 'warc/revisit', P1, 'UNKNOWN', '953']]),
      )
      .mockResolvedValueOnce(cdxResponse([]))
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(requestCancelled('aborted'));
      });
    await expect(
      buildService().fetchHistory(
        { url: P1, statusFilter: '200' },
        createMockContext({ errors: iaFindSnapshots.errors, signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(requestedUrl(2).searchParams.getAll('filter')).toEqual(['statuscode:200']);
  });

  it('uses only the primary prefix and key when storage fails with a recovered lookahead', async () => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    vi.spyOn(ctx.state, 'set').mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'store down'),
    );
    const revisit = (day: string) => [
      `202612${day}000000`,
      '-',
      'warc/revisit',
      P1,
      'UNKNOWN',
      '953',
    ];
    const original = (day: string) => [
      `202612${day}010000`,
      '200',
      'application/pdf',
      P1,
      D_PDF,
      '400',
    ];
    fetchWithTimeout
      .mockResolvedValueOnce(cdxResponse([CDX_HEADER, revisit('15'), revisit('16'), revisit('17')]))
      .mockResolvedValueOnce(cdxResponse([]))
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, original('16'), original('17'), [], ['OTHER']]),
      )
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, revisit('15'), revisit('16'), [], ['PRIMARY']]),
      );
    const result = await buildService().fetchHistory(
      { url: P1, statusFilter: '200', limit: 1 },
      ctx,
    );
    expect(result.records.map((row) => row.timestamp)).toEqual(['20261216010000']);
    expect(result.resumeKey).toBe('PRIMARY');
    expect(result.notice).toContain('may hide matching captures');
    expect(requestedUrl(3).searchParams.get('limit')).toBe('2');
    expect(requestedUrl(3).searchParams.getAll('filter')).toEqual(['statuscode:(200|-)']);
  });

  it('resumes a raw key by timestamp only for the originals listing', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, 'X', '953'],
          [],
          ['NEXT'],
        ]),
      )
      .mockResolvedValueOnce(cdxResponse([]))
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218021000', '200', 'application/pdf', P1, D_PDF, '400'],
          [],
          ['OTHER'],
        ]),
      );
    const result = await buildService().fetchHistory(
      { url: P1, mimetypeFilter: 'application/pdf', order: 'newest', limit: 1, resumeKey: 'RAW' },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(result.records.map((row) => row.timestamp)).toEqual(['20261218021000']);
    expect(result.resumeKey).toBe('NEXT');
    expect(requestedUrl(0).searchParams.get('resumeKey')).toBe('RAW');
    const plain = requestedUrl(2).searchParams;
    expect(plain.has('resumeKey')).toBe(false);
    expect(plain.get('to')).toBe('20261218023517');
    expect(plain.get('sort')).toBe('reverse');
    expect(plain.getAll('filter')).toEqual(['mimetype:(?i)application/pdf(?:$|;)']);
  });

  it('preserves typed cancellation during the replacement listing', async () => {
    const controller = new AbortController();
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, ['20261218023517', '-', 'warc/revisit', P1, 'D_301', '500']]),
      )
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, ['20261001000000', '301', 'text/html', P1, 'D_301', '90']]),
      )
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(requestCancelled('aborted'));
      });
    await expect(
      buildService().fetchHistory(
        { url: P1, statusFilter: '200' },
        createMockContext({ errors: iaFindSnapshots.errors, signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('preserves continuation when all rows drop on a page with a CDX resumeKey and continues cleanly on resume_key alone', async () => {
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const svc = buildService();
    fetchWithTimeout
      // Page 1: only a 301-revisit row + CDX resumeKey
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, 'D_301', '500'],
          [],
          ['CDX_KEY_NEXT'],
        ]),
      )
      // Follow-up for D_301 -> 301 (clean mismatch, dropped)
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20261001000000', P1, '301', 'text/html', 'D_301'],
        ]),
      )
      // Repeating without the redirect still yields a short page with a continuation.
      .mockResolvedValueOnce(cdxResponse([CDX_HEADER, [], ['CDX_KEY_NEXT']]))
      // Page 2 via stored server cursor: resumes from CDX_KEY_NEXT with bound status_filter
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261212011551', '200', 'application/pdf', P1, D_PDF, '276543'],
        ]),
      );

    const first = await svc.fetchHistory({ url: P1, statusFilter: '200', limit: 1 }, ctx);
    expect(first.records).toEqual([]);
    expect(first.resumeKey).toMatch(/^ia-history-v1\//);
    expect(first.notice).toContain('can omit captures');

    const second = await svc.fetchHistory({ url: P1, limit: 1, resumeKey: first.resumeKey }, ctx);
    expect(second.records.map((r) => r.timestamp)).toEqual(['20261212011551']);
    expect(second.resumeKey).toBeUndefined();
    expect(requestedUrl(2).searchParams.getAll('filter')).toContain('!digest:D_301');
    expect(requestedUrl(3).searchParams.get('resumeKey')).toBe('CDX_KEY_NEXT');
    expect(requestedUrl(3).searchParams.getAll('filter')).toEqual(['statuscode:(200|-)']);
  });

  it('counts raw pre-lookahead rows at lookahead.timestamp for digestResume and recovers storage fallback at raw lookaheadRawIndex', async () => {
    const SECOND = '20261218023517';
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const svc = buildService();
    // At SECOND: kept A (200), dropped revisit BAD (301), lookahead B (200).
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          [SECOND, '200', 'application/pdf', P1, 'D_A', '100'],
          [SECOND, '-', 'warc/revisit', P1, 'D_BAD', '50'],
          [SECOND, '200', 'application/pdf', P1, 'D_B', '100'],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20260101000000', P1, '301', 'text/html', 'D_BAD'],
        ]),
      );

    const page1 = await svc.fetchHistory(
      { url: P1, collapse: 'digest', statusFilter: '200', limit: 1 },
      ctx,
    );
    expect(page1.records.map((r) => r.digest)).toEqual(['D_A']);
    // 2 raw rows at SECOND preceded lookahead D_B (D_A + dropped D_BAD).
    expect(await ctx.state.get(page1.resumeKey!)).toMatchObject({
      nextTimestamp: SECOND,
      digestResume: { digest: 'D_B', returned: 2 },
    });

    // Storage outage fallback on the same shape must re-query at raw lookaheadRawIndex (2, not 1).
    const outageCtx = createMockContext({ errors: iaFindSnapshots.errors });
    vi.spyOn(outageCtx.state, 'set').mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'store down'),
    );
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          [SECOND, '200', 'application/pdf', P1, 'D_A', '100'],
          [SECOND, '-', 'warc/revisit', P1, 'D_BAD', '50'],
          [SECOND, '200', 'application/pdf', P1, 'D_B', '100'],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20260101000000', P1, '301', 'text/html', 'D_BAD'],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          [SECOND, '200', 'application/pdf', P1, 'D_A', '100'],
          [SECOND, '-', 'warc/revisit', P1, 'D_BAD', '50'],
          [],
          ['RECOVERED_KEY'],
        ]),
      );

    const fallback = await svc.fetchHistory(
      { url: P1, collapse: 'digest', statusFilter: '200', limit: 1 },
      outageCtx,
    );
    expect(fallback.records.map((r) => r.digest)).toEqual(['D_A']);
    expect(fallback.resumeKey).toBe('RECOVERED_KEY');
    expect(requestedUrl(4).searchParams.get('limit')).toBe('2');
  });

  it('notes original-capture-only coverage on exact-URL collapse "urlkey" when filtered, keeping original filters', async () => {
    fetchWithTimeout.mockResolvedValueOnce(
      cdxResponse([
        [...CDX_HEADER, 'endtimestamp', 'groupcount', 'uniqcount'],
        [
          '20160101000000',
          '200',
          'application/pdf',
          P1,
          D_PDF,
          '276543',
          '20261212011551',
          '346',
          '10',
        ],
      ]),
    );

    const result = await buildService().fetchHistory(
      { url: P1, collapse: 'urlkey', statusFilter: '200', limit: 5 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );

    expect(requestedUrl(0).searchParams.getAll('filter')).toEqual(['statuscode:200']);
    expect(requestedUrl(0).searchParams.get('limit')).toBe('6');
    expect(result.notice).toContain('Filtered urlkey listings match original captures only');
  });

  it('routes empty-body digest 3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ through unfiltered follow-up even when a 200 row is on-page', async () => {
    const EMPTY_DIGEST = '3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ';
    // Case 1: filtered page has an empty-body 200 + revisit, while off-page history also has an empty-body 301.
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, EMPTY_DIGEST, '500'],
          ['20261212011551', '200', 'text/html', P1, EMPTY_DIGEST, '400'],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20261212011551', P1, '200', 'text/html', EMPTY_DIGEST],
          ['20261101000000', P1, '301', 'unk', EMPTY_DIGEST],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([CDX_HEADER, ['20261212011551', '200', 'text/html', P1, EMPTY_DIGEST, '400']]),
      );

    const ambiguous = await buildService().fetchHistory(
      { url: P1, order: 'newest', statusFilter: '200', limit: 5 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
    expect(requestedUrl(2).searchParams.getAll('filter')).toEqual(['statuscode:200']);
    expect(ambiguous.records.map((r) => r.timestamp)).toEqual(['20261212011551']);
    expect(ambiguous.notice).toContain('1 revisit');

    // Case 2: unfiltered follow-up confirms all empty-body captures are 200 → revisit is admitted cleanly.
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, EMPTY_DIGEST, '500'],
          ['20261212011551', '200', 'text/html', P1, EMPTY_DIGEST, '400'],
        ]),
      )
      .mockResolvedValueOnce(
        cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20261212011551', P1, '200', 'text/html', EMPTY_DIGEST],
        ]),
      );

    const unique200 = await buildService().fetchHistory(
      { url: P1, order: 'newest', statusFilter: '200', limit: 5 },
      createMockContext({ errors: iaFindSnapshots.errors }),
    );
    expect(fetchWithTimeout).toHaveBeenCalledTimes(5);
    expect(unique200.records.map((r) => [r.timestamp, r.statuscode])).toEqual([
      ['20261218023517', '200'],
      ['20261212011551', '200'],
    ]);
    expect(unique200.notice).toBeUndefined();
  });

  it('findClosest falls back on wayback_busy when remainingMs() > 2 except on wait_elapsed sheds (#163)', async () => {
    const busyQueueFull = new McpError(JsonRpcErrorCode.RateLimited, 'busy', {
      reason: 'wayback_busy',
      retryAfter: 5,
    });
    const busyWaitElapsed = new McpError(
      JsonRpcErrorCode.RateLimited,
      'busy',
      { reason: 'wayback_busy', retryAfter: 55 },
      {
        cause: new McpError(JsonRpcErrorCode.RateLimited, 'shed', {
          reason: 'pacer_shed',
          shedKind: 'wait_elapsed',
          retryAfter: 55,
        }),
      },
    );

    const svc = new WaybackService(
      { mcpServerVersion: '0.0.0-test' } as AppConfig,
      {} as StorageService,
    );
    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const makeDeadline = (leftMs: number) => ({
      budgetSeconds: 55,
      requestTimeoutMs: 30_000,
      remainingMs: () => leftMs,
      nextTimeoutMs: () => Math.min(30_000, leftMs),
      assertTimeLeft() {},
      isExpiry: () => false,
    });

    // 1) wayback_busy with 5000 ms left -> falls back to Availability.
    replayHttp.route({ match: () => true, respond: () => Promise.reject(busyQueueFull) });
    fetchWithTimeout.mockResolvedValueOnce(
      availability({
        archived_snapshots: {
          closest: {
            url: 'https://web.archive.org/web/20200101120000/https://example.com/',
            timestamp: '20200101120000',
            status: '200',
          },
        },
      }),
    );
    const ok = await svc.findClosest('https://example.com/', '20200101', ctx, makeDeadline(5_000));
    expect(ok).toMatchObject({ timestamp: '20200101120000', notice: FALLBACK_NOTICE });

    // 2) wayback_busy with remainingMs() <= 2 -> does NOT call Availability, rethrows wayback_busy.
    fetchWithTimeout.mockClear();
    await expect(
      svc.findClosest('https://example.com/', '20200101', ctx, makeDeadline(2)),
    ).rejects.toBe(busyQueueFull);
    expect(fetchWithTimeout).not.toHaveBeenCalled();

    // 3) wayback_busy caused by wait_elapsed even with >2 ms -> does NOT call Availability.
    replayHttp.reset();
    replayHttp.route({ match: () => true, respond: () => Promise.reject(busyWaitElapsed) });
    await expect(
      svc.findClosest('https://example.com/', '20200101', ctx, makeDeadline(5_000)),
    ).rejects.toBe(busyWaitElapsed);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('stops extra capped rescue/settlement lookups cleanly when deadline is spent without excluding unsettled digests (#162)', async () => {
    const D_HEAVY = 'D_DEADLINE_HEAVY_000000000000001';
    const D_STARVED = 'D_DEADLINE_STARVED_0000000000002';
    let remaining = 10_000;
    const deadline = {
      budgetSeconds: 55,
      requestTimeoutMs: 30_000,
      remainingMs: () => remaining,
      nextTimeoutMs: () => remaining,
      assertTimeLeft() {},
      isExpiry: () => false,
    };
    fetchWithTimeout
      .mockResolvedValueOnce(
        cdxResponse([
          CDX_HEADER,
          ['20261218023517', '-', 'warc/revisit', P1, D_HEAVY, '500'],
          ['20261217023517', '-', 'warc/revisit', P1, D_STARVED, '500'],
          ['20261212011551', '200', 'application/pdf', P1, D_PDF, '276543'],
        ]),
      )
      .mockImplementationOnce(async () => {
        remaining = 1;
        return cdxResponse([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ...Array.from({ length: 1000 }, (_, i) => [
            `20200101${String(i).padStart(6, '0')}`,
            P1,
            '301',
            'text/html',
            D_HEAVY,
          ]),
        ]);
      });

    const svc = new WaybackService(
      { mcpServerVersion: '0.0.0-test' } as AppConfig,
      createInMemoryStorage(),
    );
    const result = await svc.fetchHistory(
      { url: P1, statusFilter: '200', collapse: 'timestamp:14', limit: 5 },
      createMockContext({ errors: iaFindSnapshots.errors }),
      deadline,
    );
    // Only primary + initial capped follow-up ran; zero extra queries past remaining <= 1.
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    expect(result.records.map((r) => r.timestamp)).toEqual(['20261212011551']);
    expect(result.notice).toContain('2 revisit captures could not be resolved');
    expect(result.notice).toContain('the digest lookup reached its row limit');
    expect(result.notice).not.toContain('try collapse "timestamp:14"');
  });
});
