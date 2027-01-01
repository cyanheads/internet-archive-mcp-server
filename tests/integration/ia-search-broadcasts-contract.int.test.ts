/**
 * @fileoverview Broadcast search contract at the Archive HTTP boundary.
 * @module tests/integration/ia-search-broadcasts-contract.int.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { iaSearchBroadcasts } from '@/mcp-server/tools/definitions/ia-search-broadcasts.tool.js';
import { initArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import { answerAfter } from '../helpers/fetch-responders.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const http = createFetchMock();
const route = (respond: FetchMockResponder) =>
  http.route({
    match: (req) => {
      const url = new URL(req.url);
      return (
        req.method === 'GET' &&
        url.origin === 'https://archive.org' &&
        url.pathname === '/services/search/beta/page_production/'
      );
    },
    respond,
  });
const run = (options: Record<string, unknown> = {}) =>
  runToolContract(iaSearchBroadcasts, { query: 'news', ...options });
type Result = Awaited<ReturnType<typeof run>>;
const text = (result: Result) =>
  result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
function failure(result: Result, reason: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  const { error } = result.structuredContent as { error: { data: { recovery: { hint: string } } } };
  expect(text(result)).toContain(error.data.recovery.hint);
}
const sent = () => new URL(http.calls[0]!.request.url).searchParams;
const success = (total: number, hits: unknown[] = []) =>
  Response.json({
    response: { header: { succeeded: true, private: 'HIDDEN' }, body: { hits: { total, hits } } },
  });

beforeAll(() => {
  initArchiveSearchService(
    { mcpServerVersion: '0.0.0-test' } as AppConfig,
    createInMemoryStorage(),
  );
  http.install();
});
afterEach(() => {
  http.reset();
  vi.useRealTimers();
});
afterAll(() => http.restore());

it('keeps fractional radio starts and transcript breaks without inventing missing fields', async () => {
  const href = '/details/KDMT?start=2863.059&q=news&scope=standard';
  route(
    success(2, [
      {
        fields: { identifier: 'KDMT', __href__: href },
        highlight: { text: ['not the {{{news}}}\nso.'] },
      },
      { fields: { identifier: 'sparse' } },
    ]),
  );
  const result = await run({ medium: 'radio', rows: 2 });
  expect(result.structuredContent).toMatchObject({
    total_found: 2,
    limit: 2,
    page: 1,
    hits: [
      {
        identifier: 'KDMT',
        start_seconds: 2863.059,
        clip_url: 'https://archive.org/details/KDMT?start=2863.059&q=news&scope=standard',
        snippets: ['not the news\nso.'],
      },
      { identifier: 'sparse', snippets: [] },
    ],
  });
  expect(sent().get('service_backend')).toBe('rcs');
  expect(sent().get('hits_per_page')).toBe('2');
  expect(sent().has('sort')).toBe(false);
  expect(text(result)).toContain('2863.059 seconds');
  expect(text(result)).toContain('not the news\\\nso.');
  expect(JSON.stringify(result)).not.toContain('HIDDEN');
  expect(result.structuredContent).not.toHaveProperty('notice');
});

it('keeps grouped TV filters, clip bounds, repeated identifiers and a short-page notice', async () => {
  const fields = {
    identifier: 'CSPAN',
    title: 'News',
    creator: ['CSPAN'],
    date: '2017',
    start: '107',
    __href__: '/details/CSPAN/start/107/end/167?q=news',
  };
  route(
    success(22, [
      { fields, highlight: { text: ['{{{one}}} {{{', 'two'] } },
      { fields: { identifier: 'CSPAN', start: 0 } },
    ]),
  );
  const result = await run({
    query: '“a b” OR news',
    channel: 'CSPAN',
    date_from: '2017',
    date_to: '2017-02',
    sort: 'date:asc',
    page: 2,
  });
  expect(Object.fromEntries(sent())).toEqual({
    user_query: '("a b" OR news) AND creator:"CSPAN" AND date:[2017-01-01 TO 2017-02-28]',
    service_backend: 'tvs',
    aggregations: 'false',
    hits_per_page: '10',
    page: '2',
    sort: 'date:asc',
  });
  expect(result.structuredContent).toMatchObject({
    total_found: 22,
    next_page: 3,
    notice: expect.stringContaining('fewer'),
    hits: [
      {
        identifier: 'CSPAN',
        channel: ['CSPAN'],
        title: 'News',
        date: '2017',
        start_seconds: 107,
        clip_url: 'https://archive.org/details/CSPAN/start/107/end/167?q=news',
        snippets: ['one {{{', 'two'],
      },
      { identifier: 'CSPAN', start_seconds: 0 },
    ],
  });
  expect(text(result)).toContain('**Next Page:** 3');
  expect(text(result)).toContain('**Start:** 0 seconds');
  expect(text(result)).toContain('fewer');
});

it.each([
  [{ query: '"÷"' }, 'invalid_query'],
  [{ query: '«÷»', medium: 'radio' }, 'invalid_query'],
  [{ query: '÷' }, 'invalid_query'],
  [{ query: 'news AND "÷"' }, 'invalid_query'],
  [{ query: 'news\\' }, 'invalid_query'],
  [{ medium: 'radio', channel: 'CNNW' }, 'invalid_channel'],
  [{ channel: '...' }, 'invalid_channel'],
  [{ date_from: '2017-02-29' }, 'invalid_date_range'],
  [{ date_from: '2019', date_to: '2018' }, 'invalid_date_range'],
  [{ page: 101, limit: 100 }, 'page_limit_exceeded'],
  [{ page: 2, rows: 101 }, 'limit_over_cap'],
] as const)('rejects %j before HTTP', async (input, reason) => {
  failure(await run(input), reason);
  expect(http.calls).toHaveLength(0);
});

it('rejects conflicting sizes and blank queries locally', async () => {
  expect(text(await run({ rows: 4, limit: 5 }))).toContain('rows is an alias of limit');
  expect((await run({ query: ' ' })).structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_arguments' } },
  });
  expect(http.calls).toHaveLength(0);
});

it('advertises and enforces a strict page cap', async () => {
  vi.stubEnv('IA_CLAMP_LIMITS', 'false');
  vi.resetModules();
  try {
    const { iaSearchBroadcasts: fresh } = await import(
      '@/mcp-server/tools/definitions/ia-search-broadcasts.tool.js'
    );
    expect(() => fresh.input.parse({ query: 'news', limit: 101 })).toThrow('Request at most 100');
    expect(fresh.input.shape.limit.toJSONSchema({ io: 'input' })).toMatchObject({ maximum: 100 });
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it('identifies UTC days on both bounds and indexed dates', () => {
  expect(iaSearchBroadcasts.input.shape.date_from.description).toContain('UTC');
  expect(iaSearchBroadcasts.input.shape.date_to.description).toContain('UTC');
  expect(iaSearchBroadcasts.output.shape.hits.element.shape.date.description).toContain('UTC');
});

it.each([
  ['tv', 0],
  ['radio', 0],
  ['tv', 1],
  ['radio', 1],
] as const)(
  'suggests a later UTC bound on a short %s page with %i matches',
  async (medium, total) => {
    route(
      success(
        total,
        total ? [{ fields: { identifier: 'news', date: '2021-10-13T00:00:00Z' } }] : [],
      ),
    );
    const result = await run({ medium, date_to: ' 2021-10-13 ' });
    expect(result.structuredContent).not.toHaveProperty('canExtendDate');
    expect(sent().get('user_query')).toBe('(news) AND date:[* TO 2021-10-13]');
    expect(result.structuredContent).toMatchObject({ total_found: total });
    for (const detail of ['UTC', 'date_to', 'one day', ...(total ? [] : ['No matches'])]) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(detail) });
      expect(text(result)).toContain(detail);
    }
    if (total) {
      expect(result.structuredContent).toHaveProperty('hits.0.date', '2021-10-13T00:00:00Z');
      expect(result.structuredContent).not.toHaveProperty('hits.0.title');
      expect(text(result)).toContain('2021-10-13T00:00:00Z');
    }
  },
);

it('appends UTC advice alongside clamping and incomplete coverage', async () => {
  route(success(300));
  const result = await run({ limit: 200, date_to: '2020-02' });
  expect(sent().get('user_query')).toBe('(news) AND date:[* TO 2020-02-29]');
  expect(result.structuredContent).toMatchObject({ next_page: 2, cap: 100, shown: 0 });
  for (const detail of ['limit 200', 'fewer', 'UTC']) {
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(detail) });
    expect(text(result)).toContain(detail);
  }
});

it('uses the applied limit for a full capped page', async () => {
  route(
    success(
      300,
      Array.from({ length: 100 }, () => ({ fields: { identifier: 'news' } })),
    ),
  );
  const result = await run({ limit: 200, date_to: '2020' });
  expect(result.structuredContent).toMatchObject({ next_page: 2, cap: 100, shown: 100 });
  expect(text(result)).not.toContain('UTC');
});

it('combines cap and coverage notices even when an intermediate page is empty', async () => {
  route(success(320));
  const result = await run({ limit: 200 });
  expect(result.structuredContent).toMatchObject({
    page: 1,
    next_page: 2,
    limit: 100,
    shown: 0,
    truncated: true,
    cap: 100,
    hits: [],
  });
  expect(sent().get('hits_per_page')).toBe('100');
  for (const detail of ['limit 200', 'fewer']) {
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(detail) });
    expect(text(result)).toContain(detail);
  }
});

it.each([
  [0, 1, 'No matches'],
  [30, 2, 'past the last'],
  [10001, 100, '10,000-match window'],
] as const)('ends at total %i on page %i', async (total, page, message) => {
  route(success(total));
  const result = await run({ page, limit: 100 });
  expect(result.structuredContent).not.toHaveProperty('next_page');
  expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(message) });
  expect(text(result)).toContain(message);
});

it.each([
  [0, 1, 1],
  [10, 2, 1],
  [11, 2, 2],
  [30, 1, 11],
])('rejects inconsistent coverage with total %i, page %i and %i hits', async (total, page, n) => {
  route(
    success(
      total,
      Array.from({ length: n }, () => ({ fields: { identifier: 'news' } })),
    ),
  );
  failure(await run({ page, limit: 10 }), 'search_unavailable');
  expect(http.calls).toHaveLength(1);
});

it.each([
  [{ date_to: '  ' }, 1],
  [{ date_to: '9999' }, 1],
  [{ date_to: '9999-12' }, 1],
  [{ date_to: ' 9999-12-31 ' }, 1],
  [{ date_to: '2021', page: 2 }, 11],
  [{ date_to: '2021', limit: 1 }, 1],
] as const)('keeps an ordinary page quiet when no date hint applies (%j)', async (input, total) => {
  route(success(total, [{ fields: { identifier: 'news' } }]));
  const result = await run(input);
  expect(result.structuredContent).toMatchObject({ total_found: total });
  expect(result.structuredContent).not.toHaveProperty('notice');
  expect(text(result)).not.toContain('UTC');
});

it('recognizes an ordinary partial final page with an open date bound', async () => {
  route(success(11, [{ fields: { identifier: 'last' } }]));
  const result = await run({ page: 2, date_from: '2020-02', sort: 'date:desc' });
  expect(sent().get('user_query')).toBe('(news) AND date:[2020-02-01 TO *]');
  expect(sent().get('sort')).toBe('date:desc');
  expect(result.structuredContent).not.toHaveProperty('next_page');
  expect(result.structuredContent).not.toHaveProperty('notice');
  expect(text(result)).toContain('last');
});

it.each([400, 200, 502])(
  'only forwards the public message on a failed HTTP %i envelope',
  async (status) => {
    route(
      Response.json(
        {
          response: {
            header: { succeeded: false, private: 'HIDDEN' },
            error: { message: 'Bad\nrequest', debug: 'HIDDEN' },
            body: { hits: { total: 0, hits: [] } },
          },
        },
        { status },
      ),
    );
    const result = await run();
    failure(result, status === 400 ? 'invalid_query' : 'search_unavailable');
    expect(text(result)).toContain('Bad request');
    expect(JSON.stringify(result)).not.toContain('HIDDEN');
    expect(http.calls).toHaveLength(1);
  },
);

it.each([
  () => new Response('not json'),
  () => new Response('no details', { status: 400 }),
  () => success(1, [{ fields: { identifier: ' ' } }]),
  () =>
    success(1, [{ fields: { identifier: String.fromCharCode(0xd800), __href__: '/details/x' } }]),
  () => success(1, [{ fields: { identifier: 'abc', __href__: '//example.org/details/abc' } }]),
  () => success(1, [{ fields: { identifier: 'abc', __href__: '/details/abcd' } }]),
  () => success(1, [{ fields: { identifier: 'abc', __href__: '/details/abc/download' } }]),
  () => new Response(null, { status: 429, headers: { 'retry-after': '37' } }),
])('fails closed for unusable responses %#', async (respond) => {
  route(respond);
  const result = await run();
  failure(result, 'search_unavailable');
  expect(http.calls).toHaveLength(1);
});

it('uses the full single-attempt deadline', async () => {
  vi.useFakeTimers();
  route(answerAfter(56_000, () => success(0)));
  const pending = run();
  await vi.advanceTimersByTimeAsync(55_001);
  const result = await pending;
  failure(result, 'search_unavailable');
  expect(text(result)).toContain('deadline');
  expect(http.calls).toHaveLength(1);
});

it('preserves caller cancellation', async () => {
  vi.useFakeTimers();
  route(answerAfter(500, () => success(0)));
  const controller = new AbortController();
  const pending = runToolContract(
    iaSearchBroadcasts,
    { query: 'news' },
    { context: { signal: controller.signal } },
  );
  await vi.advanceTimersByTimeAsync(1);
  controller.abort();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(text(result)).toContain('aborted');
});
