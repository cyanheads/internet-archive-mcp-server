/**
 * @fileoverview The call deadline under a configured IA_REQUEST_TIMEOUT_MS other than the
 * default: at 90 s the deadline rises to it, so one request runs its full timeout and the call
 * still ends by 90 s; at 10 s two whole timeouts fit inside the 55 s deadline, where the
 * Metadata service's one retry after a first timeout, and its stop at a second, stay
 * observable. Real services, `fetchWithTimeout`, and retry loop on a fake clock, with only the
 * HTTP boundary stubbed.
 * @module tests/integration/call-deadline-config.int.test
 */

import '../helpers/immediate-wayback.js';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerAfter, inSequence } from '../helpers/fetch-responders.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const config = vi.hoisted(() => ({ requestTimeoutMs: 30_000 }));
vi.mock('@/config/server-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/server-config.js')>();
  return { ...actual, getServerConfig: () => ({ ...actual.getServerConfig(), ...config }) };
});

import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetItem } from '@/mcp-server/tools/definitions/ia-get-item.tool.js';
import { iaGetText } from '@/mcp-server/tools/definitions/ia-get-text.tool.js';
import { iaSearchFullText } from '@/mcp-server/tools/definitions/ia-search-full-text.tool.js';
import { iaSearchItems } from '@/mcp-server/tools/definitions/ia-search-items.tool.js';
import { initArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { initArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import { initWaybackService } from '@/services/wayback/wayback-service.js';

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

const ID = 'a-volume';
const FILE = 'a-volume_djvu.txt';

/** Unmatched requests throw — no test in this file reaches the network. */
const http = createFetchMock();

const ARCHIVE = 'https://archive.org';
const onPath = (prefix: string) => (r: Request) => {
  const url = new URL(r.url);
  return url.origin === ARCHIVE && url.pathname.startsWith(prefix);
};
const isMetadata = onPath('/metadata/');
const isDownload = onPath('/download/');
const isSearch = onPath('/advancedsearch.php');
const isFullText = (r: Request) =>
  r.url === 'https://be-api.us.archive.org/ia-pub-fts-api' && r.method === 'POST';
const isAvailability = onPath('/wayback/available');
const isReplayHead = (r: Request) =>
  r.url.startsWith('https://web.archive.org/web/') && r.method === 'HEAD';
const isCdx = (r: Request) => r.url.startsWith('https://web.archive.org/cdx/search/cdx?');
const calls = (match: (r: Request) => boolean) => http.calls.filter((c) => match(c.request));
const route = (match: (r: Request) => boolean, respond: FetchMockResponder) =>
  http.route({ match, respond });

/** A text item's metadata: the file list ia_get_text reads, or the whole record ia_get_item reads. */
const MANIFEST: FetchMockResponder = (request) => {
  const files = [{ name: FILE, format: 'DjVuTXT', size: '12' }];
  return request.url === `${ARCHIVE}/metadata/${ID}/files`
    ? Response.json({ result: files })
    : Response.json({ metadata: { identifier: ID, title: 'A Volume', mediatype: 'texts' }, files });
};
const S503 = () => new Response('Service Unavailable', { status: 503 });
const FTS_EMPTY = () =>
  Response.json({ timed_out: false, hits: { total: 0, max_score: null, hits: [] } });

/** Never answers until the request's signal aborts. */
const hang: FetchMockResponder = (request) =>
  new Promise((_, reject) => {
    request.signal.addEventListener('abort', () => reject(request.signal.reason));
  });

const errorOf = (result: ToolResult) =>
  (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;

/** Runs a tool under fake timers to completion, reporting the fake time it took. */
const runTimed = async (run: () => Promise<ToolResult>) => {
  vi.useFakeTimers();
  const start = Date.now();
  const pending = run();
  await vi.runAllTimersAsync();
  const result = await pending;
  return { result, elapsedMs: Date.now() - start };
};

/** Sets IA_REQUEST_TIMEOUT_MS for the tests of one block, with services built under it. */
const withRequestTimeout = (ms: number) => {
  beforeAll(() => {
    config.requestTimeoutMs = ms;
    const appConfig = { mcpServerVersion: '0.0.0-test' } as AppConfig;
    initArchiveMetadataService(appConfig, createInMemoryStorage());
    initArchiveSearchService(appConfig, createInMemoryStorage());
    initWaybackService(appConfig, createInMemoryStorage());
  });
  beforeEach(() => {
    initArchiveSearchService(
      { mcpServerVersion: '0.0.0-test' } as AppConfig,
      createInMemoryStorage(),
    );
  });
};

let random: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  http.install();
});

afterAll(() => {
  http.restore();
});

beforeEach(() => {
  http.reset();
  // Backoff without jitter: exactly 1 s, then 2 s, then 4 s.
  random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  random.mockRestore();
  vi.useRealTimers();
});

describe.each([
  [30_000, 31_000],
  [10_000, 54_000],
  [90_000, 89_000],
])('CDX history with IA_REQUEST_TIMEOUT_MS=%i', (timeoutMs, delayMs) => {
  withRequestTimeout(timeoutMs);
  it('lets the page use the remaining call budget', async () => {
    route(
      isCdx,
      answerAfter(delayMs, () => Response.json([])),
    );
    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaFindSnapshots, { url: 'example.com', mode: 'history' }),
    );
    expect(result.structuredContent).toMatchObject({ snapshots: [] });
    expect(elapsedMs).toBe(delayMs);
    expect(calls(isCdx)).toHaveLength(1);
  });
});

describe('IA_REQUEST_TIMEOUT_MS=90000', () => {
  withRequestTimeout(90_000);

  it('lets one request run past 55 s, up to its own 90 s timeout', async () => {
    route(isMetadata, answerAfter(89_900, MANIFEST));

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaGetItem, { identifier: ID }),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ identifier: ID, title: 'A Volume' });
    expect(elapsedMs).toBe(89_900);
    expect(calls(isMetadata)).toHaveLength(1);
  });

  it('ends ia_get_item at 90 s when its one request runs the whole deadline', async () => {
    route(isMetadata, hang);

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaGetItem, { identifier: ID }),
    );

    expect(elapsedMs).toBe(90_000);
    expect(calls(isMetadata)).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'The Internet Archive Metadata API did not finish within the 90 s call deadline.',
        data: { reason: 'archive_unavailable' },
      },
    });
  });

  it('ends ia_search_items by 90 s when its first answer leaves no time for a backoff', async () => {
    route(isSearch, answerAfter(89_900, S503));

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaSearchItems, { query: 'tesla' }),
    );

    expect(elapsedMs).toBe(89_900);
    expect(calls(isSearch)).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Advanced Search did not finish within the 90 s call deadline.',
        data: { reason: 'search_unavailable' },
      },
    });
    expect(errorOf(result).data).not.toHaveProperty('retryable');
  });

  it('lets ia_search_full_text run up to 90 s and stops after one attempt when it hangs', async () => {
    route(isFullText, answerAfter(89_900, FTS_EMPTY));

    const ok = await runTimed(() => runToolContract(iaSearchFullText, { query: 'smith tower' }));
    expect(ok.result.isError).toBeFalsy();
    expect(ok.elapsedMs).toBe(89_900);
    expect(calls(isFullText)).toHaveLength(1);

    vi.useRealTimers();
    http.reset();
    route(isFullText, hang);

    const timedOut = await runTimed(() =>
      runToolContract(iaSearchFullText, { query: 'smith tower' }),
    );
    expect(timedOut.elapsedMs).toBe(90_000);
    expect(calls(isFullText)).toHaveLength(1);
    expect(errorOf(timedOut.result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Full-Text Search did not finish within the 90 s call deadline.',
      data: { reason: 'search_unavailable' },
    });
  });

  it('lets a 60 s full-text cooldown wait fit under a 90 s call deadline and sheds a 90 s cooldown', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const starts: number[] = [];
    route(
      isFullText,
      inSequence(
        () => {
          starts.push(Date.now() - start);
          return new Response('60s', { status: 429, headers: { 'Retry-After': '60' } });
        },
        () => {
          starts.push(Date.now() - start);
          return FTS_EMPTY();
        },
      ),
    );

    const first = await runToolContract(iaSearchFullText, { query: 'first' });
    expect(errorOf(first).data).toMatchObject({ status: 429, retryAfter: 60 });

    const waited = runToolContract(iaSearchFullText, { query: 'second' });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls(isFullText)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const waitedResult = await waited;
    expect(waitedResult.isError).toBeFalsy();
    expect(starts).toEqual([0, 60_000]);

    // A 90 s cooldown cannot fit inside a 90 s call deadline (90_000 - 90_000 <= 1).
    http.reset();
    route(isFullText, () => new Response('90s', { status: 429, headers: { 'Retry-After': '90' } }));
    await runToolContract(iaSearchFullText, { query: 'trigger-90' });
    const shed = await runToolContract(iaSearchFullText, { query: 'shed-90' });
    expect(calls(isFullText)).toHaveLength(1);
    expect(errorOf(shed)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'search_unavailable',
        retryable: true,
        retryAfter: 90,
        recovery: { hint: expect.stringContaining('Wait 90 seconds') },
      },
    });
    expect(errorOf(shed).data).not.toHaveProperty('status');
  });

  it('ends ia_find_snapshots closest mode at 90 s when its first answer leaves no time for a backoff', async () => {
    route(isReplayHead, S503);
    route(isAvailability, answerAfter(89_900, S503));
    route(isCdx, hang);

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaFindSnapshots, { url: 'nasa.gov', mode: 'closest', timestamp: '20200101' }),
    );

    // The CDX check gets the 100 ms that remain, and the deadline cuts it off.
    expect(elapsedMs).toBe(90_000);
    expect(calls(isReplayHead)).toHaveLength(1);
    expect(calls(isAvailability)).toHaveLength(1);
    expect(calls(isCdx)).toHaveLength(1);
    const message =
      'The closest-capture lookup for nasa.gov near 20200101 did not complete: Availability API returned HTTP 503. The CDX closest-capture check it fell back to did not finish within the 90 s call deadline.';
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message,
      data: { reason: 'availability_unavailable', status: 503 },
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining(`Error: ${message}`) }),
    );
  });
});

describe('IA_REQUEST_TIMEOUT_MS=10000', () => {
  withRequestTimeout(10_000);

  it('gives the metadata request and the download one timeout retry each', async () => {
    route(isMetadata, inSequence(hang, MANIFEST));
    route(
      isDownload,
      inSequence(hang, () => new Response('Chapter one.')),
    );

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaGetText, { identifier: ID }),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ text: 'Chapter one.' });
    expect(calls(isMetadata)).toHaveLength(2);
    expect(calls(isDownload)).toHaveLength(2);
    expect(elapsedMs).toBe(2 * (10_000 + 1_000));
  });

  it('stops at a second whole timeout, with a 5xx between the two', async () => {
    route(isMetadata, inSequence(hang, S503, hang));

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaGetItem, { identifier: ID }),
    );

    expect(calls(isMetadata)).toHaveLength(3);
    expect(elapsedMs).toBe(10_000 + 1_000 + 2_000 + 10_000);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'The Internet Archive Metadata API timed out after 10 s.',
      data: { reason: 'archive_unavailable' },
    });
  });

  it('gives ia_search_full_text the full 55 s call deadline instead of 10 s, with one attempt', async () => {
    route(isFullText, answerAfter(40_000, FTS_EMPTY));

    const ok = await runTimed(() => runToolContract(iaSearchFullText, { query: 'smith tower' }));
    expect(ok.result.isError).toBeFalsy();
    expect(ok.elapsedMs).toBe(40_000);
    expect(calls(isFullText)).toHaveLength(1);

    vi.useRealTimers();
    http.reset();
    route(isFullText, hang);

    const timedOut = await runTimed(() =>
      runToolContract(iaSearchFullText, { query: 'smith tower' }),
    );
    expect(timedOut.elapsedMs).toBe(55_000);
    expect(calls(isFullText)).toHaveLength(1);
    expect(errorOf(timedOut.result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Full-Text Search did not finish within the 55 s call deadline.',
      data: { reason: 'search_unavailable' },
    });
  });
});

describe('IA_REQUEST_TIMEOUT_MS=30000 (default)', () => {
  withRequestTimeout(30_000);

  it('bounds a hung second full-text POST by the time remaining after the first attempt and wait', async () => {
    route(isFullText, inSequence(answerAfter(4_000, S503), hang));
    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaSearchFullText, { query: 'smith' }),
    );
    expect(calls(isFullText)).toHaveLength(2);
    expect(elapsedMs).toBe(55_000);
    expect(errorOf(result).message).toContain('55 s call deadline');
  });

  it('gives ia_search_full_text the full 55 s call deadline instead of 30 s, with one attempt', async () => {
    route(isFullText, answerAfter(45_000, FTS_EMPTY));

    const ok = await runTimed(() => runToolContract(iaSearchFullText, { query: 'smith tower' }));
    expect(ok.result.isError).toBeFalsy();
    expect(ok.elapsedMs).toBe(45_000);
    expect(calls(isFullText)).toHaveLength(1);

    vi.useRealTimers();
    http.reset();
    route(isFullText, hang);

    const timedOut = await runTimed(() =>
      runToolContract(iaSearchFullText, { query: 'smith tower' }),
    );
    expect(timedOut.elapsedMs).toBe(55_000);
    expect(calls(isFullText)).toHaveLength(1);
    expect(errorOf(timedOut.result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Full-Text Search did not finish within the 55 s call deadline.',
      data: { reason: 'search_unavailable' },
    });
  });
});
