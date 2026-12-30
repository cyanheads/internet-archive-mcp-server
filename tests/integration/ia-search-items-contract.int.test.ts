/**
 * @fileoverview Tool-contract integration coverage for ia_search_items — the tool runs
 * against the real ArchiveSearchService with only the Advanced Search HTTP boundary
 * stubbed, so input validation, mediatype resolution, the Solr query the service
 * builds, and the empty-result notice are exercised end to end on both surfaces.
 * @module tests/integration/ia-search-items-contract.int.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { iaSearchItems } from '@/mcp-server/tools/definitions/ia-search-items.tool.js';
import {
  getArchiveSearchService,
  initArchiveSearchService,
} from '@/services/archive-search/archive-search-service.js';
import { ignoredSearchTerm } from '@/services/archive-search/ignored-search-term.js';
import { type CallDeadline, startCallDeadline } from '@/services/call-deadline.js';
import { cpuMsPerCall, expectLinearDoubling } from '../helpers/cpu-time.js';
import { firstTextBlock } from '../helpers/first-text-block.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

/** Unmatched requests throw — no test in this file reaches the network. */
const http = createFetchMock();

const isSearch = (r: Request) => r.url.startsWith('https://archive.org/advancedsearch.php?');

/** Answers every Advanced Search request with this page. */
const routeSearch = (numFound: number, docs: unknown[] = []) =>
  http.route({
    match: isSearch,
    respond: (request) => {
      const params = new URL(request.url).searchParams;
      const start = (Number(params.get('page')) - 1) * Number(params.get('rows'));
      return Response.json({ response: { numFound, start, docs } });
    },
  });

/** Answers every Advanced Search request with `respond`. */
const routeSearchWith = (respond: FetchMockResponder) => http.route({ match: isSearch, respond });

/** Advanced Search error bodies exactly as archive.org sent them (HTTP 200, no `response` key). */
const UPSTREAM_ERRORS = {
  deepPaging:
    '[DEEP_PAGING] Requested results would exceed the deep paging limit for this service, 10000 results; scraping is supported through the Scraping API, see https://archive.org/help/aboutsearch.htm  You may request any number of results at one time if you do NOT specify any page. For best results, do NOT specify any sort.',
  unclosedGroup: 'a structure was opened but not closed (group open at position 7)',
  bareNot:
    'New and legacy rewrite both failed with errors: a prefix appears at an unexpected position; unknown error',
  unsupportedSort: '[UNSUPPORTED_SORT] Cannot sort with specified field (nosuchfield)',
  unescapedUrl: '[MALFORMED_QUERY] Invalid query (query contains an unescaped URL)',
  tooLong: '[UNSUPPORTED_VALUE] A requested parameter has an inappropriate value',
  backend: '[BACKEND_ERROR] Invalid or no response from Elasticsearch',
};

/** Upstream text as the service relays it: whitespace runs collapsed to one space. */
const relayed = (upstream: string) => upstream.replace(/\s+/g, ' ');

/** A responder that never answers until the request's signal aborts. */
const hang: FetchMockResponder = (request) =>
  new Promise((_, reject) => {
    request.signal.addEventListener('abort', () => reject(request.signal.reason));
  });

/** Headers arrive with `head` as the first body bytes; the rest never comes until the request's signal aborts. */
const stall =
  (head: string): FetchMockResponder =>
  (request) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
          request.signal.addEventListener('abort', () => controller.error(request.signal.reason));
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );

/** A refused connection, as the runtime's `fetch` rejects with it. */
const refused: FetchMockResponder = () =>
  Promise.reject(
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
    }),
  );

/** Headers and `head` arrive, then the connection drops, as undici rejects the body read. */
const dropped =
  (head: string): FetchMockResponder =>
  () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
          queueMicrotask(() => controller.error(new TypeError('terminated')));
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );

const errorBody = (message: string) => () => Response.json({ error: message });

/** The `rows` and `page` of each Advanced Search request made. */
const sentPaging = () =>
  http.calls
    .filter((c) => isSearch(c.request))
    .map((c) => {
      const params = new URL(c.request.url).searchParams;
      return { rows: params.get('rows'), page: params.get('page') };
    });

/** The throw-site hint an Advanced Search outage carries in place of the declared query-text advice. */
const OUTAGE_HINT = 'Advanced Search is down or unreachable; call again in a few minutes.';

/** A declared reason's recovery text. */
const hint = (reason: string) => {
  const entry = iaSearchItems.errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`contract declares no ${reason}`);
  return entry.recovery;
};

/** Runs the tool under fake timers so the real retry loop's backoff elapses instantly. */
const runWithRetries = async (input: z.input<typeof iaSearchItems.input>): Promise<ToolResult> => {
  vi.useFakeTimers();
  const pending = runToolContract(iaSearchItems, input);
  await vi.runAllTimersAsync();
  return pending;
};

/** The Solr `q` of each Advanced Search request made. */
const solrQueries = () =>
  http.calls
    .filter((c) => isSearch(c.request))
    .map((c) => new URL(c.request.url).searchParams.get('q'));

/** The `sort[]` values of each Advanced Search request made. */
const sentSorts = () =>
  http.calls
    .filter((c) => isSearch(c.request))
    .map((c) => new URL(c.request.url).searchParams.getAll('sort[]'));

/** The `fl[]` values of each Advanced Search request made. */
const sentFields = () =>
  http.calls
    .filter((c) => isSearch(c.request))
    .map((c) => new URL(c.request.url).searchParams.getAll('fl[]'));

const contentText = (result: ToolResult): string =>
  result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

const errorOf = (result: ToolResult) =>
  (
    result.structuredContent as {
      error: { code: number; message: string; data: { reason: string } };
    }
  ).error;

beforeAll(() => {
  initArchiveSearchService(
    { mcpServerVersion: '0.0.0-test' } as AppConfig,
    createInMemoryStorage(),
  );
  http.install();
});

afterAll(() => {
  http.restore();
});

beforeEach(() => {
  http.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ia_search_items input validation', () => {
  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects the %s query before any Advanced Search request', async (_label, query) => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, { query });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(contentText(result)).not.toContain('empty_query');
    expect(http.calls).toHaveLength(0);
  });

  it('searches the trimmed query with the canonical mediatype', async () => {
    routeSearch(1, [{ identifier: 'tesla-coil', mediatype: 'texts' }]);

    const result = await runToolContract(iaSearchItems, { query: ' tesla ', mediatype: ' Texts ' });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual(['(tesla) AND mediatype:"texts"']);
  });

  it('rejects an unknown mediatype before any Advanced Search request', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, {
      query: 'tesla',
      mediatype: 'videogames',
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_mediatype' },
    });
    expect(contentText(result)).toMatch(/^Recovery: .*texts.*etree.*account/m);
    expect(http.calls).toHaveLength(0);
  });

  it('sends no mediatype clause for a blank mediatype', async () => {
    routeSearch(3, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', mediatype: '  ' });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual(['tesla']);
  });

  it('searches a 2,047-character query, the longest Advanced Search accepts', async () => {
    routeSearch(0);
    const query = 'a'.repeat(2_047);

    const result = await runToolContract(iaSearchItems, { query });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([query]);
  });

  it('rejects a 2,048-character query at the schema, naming the limit, with no request', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, { query: 'a'.repeat(2_048) });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(contentText(result)).toContain('2,047 characters');
    expect(http.calls).toHaveLength(0);
  });
});

describe('ia_search_items Gregorian date bounds', () => {
  it.each([
    [{ date_from: '1950', date_to: '1959' }, '1950-01-01 TO 1959-12-31'],
    [{ date_to: '2000-02' }, '* TO 2000-02-29'],
    [{ date_to: '1900-02' }, '* TO 1900-02-28'],
    [{ date_from: ' 2024-02 ' }, '2024-02-01 TO *'],
    [{ date_from: '0001', date_to: '9999' }, '0001-01-01 TO 9999-12-31'],
    [{ date_from: '0000-02-29' }, '0000-02-29 TO *'],
  ])('expands partial bounds %j', async (bounds, range) => {
    routeSearch(1, [{ identifier: 'date-match' }]);
    const result = await runToolContract(iaSearchItems, { query: 'tesla', ...bounds });
    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([`(tesla) AND date:[${range}]`]);
    expect(result.structuredContent).toMatchObject({ items: [{ identifier: 'date-match' }] });
    expect(contentText(result)).toContain('date-match');
  });

  it.each([
    'yesterday',
    '2024-00',
    '2024-13',
    '2024-02-30',
    '1900-02-29',
    '2024-04-31',
    '2024-1',
    '2024-01-01T00:00:00Z',
  ])('rejects impossible or unsupported date %s before HTTP on both surfaces', async (value) => {
    http.route({
      match: () => true,
      respond: () => Response.json({ response: { numFound: 0, docs: [] } }),
    });
    for (const field of ['date_from', 'date_to']) {
      expect(iaSearchItems.input.safeParse({ query: 'tesla', [field]: value }).success).toBe(true);
      const result = await runToolContract(iaSearchItems, { query: 'tesla', [field]: value });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_date_range', field },
        },
      });
      expect(contentText(result)).toContain(field);
      expect(contentText(result)).toContain('YYYY-MM-DD');
      expect(contentText(result)).toContain('Recovery:');
    }
    expect(http.calls).toHaveLength(0);
  });

  it.each([
    [{ date_from: ' 2024-02-29 ', date_to: '2023-01-01' }, 'date:[2024-02-29 TO 2023-01-01]'],
    [{ date_from: ' ', date_to: '' }, undefined],
    [{}, undefined],
  ])('preserves full dates, reversed ranges and absent bounds: %j', async (bounds, clause) => {
    routeSearch(0);
    const result = await runToolContract(iaSearchItems, { query: 'tesla', ...bounds });
    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([clause ? `(tesla) AND ${clause}` : 'tesla']);
    expect(result.structuredContent).toMatchObject({ items: [], total_found: 0 });
    expect(contentText(result)).toContain('No items matched');
  });
});

describe('ia_search_items inverted date range (#91)', () => {
  const BROADEN =
    'Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).';
  const SWAP = 'date_from is after date_to, so swap them or correct one.';

  /** Answers every request with an empty page, so the request list shows any request made. */
  const routeAllEmpty = () =>
    http.route({
      match: () => true,
      respond: () => Response.json({ response: { numFound: 0, start: 0, docs: [] } }),
    });

  /** Each request made, as origin and path. */
  const requested = () =>
    http.calls.map((c) => {
      const url = new URL(c.request.url);
      return `${url.origin}${url.pathname}`;
    });

  it.each([
    ['2025', '2020', '2025-01-01 TO 2020-12-31', true],
    ['2021', '2020-12-31', '2021-01-01 TO 2020-12-31', true],
    ['2020-07', '2020-06-30', '2020-07-01 TO 2020-06-30', true],
    ['2020-07-01', '2020-06', '2020-07-01 TO 2020-06-30', true],
    ['2024-02-29', '2023-01-01', '2024-02-29 TO 2023-01-01', true],
    ['2015', '2015', '2015-01-01 TO 2015-12-31', false],
    ['2020-06-15', '2020-06-15', '2020-06-15 TO 2020-06-15', false],
    ['2015-06', '2015', '2015-06-01 TO 2015-12-31', false],
    ['2015', '2015-06', '2015-01-01 TO 2015-06-30', false],
    ['2020-12-31', '2020', '2020-12-31 TO 2020-12-31', false],
    ['2020-06-15', '2020-06', '2020-06-15 TO 2020-06-30', false],
  ])(
    'date_from %j, date_to %j (sent as %s), inverted: %s, after one request',
    async (date_from, date_to, range, inverted) => {
      routeAllEmpty();

      const result = await runToolContract(iaSearchItems, {
        query: 'seattle',
        mediatype: 'texts',
        date_from,
        date_to,
      });

      const notice = `No items matched "seattle" with mediatype "texts", date_from "${date_from}", date_to "${date_to}"${inverted ? `; ${SWAP}` : `. ${BROADEN}`}`;
      expect(result.isError).toBeFalsy();
      expect(requested()).toEqual(['https://archive.org/advancedsearch.php']);
      expect(solrQueries()).toEqual([`(seattle) AND mediatype:"texts" AND date:[${range}]`]);
      expect(result.structuredContent).toEqual({
        effective_query: `(seattle) AND mediatype:"texts" AND date:[${range}]`,
        effective_sort: ['downloads desc', 'identifier asc'],
        items: [],
        total_found: 0,
        page: 1,
        rows: 50,
        notice,
      });
      expect(contentText(result)).toContain(notice);
    },
  );

  it.each([
    [{ date_from: '2025' }, 'date:[2025-01-01 TO *]', 'date_from "2025"'],
    [{ date_to: '2020' }, 'date:[* TO 2020-12-31]', 'date_to "2020"'],
  ])('keeps the broader-terms advice for the one-sided range %j', async (bounds, clause, named) => {
    routeAllEmpty();

    const result = await runToolContract(iaSearchItems, { query: 'seattle', ...bounds });

    const notice = `No items matched "seattle" with ${named}. ${BROADEN}`;
    expect(requested()).toEqual(['https://archive.org/advancedsearch.php']);
    expect(solrQueries()).toEqual([`(seattle) AND ${clause}`]);
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('rejects an impossible bound before any request, naming no inverted range', async () => {
    routeAllEmpty();

    const result = await runToolContract(iaSearchItems, {
      query: 'seattle',
      date_from: '2025',
      date_to: '2020-02-30',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_date_range', field: 'date_to' } },
    });
    expect(contentText(result)).not.toContain('swap');
    expect(http.calls).toHaveLength(0);
  });

  it('joins the direction notice after the inverted-range notice', async () => {
    routeAllEmpty();

    const result = await runToolContract(iaSearchItems, {
      query: 'seattle',
      date_from: '2025',
      date_to: '2020',
      sort: 'downloads',
    });

    const notice = `No items matched "seattle" with date_from "2025", date_to "2020"; ${SWAP} sort gives no direction for "downloads", so it was sent as "downloads asc", ascending; add desc for descending, e.g. "downloads desc".`;
    expect(requested()).toEqual(['https://archive.org/advancedsearch.php']);
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });
});

describe('ia_search_items sort order sent upstream', () => {
  it.each(['downloads:dsec', 'date asc,downloads dsec', 'date : backwards'])(
    'rejects the invalid direction in %j before HTTP',
    async (sort) => {
      routeSearch(0);
      const result = await runToolContract(iaSearchItems, { query: '*:*', sort });
      const badKey = sort.slice(sort.lastIndexOf(',') + 1);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: expect.stringContaining(badKey),
        data: { reason: 'invalid_query', recovery: { hint: hint('invalid_query') } },
      });
      expect(contentText(result)).toContain(badKey);
      expect(contentText(result)).toContain('asc or desc');
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    ['the default', {}, ['downloads desc', 'identifier asc']],
    ['date asc', { sort: 'date asc' }, ['date asc', 'identifier asc']],
    ['random', { sort: 'random' }, ['random']],
    ['random asc', { sort: ' random asc ' }, ['random asc']],
  ])('sends the sort[] values for %s', async (_label, sort, sorts) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', ...sort });

    expect(result.isError).toBeFalsy();
    expect(sentSorts()).toEqual([sorts]);
  });

  it.each([
    ['date DESC', ['date desc', 'identifier asc']],
    ['date  Desc', ['date desc', 'identifier asc']],
    ['date\tdesc', ['date desc', 'identifier asc']],
    [' Date ASC ', ['Date asc', 'identifier asc']],
    ['date desc,title ASC', ['date desc,title asc', 'identifier asc']],
    ['date desc , title ASC', ['date desc,title asc', 'identifier asc']],
    ['date desc', ['date desc', 'identifier asc']],
    ['downloads asc', ['downloads asc', 'identifier asc']],
    ['random', ['random']],
    [' random asc ', ['random asc']],
    ['RANDOM', ['random']],
    ['Random DESC', ['random desc']],
    ['-RANDOM', ['random desc']],
    ['random:ASC', ['random asc']],
    ['-downloads', ['downloads desc', 'identifier asc']],
    ['downloads:desc', ['downloads desc', 'identifier asc']],
    ['downloads:DESC', ['downloads desc', 'identifier asc']],
    ['downloads:Desc', ['downloads desc', 'identifier asc']],
    ['downloads:ASC', ['downloads asc', 'identifier asc']],
    ['downloads :desc', ['downloads desc', 'identifier asc']],
    ['downloads: DESC', ['downloads desc', 'identifier asc']],
    ['downloads \t:  desc', ['downloads desc', 'identifier asc']],
    ['-downloads, publicdate:DESC', ['downloads desc,publicdate desc', 'identifier asc']],
    ['-downloads asc', ['-downloads asc', 'identifier asc']],
    ['-downloads desc', ['-downloads desc', 'identifier asc']],
    ['downloads:desc asc', ['downloads:desc asc', 'identifier asc']],
    ['- downloads', ['- downloads', 'identifier asc']],
    ['downloads desc,,publicdate desc', ['downloads desc,,publicdate desc', 'identifier asc']],
    ['date desc extra', ['date desc extra', 'identifier asc']],
    ['date ascending, downloads : DeScEnDiNg', ['date asc,downloads desc', 'identifier asc']],
    ['date:ASCENDING, downloads descending', ['date asc,downloads desc', 'identifier asc']],
    ['Random descending', ['random desc']],
  ])('sends sort %j with its direction normalized and no notice', async (sort, sorts) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', sort });

    expect(result.isError).toBeFalsy();
    expect(sentSorts()).toEqual([sorts]);
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('no direction');
  });

  it.each([
    [
      'downloads',
      ['downloads asc', 'identifier asc'],
      'sort gives no direction for "downloads", so it was sent as "downloads asc", ascending; add desc for descending, e.g. "downloads desc".',
    ],
    [
      'downloads,date DESC, publicdate',
      ['downloads asc,date desc,publicdate asc', 'identifier asc'],
      'sort gives no direction for "downloads", "publicdate", so they were sent as "downloads asc", "publicdate asc", ascending; add desc for descending, e.g. "downloads desc".',
    ],
    [
      '-downloads,publicdate,date:desc',
      ['downloads desc,publicdate asc,date desc', 'identifier asc'],
      'sort gives no direction for "publicdate", so it was sent as "publicdate asc", ascending; add desc for descending, e.g. "publicdate desc".',
    ],
  ])('sends a field with no direction in %j ascending, noting it', async (sort, sorts, notice) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', sort });

    expect(result.isError).toBeFalsy();
    expect(sentSorts()).toEqual([sorts]);
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('keeps the notice raw in structuredContent and escapes it in content[]', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', sort: 'x[1]' });

    expect(sentSorts()).toEqual([['x[1] asc', 'identifier asc']]);
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'sort gives no direction for "x[1]"',
    );
    expect(contentText(result)).toContain('sort gives no direction for "x\\[1\\]"');
  });

  it('joins the direction notice to the rows-cap continuation on page 1 with rows above 2500', async () => {
    routeSearch(
      75_700,
      Array.from({ length: 2500 }, (_, i) => ({ identifier: `item-${i + 1}` })),
    );

    const result = await runToolContract(iaSearchItems, {
      query: 'tesla',
      sort: 'downloads',
      rows: 4000,
    });

    expect(result.isError).toBeFalsy();
    expect(sentSorts()).toEqual([['downloads asc', 'identifier asc']]);
    const out = result.structuredContent as { notice?: string; truncated?: boolean };
    expect(out).toMatchObject({ truncated: true, shown: 2500, cap: 2500, rows: 2500 });
    expect(out).toMatchObject({
      effective_query: 'tesla',
      effective_sort: ['downloads asc', 'identifier asc'],
    });
    expect(contentText(result)).toContain('**Effective query:**\n```\ntesla\n```');
    expect(contentText(result)).toContain(
      '**Effective sort:**\n```\ndownloads asc\n```\n```\nidentifier asc\n```',
    );
    expect(out.notice).toBe(
      'rows 4000 is above the cap of 2,500 per call. This page holds results 1–2500 of 75,700. Request rows: 2500, page: 2 for results 2501–5000. sort gives no direction for "downloads", so it was sent as "downloads asc", ascending; add desc for descending, e.g. "downloads desc".',
    );
    const text = contentText(result);
    expect(text).toContain('Request rows: 2500, page: 2 for results 2501–5000.');
    expect(text).toContain('sort gives no direction for "downloads"');
  });

  it.each([
    [
      'nothing matched',
      { numFound: 0, page: 1 },
      'No items matched "tesla". Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).',
    ],
    [
      'the page is past the end',
      { numFound: 120, page: 5 },
      'Page 5 is past the last page of 120 results at 50 per page; request page 3 or lower.',
    ],
  ])('joins the direction notice to the empty-page notice when %s', async (_label, page, first) => {
    routeSearch(page.numFound);

    const result = await runToolContract(iaSearchItems, {
      query: 'tesla',
      sort: 'downloads',
      page: page.page,
    });

    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      `${first} sort gives no direction for "downloads", so it was sent as "downloads asc", ascending; add desc for descending, e.g. "downloads desc".`,
    );
    expect(contentText(result)).toContain('sort gives no direction for "downloads"');
    expect(contentText(result)).toContain(first.slice(0, 20));
  });

  it('describes relevance (_score desc) alongside downloads desc, random, and its caveats', () => {
    expect(iaSearchItems.description).toMatch(/relevance/i);
    expect(iaSearchItems.input.shape.sort.description).not.toContain('has no relevance sort');
    expect(iaSearchItems.input.shape.sort.description).toContain('_score desc');
    expect(iaSearchItems.input.shape.sort.description).toContain('no ascending order');
    expect(iaSearchItems.input.shape.sort.description).toContain('*:*');
    expect(iaSearchItems.input.shape.sort.description).toContain('"random"');
    const invalidQuery = iaSearchItems.errors?.find((e) => e.reason === 'invalid_query');
    expect(invalidQuery?.when).toContain('relevance/_score');
    expect(invalidQuery?.recovery).toContain('relevance (descending only)');
  });

  it('says how the direction is read and what a field with none does', () => {
    const description = iaSearchItems.input.shape.sort.description ?? '';
    expect(description).toContain('asc or desc in any case');
    expect(description).toContain('a field with no direction sorts ascending, with a notice');
    expect(description).toContain('"-downloads" and "downloads:desc" also mean "downloads desc"');
    expect(description).toContain('random in any case');
  });

  it.each([
    ['relevance', ['_score desc', 'identifier asc']],
    ['RELEVANCE', ['_score desc', 'identifier asc']],
    ['relevance desc', ['_score desc', 'identifier asc']],
    ['relevance:DESC', ['_score desc', 'identifier asc']],
    ['relevance : desc', ['_score desc', 'identifier asc']],
    ['relevance descending', ['_score desc', 'identifier asc']],
    ['relevance:descending', ['_score desc', 'identifier asc']],
    ['-relevance', ['_score desc', 'identifier asc']],
    ['-RELEVANCE', ['_score desc', 'identifier asc']],
    ['_score', ['_score desc', 'identifier asc']],
    ['_SCORE', ['_score desc', 'identifier asc']],
    ['_score desc', ['_score desc', 'identifier asc']],
    ['_SCORE desc', ['_score desc', 'identifier asc']],
    ['_score:DESC', ['_score desc', 'identifier asc']],
    ['_score descending', ['_score desc', 'identifier asc']],
    ['-_score', ['_score desc', 'identifier asc']],
    ['-_SCORE', ['_score desc', 'identifier asc']],
    ['relevance,date desc', ['_score desc,date desc', 'identifier asc']],
    ['date desc, _SCORE', ['date desc,_score desc', 'identifier asc']],
    ['random,relevance', ['random,_score desc']],
  ])('normalizes relevance sort %j to %j with no undirected notice', async (sort, sorts) => {
    routeSearch(1, [
      {
        identifier: 'fs_cc_Climate_Change_Adaptation_by_Design',
        title: 'Climate Change Adaptation by Design',
      },
    ]);

    const result = await runToolContract(iaSearchItems, {
      query: 'climate change adaptation',
      mediatype: 'texts',
      sort,
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    expect(sentSorts()).toEqual([sorts]);
    expect(result.structuredContent).toMatchObject({ effective_sort: sorts });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('no direction');
  });

  it('notes only non-relevance undirected keys when combined with relevance', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, {
      query: 'climate change adaptation',
      sort: 'downloads,relevance',
    });

    expect(result.isError).toBeFalsy();
    expect(sentSorts()).toEqual([['downloads asc,_score desc', 'identifier asc']]);
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'sort gives no direction for "downloads", so it was sent as "downloads asc", ascending; add desc for descending, e.g. "downloads desc".',
    );
  });

  it.each([
    'relevance asc',
    'relevance:asc',
    'relevance : asc',
    'relevance ascending',
    'RELEVANCE ASC',
    'RELEVANCE:ASCENDING',
    '_score asc',
    '_score:asc',
    '_score ascending',
    '_SCORE ASC',
    '_SCORE:ASCENDING',
    'downloads desc,relevance asc',
    'relevance asc,date desc',
    'downloads desc, _score:ASC',
  ])(
    'rejects ascending relevance sort %j locally as invalid_query with 0 upstream requests',
    async (sort) => {
      routeSearch(0);

      const result = await runToolContract(iaSearchItems, {
        query: 'climate change adaptation',
        sort,
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_query', recovery: { hint: hint('invalid_query') } },
      });
      expect(contentText(result)).toContain('descending');
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    ['-relevance asc', ['-relevance asc', 'identifier asc']],
    ['relevance:desc asc', ['relevance:desc asc', 'identifier asc']],
    ['score desc', ['score desc', 'identifier asc']],
  ])('preserves pass-through of %j to Advanced Search', async (sort, sorts) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', sort });

    expect(result.isError).toBeFalsy();
    expect(sentSorts()).toEqual([sorts]);
  });
});

describe('ia_search_items empty-result notice', () => {
  it.each([
    { query: 'title:Paris', language: 'fr', sort: '-publicdate' },
    { query: 'tesla\ud800', sort: 'titleSorter asc' },
    {
      query: 'title:"[a]*\\b"\nAND subject:"a```"',
      creator: 'Charles Dickens',
      sort: 'date asc,downloads desc',
    },
    { query: '*:*', sort: 'random', rows: 1, page: 2 },
    { query: 'tesla', rows: 3000, sort: 'downloads' },
    { query: 'tesla' },
  ])(
    'echoes the exact wire query and ordered sort values on both surfaces for %j',
    async (input) => {
      routeSearch(input.page ? 1 : 0);
      const result = await runToolContract(iaSearchItems, input);
      expect(http.calls).toHaveLength(1);
      const [q] = solrQueries();
      const sort = sentSorts().flat();
      expect(result.structuredContent).toMatchObject({
        effective_query: q,
        effective_sort: sort,
        notice: expect.stringContaining(input.page ? 'past the last page' : 'No items matched'),
      });
      const blocks = [...contentText(result).matchAll(/^(`{3,})\n([\s\S]*?)\n\1$/gm)];
      expect(blocks.map((block) => block[2])).toEqual([q, ...sort]);
    },
  );

  it('names the canonical mediatype on both surfaces when nothing matched', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, {
      query: 'zzznoresultszzzz',
      mediatype: 'book',
    });

    expect(solrQueries()).toEqual(['(zzznoresultszzzz) AND mediatype:"texts"']);
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toContain('No items matched "zzznoresultszzzz"');
    expect(notice).toContain('mediatype "texts"');
    expect(contentText(result)).toContain('mediatype "texts"');
    expect(contentText(result)).toContain('**0 total results**');
  });

  it('points at the last page when the requested page is past the end', async () => {
    routeSearch(120);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', rows: 50, page: 5 });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('Page 5 is past the last page of 120 results at 50 per page');
    expect(notice).toContain('page 3');
    expect(notice).not.toContain('No items matched');
    expect(contentText(result)).toContain('Page 5 is past the last page');
  });

  it('names the creator filter on both surfaces when nothing matched', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, {
      query: '*',
      mediatype: 'texts',
      creator: 'Qzxv Wrrbl',
    });

    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toContain('No items matched "*" with mediatype "texts", creator "Qzxv Wrrbl".');
    expect(contentText(result)).toContain('creator "Qzxv Wrrbl"');
  });
});

describe('ia_search_items typographic double-quote normalization', () => {
  it.each([
    ['title:\u{201C}war and peace\u{201D}', {}, 'title:"war and peace"'],
    [
      'title:\u{201C}war and peace\u{201D}',
      { mediatype: 'texts' },
      '(title:"war and peace") AND mediatype:"texts"',
    ],
    ['title:\u{00AB}war and peace\u{00BB}', {}, 'title:"war and peace"'],
    ['title:\u{FF02}war and peace\u{FF02}', {}, 'title:"war and peace"'],
    ['title:\u{201E}war and peace\u{201C}', {}, 'title:"war and peace"'],
    ['title:"the \u{201C}great\u{201D} war"', {}, 'title:"the \u{201C}great\u{201D} war"'],
    ['title:5\u{201D} disk', {}, 'title:5\u{201D} disk'],
  ])(
    'sends %j and echoes %j in effective_query on both surfaces',
    async (query, extra, expected) => {
      routeSearch(1, [{ identifier: 'warpeace' }]);

      const result = await runToolContract(iaSearchItems, { query, ...extra });

      expect(result.isError).toBeFalsy();
      expect(http.calls).toHaveLength(1);
      expect(solrQueries()).toEqual([expected]);
      expect(result.structuredContent).toMatchObject({ effective_query: expected });
      expect(contentText(result)).toContain(expected);
    },
  );

  it('leaves typographic quotes inside structured creator, collection, and language filters unchanged', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, {
      query: 'title:\u{201C}war and peace\u{201D}',
      creator: '\u{201C}Austen\u{201D}',
      collection: '\u{201C}gutenberg\u{201D}',
      language: '\u{201C}eng\u{201D}',
    });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([
      '(title:"war and peace") AND collection:"\u{201C}gutenberg\u{201D}" AND creator:"\u{201C}Austen\u{201D}" AND language:"\u{201C}eng\u{201D}"',
      'identifier:"\u{201C}gutenberg\u{201D}" AND mediatype:collection',
    ]);
  });

  it('normalizes before the ignored-term check so title:\u{201C}...\u{201D} fails before HTTP', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, {
      query: 'title:\u{201C}...\u{201D}',
    });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: expect.stringContaining('title:"..."'),
      data: { reason: 'invalid_query', recovery: { hint: hint('invalid_query') } },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('converts empty \u{201C}\u{201D} to "" and lets Advanced Search reject it as invalid_query', async () => {
    const upstream = 'a quoted string is empty (near char """ at position 28)';
    routeSearchWith(errorBody(upstream));

    const result = await runToolContract(iaSearchItems, {
      query: 'title:\u{201C}\u{201D}',
    });

    expect(http.calls).toHaveLength(1);
    expect(solrQueries()).toEqual(['title:""']);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: expect.stringContaining(upstream),
      data: { reason: 'invalid_query' },
    });
  });

  it('documents typographic double-quote normalization on query', () => {
    const description = iaSearchItems.input.shape.query.description ?? '';
    expect(description).toContain('typographic double quotes');
    expect(description).toContain('effective_query');
  });
});

describe('ia_search_items query precedence', () => {
  it.each([
    [{ query: '...', collection: 'gutenberg' }, '...'],
    [{ query: '÷', collection: 'gutenberg' }, '÷'],
    [{ query: '"..."', date_from: '1900' }, '"..."'],
    [{ query: '("÷")', collection: 'gutenberg' }, '"÷"'],
    [{ query: 'title:"..." AND creator:dickens' }, 'title:"..."'],
    [{ query: 'creator:dickens AND title:...' }, 'title:...'],
    [{ query: 'title:…' }, 'title:…'],
    [{ query: 'title:"?"' }, 'title:"?"'],
    [{ query: 'title:"÷"' }, 'title:"÷"'],
    [{ query: 'title:"$"' }, 'title:"$"'],
    [{ query: 'title:"$"', mediatype: 'movies' }, 'title:"$"'],
    [{ query: 'title:"\u{00B0}"' }, 'title:"\u{00B0}"'],
    [{ query: 'title:"\u{00A6}"' }, 'title:"\u{00A6}"'],
    [{ query: 'title:"\u{2103}"' }, 'title:"\u{2103}"'],
    [{ query: 'title:"\u{2109}"' }, 'title:"\u{2109}"'],
    [{ query: 'title:"`"' }, 'title:"`"'],
    [
      {
        query:
          'title:"$ £ € ¥ ¢ ¤ ₿ + = > ~ | ÷ × ¬ ± − ∞ √ ∑ → ° ∀ ∃ ∈ ∉ ∩ ∪ ≈ ≠ ≤ ≥ ⊂ ⊃" AND creator:dickens',
      },
      'title:"$ £ € ¥ ¢ ¤ ₿ + = > ~ | ÷ × ¬ ± − ∞ √ ∑ → ° ∀ ∃ ∈ ∉ ∩ ∪ ≈ ≠ ≤ ≥ ⊂ ⊃"',
    ],
    [
      { query: 'title:"^ ` ´ ¨ ¯ ¸ ˜ ˘ ˙ ˚ ˛ ˝ ˥ ˦" AND creator:dickens' },
      'title:"^ ` ´ ¨ ¯ ¸ ˜ ˘ ˙ ˚ ˛ ˝ ˥ ˦"',
    ],
    [{ query: '+title:"-"' }, '+title:"-"'],
    [{ query: '-title:"-"' }, '-title:"-"'],
    [{ query: 'NOT title:"-"' }, 'title:"-"'],
    [{ query: 'NOT (title:"÷")' }, 'title:"÷"'],
    [{ query: '(title:"-" AND creator:dickens)' }, 'title:"-"'],
    [{ query: '((title:"-"))' }, 'title:"-"'],
    [{ query: '+(title:"÷")' }, 'title:"÷"'],
    [{ query: 'title:("-")' }, 'title:("-")'],
    [{ query: 'TITLE:("-")' }, 'TITLE:("-")'],
    [{ query: '+title:("-")' }, '+title:("-")'],
    [{ query: 'title:(...)' }, 'title:(...)'],
    [{ query: 'title:(-)' }, 'title:(-)'],
    [{ query: 'title:("-" OR "...")' }, 'title:("-" OR "...")'],
    [{ query: 'title:("-" AND "oliver")' }, '"-"'],
    [{ query: 'title:("oliver" AND "÷")' }, '"÷"'],
    [{ query: 'title:("oliver" && "÷")' }, '"÷"'],
    [{ query: 'title:("oliver" "&&")' }, '"&&"'],
    [{ query: 'title:("oliver" "||")' }, '"||"'],
    [{ query: 'title:("oliver" "!")' }, '"!"'],
    [{ query: 'title:("-" "oliver")', collection: 'gutenberg' }, '"-"'],
    [{ query: 'title:("oliver" "÷")' }, '"÷"'],
    [{ query: 'title:(("-" OR "oliver") AND "...")' }, '"..."'],
    [{ query: 'title:((("-" AND oliver)))' }, '"-"'],
    [{ query: 'title:(oliver (("÷" OR "...")))' }, '"÷"'],
    [{ query: 'subject:(... AND history)' }, '...'],
    [{ query: 'creator:(dickens AND +“÷”)' }, '+"÷"'],
    [{ query: 'title:("-" OR oliver AND "...")' }, '"..."'],
    [{ query: 'title:("÷" "...")' }, 'title:("÷" "...")'],
    [{ query: 'title:(("-" OR "...") AND "?")' }, 'title:(("-" OR "...") AND "?")'],
    [{ query: 'title:(NOT "-")' }, 'title:(NOT "-")'],
    [{ query: 'title:(+"-" -"...")' }, 'title:(+"-" -"...")'],
    [{ query: 'title:(")" OR "...")' }, 'title:(")" OR "...")'],
    [{ query: 'title: "..."', collection: 'gutenberg' }, '"..."'],
    [
      { query: '(creator:(dickens OR title:...) AND title:"...")', collection: 'gutenberg' },
      'title:"..."',
    ],
    [{ query: 'title:\u{201C}÷\u{201D}' }, 'title:"÷"'],
    [{ query: 'creator:dickens AND "÷"' }, '"÷"'],
    [{ query: '"÷" AND creator:dickens' }, '"÷"'],
    [{ query: '"foo\\\\" AND "÷"' }, '"÷"'],
    [{ query: 'title:"foo\\\\" AND "÷"' }, '"÷"'],
    [{ query: 'collection:("-") AND "÷"' }, '"÷"'],
    [{ query: 'title:("-" OR "oliver") AND "÷"' }, '"÷"'],
    ...[
      'backup_location',
      'contributor',
      'coverage',
      'creator',
      'description',
      'format',
      'genre',
      'language',
      'publisher',
      'rights',
      'scanningcentre',
      'source',
      'stripped_tags',
      'subject',
      'text',
      'title',
      'type',
      'volume',
      'Title',
    ].map((field): [{ query: string }, string] => [
      { query: `${field}:"..." AND creator:dickens` },
      `${field}:"..."`,
    ]),
  ])('rejects ignored punctuation or symbol in %j before HTTP', async (input, term) => {
    routeSearch(0);
    const result = await runToolContract(iaSearchItems, input);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: expect.stringContaining('punctuation- or symbol-only'),
      data: { reason: 'invalid_query', recovery: { hint: hint('invalid_query') } },
    });
    expect(errorOf(result).message).toContain(term);
    expect(contentText(result)).toContain('punctuation- or symbol-only');
    expect(contentText(result)).toContain(escapeMarkdownInline(term));
    expect(contentText(result)).toContain('\\*:\\*');
    expect(http.calls).toHaveLength(0);
  });

  it.each([
    'war & peace',
    'C++',
    'title:"AT&T"',
    'title:"<"',
    'title:"★"',
    'title:"♪"',
    'title:"©"',
    'title:"↔"',
    'title:"‼️"',
    '"title:..."',
    '"https://example.org/title:..."',
    'title:"a title:... phrase"',
    'name:...',
    'external-identifier:...',
    'call_number:...',
    'licenseurl:...',
    'title:/.../',
    'title\\:...',
    'title:\\.',
    'title:"\\"\\""',
    'title:""',
    '"quoted \\" title:... words"',
    '"foo\\" AND \\"÷"',
    'date:[* TO 1900]',
    'date:[2020-01-01 TO 2020-12-31]',
    'title:[2020 TO 2021}',
    'title:["-" TO "..."]',
    'title:{... TO z}',
    'collection:"..."',
    'collection:"-"',
    'collection:("-" OR "gutenberg")',
    'collection:(("-"))',
    'collection:(")")',
    'title:("-" OR "oliver")',
    'title:(("-" OR "oliver") AND "twist")',
    'title:(oliver OR "-" OR "...")',
    'title:((("-" OR "...")) OR "oliver")',
    'title:(oliver AND twist OR "-")',
    'title:("oliver" && "twist")',
    'title:("oliver" || "twist")',
    'title:("oliver" || "-")',
    'title:(oliver && (twist))',
    'title:("oliver" !"twist")',
    'title:("oliver"||"twist")',
    'identifier:("-" AND "oliver")',
    'title:(oliver AND collection:("-" AND "abc"))',
    'title:(oliver AND identifier:"-")',
    'title:(oliver AND "-"~2 AND "..."^2 AND \\.)',
    'title:(oliver AND ["-" TO "..."])',
    'title:(oliver AND "-"',
    'title:(oliver AND "-" AND "unclosed)',
    'title:(oliver AND "-" AND [a TO z)',
    'title:(oliver AND "-" OR)',
    'title:(oliver AND OR "-")',
    'title:("" AND "-")',
    'title:("-" OR "")',
    'title:("")',
    'title:()',
    'title:(AND)',
    'title:("AND")',
    'title:(... OR [2020 TO 2021])',
    'title:("..."~2)',
    'identifier:"..."',
    'mediatype:...',
    'unknown:...',
    'title:"foo"~2',
    'title:"..."~2',
    '"..."~2',
    'title:foo^2',
    'title:"unclosed',
    'title:"-" AND "unclosed',
    '(title:"-"',
    'title:"-")',
    'title:("-"',
    'title:"-" AND (foo',
    '*:*',
    'title:*',
    'title:?',
    'title:...*',
    '??',
    '山',
    '🎸',
    '🇫🇷',
    'title:"🇫🇷"',
    '‼️',
  ])('keeps the filtered query %j intact', async (query) => {
    routeSearch(0);
    const result = await runToolContract(iaSearchItems, { query, collection: 'gutenberg' });
    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([
      `(${query}) AND collection:"gutenberg"`,
      'identifier:"gutenberg" AND mediatype:collection',
    ]);
  });

  it('passes title:"" through to Advanced Search so it fails upstream as invalid_query', async () => {
    const upstream = 'a quoted string is empty (near char """ at position 28)';
    routeSearchWith(errorBody(upstream));

    const result = await runToolContract(iaSearchItems, { query: 'title:""' });

    expect(http.calls).toHaveLength(1);
    expect(solrQueries()).toEqual(['title:""']);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: expect.stringContaining(upstream),
      data: { reason: 'invalid_query' },
    });
  });

  it.each(['...', '÷', '"÷"', '("÷")', '((("÷")))'])(
    'keeps the empty-page notice for unfiltered %j',
    async (query) => {
      routeSearch(0);
      const result = await runToolContract(iaSearchItems, { query, creator: ' ' });
      expect(solrQueries()).toEqual([query]);
      expect(result.structuredContent).toMatchObject({ items: [], total_found: 0 });
      expect(contentText(result)).toContain(escapeMarkdownInline(`No items matched "${query}"`));
    },
  );

  it('describes punctuation- or symbol-only terms on query and invalid_query', () => {
    expect(iaSearchItems.input.shape.query.description).toContain('punctuation- or symbol-only');
    const entry = iaSearchItems.errors?.find((e) => e.reason === 'invalid_query');
    expect(entry?.when).toContain('punctuation- or symbol-only');
    expect(entry?.recovery).toContain('punctuation or symbols');
  });

  it.each([
    ['a top-level OR', 'tesla OR edison', '(tesla OR edison) AND mediatype:"texts"'],
    ['a leading NOT', 'NOT edison', '(NOT edison) AND mediatype:"texts"'],
    ['the match-all query', '*', '(*) AND mediatype:"texts"'],
  ])('parenthesizes %s so the filter binds to all of it', async (_label, query, q) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query, mediatype: 'texts' });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([q]);
  });

  it('sends a query with no filter unwrapped', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    await runToolContract(iaSearchItems, { query: 'tesla OR edison' });

    expect(solrQueries()).toEqual(['tesla OR edison']);
  });

  it.each([
    ['one trailing backslash, filtered', { query: 'tesla\\', mediatype: 'texts' }],
    ['three trailing backslashes, filtered', { query: 'tesla\\\\\\', mediatype: 'texts' }],
    ['one trailing backslash, unfiltered', { query: 'tesla\\' }],
    ['a lone backslash', { query: ' \\ ' }],
  ])('answers a query ending in %s as invalid_query before any request', async (_label, input) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, input);

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message:
          'query ends in a backslash that escapes nothing, which Advanced Search cannot parse.',
        data: { reason: 'invalid_query', recovery: { hint: hint('invalid_query') } },
      },
    });
    expect(contentText(result)).toContain(`Recovery: ${hint('invalid_query')}`);
    expect(http.calls).toHaveLength(0);
  });

  it.each([
    [
      'an escaped trailing backslash, filtered',
      { query: 'tesla\\\\', mediatype: 'texts' },
      '(tesla\\\\) AND mediatype:"texts"',
    ],
    ['an escaped trailing backslash, unfiltered', { query: 'tesla\\\\' }, 'tesla\\\\'],
    [
      'a backslash before the last character',
      { query: 'tesla\\-x', mediatype: 'texts' },
      '(tesla\\-x) AND mediatype:"texts"',
    ],
  ])('sends a query ending in %s as given inside the wrap', async (_label, input, q) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, input);

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([q]);
  });

  it('wraps the query once and ANDs every filter after it', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    await runToolContract(iaSearchItems, {
      query: 'tesla OR edison',
      mediatype: 'texts',
      collection: 'gutenberg',
      creator: 'Charles Dickens',
      language: 'eng',
      date_from: '1850',
      date_to: '1890',
    });

    expect(solrQueries()).toEqual([
      '(tesla OR edison) AND mediatype:"texts" AND collection:"gutenberg" AND ' +
        'creator:"Charles Dickens"~2 AND language:("eng" OR "en" OR "English") AND ' +
        'date:[1850-01-01 TO 1890-12-31]',
    ]);
  });
});

describe('ia_search_items creator filter', () => {
  /** A name of `n` tokens. */
  const name = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

  it.each([
    ['Charles Dickens', 'creator:"Charles Dickens"~2'],
    ['Johann Wolfgang von Goethe', 'creator:"Johann Wolfgang von Goethe"~6'],
    ['Dickens, Charles, 1812-1870', 'creator:"Dickens, Charles, 1812-1870"~6'],
    ['Plato', 'creator:"Plato"'],
    ['夏目漱石', 'creator:"夏目漱石"'],
    ['Renée Fleming', 'creator:"Renée Fleming"~2'],
    [name(34), `creator:"${name(34)}"~66`],
    [name(35), `creator:"${name(35)}"`],
  ])('sends %j as %s', async (creator, clause) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: '*', creator });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([`(*) AND ${clause}`]);
  });

  it('describes how creator matches and where an exact phrase goes', () => {
    const description = iaSearchItems.input.shape.creator.description ?? '';
    expect(description).toContain('any order');
    expect(description).toContain('creator:"Charles Dickens" in query');
  });
});

describe('ia_search_items filter value text', () => {
  it.each([
    ['creator', 'Flann O"Brien', 'creator:"Flann O Brien"~4'],
    ['collection', 'a"b', 'collection:"a b"'],
    ['language', 'eng"', 'language:"eng "'],
  ])('sends a " in %s as a space', async (field, value, clause) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: '*', [field]: value });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([`(*) AND ${clause}`]);
  });

  it('escapes a backslash in a filter value', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    await runToolContract(iaSearchItems, { query: '*', collection: 'a\\b' });

    expect(solrQueries()).toEqual(['(*) AND collection:"a\\\\b"']);
  });

  it.each([
    ['collection', 'a/b', 'collection:"a\\/b"'],
    ['creator', 'AC/DC', 'creator:"AC\\/DC"~2'],
    ['language', 'a/b', 'language:"a\\/b"'],
    ['collection', 'a\\/b', 'collection:"a\\\\\\/b"'],
  ])('escapes a / in %s %j as \\/', async (field, value, clause) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: '*', [field]: value });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([`(*) AND ${clause}`]);
  });

  it('answers collection "a/b" with an empty page naming it in the no-match notice', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', collection: 'a/b' });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([
      '(tesla) AND collection:"a\\/b"',
      'identifier:"a\\/b" AND mediatype:collection',
    ]);
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toContain('No items matched "tesla" with collection "a/b".');
    expect(contentText(result)).toContain('No items matched');
  });

  it.each([
    ['creator', '-'],
    ['creator', '"'],
    ['creator', '.,; ()'],
    ['language', '-'],
    ['language', '"́"'],
  ])('rejects a %s of %j, with no letter or digit, before any request', async (field, value) => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, { query: '*', [field]: value });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_filter', field, recovery: { hint: hint('invalid_filter') } },
      },
    });
    expect(contentText(result)).toContain(`${field} has no letter or digit`);
    expect(contentText(result)).toContain(`Recovery: ${hint('invalid_filter')}`);
    expect(contentText(result)).toContain('(reason invalid_filter');
    expect(http.calls).toHaveLength(0);
  });

  it('sends a collection with no letter or digit as given: it is matched exactly', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, { query: '*', collection: '-' });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([
      '(*) AND collection:"-"',
      'identifier:"-" AND mediatype:collection',
    ]);
  });

  it.each([
    ['creator', '1812', 'creator:"1812"'],
    ['language', '639', 'language:"639"'],
  ])('sends a %s of digits alone as its filter', async (field, value, clause) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: '*', [field]: value });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([`(*) AND ${clause}`]);
  });
});

describe('ia_search_items collection given as an archive.org URL', () => {
  it.each([
    'https://archive.org/details/gutenberg',
    'archive.org/details/gutenberg?tab=collection',
    'http://www.archive.org/details/gutenberg/',
  ])('filters by the collection identifier %s names', async (collection) => {
    routeSearch(39, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'pride', collection });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual(['(pride) AND collection:"gutenberg"']);
  });

  it('names the collection identifier in the no-match notice on both surfaces', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, {
      query: 'zzz',
      collection: 'https://archive.org/details/gutenberg',
    });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('with collection "gutenberg"');
    expect(notice).not.toContain('https://');
    expect(contentText(result)).toContain('with collection "gutenberg"');
  });

  it.each([
    [
      'a download URL',
      'https://archive.org/download/gutenberg',
      'collection:"https:\\/\\/archive.org\\/download\\/gutenberg"',
    ],
    [
      'a URL on another host',
      'https://example.com/details/gutenberg',
      'collection:"https:\\/\\/example.com\\/details\\/gutenberg"',
    ],
    ['a value with a colon', 'gutenberg:books', 'collection:"gutenberg:books"'],
  ])('sends %s as given, each / escaped', async (_label, collection, clause) => {
    routeSearch(0);

    await runToolContract(iaSearchItems, { query: '*', collection });

    expect(solrQueries()).toEqual([
      `(*) AND ${clause}`,
      `${clause.replace(/^collection:/, 'identifier:')} AND mediatype:collection`,
    ]);
  });
});

describe('ia_search_items language filter', () => {
  it.each([
    ['eng', '"eng" OR "en" OR "English"'],
    ['ENG', '"ENG" OR "en" OR "English"'],
    ['English', '"English" OR "eng" OR "en"'],
    ['en', '"en" OR "eng" OR "English"'],
    ['fre', '"fre" OR "fra" OR "fr" OR "French"'],
    ['french', '"french" OR "fre" OR "fra" OR "fr"'],
    ['scr', '"scr" OR "hrv" OR "hr" OR "Croatian"'],
    ['Papiamento', '"Papiamento" OR "pap"'],
    ['Greek', '"Greek" OR "gre" OR "ell" OR "el" OR "Modern Greek"'],
    ['Norwegian', '"Norwegian" OR "nor"'],
    ['no', '"no" OR "nor" OR "Norwegian"'],
  ])('sends %s as every spelling of its language', async (language, spellings) => {
    routeSearch(1, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: '*', language });

    expect(result.isError).toBeFalsy();
    expect(solrQueries()).toEqual([`(*) AND language:(${spellings})`]);
  });

  it.each(['Norwegian (Bokmål)', 'chi_tra', '__proto__', 'constructor'])(
    'sends %s, outside the table, as given',
    async (language) => {
      routeSearch(1, [{ identifier: 'a' }]);

      const result = await runToolContract(iaSearchItems, { query: '*', language });

      expect(result.isError).toBeFalsy();
      expect(solrQueries()).toEqual([`(*) AND language:"${language}"`]);
    },
  );

  it('trims a language before reading its spellings, and omits a blank one', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    const padded = await runToolContract(iaSearchItems, { query: '*', language: '  English\t' });
    const blank = await runToolContract(iaSearchItems, { query: '*', language: '   ' });

    expect(padded.isError).toBeFalsy();
    expect(blank.isError).toBeFalsy();
    expect(solrQueries()).toEqual(['(*) AND language:("English" OR "eng" OR "en")', '*']);
  });

  it('describes how language matches and where an exact spelling goes', () => {
    const description = iaSearchItems.input.shape.language.description ?? '';
    expect(description).toContain('Case-insensitive');
    expect(description).toContain('language:"eng" in query');
  });
});

describe('ia_search_items filter and sort text in linear time', () => {
  /** The smallest input timed; each larger one doubles it, up to 64× (320k). */
  const BASE_CHARS = 5_000;
  const MAX_CHARS = 320_000;

  /** Base-and-size pairs timed at each size; the least growth across them is kept. */
  const PAIRS = 3;

  /** CPU ceiling for one call at any size: about 10× the slowest 320k case measured (58 ms). */
  const MAX_CPU_MS = 600;

  /** One tool call with `field` set to `text`, answered by an empty page. */
  const call = (field: string) => (text: string) => async () => {
    http.reset();
    routeSearch(0);
    await runToolContract(iaSearchItems, { query: '*', [field]: text });
  };

  /**
   * Times the call `setup(n)` builds from 5k characters to 320k, doubling, timing the 5k call
   * again beside each size. Each size must stay under `MAX_CPU_MS` before the next one runs, so
   * a quadratic fails at a small size instead of hanging at 320k; at 320k the least growth over
   * the 5k call across the pairs must stay under 256, four times the 64 of linear work and
   * sixteen times under the 4,096 of quadratic.
   */
  const expectLinear = async (setup: (n: number) => () => Promise<void>) => {
    const base = setup(BASE_CHARS);
    let growth = Number.POSITIVE_INFINITY;
    for (let n = 2 * BASE_CHARS; n <= MAX_CHARS; n *= 2) {
      const sized = setup(n);
      let least = Number.POSITIVE_INFINITY;
      growth = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < PAIRS; pair++) {
        const tBase = await cpuMsPerCall(base);
        const tSized = await cpuMsPerCall(sized);
        least = Math.min(least, tSized);
        growth = Math.min(growth, tSized / tBase);
      }
      expect(least, `${least.toFixed(3)} ms CPU at ${n} characters`).toBeLessThan(MAX_CPU_MS);
    }
    expect(growth, `${growth.toFixed(1)}× the 5k time at 320k`).toBeLessThan(256);
  };

  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  it.each([
    ['creator', 'words and dashes', (n: number) => fill('a-', n)],
    ['creator', 'words and slashes', (n: number) => fill('a/', n)],
    ['collection', 'words and slashes', (n: number) => fill('a/', n)],
    ['creator', 'one digit run', (n: number) => '1'.repeat(n)],
    ['creator', 'letters with combining marks', (n: number) => fill('á', n)],
    ['creator', 'one long line ending in a break', (n: number) => `${fill('§1 x', n - 2)}\ny`],
    ['creator', 'line breaks throughout', (n: number) => fill('a  \r\n', n)],
    ['creator', 'punctuation only, rejected', (n: number) => '-'.repeat(n)],
    ['creator', 'line breaks and no letter, rejected', (n: number) => fill('-  \r\n', n)],
    ['language', 'one long line ending in a break', (n: number) => `${fill('§1 x', n - 2)}\ny`],
    ['language', 'punctuation only, rejected', (n: number) => '-'.repeat(n)],
    ['sort', 'one long line ending in a break', (n: number) => `${fill('§1 x', n - 2)}\ny`],
    ['sort', 'line breaks throughout', (n: number) => fill('a  \r\n', n)],
    ['sort', 'one digit run with no direction', (n: number) => '1'.repeat(n)],
    ['sort', 'one digit run and a direction', (n: number) => `${'1'.repeat(n - 5)} DESC`],
    ['sort', 'a field and a whitespace run', (n: number) => `1${' '.repeat(n - 2)}x`],
    ['sort', 'fields with no direction', (n: number) => fill('1,', n)],
    ['sort', 'commas only', (n: number) => ','.repeat(n)],
    ['sort', 'a long direction word', (n: number) => `date:${'d'.repeat(n)}`],
    ['sort', 'a run of backticks', (n: number) => '`'.repeat(n)],
    ['sort', 'a dash and one digit run', (n: number) => `-${'1'.repeat(n - 1)}`],
    ['sort', 'one digit run, a colon, and a direction', (n: number) => `${'1'.repeat(n - 5)}:DESC`],
    [
      'sort',
      'whitespace runs around a colon',
      (n: number) =>
        `1${' '.repeat(Math.floor((n - 6) / 2))}:${' '.repeat(Math.ceil((n - 6) / 2))}desc`,
    ],
    ['sort', 'a colon and a whitespace run', (n: number) => `1:${' '.repeat(n - 3)}x`],
    [
      'sort',
      'a dash, one digit run, and a colon direction',
      (n: number) => `-${'1'.repeat(n - 6)}:desc`,
    ],
    [
      'sort',
      'a dash and one long line ending in a break',
      (n: number) => `-${'1'.repeat(n - 3)}\ny`,
    ],
    ['sort', 'line breaks throughout after a colon', (n: number) => `1:${fill('  \r\n', n - 3)}x`],
    ['sort', 'dashed and colon-directed fields', (n: number) => fill('-1,1:desc,', n)],
  ])(
    'handles a %s of %s in linear time',
    async (field, _shape, build) => {
      const send = call(field);
      await expectLinear((n) => send(build(n)));
    },
    0,
  );
});

describe('ignoredSearchTerm linear time', () => {
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const MAX_CPU_MS_PER_CHAR = 0.001;

  const CASES: ReadonlyArray<
    readonly [string, (n: number) => string, boolean, (result: string | undefined) => void]
  > = [
    [
      'deeply nested balanced parentheses',
      (n) => `${'('.repeat(Math.floor(n / 2))}title:"-"${')'.repeat(Math.floor(n / 2))}`,
      false,
      (r) => expect(r).toBe('title:"-"'),
    ],
    [
      'deeply nested unbalanced open parentheses',
      (n) => '('.repeat(n),
      false,
      (r) => expect(r).toBeUndefined(),
    ],
    [
      'deeply nested analyzed field group',
      (n) => `title:${'('.repeat(Math.floor(n / 2))}"-"${')'.repeat(Math.floor(n / 2))}`,
      false,
      (r) => expect(r?.startsWith('title:((')).toBe(true),
    ],
    [
      'deep mixed conjunction',
      (n) => `title:${'('.repeat(n / 2)}"-" AND oliver${')'.repeat(n / 2)}`,
      false,
      (r) => expect(r).toBe('"-"'),
    ],
    [
      'mixed group with breaks throughout',
      (n) => `title:(oliver${fill('  \r\n', n)}"÷")`,
      false,
      (r) => expect(r).toBe('"÷"'),
    ],
    [
      'mixed group ending a long line',
      (n) => `title:(${'x'.repeat(n)}\n"-")`,
      false,
      (r) => expect(r).toBe('"-"'),
    ],
    [
      'repeated unfielded ignored quotes',
      (n) => fill('"÷" ', n),
      false,
      (r) => expect(r).toBe('"÷"'),
    ],
    [
      'repeated unfielded word quotes',
      (n) => fill('"a" ', n),
      true,
      (r) => expect(r).toBeUndefined(),
    ],
    [
      'long ignored symbol value',
      (n) => `title:"${'÷'.repeat(n)}"`,
      false,
      (r) => expect(r?.startsWith('title:"÷')).toBe(true),
    ],
    [
      'long ignored symbol value ending in <',
      (n) => `title:"${'÷'.repeat(n)}<"`,
      false,
      (r) => expect(r).toBeUndefined(),
    ],
    [
      'one long line ending in a break',
      (n) => `${fill('÷', n - 2)}\ny`,
      true,
      (r) => expect(r).toBeUndefined(),
    ],
    [
      'line breaks throughout (whitespace only)',
      (n) => fill('  \r\n', n),
      true,
      (r) => expect(r).toBeDefined(),
    ],
    [
      'line breaks throughout (scanner path)',
      (n) => fill('a  \r\n', n),
      true,
      (r) => expect(r).toBeUndefined(),
    ],
  ];

  it.each(CASES)(
    'scans %s in linear time without recursion',
    async (_label, build, filtered, verify) => {
      await expectLinearDoubling(
        (n) => {
          const query = build(n);
          return () => ignoredSearchTerm(query, filtered);
        },
        MAX_CPU_MS_PER_CHAR,
        (large) => verify(large()),
      );
    },
    0,
  );
});

describe('ia_search_items list-valued title and date', () => {
  /** Records as Advanced Search returned them on 2026-10-12. */
  const TUXCAST = {
    identifier: 'TuxCastDE-News-1-vom-23-45-6789',
    mediatype: 'movies',
    title: [...'TuxCastDENew#1vom23.456789'],
    date: [
      '0006-01-01T00:00:00Z',
      '0007-01-01T00:00:00Z',
      '0008-01-01T00:00:00Z',
      '0009-01-01T00:00:00Z',
      '0004-01-01T00:00:00Z',
      '0005-01-01T00:00:00Z',
      '0002-01-01T00:00:00Z',
      '0003-01-01T00:00:00Z',
    ],
  };
  const PIRACY = {
    identifier: 'ArchiveIt-Collection-3226',
    mediatype: 'collection',
    creator: "Seamen's Church Institute of NY & NJ",
    title: 'Piracy',
    date: ['2012-06-26T00:00:00Z', '2012-08-14T00:00:00Z'],
  };
  const PLAIN = { identifier: 'plain', title: 'Plain Title', date: '1998-01-01T00:00:00Z' };

  it('relays list and string values as received on both surfaces', async () => {
    routeSearch(3, [TUXCAST, PIRACY, PLAIN]);

    const result = await runToolContract(iaSearchItems, { query: 'news', sort: 'date asc' });

    expect(result.isError).toBeFalsy();
    const { items } = result.structuredContent as {
      items: { identifier: string; title?: unknown; date?: unknown }[];
    };
    expect(items.map(({ identifier, title, date }) => ({ identifier, title, date }))).toEqual([
      { identifier: TUXCAST.identifier, title: TUXCAST.title, date: TUXCAST.date },
      { identifier: PIRACY.identifier, title: PIRACY.title, date: PIRACY.date },
      { identifier: PLAIN.identifier, title: PLAIN.title, date: PLAIN.date },
    ]);
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();

    expect(firstTextBlock(result.content).text).toBe(
      "**3 total results** — Page 1 (3 shown, 50 per page)\n\n## TuxCastDE-News-1-vom-23-45-6789\n**Title:**\n\n- T\n- u\n- x\n- C\n- a\n- s\n- t\n- D\n- E\n- N\n- e\n- w\n- \\#\n- 1\n- v\n- o\n- m\n- 2\n- 3\n- .\n- 4\n- 5\n- 6\n- 7\n- 8\n- 9\n\n**Identifier:** TuxCastDE-News-1-vom-23-45-6789\n**Media Type:** movies\n**Date:**\n\n- 0006-01-01T00:00:00Z\n- 0007-01-01T00:00:00Z\n- 0008-01-01T00:00:00Z\n- 0009-01-01T00:00:00Z\n- 0004-01-01T00:00:00Z\n- 0005-01-01T00:00:00Z\n- 0002-01-01T00:00:00Z\n- 0003-01-01T00:00:00Z\n\n## Piracy\n**Identifier:** ArchiveIt-Collection-3226\n**Media Type:** collection\n**Creator:** Seamen's Church Institute of NY & NJ\n**Date:**\n\n- 2012-06-26T00:00:00Z\n- 2012-08-14T00:00:00Z\n\n## Plain Title\n**Identifier:** plain\n**Date:** 1998-01-01T00:00:00Z\n",
    );
  });

  it('lists each creator and collection of a record, and keeps a one-value list inline', async () => {
    // Advanced Search records as returned on 2026-11-17, downloads left out.
    routeSearch(2, [
      {
        identifier: 'prideprejudice00aust',
        title: 'Pride and prejudice',
        creator: ['Austen, Jane, 1775-1817', 'Thomson, Hugh, 1860-1920, ill'],
        mediatype: 'texts',
        date: '1894-01-01T00:00:00Z',
        collection: ['newyorkpubliclibrary', 'americana'],
      },
      {
        identifier: '00hamigoog',
        title: ['Afganistan', 'Афганистанъ'],
        creator: 'Hamilton, A. (Angus), 1874-1913',
        mediatype: 'texts',
        date: '1908-01-01T00:00:00Z',
        collection: ['americana'],
      },
    ]);

    const result = await runToolContract(iaSearchItems, {
      query: 'identifier:(prideprejudice00aust OR 00hamigoog)',
    });

    expect(result.isError).toBeFalsy();
    expect(firstTextBlock(result.content).text).toBe(
      '**2 total results** — Page 1 (2 shown, 50 per page)\n\n## Pride and prejudice\n**Identifier:** prideprejudice00aust\n**Media Type:** texts\n**Creator:**\n\n- Austen, Jane, 1775-1817\n- Thomson, Hugh, 1860-1920, ill\n\n**Date:** 1894-01-01T00:00:00Z\n**Collection:**\n\n- newyorkpubliclibrary\n- americana\n\n## 00hamigoog\n**Title:**\n\n- Afganistan\n- Афганистанъ\n\n**Identifier:** 00hamigoog\n**Media Type:** texts\n**Creator:** Hamilton, A. (Angus), 1874-1913\n**Date:** 1908-01-01T00:00:00Z\n**Collection:** americana\n',
    );
  });
});

describe('ia_search_items publicdate', () => {
  /** Advanced Search records as returned on 2026-11-22 for fl[] identifier, date, publicdate, addeddate. */
  const DATED = [
    {
      addeddate: '2006-12-06T00:00:00Z',
      identifier: 'achristmascarol19505gut',
      publicdate: '2014-10-24T16:15:43Z',
    },
    {
      addeddate: '2012-08-02T21:50:12Z',
      identifier: 'HisNewJobCharlesChaplin-1915',
      publicdate: '2012-08-02T23:04:20Z',
    },
    {
      addeddate: '2011-06-09T13:41:52Z',
      date: '1931-01-01T00:00:00Z',
      identifier: 'kinematographyea1931kine',
      publicdate: '2011-06-09T13:41:55Z',
    },
    {
      addeddate: '2007-07-26T11:49:10Z',
      date: '1894-01-01T00:00:00Z',
      identifier: 'prideprejudice00aust',
      publicdate: '2007-07-26T11:49:20Z',
    },
  ];

  /** `openmind_ep431` as Advanced Search returned it on 2026-11-22: an item indexed without publicdate. */
  const NO_PUBLICDATE = {
    collection: ['open_mind', 'newsandpublicaffairs'],
    creator: 'Open Mind',
    date: '2007-09-27T00:00:00Z',
    downloads: 259,
    identifier: 'openmind_ep431',
    mediatype: 'movies',
    title: "Boosting America's Sagging Self Image",
  };

  it('relays publicdate as received after date on both surfaces, and no addeddate', async () => {
    routeSearch(4, DATED);

    const result = await runToolContract(iaSearchItems, {
      query:
        'identifier:(achristmascarol19505gut OR prideprejudice00aust OR HisNewJobCharlesChaplin-1915 OR kinematographyea1931kine)',
      sort: 'identifier asc',
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { items: unknown[] }).items).toEqual([
      { identifier: 'achristmascarol19505gut', publicdate: '2014-10-24T16:15:43Z' },
      { identifier: 'HisNewJobCharlesChaplin-1915', publicdate: '2012-08-02T23:04:20Z' },
      {
        identifier: 'kinematographyea1931kine',
        date: '1931-01-01T00:00:00Z',
        publicdate: '2011-06-09T13:41:55Z',
      },
      {
        identifier: 'prideprejudice00aust',
        date: '1894-01-01T00:00:00Z',
        publicdate: '2007-07-26T11:49:20Z',
      },
    ]);
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
    expect(firstTextBlock(result.content).text).toBe(
      '**4 total results** — Page 1 (4 shown, 50 per page)\n\n## achristmascarol19505gut\n**Identifier:** achristmascarol19505gut\n**Public Date:** 2014-10-24T16:15:43Z\n\n## HisNewJobCharlesChaplin-1915\n**Identifier:** HisNewJobCharlesChaplin-1915\n**Public Date:** 2012-08-02T23:04:20Z\n\n## kinematographyea1931kine\n**Identifier:** kinematographyea1931kine\n**Date:** 1931-01-01T00:00:00Z\n**Public Date:** 2011-06-09T13:41:55Z\n\n## prideprejudice00aust\n**Identifier:** prideprejudice00aust\n**Date:** 1894-01-01T00:00:00Z\n**Public Date:** 2007-07-26T11:49:20Z\n',
    );
  });

  it('omits publicdate from a record that has none, and the page succeeds', async () => {
    routeSearch(1, [NO_PUBLICDATE]);

    const result = await runToolContract(iaSearchItems, { query: 'identifier:openmind_ep431' });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { items: unknown[] }).items).toEqual([NO_PUBLICDATE]);
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
    expect(firstTextBlock(result.content).text).toBe(
      "**1 total results** — Page 1 (1 shown, 50 per page)\n\n## Boosting America's Sagging Self Image\n**Identifier:** openmind_ep431\n**Media Type:** movies\n**Creator:** Open Mind\n**Date:** 2007-09-27T00:00:00Z\n**Views:** 259\n**Collection:**\n\n- open_mind\n- newsandpublicaffairs\n",
    );
  });

  it('requests publicdate and sends the date_from / date_to clause unchanged', async () => {
    routeSearch(1, [{ identifier: 'a' }]);

    await runToolContract(iaSearchItems, { query: 'tesla', date_from: '1950', date_to: '1959' });

    expect(solrQueries()).toEqual(['(tesla) AND date:[1950-01-01 TO 1959-12-31]']);
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://archive.org/advancedsearch.php?q=%28tesla%29+AND+date%3A%5B1950-01-01+TO+1959-12-31%5D&output=json&rows=50&page=1&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator&fl%5B%5D=mediatype&fl%5B%5D=date&fl%5B%5D=publicdate&fl%5B%5D=downloads&fl%5B%5D=avg_rating&fl%5B%5D=num_reviews&fl%5B%5D=collection&fl%5B%5D=volume&fl%5B%5D=language&fl%5B%5D=access-restricted-item&sort%5B%5D=downloads+desc&sort%5B%5D=identifier+asc',
    ]);
  });

  it('says date_from and date_to match the publication date and points upload-time ranges at publicdate', () => {
    for (const field of ['date_from', 'date_to'] as const) {
      const description = iaSearchItems.input.shape[field].description ?? '';
      expect(description).toContain('publication date');
      expect(description).toContain('An item with no date never matches.');
      expect(description).toContain(
        'For an upload-time range, put publicdate in query instead, e.g. publicdate:[2026-11-01 TO 2026-11-21]; a bare upper date covers its whole day.',
      );
    }
  });

  it('describes publicdate on the row, and no description calls date an upload date', () => {
    const row = iaSearchItems.output.shape.items.element.shape;
    expect(row.publicdate.description).toContain('ISO 8601 in UTC');
    expect(iaSearchItems.description).toContain('upload dates (publicdate)');
    const advertised = JSON.stringify([
      iaSearchItems.description,
      z.toJSONSchema(iaSearchItems.input, { io: 'input' }),
      z.toJSONSchema(iaSearchItems.output, { io: 'output' }),
    ]);
    expect(advertised).not.toMatch(/\bor\s+upload\b/);
  });
});

describe('ia_search_items review ratings', () => {
  /** Barton Hall, 1977-05-08: 5 with one review sorts above 4.78 with 300 reviews. */
  const BARTON_HALL = [
    {
      identifier: 'gd1977-05-08.137571.mtx-2aud.dusborne.flac24',
      mediatype: 'etree',
      avg_rating: 5,
      num_reviews: 1,
    },
    {
      identifier: 'gd77-05-08.sbd.hicks.4982.sbeok.shnf',
      mediatype: 'etree',
      downloads: 2_000_000,
      avg_rating: 4.78,
      num_reviews: 300,
    },
  ];

  it('requests avg_rating and num_reviews in the same fl[] list', async () => {
    routeSearch(0);

    await runToolContract(iaSearchItems, { query: 'tesla' });

    const [call] = http.calls;
    const fields = new URL(call?.request.url ?? '').searchParams.getAll('fl[]');
    expect(fields).toContain('avg_rating');
    expect(fields).toContain('num_reviews');
    expect(http.calls).toHaveLength(1);
  });

  it('returns each row rating and review count on both surfaces', async () => {
    routeSearch(2, BARTON_HALL);

    const result = await runToolContract(iaSearchItems, {
      query: 'date:1977-05-08',
      collection: 'GratefulDead',
      sort: 'avg_rating desc',
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { items: unknown[] }).items).toEqual(BARTON_HALL);
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
    expect(firstTextBlock(result.content).text).toBe(
      '**2 total results** — Page 1 (2 shown, 50 per page)\n\n## gd1977-05-08.137571.mtx-2aud.dusborne.flac24\n**Identifier:** gd1977-05-08.137571.mtx-2aud.dusborne.flac24\n**Media Type:** etree\n**Average Rating:** 5\n**Reviews:** 1\n\n## gd77-05-08.sbd.hicks.4982.sbeok.shnf\n**Identifier:** gd77-05-08.sbd.hicks.4982.sbeok.shnf\n**Media Type:** etree\n**Views:** 2,000,000\n**Average Rating:** 4.78\n**Reviews:** 300\n',
    );
  });

  it('returns and renders an avg_rating of 0 from one review', async () => {
    routeSearch(1, [{ identifier: 'rre2017-06-15', avg_rating: 0, num_reviews: 1 }]);

    const result = await runToolContract(iaSearchItems, { query: 'identifier:rre2017-06-15' });

    expect((result.structuredContent as { items: unknown[] }).items).toEqual([
      { identifier: 'rre2017-06-15', avg_rating: 0, num_reviews: 1 },
    ]);
    expect(contentText(result)).toContain('**Average Rating:** 0\n**Reviews:** 1\n');
  });

  it.each([
    ['neither field', {}],
    ['a string, a null', { avg_rating: '4.78', num_reviews: null }],
    ['a list, an object', { avg_rating: [4.78], num_reviews: { count: 300 } }],
  ])('omits both rating fields from a row with %s, on both surfaces', async (_label, fields) => {
    routeSearch(2, [{ identifier: 'unrated', downloads: 7, ...fields }, BARTON_HALL[1]]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla' });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { items: unknown[] }).items).toEqual([
      { identifier: 'unrated', downloads: 7 },
      BARTON_HALL[1],
    ]);
    expect(contentText(result)).toContain(
      '## unrated\n**Identifier:** unrated\n**Views:** 7\n\n## gd77-05-08',
    );
  });

  it('describes both fields on the row and in the tool description', () => {
    const row = iaSearchItems.output.shape.items.element.shape;
    expect(row.avg_rating.description).toContain('0 to 5');
    expect(row.avg_rating.description).toContain('rated reviews only');
    expect(row.num_reviews.description).toContain('unrated');
    expect(row.downloads.description).toContain('views');
    expect(iaSearchItems.input.shape.sort.description).toContain('downloads orders by views');
    expect(row.num_reviews.description).toContain('reviews');
    expect(iaSearchItems.description).toContain('average review ratings (avg_rating)');
    expect(iaSearchItems.description).toContain('review counts (num_reviews)');
  });
});

describe('ia_search_items volume, language, and access_restricted', () => {
  /** Advanced Search rows captured 2026-12-16 for title:"geography of strabo" AND mediatype:texts. */
  const STRABO_DOCS = [
    {
      identifier: 'geographyofstrab01strauoft',
      language: ['eng', 'grc'],
      title: 'The geography of Strabo.',
      volume: '1',
    },
    {
      identifier: 'geographyofstrab01strarich',
      language: 'eng',
      title: 'The geography of Strabo',
      volume: '1',
    },
    {
      identifier: 'in.ernet.dli.2015.57227',
      language: ['eng', 'grc'],
      title: 'Geography Of Strabo Vol 3',
    },
  ];

  /** Advanced Search rows captured 2026-12-16 for title:"seattle city directory" AND mediatype:texts. */
  const SEATTLE_DOCS = [
    {
      identifier: 'seattlecitydirec00seat',
      language: 'eng',
      title: 'Seattle city directory ..',
      volume: '00',
    },
    {
      'access-restricted-item': 'true',
      identifier: '1977seattlecityd0000unse',
      language: 'eng',
      title: '1977 Seattle City Directory',
    },
    {
      'access-restricted-item': 'true',
      identifier: '1978seattlecityd0000unse',
      language: 'eng',
      title: '1978 Seattle City Directory',
    },
  ];

  it('requests volume, language, and access-restricted-item in the same fl[] list', async () => {
    routeSearch(0);

    await runToolContract(iaSearchItems, { query: 'tesla' });

    const [call] = http.calls;
    const fields = new URL(call?.request.url ?? '').searchParams.getAll('fl[]');
    expect(fields).toContain('volume');
    expect(fields).toContain('language');
    expect(fields).toContain('access-restricted-item');
    expect(http.calls).toHaveLength(1);
  });

  it('relays Strabo volume and single/list language on both surfaces', async () => {
    routeSearch(124, STRABO_DOCS);

    const result = await runToolContract(iaSearchItems, {
      query: 'title:"geography of strabo"',
      mediatype: 'texts',
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    expect((result.structuredContent as { items: unknown[] }).items).toEqual([
      {
        identifier: 'geographyofstrab01strauoft',
        title: 'The geography of Strabo.',
        volume: '1',
        language: ['eng', 'grc'],
      },
      {
        identifier: 'geographyofstrab01strarich',
        title: 'The geography of Strabo',
        volume: '1',
        language: 'eng',
      },
      {
        identifier: 'in.ernet.dli.2015.57227',
        title: 'Geography Of Strabo Vol 3',
        language: ['eng', 'grc'],
      },
    ]);
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
    expect(firstTextBlock(result.content).text).toBe(
      '**124 total results** — Page 1 (3 shown, 50 per page)\n\n## The geography of Strabo.\n**Identifier:** geographyofstrab01strauoft\n**Volume:** 1\n**Language:**\n\n- eng\n- grc\n\n## The geography of Strabo\n**Identifier:** geographyofstrab01strarich\n**Volume:** 1\n**Language:** eng\n\n## Geography Of Strabo Vol 3\n**Identifier:** in.ernet.dli.2015.57227\n**Language:**\n\n- eng\n- grc\n',
    );
  });

  it('maps Seattle directory rows with access_restricted: true only when access-restricted-item is "true"', async () => {
    routeSearch(3, SEATTLE_DOCS);

    const result = await runToolContract(iaSearchItems, {
      query: 'title:"seattle city directory"',
      mediatype: 'texts',
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    const items = (result.structuredContent as { items: Record<string, unknown>[] }).items;
    expect(items).toEqual([
      {
        identifier: 'seattlecitydirec00seat',
        title: 'Seattle city directory ..',
        volume: '00',
        language: 'eng',
      },
      {
        identifier: '1977seattlecityd0000unse',
        title: '1977 Seattle City Directory',
        language: 'eng',
        access_restricted: true,
      },
      {
        identifier: '1978seattlecityd0000unse',
        title: '1978 Seattle City Directory',
        language: 'eng',
        access_restricted: true,
      },
    ]);
    expect(items[0]).not.toHaveProperty('access_restricted');
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
    expect(firstTextBlock(result.content).text).toBe(
      '**3 total results** — Page 1 (3 shown, 50 per page)\n\n## Seattle city directory ..\n**Identifier:** seattlecitydirec00seat\n**Volume:** 00\n**Language:** eng\n\n## 1977 Seattle City Directory\n**Identifier:** 1977seattlecityd0000unse\n**Language:** eng\n**Access Restricted:** true\n\n## 1978 Seattle City Directory\n**Identifier:** 1978seattlecityd0000unse\n**Language:** eng\n**Access Restricted:** true\n',
    );
  });

  it('relays list-valued volume and omits all three fields on a sparse row', async () => {
    routeSearch(2, [
      { identifier: 'kinematographyea1931kine', volume: ['1931', '18'] },
      { identifier: 'sparse' },
    ]);

    const result = await runToolContract(iaSearchItems, { query: 'test' });

    expect(result.isError).toBeFalsy();
    const items = (result.structuredContent as { items: Record<string, unknown>[] }).items;
    expect(items).toEqual([
      { identifier: 'kinematographyea1931kine', volume: ['1931', '18'] },
      { identifier: 'sparse' },
    ]);
    expect(items[1]).not.toHaveProperty('volume');
    expect(items[1]).not.toHaveProperty('language');
    expect(items[1]).not.toHaveProperty('access_restricted');
    expect(firstTextBlock(result.content).text).toBe(
      '**2 total results** — Page 1 (2 shown, 50 per page)\n\n## kinematographyea1931kine\n**Identifier:** kinematographyea1931kine\n**Volume:**\n\n- 1931\n- 18\n\n## sparse\n**Identifier:** sparse\n',
    );
  });

  it.each([
    ['an empty string', ''],
    ['an empty list', []],
    ['a number', 1],
    ['a list with a non-string', ['eng', 2]],
    ['an object', { code: 'eng' }],
    ['null', null],
  ])('omits volume and language when each is %s, on both surfaces', async (_label, bad) => {
    routeSearch(2, [{ identifier: 'bad-row', volume: bad, language: bad }, { identifier: 'ok' }]);

    const result = await runToolContract(iaSearchItems, { query: 'test' });

    expect(result.isError).toBeFalsy();
    const items = (result.structuredContent as { items: Record<string, unknown>[] }).items;
    expect(items).toEqual([{ identifier: 'bad-row' }, { identifier: 'ok' }]);
    expect(items[0]).not.toHaveProperty('volume');
    expect(items[0]).not.toHaveProperty('language');
    expect(contentText(result)).not.toContain('**Volume:**');
    expect(contentText(result)).not.toContain('**Language:**');
  });

  it.each([
    ['boolean true', true],
    ['"false"', 'false'],
    ['"TRUE"', 'TRUE'],
    ['a list ["true"]', ['true']],
    ['an empty string', ''],
    ['"1"', '1'],
    ['null', null],
  ])('omits access_restricted when access-restricted-item is %s', async (_label, value) => {
    routeSearch(1, [{ identifier: 'row', 'access-restricted-item': value }]);

    const result = await runToolContract(iaSearchItems, { query: 'test' });

    expect(result.isError).toBeFalsy();
    const items = (result.structuredContent as { items: Record<string, unknown>[] }).items;
    expect(items).toEqual([{ identifier: 'row' }]);
    expect(items[0]).not.toHaveProperty('access_restricted');
    expect(contentText(result)).not.toContain('**Access Restricted:**');
  });

  it('describes volume, language, and access_restricted (noting item-level vs per-file private)', () => {
    const row = iaSearchItems.output.shape.items.element.shape;
    expect(row.volume.description).toContain('Volume');
    expect(row.language.description).toContain('Language');
    expect(row.access_restricted.description).toContain('per file');
    expect(row.access_restricted.description).toContain('private');
    expect(row.access_restricted.description).toContain('ia_get_item');
    expect(iaSearchItems.description).toContain('volumes (volume)');
    expect(iaSearchItems.description).toContain('languages (language)');
    expect(iaSearchItems.description).toContain('access_restricted');
    expect(iaSearchItems.description).toContain('per file');
  });
});

describe('ia_search_items row fields of another shape', () => {
  /** A constructed row with every string-or-list field well formed; each case replaces one. */
  const carol = (): Record<string, unknown> => ({
    identifier: 'achristmascarol19505gut',
    title: 'A Christmas Carol',
    creator: 'Dickens, Charles, 1812-1870',
    mediatype: 'texts',
    date: '1843-01-01T00:00:00Z',
    publicdate: '2014-10-24T16:15:43Z',
    downloads: 812,
    collection: ['gutenberg', 'americana'],
  });

  /** A second constructed row, well formed, that every case returns unchanged. */
  const pride = (): Record<string, unknown> => ({
    identifier: 'prideprejudice00aust',
    title: 'Pride and prejudice',
    creator: ['Austen, Jane, 1775-1817', 'Thomson, Hugh, 1860-1920, ill'],
    mediatype: 'texts',
    date: '1894-01-01T00:00:00Z',
    publicdate: '2007-07-26T11:49:20Z',
    collection: ['newyorkpubliclibrary', 'americana'],
  });

  const HEADER = '**2 total results** — Page 1 (2 shown, 50 per page)\n\n';
  const PRIDE_ITEM = {
    identifier: 'prideprejudice00aust',
    title: 'Pride and prejudice',
    creator: ['Austen, Jane, 1775-1817', 'Thomson, Hugh, 1860-1920, ill'],
    mediatype: 'texts',
    date: '1894-01-01T00:00:00Z',
    publicdate: '2007-07-26T11:49:20Z',
    collection: ['newyorkpubliclibrary', 'americana'],
  };
  const PRIDE_TEXT =
    '## Pride and prejudice\n**Identifier:** prideprejudice00aust\n**Media Type:** texts\n**Creator:**\n\n- Austen, Jane, 1775-1817\n- Thomson, Hugh, 1860-1920, ill\n\n**Date:** 1894-01-01T00:00:00Z\n**Public Date:** 2007-07-26T11:49:20Z\n**Collection:**\n\n- newyorkpubliclibrary\n- americana\n';

  it.each([
    {
      field: 'title',
      shape: 'an object',
      value: { '#text': 'A Christmas Carol' },
      item: {
        identifier: 'achristmascarol19505gut',
        creator: 'Dickens, Charles, 1812-1870',
        mediatype: 'texts',
        date: '1843-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 812,
        collection: ['gutenberg', 'americana'],
      },
      text: '## achristmascarol19505gut\n**Identifier:** achristmascarol19505gut\n**Media Type:** texts\n**Creator:** Dickens, Charles, 1812-1870\n**Date:** 1843-01-01T00:00:00Z\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 812\n**Collection:**\n\n- gutenberg\n- americana\n\n',
    },
    {
      field: 'creator',
      shape: 'a list holding a number',
      value: ['Dickens, Charles, 1812-1870', 1812],
      item: {
        identifier: 'achristmascarol19505gut',
        title: 'A Christmas Carol',
        mediatype: 'texts',
        date: '1843-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 812,
        collection: ['gutenberg', 'americana'],
      },
      text: '## A Christmas Carol\n**Identifier:** achristmascarol19505gut\n**Media Type:** texts\n**Date:** 1843-01-01T00:00:00Z\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 812\n**Collection:**\n\n- gutenberg\n- americana\n\n',
    },
    {
      field: 'creator',
      shape: 'an empty list',
      value: [],
      item: {
        identifier: 'achristmascarol19505gut',
        title: 'A Christmas Carol',
        mediatype: 'texts',
        date: '1843-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 812,
        collection: ['gutenberg', 'americana'],
      },
      text: '## A Christmas Carol\n**Identifier:** achristmascarol19505gut\n**Media Type:** texts\n**Date:** 1843-01-01T00:00:00Z\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 812\n**Collection:**\n\n- gutenberg\n- americana\n\n',
    },
    {
      field: 'mediatype',
      shape: 'a list, where the row takes a single string',
      value: ['texts'],
      item: {
        identifier: 'achristmascarol19505gut',
        title: 'A Christmas Carol',
        creator: 'Dickens, Charles, 1812-1870',
        date: '1843-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 812,
        collection: ['gutenberg', 'americana'],
      },
      text: '## A Christmas Carol\n**Identifier:** achristmascarol19505gut\n**Creator:** Dickens, Charles, 1812-1870\n**Date:** 1843-01-01T00:00:00Z\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 812\n**Collection:**\n\n- gutenberg\n- americana\n\n',
    },
    {
      field: 'date',
      shape: 'a number',
      value: 1843,
      item: {
        identifier: 'achristmascarol19505gut',
        title: 'A Christmas Carol',
        creator: 'Dickens, Charles, 1812-1870',
        mediatype: 'texts',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 812,
        collection: ['gutenberg', 'americana'],
      },
      text: '## A Christmas Carol\n**Identifier:** achristmascarol19505gut\n**Media Type:** texts\n**Creator:** Dickens, Charles, 1812-1870\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 812\n**Collection:**\n\n- gutenberg\n- americana\n\n',
    },
    {
      field: 'publicdate',
      shape: 'a number',
      value: 1414167343,
      item: {
        identifier: 'achristmascarol19505gut',
        title: 'A Christmas Carol',
        creator: 'Dickens, Charles, 1812-1870',
        mediatype: 'texts',
        date: '1843-01-01T00:00:00Z',
        downloads: 812,
        collection: ['gutenberg', 'americana'],
      },
      text: '## A Christmas Carol\n**Identifier:** achristmascarol19505gut\n**Media Type:** texts\n**Creator:** Dickens, Charles, 1812-1870\n**Date:** 1843-01-01T00:00:00Z\n**Views:** 812\n**Collection:**\n\n- gutenberg\n- americana\n\n',
    },
    {
      field: 'collection',
      shape: 'a list holding an object',
      value: ['gutenberg', { identifier: 'americana' }],
      item: {
        identifier: 'achristmascarol19505gut',
        title: 'A Christmas Carol',
        creator: 'Dickens, Charles, 1812-1870',
        mediatype: 'texts',
        date: '1843-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 812,
      },
      text: '## A Christmas Carol\n**Identifier:** achristmascarol19505gut\n**Media Type:** texts\n**Creator:** Dickens, Charles, 1812-1870\n**Date:** 1843-01-01T00:00:00Z\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 812\n\n',
    },
  ])(
    'leaves out a $field that is $shape, keeping its row and the next on both surfaces',
    async ({ field, value, item, text }) => {
      routeSearch(2, [{ ...carol(), [field]: value }, pride()]);

      const result = await runToolContract(iaSearchItems, { query: 'christmas carol' });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { items: unknown[] }).items).toEqual([item, PRIDE_ITEM]);
      expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
      expect(firstTextBlock(result.content).text).toBe(`${HEADER}${text}${PRIDE_TEXT}`);
    },
  );

  it('relays a row of strings and a row of lists in every string-or-list field as received on both surfaces', async () => {
    routeSearch(2, [
      {
        identifier: 'every-field-a-string',
        title: 'A title',
        creator: 'An author',
        mediatype: 'audio',
        date: '1950-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 5,
        collection: 'opensource_audio',
      },
      {
        identifier: 'every-field-a-list',
        title: ['First title', 'Second title'],
        creator: ['Author One', 'Author Two'],
        mediatype: 'texts',
        date: ['1908-01-01T00:00:00Z', '1909-01-01T00:00:00Z'],
        publicdate: ['2012-08-02T21:50:12Z', '2012-08-02T23:04:20Z'],
        downloads: 37,
        collection: ['americana', 'fav-reader', 'europeanlibraries'],
      },
    ]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla' });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { items: unknown[] }).items).toEqual([
      {
        identifier: 'every-field-a-string',
        title: 'A title',
        creator: 'An author',
        mediatype: 'audio',
        date: '1950-01-01T00:00:00Z',
        publicdate: '2014-10-24T16:15:43Z',
        downloads: 5,
        collection: 'opensource_audio',
      },
      {
        identifier: 'every-field-a-list',
        title: ['First title', 'Second title'],
        creator: ['Author One', 'Author Two'],
        mediatype: 'texts',
        date: ['1908-01-01T00:00:00Z', '1909-01-01T00:00:00Z'],
        publicdate: ['2012-08-02T21:50:12Z', '2012-08-02T23:04:20Z'],
        downloads: 37,
        collection: ['americana', 'europeanlibraries'],
      },
    ]);
    expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
    expect(firstTextBlock(result.content).text).toBe(
      '**2 total results** — Page 1 (2 shown, 50 per page)\n\n## A title\n**Identifier:** every-field-a-string\n**Media Type:** audio\n**Creator:** An author\n**Date:** 1950-01-01T00:00:00Z\n**Public Date:** 2014-10-24T16:15:43Z\n**Views:** 5\n**Collection:** opensource_audio\n\n## every-field-a-list\n**Title:**\n\n- First title\n- Second title\n\n**Identifier:** every-field-a-list\n**Media Type:** texts\n**Creator:**\n\n- Author One\n- Author Two\n\n**Date:**\n\n- 1908-01-01T00:00:00Z\n- 1909-01-01T00:00:00Z\n\n**Public Date:**\n\n- 2012-08-02T21:50:12Z\n- 2012-08-02T23:04:20Z\n\n**Views:** 37\n**Collection:**\n\n- americana\n- europeanlibraries\n',
    );
  });
});

describe('ia_search_items collection and creator lists', () => {
  type Item = {
    identifier: string;
    collection?: string | string[];
    creator?: string | string[];
    creator_count?: number;
  };
  const itemsOf = (result: ToolResult) => (result.structuredContent as { items: Item[] }).items;
  const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

  const favorites = (n: number) => Array.from({ length: n }, (_, i) => `fav-account${i}`);
  const authors = (n: number) => Array.from({ length: n }, (_, i) => `Author ${i + 1}`);

  /** `TheVoynichManuscript` on 2026-10-12: three real collections among 3,184 favorites lists. */
  const VOYNICH = {
    identifier: 'TheVoynichManuscript',
    title: 'The Voynich Manuscript',
    mediatype: 'texts',
    collection: [
      'folkscanomy_art',
      'folkscanomy',
      ...favorites(3_184),
      'BooksWithBeautifulIllustrationsAndGraphics',
    ],
  };

  it('drops fav- entries, keeping real collections in upstream order on both surfaces', async () => {
    routeSearch(1, [
      {
        identifier: 'mixed',
        collection: ['fav-a', 'americana', 'fav-b', 'fav-c', 'library_of_congress', 'fav-d'],
      },
    ]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla' });

    expect(itemsOf(result)[0]?.collection).toEqual(['americana', 'library_of_congress']);
    expect(firstTextBlock(result.content).text).toBe(
      '**1 total results** — Page 1 (1 shown, 50 per page)\n\n## mixed\n**Identifier:** mixed\n**Collection:**\n\n- americana\n- library_of_congress\n',
    );
  });

  it('serves a heavily favorited record in under 1 KB per surface', async () => {
    routeSearch(1, [VOYNICH]);

    const result = await runToolContract(iaSearchItems, {
      query: 'tesla',
      mediatype: 'texts',
      rows: 1,
    });

    expect(itemsOf(result)[0]?.collection).toEqual([
      'folkscanomy_art',
      'folkscanomy',
      'BooksWithBeautifulIllustrationsAndGraphics',
    ]);
    expect(bytes(JSON.stringify(result.structuredContent))).toBeLessThan(1_024);
    expect(bytes(contentText(result))).toBeLessThan(1_024);
  });

  it.each([
    ['a list of only fav- entries', ['fav-a', 'fav-b']],
    ['a single fav- string', 'fav-a'],
  ])('omits collection for %s', async (_label, collection) => {
    routeSearch(1, [{ identifier: 'only-favorites', collection }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla' });

    expect(itemsOf(result)[0]).not.toHaveProperty('collection');
    expect(contentText(result)).not.toContain('**Collection:**');
  });

  it.each([
    [409, 10],
    [11, 10],
  ])(
    'keeps the first 10 of %i creators and reports creator_count on both surfaces',
    async (total, kept) => {
      routeSearch(1, [{ identifier: 'arxiv-1402.6728', creator: authors(total) }]);

      const result = await runToolContract(iaSearchItems, {
        query: 'identifier:arxiv-1402.6728',
      });

      const [item] = itemsOf(result);
      expect(item?.creator).toEqual(authors(kept));
      expect(item?.creator_count).toBe(total);
      expect(() => iaSearchItems.output.parse(result.structuredContent)).not.toThrow();
      const text = contentText(result);
      expect(text).toContain(
        `**Creator:** (${kept} of ${total}; ia_get_item lists all)\n\n- Author 1\n- Author 2\n- Author 3\n- Author 4\n- Author 5\n- Author 6\n- Author 7\n- Author 8\n- Author 9\n- Author 10\n`,
      );
      expect(text).not.toContain(`Author ${kept + 1}`);
    },
  );

  it('returns records with no fav- entries and at most 10 creators unchanged', async () => {
    const docs = [
      { identifier: 'ten', creator: authors(10), collection: ['americana'] },
      { identifier: 'single', creator: 'Jane Austen', collection: 'gutenberg' },
      { identifier: 'bare' },
    ];
    routeSearch(3, docs);

    const result = await runToolContract(iaSearchItems, { query: 'tesla' });

    expect(itemsOf(result)).toEqual(docs);
    expect(contentText(result)).not.toContain(' of 10');
  });
});

describe('ia_search_items rows above the 2500 cap', () => {
  type Paged = {
    items: { identifier: string }[];
    rows: number;
    truncated?: boolean;
    shown?: number;
    cap?: number;
    notice?: string;
  };
  const docs = (n: number, from = 1) =>
    Array.from({ length: n }, (_, i) => ({ identifier: `item-${from + i}` }));
  const paged = (result: ToolResult) => result.structuredContent as Paged;

  it.each([
    ['omitted', {}],
    ['1', { page: 1 }],
  ])(
    'serves rows 4000 at 2500 with page %s, disclosing the cap and the next page',
    async (_label, page) => {
      routeSearch(75_700, docs(2500));

      const result = await runToolContract(iaSearchItems, { query: 'tesla', rows: 4000, ...page });

      expect(result.isError).toBeFalsy();
      expect(sentPaging()).toEqual([{ rows: '2500', page: '1' }]);
      const out = paged(result);
      expect(out.items).toHaveLength(2500);
      expect(out).toMatchObject({ rows: 2500, truncated: true, shown: 2500, cap: 2500 });
      expect(out.notice).toContain(
        'results 1–2500 of 75,700. Request rows: 2500, page: 2 for results 2501–5000.',
      );
      const text = contentText(result);
      expect(text).toContain('rows: 2500, page: 2');
      expect(text).toContain('2500 per page');
    },
  );

  it('applies the regular rows rules to limit', async () => {
    routeSearch(0);
    const input = { query: 'smith', limit: 2501 };
    const result = await runToolContract(iaSearchItems, input);
    expect(sentPaging()).toEqual([{ rows: '2500', page: '1' }]);
    expect(result.structuredContent).toMatchObject({ rows: 2500 });
    expect(contentText(result)).toContain('rows 2501');
    const rejected = await runToolContract(iaSearchItems, { ...input, page: 2 });
    expect(errorOf(rejected).data.reason).toBe('rows_over_cap');
    expect(http.calls).toHaveLength(1);
  });

  it.each([5, 6])('rejects limit beside rows %i', async (rows) => {
    const input = { query: 'smith', limit: 5, rows };
    const result = await runToolContract(iaSearchItems, input);
    expect(contentText(result)).toContain('limit is an alias of rows');
    expect(result.structuredContent).toMatchObject({
      error: { data: { recovery: { hint: expect.stringContaining('limit is an alias of rows') } } },
    });
    expect(http.calls).toHaveLength(0);
  });

  it.each([10_000, 10_001])('serves rows %i at 2500', async (rows) => {
    routeSearch(75_700, docs(2500));

    const result = await runToolContract(iaSearchItems, { query: 'tesla', rows });

    expect(sentPaging()).toEqual([{ rows: '2500', page: '1' }]);
    expect(paged(result)).toMatchObject({ rows: 2500, truncated: true, cap: 2500 });
  });

  it('discloses a clamp even when it withheld nothing', async () => {
    routeSearch(150, docs(150));

    const result = await runToolContract(iaSearchItems, { query: 'tesla', rows: 4000 });

    const out = paged(result);
    expect(out.items).toHaveLength(150);
    expect(out.rows).toBe(2500);
    expect(out).not.toHaveProperty('truncated');
    expect(out.notice).toContain('rows 4000 is above the cap of 2,500');
    expect(contentText(result)).not.toContain('page: 2');
  });

  it('keeps the no-match notice alongside a clamp', async () => {
    routeSearch(0, []);
    const result = await runToolContract(iaSearchItems, { query: 'absent', rows: 4000 });
    expect(paged(result)).not.toHaveProperty('truncated');
    for (const message of ['No items matched', 'rows 4000 is above the cap of 2,500']) {
      expect(paged(result).notice).toContain(message);
      expect(contentText(result)).toContain(message);
    }
  });

  it('answers the continuation with the next 2500 results', async () => {
    /** Serves the `rows`-sized block the request's `page` addresses, as Advanced Search does. */
    routeSearchWith((request) => {
      const params = new URL(request.url).searchParams;
      const rows = Number(params.get('rows'));
      const page = Number(params.get('page'));
      return Response.json({
        response: {
          numFound: 75_700,
          start: (page - 1) * rows,
          docs: docs(rows, (page - 1) * rows + 1),
        },
      });
    });

    const result = await runToolContract(iaSearchItems, { query: 'tesla', rows: 2500, page: 2 });

    expect(sentPaging()).toEqual([{ rows: '2500', page: '2' }]);
    const out = paged(result);
    expect(out.items.map((i) => i.identifier)).toEqual(docs(2500, 2501).map((d) => d.identifier));
    expect(out.rows).toBe(2500);
    expect(out).not.toHaveProperty('truncated');
  });

  it.each([2, 50])(
    'rejects rows 4000 on page %i as rows_over_cap naming the 2500 cap, with no request',
    async (page) => {
      routeSearch(75_700, docs(2500));

      const result = await runToolContract(iaSearchItems, { query: 'tesla', rows: 4000, page });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('2500'),
          data: { reason: 'rows_over_cap', recovery: { hint: hint('rows_over_cap') } },
        },
      });
      expect(contentText(result)).toContain(`Recovery: ${hint('rows_over_cap')}`);
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    ['unsafe', 2 ** 53, 'rows: Too big'],
    ['zero', 0, 'rows: Too small: expected number to be >=1'],
    ['a non-integer', 1.5, 'rows: Invalid input: expected int'],
  ])('rejects rows %s at the schema, with no request', async (_label, rows, named) => {
    routeSearch(75_700, docs(2500));

    const result = await runToolContract(iaSearchItems, { query: 'tesla', rows });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(contentText(result)).toContain(named);
    expect(http.calls).toHaveLength(0);
  });

  it.each([1, 50, 200, 500, 2500])(
    'sends rows %i as requested, with no truncation',
    async (rows) => {
      routeSearch(75_700, docs(rows));

      const result = await runToolContract(iaSearchItems, { query: 'tesla', rows });

      expect(sentPaging()).toEqual([{ rows: String(rows), page: '1' }]);
      expect(paged(result).rows).toBe(rows);
      expect(paged(result)).not.toHaveProperty('truncated');
    },
  );
});

describe('ia_search_items 10,000-result paging limit', () => {
  it.each([
    [50, 200],
    [200, 50],
    [2500, 4],
    [7, 1428],
  ])('searches rows %i, page %i (page × rows ≤ 10,000) as one request', async (rows, page) => {
    routeSearch(75_700, [{ identifier: 'a' }]);

    const result = await runToolContract(iaSearchItems, { query: 'tesla', rows, page });

    expect(result.isError).toBeFalsy();
    expect(sentPaging()).toEqual([{ rows: String(rows), page: String(page) }]);
  });

  it.each([
    [50, 201, 200],
    [7, 1429, 1428],
    [50, 999, 200],
    [200, 51, 50],
    [2500, 5, 4],
  ])(
    'rejects rows %i, page %i as page_limit_exceeded naming page %i, with no request',
    async (rows, page, lastPage) => {
      routeSearch(75_700, [{ identifier: 'a' }]);

      const result = await runToolContract(iaSearchItems, { query: 'tesla', rows, page });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(
            `last reachable page at ${rows} per page is ${lastPage}`,
          ),
          data: { reason: 'page_limit_exceeded', recovery: { hint: hint('page_limit_exceeded') } },
        },
      });
      expect(contentText(result)).toContain(
        `last reachable page at ${rows} per page is ${lastPage}`,
      );
      expect(contentText(result)).toContain(`Page ${page} at ${rows} per page ends at result`);
      expect(contentText(result)).toContain(`Recovery: ${hint('page_limit_exceeded')}`);
      expect(http.calls).toHaveLength(0);
    },
  );

  it('states the limit as page × rows ≤ 10,000 on the page field', () => {
    expect(iaSearchItems.input.shape.page.description).toContain('page × rows ≤ 10,000');
  });
});

describe('ia_search_items Advanced Search error bodies', () => {
  it.each([
    ['a repeated first page', 0, 8, ['first']],
    ['more docs than requested', 2, 8, ['a', 'b', 'c']],
    ['more docs than remain', 2, 3, ['a', 'b']],
  ] as const)('retries %s before returning the requested page', async (_, start, numFound, ids) => {
    const responses = [
      { start, numFound, docs: ids.map((identifier) => ({ identifier })) },
      { start: 2, numFound, docs: [{ identifier: 'third' }] },
    ];
    routeSearchWith(() => Response.json({ response: responses.shift() }));
    const result = await runWithRetries({ query: 'tesla', page: 2, rows: 2 });
    expect(result.structuredContent).toMatchObject({
      items: [{ identifier: 'third' }],
      total_found: numFound,
    });
    expect(contentText(result)).toContain('**Identifier:** third');
    expect(http.calls).toHaveLength(2);
  });

  it('accepts an exhausted page even when the returned start is zero', async () => {
    routeSearchWith(() => Response.json({ response: { start: 0, numFound: 2, docs: [] } }));
    const result = await runWithRetries({ query: 'tesla', page: 2, rows: 2 });
    expect(result.structuredContent).toMatchObject({ items: [], total_found: 2 });
    expect(contentText(result)).toContain('past the last page');
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    { numFound: 34, start: 0 },
    { numFound: 34, start: 0, docs: [] },
    { numFound: 34, docs: null },
    { docs: [{ identifier: 'a' }] },
    { numFound: 1, docs: [{ title: 'No ID' }] },
    { numFound: 2, docs: [{ identifier: 'a' }, { identifier: '  ' }] },
    { numFound: 1, docs: [{ identifier: 1 }] },
    { numFound: 0, docs: [{ identifier: 'a' }] },
    ...[-1, 0.1, 2 ** 53, '1', null].map((numFound) => ({ numFound, docs: [] })),
  ])('retries incomplete or inconsistent results %j', async (response) => {
    routeSearchWith(() => Response.json({ response }));
    const result = await runWithRetries({ query: 'tesla' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'search_unavailable', retryAttempts: 4, recovery: { hint: OUTAGE_HINT } },
      },
    });
    expect(contentText(result)).toContain('reason search_unavailable');
    expect(contentText(result)).toContain(`Recovery: ${OUTAGE_HINT}`);
    expect(http.calls).toHaveLength(4);
  });

  it('retries both inconsistent page shapes and missing docs past the end until a valid short page', async () => {
    const responses = [
      { numFound: 5, docs: [] },
      { numFound: 4, docs: [{ identifier: 'a' }] },
      { numFound: 4 },
      { numFound: 5, docs: [{ identifier: 'e' }] },
    ];
    routeSearchWith(() => Response.json({ response: responses.shift() }));
    const result = await runWithRetries({ query: 'tesla', page: 3, rows: 2 });
    expect(result.structuredContent).toMatchObject({
      items: [{ identifier: 'e' }],
      total_found: 5,
    });
    expect(contentText(result)).toContain('**Identifier:** e');
    expect(http.calls).toHaveLength(4);
  });

  it('gives a query error precedence over a malformed response', async () => {
    routeSearchWith(() => Response.json({ error: UPSTREAM_ERRORS.unclosedGroup, response: {} }));
    const result = await runWithRetries({ query: 'title:(tesla' });
    expect(errorOf(result).data.reason).toBe('invalid_query');
    expect(contentText(result)).toContain(UPSTREAM_ERRORS.unclosedGroup);
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ['an unclosed group', { query: 'title:(tesla' }, UPSTREAM_ERRORS.unclosedGroup],
    ['a bare NOT', { query: 'NOT' }, UPSTREAM_ERRORS.bareNot],
    [
      'an unsortable field',
      { query: 'tesla', sort: 'nosuchfield desc' },
      UPSTREAM_ERRORS.unsupportedSort,
    ],
    ['an unquoted URL', { query: 'http://example.com' }, UPSTREAM_ERRORS.unescapedUrl],
    [
      'a query its filters take past 2,047 characters',
      { query: 'a'.repeat(2_040), collection: 'gutenberg' },
      UPSTREAM_ERRORS.tooLong,
    ],
  ])(
    'answers %s as invalid_query after one request, relaying the upstream text',
    async (_label, input, upstream) => {
      routeSearchWith(errorBody(upstream));

      const result = await runWithRetries(input);

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(upstream),
          data: { reason: 'invalid_query', recovery: { hint: hint('invalid_query') } },
        },
      });
      expect(contentText(result)).toContain(upstream.replaceAll('[', '\\[').replaceAll(']', '\\]'));
      expect(contentText(result)).toContain(`Recovery: ${hint('invalid_query')}`);
      expect(contentText(result)).not.toContain('No items matched');
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each([
    ['[BACKEND_ERROR]', UPSTREAM_ERRORS.backend],
    ['an unrecognized tag', UPSTREAM_ERRORS.deepPaging],
  ])('answers %s as search_unavailable after one request', async (_label, upstream) => {
    routeSearchWith(errorBody(upstream));

    const result = await runWithRetries({ query: 'AND' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringContaining(relayed(upstream)),
        data: {
          reason: 'search_unavailable',
          retryable: false,
          recovery: { hint: hint('search_unavailable') },
        },
      },
    });
    expect(contentText(result)).toContain(`Recovery: ${hint('search_unavailable')}`);
    expect(hint('search_unavailable')).toMatch(/bare operator/);
    expect(JSON.stringify(result.structuredContent)).not.toContain(OUTAGE_HINT);
    expect(contentText(result)).not.toContain(OUTAGE_HINT);
    expect(http.calls).toHaveLength(1);
  });

  it('relays an upstream error with its newlines and whitespace runs collapsed', async () => {
    routeSearchWith(errorBody('a token is\nat an unexpected\r\n\tposition   (7)'));

    const result = await runWithRetries({ query: 'tesla AND' });

    const { message } = errorOf(result) as unknown as { message: string };
    expect(message).toContain('a token is at an unexpected position (7)');
    expect(message).not.toMatch(/[\r\n\t]/);
  });

  it('relays at most 500 characters of an upstream error', async () => {
    const long = `a token is at an unexpected position ${'x'.repeat(2_000)}`;
    routeSearchWith(errorBody(long));

    const result = await runWithRetries({ query: 'tesla AND' });

    const { message } = errorOf(result) as unknown as { message: string };
    expect(message).toContain(long.slice(0, 500));
    expect(message).not.toContain(long.slice(0, 501));
    expect(errorOf(result).data.reason).toBe('invalid_query');
  });

  it('answers a non-string error value as search_unavailable after one request', async () => {
    routeSearchWith(() => Response.json({ error: { code: 7 } }));

    const result = await runWithRetries({ query: 'tesla' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'search_unavailable', retryable: false },
      },
    });
    expect(http.calls).toHaveLength(1);
  });

  it('names a bare operator and an empty field prefix as causes in the search_unavailable recovery', () => {
    expect(hint('search_unavailable')).toMatch(/bare operator/);
    expect(hint('search_unavailable')).toMatch(/empty field prefix/);
  });

  it('leaves outages out of the declared search_unavailable recovery, which their own hint covers', () => {
    expect(hint('search_unavailable')).not.toMatch(/timeout|network error|5xx|down/);
  });

  it('sends identifier:"a/" as written and answers its [BACKEND_ERROR] with a recovery to remove the clause', async () => {
    routeSearchWith(errorBody(UPSTREAM_ERRORS.backend));

    const result = await runWithRetries({ query: 'identifier:"a/"' });

    expect(solrQueries()).toEqual(['identifier:"a/"']);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringContaining(UPSTREAM_ERRORS.backend),
        data: { reason: 'search_unavailable', recovery: { hint: hint('search_unavailable') } },
      },
    });
    const recovery = hint('search_unavailable');
    expect(recovery).toContain(
      'A / in an identifier: or collection: value fails even quoted; no identifier holds one, so remove that clause.',
    );
    expect(contentText(result)).toContain(`Recovery: ${recovery}`);
    expect(http.calls).toHaveLength(1);
  });

  it('names the in-word characters that reach [BACKEND_ERROR] and the quoting that clears them', () => {
    const recovery = hint('search_unavailable');
    for (const cause of ['AND AND', 'AT&T', '100%', '1/2', 'title:"AT&T"']) {
      expect(recovery).toContain(cause);
    }
    expect(recovery).not.toMatch(/retry in a few seconds|retry in a minute/);
  });

  it('names an unquoted URL and the 2,047-character limit in the invalid_query recovery', () => {
    expect(hint('invalid_query')).toMatch(/URL in quotes/);
    expect(hint('invalid_query')).toContain('2,047 characters');
  });

  it.each([
    ['an HTML page', () => new Response('<!DOCTYPE html><html><body>Error</body></html>')],
    ['unparseable JSON', () => new Response('{"response": ')],
    ['a body without response', () => Response.json({ responseHeader: { status: 0 } })],
    ['an HTTP 503', () => new Response('Service Unavailable', { status: 503 })],
  ])(
    'surfaces %s as search_unavailable with the outage hint after retrying',
    async (_label, respond) => {
      routeSearchWith(respond);

      const result = await runWithRetries({ query: 'tesla' });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'search_unavailable',
            retryAttempts: 4,
            recovery: { hint: OUTAGE_HINT },
          },
        },
      });
      expect(errorOf(result).data).not.toHaveProperty('operation');
      expect(contentText(result)).toContain(`Recovery: ${OUTAGE_HINT}`);
      expect(contentText(result)).not.toContain('bare operator');
      expect(contentText(result)).not.toContain('not retryable');
      expect(http.calls).toHaveLength(4);
    },
  );

  it.each([
    ['a docs list holding null', () => ({ numFound: 1, start: 0, docs: [null] })],
    ['a docs object', () => ({ numFound: 1, start: 0, docs: { a: 1 } })],
  ])(
    'surfaces %s as search_unavailable, retried as an unparseable body is, with no engine text',
    async (_label, response) => {
      routeSearchWith(() => Response.json({ response: response() }));

      const result = await runWithRetries({ query: 'tesla' });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message:
            'Advanced Search returned results whose docs are not a list of records. (failed after 4 attempts)',
          data: {
            reason: 'search_unavailable',
            retryAttempts: 4,
            recovery: { hint: OUTAGE_HINT },
          },
        },
      });
      expect(contentText(result)).toContain(
        'Advanced Search returned results whose docs are not a list of records. (failed after 4 attempts)',
      );
      expect(contentText(result)).toContain(`Recovery: ${OUTAGE_HINT}`);
      for (const surface of [JSON.stringify(result.structuredContent), contentText(result)]) {
        expect(surface).not.toMatch(/is not an object|\.map\b|TypeError|evaluating/);
      }
      expect(http.calls).toHaveLength(4);
    },
  );

  it.each([
    ['absent', () => ({ numFound: 0, start: 0 })],
    ['null', () => ({ numFound: 0, start: 0, docs: null })],
  ])('reads %s docs as an empty page after one request', async (_label, response) => {
    routeSearchWith(() => Response.json({ response: response() }));

    const result = await runToolContract(iaSearchItems, { query: 'tesla' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ items: [], total_found: 0 });
    expect(contentText(result)).toContain('No items matched "tesla"');
    expect(http.calls).toHaveLength(1);
  });

  it('answers an HTTP 429 as search_unavailable after one request with a wait hint', async () => {
    routeSearchWith(
      () =>
        new Response('<html><body>429 Too Many Requests</body></html>', {
          status: 429,
          headers: { 'retry-after': '120' },
        }),
    );

    const result = await runWithRetries({ query: 'tesla' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'search_unavailable',
          status: 429,
          recovery: { hint: expect.stringContaining('wait 120 seconds') },
        },
      },
    });
    expect(errorOf(result).data).not.toHaveProperty('retryable');
    expect(contentText(result)).toContain('wait 120 seconds');
    expect(contentText(result)).not.toContain('not retryable');
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ['an HTTP-date', 'Wed, 21 Oct 2015 09:28:00 GMT', 3600],
    ['no', undefined, undefined],
    ['a fractional', '1.5', undefined],
    ['a negative', '-5', undefined],
    ['a past HTTP-date', 'Wed, 21 Oct 2015 07:28:00 GMT', 0],
  ] as const)(
    'builds the 429 wait hint from %s Retry-After',
    async (_label, retryAfter, seconds) => {
      vi.useFakeTimers({ now: new Date('2015-10-21T08:28:00.500Z') });
      routeSearchWith(
        () =>
          new Response('rate limited', {
            status: 429,
            ...(retryAfter !== undefined && { headers: { 'retry-after': retryAfter } }),
          }),
      );

      const result = await runToolContract(iaSearchItems, { query: 'tesla' });
      const phrase = seconds === undefined ? 'wait several minutes' : `wait ${seconds} seconds`;
      const hint = `Advanced Search is rate-limiting requests; ${phrase} before retrying.`;
      const data = errorOf(result).data;
      expect(data).toMatchObject({ recovery: { hint } });
      expect(contentText(result)).toContain(hint);
      if (seconds === undefined) {
        expect(data).not.toHaveProperty('retryAfter');
      } else {
        expect(data).toHaveProperty('retryAfter', seconds);
        expect(contentText(result)).toContain(`retry after ${seconds} s`);
      }
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each([400, 403, 404])(
    'answers an HTTP %i as search_unavailable after one request, without its body',
    async (status) => {
      routeSearchWith(() => new Response('UPSTREAM BODY', { status }));

      const result = await runWithRetries({ query: 'tesla' });

      const refusal = `Advanced Search refused this request with HTTP ${status}, so repeating it unchanged will not help`;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining(`HTTP ${status}`),
          data: {
            reason: 'search_unavailable',
            status,
            retryable: false,
            recovery: { hint: expect.stringContaining(refusal) },
          },
        },
      });
      expect(contentText(result)).toContain(refusal);
      expect(contentText(result)).not.toContain(OUTAGE_HINT);
      expect(JSON.stringify(result.structuredContent)).not.toContain('UPSTREAM BODY');
      expect(contentText(result)).not.toContain('UPSTREAM BODY');
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each([
    [502, 'Advanced Search returned HTTP 502. (failed after 4 attempts)'],
    [429, 'Advanced Search returned HTTP 429 (rate limited).'],
  ])('keeps the HTML page an HTTP %i carries off both surfaces', async (status, message) => {
    routeSearchWith(
      () =>
        new Response('<!DOCTYPE html><html><body><h1>html-error-page-marker</h1></body></html>', {
          status,
          headers: { 'content-type': 'text/html' },
        }),
    );

    const result = await runWithRetries({ query: 'tesla' });

    expect(result.structuredContent).toMatchObject({
      error: { message, data: { reason: 'search_unavailable', status } },
    });
    expect(errorOf(result)).not.toHaveProperty('data.body');
    expect(errorOf(result)).not.toHaveProperty('data.responseBody');
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/html-error-page-marker|<html/);
    expect(contentText(result)).not.toMatch(/html-error-page-marker|<html/);
  });

  it('recovers when a retried 503 is followed by a page', async () => {
    let attempt = 0;
    routeSearchWith(() =>
      ++attempt === 1
        ? new Response('Service Unavailable', { status: 503 })
        : Response.json({ response: { numFound: 1, start: 0, docs: [{ identifier: 'a' }] } }),
    );

    const result = await runWithRetries({ query: 'tesla' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      items: [{ identifier: 'a' }],
    });
    expect(http.calls).toHaveLength(2);
  });

  it('keeps the "No items matched" notice for a response with numFound 0', async () => {
    routeSearch(0);

    const result = await runToolContract(iaSearchItems, { query: 'zzznoresultszzzz' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ total_found: 0, items: [] });
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'No items matched "zzznoresultszzzz"',
    );
    expect(http.calls).toHaveLength(1);
  });
});

describe('ia_search_items timeouts and network errors surface as search_unavailable', () => {
  /** IA_REQUEST_TIMEOUT_MS at its default. */
  const REQUEST_TIMEOUT_MS = 30_000;

  /** Runs the tool under fake timers to completion, reporting the fake time it took. */
  const runTimed = async (input: z.input<typeof iaSearchItems.input>) => {
    vi.useFakeTimers();
    const start = Date.now();
    const pending = runToolContract(iaSearchItems, input);
    await vi.runAllTimersAsync();
    const result = await pending;
    return { result, elapsedMs: Date.now() - start };
  };

  const expectUnavailable = (result: ToolResult) => {
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'search_unavailable', recovery: { hint: OUTAGE_HINT } },
      },
    });
    expect(errorOf(result).data).not.toHaveProperty('retryable');
    expect(contentText(result)).toContain(`Recovery: ${OUTAGE_HINT}`);
    expect(contentText(result)).not.toContain('bare operator');
    expect(contentText(result)).not.toContain('not retryable');
  };

  it.each([
    ['headers never arrive', hang],
    ['the body stalls', stall('{"response": {"numFound": 75700, "docs": [')],
  ])('answers after one request when %s, within one request timeout', async (_label, respond) => {
    routeSearchWith(respond);

    const { result, elapsedMs } = await runTimed({ query: 'tesla' });

    expectUnavailable(result);
    expect(errorOf(result)).toMatchObject({ message: expect.stringContaining('timed out') });
    expect(http.calls).toHaveLength(1);
    expect(elapsedMs).toBeLessThanOrEqual(REQUEST_TIMEOUT_MS);
  });

  it.each([
    ['a refused connection', refused],
    ['a connection dropped mid-body', dropped('{"response": {"numFound": 75700, "docs": [')],
  ])('answers %s after four attempts', async (_label, respond) => {
    routeSearchWith(respond);

    const { result } = await runTimed({ query: 'tesla' });

    expectUnavailable(result);
    expect(errorOf(result)).toMatchObject({
      message: expect.stringContaining('network error'),
      data: { retryAttempts: 4 },
    });
    expect(http.calls).toHaveLength(4);
  });

  it('settles at the 55 s call deadline when every answer is a 503 just inside the request timeout', async () => {
    routeSearchWith(
      (request) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(new Response('Service Unavailable', { status: 503 })),
            29_900,
          );
          request.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(request.signal.reason);
          });
        }),
    );

    const { result, elapsedMs } = await runTimed({ query: 'tesla' });

    expectUnavailable(result);
    expect(errorOf(result)).toMatchObject({
      message: 'Advanced Search did not finish within the 55 s call deadline.',
    });
    expect(contentText(result)).toContain(
      'Advanced Search did not finish within the 55 s call deadline.',
    );
    expect(http.calls).toHaveLength(2);
    expect(elapsedMs).toBe(55_000);
  });

  it('keeps a caller cancellation a cancellation after one request', async () => {
    routeSearchWith(hang);
    const controller = new AbortController();
    const pending = runToolContract(
      iaSearchItems,
      { query: 'tesla' },
      { context: { signal: controller.signal } },
    );

    await vi.waitFor(() => expect(http.calls).toHaveLength(1));
    controller.abort();
    const result = await pending;

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(
      (result.structuredContent as { error: { data?: { reason?: string } } }).error.data?.reason,
    ).toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });

  it('answers a redirect loop with the outage hint, naming it, after one ladder attempt', async () => {
    routeSearchWith(
      (request) => new Response(null, { status: 302, headers: { location: request.url } }),
    );

    const { result } = await runTimed({ query: 'tesla' });

    expectUnavailable(result);
    expect(errorOf(result).message).toBe('Advanced Search redirected more than 127 times.');
    expect(contentText(result)).not.toContain('Request the final URL directly');
    // The request and the 127 redirects followed before fetchWithTimeout refused the chain.
    expect(http.calls).toHaveLength(128);
  });

  it('states timeouts, the call deadline, and network errors in the search_unavailable when text', () => {
    const entry = iaSearchItems.errors?.find((e) => e.reason === 'search_unavailable');
    expect(entry?.when).toMatch(/timed out/);
    expect(entry?.when).toMatch(/55 s deadline/);
    expect(entry?.when).toMatch(/network error/);
  });
});

describe('ArchiveSearchService.lookupIdentifiers (#117)', () => {
  const ctx = () => createMockContext({ errors: iaSearchItems.errors });
  const deadline = (remainingMs?: number): CallDeadline => {
    const base = startCallDeadline(new AbortController().signal);
    if (remainingMs === undefined) return base;
    return {
      ...base,
      remainingMs: () => remainingMs,
      nextTimeoutMs: () => Math.min(base.requestTimeoutMs, remainingMs),
    };
  };
  const pageOf = (numFound: number, ids: string[]) =>
    Response.json({
      response: { numFound, start: 0, docs: ids.map((identifier) => ({ identifier })) },
    });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the unretried identifier: lookup query with fl[]=identifier, rows=10, page=1, and no sort[]', async () => {
    routeSearchWith(() => pageOf(1, ['GratefulDead']));
    const res = await getArchiveSearchService().lookupIdentifiers(
      'gratefuldead',
      ctx(),
      deadline(),
    );
    expect(res).toEqual({ exactPresent: false, matches: ['GratefulDead'], truncated: false });
    expect(http.calls).toHaveLength(1);
    const params = new URL(http.calls[0]!.request.url).searchParams;
    expect(params.get('q')).toBe('identifier:"gratefuldead"');
    expect(params.get('output')).toBe('json');
    expect(params.get('rows')).toBe('10');
    expect(params.get('page')).toBe('1');
    expect(params.getAll('fl[]')).toEqual(['identifier']);
    expect(params.getAll('sort[]')).toEqual([]);
  });

  it('appends AND mediatype:collection when collectionOnly is true and escapes slashes/backslashes/quotes', async () => {
    routeSearchWith(() => pageOf(0, []));
    await getArchiveSearchService().lookupIdentifiers('a\\b/c"d', ctx(), deadline(), {
      collectionOnly: true,
    });
    const params = new URL(http.calls[0]!.request.url).searchParams;
    expect(params.get('q')).toBe('identifier:"a\\\\b\\/c d" AND mediatype:collection');
  });

  it.each([
    [
      'exact match alone',
      'nasa',
      1,
      ['nasa'],
      { exactPresent: true, matches: ['nasa'], truncated: false },
    ],
    [
      'exact match alongside another case',
      'nasa',
      2,
      ['NASA', 'nasa'],
      { exactPresent: true, matches: ['NASA', 'nasa'], truncated: false },
    ],
    [
      'single different-case match',
      'gratefuldead',
      1,
      ['GratefulDead'],
      { exactPresent: false, matches: ['GratefulDead'], truncated: false },
    ],
    [
      'duplicate docs deduplicated',
      'gratefuldead',
      2,
      ['GratefulDead', 'GratefulDead'],
      { exactPresent: false, matches: ['GratefulDead'], truncated: false },
    ],
    [
      'filters out tokenized mismatch such as a"b vs a b',
      'a"b',
      1,
      ['a b'],
      { exactPresent: false, matches: [], truncated: false },
    ],
    [
      'multiple matches preserve upstream order',
      'foobar',
      3,
      ['FOOBAR', 'FooBar', 'FOOBAR'],
      { exactPresent: false, matches: ['FOOBAR', 'FooBar'], truncated: false },
    ],
    [
      'numFound > docs.length with 1 match sets truncated',
      'gratefuldead',
      12,
      ['GratefulDead', ...Array.from({ length: 9 }, (_, i) => `other-${i}`)],
      { exactPresent: false, matches: ['GratefulDead'], truncated: true },
    ],
    [
      'numFound > docs.length with 0 matches sets truncated',
      'gratefuldead',
      12,
      Array.from({ length: 10 }, (_, i) => `other-${i}`),
      { exactPresent: false, matches: [], truncated: true },
    ],
    [
      'numFound === docs.length with unrelated docs is not truncated',
      'gratefuldead',
      2,
      ['GratefulDead', 'other'],
      { exactPresent: false, matches: ['GratefulDead'], truncated: false },
    ],
    ['zero matches', 'missing', 0, [], { exactPresent: false, matches: [], truncated: false }],
  ])('classifies %s', async (_label, requested, numFound, ids, expected) => {
    routeSearchWith(() => pageOf(numFound, ids));
    await expect(
      getArchiveSearchService().lookupIdentifiers(requested, ctx(), deadline()),
    ).resolves.toEqual(expected);
  });

  it.each([
    ['HTTP 503', () => new Response('down', { status: 503 })],
    ['HTTP 429', () => new Response('slow', { status: 429, headers: { 'retry-after': '30' } })],
    ['network error', refused],
    ['HTML body', () => new Response('<html>overloaded</html>', { status: 200 })],
    ['error body', errorBody('[BACKEND_ERROR] boom')],
    ['malformed JSON', () => new Response('{bad', { status: 200 })],
  ])('is unretried and returns undefined on %s', async (_label, respond) => {
    routeSearchWith(respond);
    await expect(
      getArchiveSearchService().lookupIdentifiers('gratefuldead', ctx(), deadline()),
    ).resolves.toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });

  it('is unretried and returns undefined on timeout', async () => {
    vi.useFakeTimers();
    routeSearchWith(hang);
    const pending = getArchiveSearchService().lookupIdentifiers(
      'gratefuldead',
      ctx(),
      deadline(500),
    );
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });

  it.each([0, 1])('skips without fetching when remainingMs is %i', async (remaining) => {
    routeSearchWith(() => pageOf(1, ['GratefulDead']));
    await expect(
      getArchiveSearchService().lookupIdentifiers('gratefuldead', ctx(), deadline(remaining)),
    ).resolves.toBeUndefined();
    expect(http.calls).toHaveLength(0);
  });

  it('rethrows caller cancellation during fetch and when already aborted at remainingMs <= 1', async () => {
    routeSearchWith(hang);
    const controller = new AbortController();
    const pending = getArchiveSearchService().lookupIdentifiers(
      'gratefuldead',
      createMockContext({ errors: iaSearchItems.errors, signal: controller.signal }),
      deadline(),
    );
    await vi.waitFor(() => expect(http.calls).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    http.reset();
    const already = new AbortController();
    already.abort(new Error('gone'));
    await expect(
      getArchiveSearchService().lookupIdentifiers(
        'gratefuldead',
        createMockContext({ errors: iaSearchItems.errors, signal: already.signal }),
        deadline(0),
      ),
    ).rejects.toThrow('gone');
    expect(http.calls).toHaveLength(0);
  });
});

describe('ia_search_items case-insensitive collection lookup (#117)', () => {
  const noticeOf = (r: ToolResult) => (r.structuredContent as { notice?: string }).notice;
  const page = (numFound: number, docs: unknown[] = [], start = 0) =>
    Response.json({ response: { numFound, start, docs } });
  /** Captured `identifier:"gratefuldead"` payload shape (2026-12-16). */
  const gratefulDeadLookup = {
    responseHeader: {
      status: 0,
      QTime: 38,
      params: {
        query: 'identifier:gratefuldead',
        qin: 'identifier:&quot;gratefuldead&quot;',
        fields: 'identifier,mediatype',
        wt: 'json',
        rows: 5,
        start: 0,
      },
    },
    response: {
      numFound: 1,
      start: 0,
      docs: [{ identifier: 'GratefulDead', mediatype: 'collection' }],
    },
  };

  it('reruns once on single different-case match and prepends the exact notice on both surfaces', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q === 'identifier:"gratefuldead" AND mediatype:collection') {
        return Response.json(gratefulDeadLookup);
      }
      if (q === '(*) AND collection:"GratefulDead"') {
        return page(18_472, [{ identifier: 'gd77-05-08', title: 'Cornell 77' }]);
      }
      return page(0);
    });

    const result = await runToolContract(iaSearchItems, {
      query: '*',
      collection: 'gratefuldead',
      rows: 1,
    });
    expect(http.calls).toHaveLength(3);
    expect(result.structuredContent).toMatchObject({
      total_found: 18_472,
      effective_query: '(*) AND collection:"GratefulDead"',
      notice:
        'No collection is named "gratefuldead"; identifiers are case-sensitive, so this page searched "GratefulDead".',
    });
    expect(contentText(result)).toContain(
      'No collection is named "gratefuldead"; identifiers are case-sensitive, so this page searched "GratefulDead".',
    );
  });

  it('unwraps /details/ URL and runs on page > 1 when totalFound === 0', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) return Response.json(gratefulDeadLookup);
      if (q.includes('collection:"GratefulDead"')) return page(5, [], 50);
      return page(0, [], 50);
    });

    const result = await runToolContract(iaSearchItems, {
      query: '*',
      collection: ' https://archive.org/details/gratefuldead ',
      page: 2,
      rows: 50,
    });
    expect(http.calls).toHaveLength(3);
    expect(sentPaging()).toEqual([
      { rows: '50', page: '2' },
      { rows: '10', page: '1' },
      { rows: '50', page: '2' },
    ]);
    expect(noticeOf(result)).toBe(
      'No collection is named "gratefuldead"; identifiers are case-sensitive, so this page searched "GratefulDead". Page 2 is past the last page of 5 results at 50 per page; request page 1 or lower.',
    );
  });

  it('names <stored> in the no-match notice when the rerun also returns zero hits', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) return Response.json(gratefulDeadLookup);
      return page(0);
    });

    const result = await runToolContract(iaSearchItems, {
      query: 'zzz',
      collection: 'gratefuldead',
    });
    expect(http.calls).toHaveLength(3);
    expect(noticeOf(result)).toBe(
      'No collection is named "gratefuldead"; identifiers are case-sensitive, so this page searched "GratefulDead". No items matched "zzz" with collection "GratefulDead". Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).',
    );
    expect(result.structuredContent).toMatchObject({
      effective_query: '(zzz) AND collection:"GratefulDead"',
    });
  });

  it('prepends correction notice ahead of rows-cap and undirected sort notices', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) return Response.json(gratefulDeadLookup);
      if (q.includes('collection:"GratefulDead"')) {
        return page(3_000, [{ identifier: 'gd1' }]);
      }
      return page(0);
    });

    const result = await runToolContract(iaSearchItems, {
      query: '*',
      collection: 'gratefuldead',
      rows: 3_000,
      sort: 'date',
    });
    const expected =
      'No collection is named "gratefuldead"; identifiers are case-sensitive, so this page searched "GratefulDead". rows 3000 is above the cap of 2,500 per call. This page holds results 1–1 of 3,000. Request rows: 2500, page: 2 for results 2501–3000. sort gives no direction for "date", so it was sent as "date asc", ascending; add desc for descending, e.g. "date desc".';
    expect(noticeOf(result)).toBe(expected);
    expect(contentText(result)).toContain(escapeMarkdownInline(expected));
  });

  it('keeps the original notice with no rerun when exact spelling is present (even with another variant)', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) {
        return page(2, [{ identifier: 'NASA' }, { identifier: 'nasa' }]);
      }
      return page(0);
    });

    const result = await runToolContract(iaSearchItems, { query: 'zzz', collection: 'nasa' });
    expect(http.calls).toHaveLength(2);
    expect(noticeOf(result)).toBe(
      'No items matched "zzz" with collection "nasa". Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).',
    );
  });

  it('replaces the broader-terms remedy on zero untruncated matches and escapes Markdown in content[]', async () => {
    routeSearch(0);
    const result = await runToolContract(iaSearchItems, {
      query: 'zzz',
      collection: '*no_such*',
    });
    expect(http.calls).toHaveLength(2);
    const expected =
      'No items matched "zzz" with collection "*no_such*". No public collection named "*no_such*" is in the search index.';
    expect(noticeOf(result)).toBe(expected);
    expect(contentText(result)).toContain(escapeMarkdownInline(expected));
  });

  it('lists unique candidates on multiple matches without rerunning', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) {
        return page(3, [
          { identifier: 'Foo_Bar' },
          { identifier: 'FOO_BAR' },
          { identifier: 'Foo_Bar' },
        ]);
      }
      return page(0);
    });

    const result = await runToolContract(iaSearchItems, { query: 'zzz', collection: 'foo_bar' });
    expect(http.calls).toHaveLength(2);
    const expected =
      'No items matched "zzz" with collection "foo_bar". No collection is named "foo_bar"; identifiers are case-sensitive. Matching collections: "Foo_Bar", "FOO_BAR".';
    expect(noticeOf(result)).toBe(expected);
    expect(contentText(result)).toContain(escapeMarkdownInline(expected));
  });

  it.each([
    [
      '1 match truncated',
      [
        { identifier: 'GratefulDead' },
        ...Array.from({ length: 9 }, (_, i) => ({ identifier: `x${i}` })),
      ],
    ],
    ['0 matches truncated', Array.from({ length: 10 }, (_, i) => ({ identifier: `x${i}` }))],
  ])('keeps original empty notice without rerunning when lookup is %s', async (_label, docs) => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) return page(15, docs);
      return page(0);
    });

    const result = await runToolContract(iaSearchItems, {
      query: 'zzz',
      collection: 'gratefuldead',
    });
    expect(http.calls).toHaveLength(2);
    expect(noticeOf(result)).toBe(
      'No items matched "zzz" with collection "gratefuldead". Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).',
    );
  });

  it.each([
    [
      'dateRangeInverted',
      { query: 'zzz', collection: 'gratefuldead', date_from: '2025', date_to: '2020' },
      0,
    ],
    [
      'past-end page (totalFound > 0)',
      { query: 'zzz', collection: 'gratefuldead', page: 2, rows: 10 },
      5,
    ],
    ['collection inside query only', { query: 'collection:gratefuldead' }, 0],
    ['blank collection', { query: 'zzz', collection: '   ' }, 0],
  ])('skips lookup for %s', async (_label, input, total) => {
    routeSearch(total);
    await runToolContract(iaSearchItems, input);
    expect(http.calls).toHaveLength(1);
  });

  it('preserves original empty page on lookup 503 or rerun 400', async () => {
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) return new Response('down', { status: 503 });
      return page(0);
    });
    const lookupFail = await runToolContract(iaSearchItems, {
      query: 'zzz',
      collection: 'gratefuldead',
    });
    expect(http.calls).toHaveLength(2);
    expect(lookupFail.structuredContent).toMatchObject({
      effective_query: '(zzz) AND collection:"gratefuldead"',
      notice:
        'No items matched "zzz" with collection "gratefuldead". Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).',
    });

    http.reset();
    routeSearchWith((req) => {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.startsWith('identifier:')) return Response.json(gratefulDeadLookup);
      if (q.includes('collection:"GratefulDead"')) return new Response('bad', { status: 400 });
      return page(0);
    });
    const rerunFail = await runToolContract(iaSearchItems, {
      query: 'zzz',
      collection: 'gratefuldead',
    });
    expect(http.calls).toHaveLength(3);
    expect(rerunFail.structuredContent).toMatchObject({
      effective_query: '(zzz) AND collection:"gratefuldead"',
      notice:
        'No items matched "zzz" with collection "gratefuldead". Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).',
    });
  });

  it('propagates caller cancellation during lookup and during rerun', async () => {
    for (const hangOn of ['lookup', 'rerun'] as const) {
      http.reset();
      const controller = new AbortController();
      routeSearchWith((req) => {
        const q = new URL(req.url).searchParams.get('q') ?? '';
        if (q.startsWith('identifier:')) {
          return hangOn === 'lookup' ? hang(req) : Response.json(gratefulDeadLookup);
        }
        if (q.includes('collection:"GratefulDead"')) return hang(req);
        return page(0);
      });
      const pending = runToolContract(
        iaSearchItems,
        { query: '*', collection: 'gratefuldead' },
        { context: { signal: controller.signal } },
      );
      await vi.waitFor(() => expect(http.calls).toHaveLength(hangOn === 'lookup' ? 2 : 3));
      controller.abort();
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
    }
  });

  it('documents case-sensitive collection lookup in collection and enrichment.notice descriptions', () => {
    expect(iaSearchItems.input.shape.collection.description).toContain('case-sensitive');
    expect(iaSearchItems.input.shape.collection.description).toContain('collection:');
    expect(iaSearchItems.enrichment?.notice.description).toContain('letter case');
  });
});

describe('ia_search_items metadata_fields (#140)', () => {
  const BASE_FIELDS = [
    'identifier',
    'title',
    'creator',
    'mediatype',
    'date',
    'publicdate',
    'downloads',
    'avg_rating',
    'num_reviews',
    'collection',
    'volume',
    'language',
    'access-restricted-item',
  ];

  it('appends deduplicated exact-case fl[] params in one request and populates null-prototype other_metadata with strings, lists, numbers, and booleans', async () => {
    routeSearch(2, [
      {
        identifier: 'gd1977-05-08.137570.mtx.dusborne.flac16',
        title: 'Grateful Dead Live at Barton Hall on 1977-05-08',
        source: '3 Source Matrix by Dusborne',
        lineage: 'technics rs-1506 open reel>flac',
        subject: ['Matrix', 'Soundboard', 'Dave Usborne'],
        item_size: 1543384427,
        year: 1977,
        stars: [5, 4, 5],
        date_is_uncertain: false,
      },
      {
        identifier: 'gd1977-05-08.aud.moore.cribbs.28301.shnf',
        title: 'Grateful Dead Live at Barton Hall - Cornell University on 1977-05-08',
        source: 'MAC>R>CD',
        taper: 'Jerry Moore',
        item_size: 0,
        year: 1977,
        date_is_uncertain: true,
      },
    ]);

    const result = await runToolContract(iaSearchItems, {
      query: '*:*',
      collection: 'GratefulDead',
      date_from: '1977-05-08',
      date_to: '1977-05-08',
      metadata_fields: [
        ' source ',
        'lineage',
        'taper',
        'source',
        '',
        '   ',
        'subject',
        'item_size',
        'year',
        'stars',
        'date_is_uncertain',
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    expect(sentFields()).toEqual([
      [
        ...BASE_FIELDS,
        'source',
        'lineage',
        'taper',
        'subject',
        'item_size',
        'year',
        'stars',
        'date_is_uncertain',
      ],
    ]);
    const sc = result.structuredContent as {
      items: Array<{ identifier: string; other_metadata?: Record<string, unknown> }>;
      notice?: string;
    };
    expect(sc.notice).toBeUndefined();
    expect(sc.items[0]?.other_metadata).toEqual({
      source: '3 Source Matrix by Dusborne',
      lineage: 'technics rs-1506 open reel>flac',
      subject: ['Matrix', 'Soundboard', 'Dave Usborne'],
      item_size: 1543384427,
      year: 1977,
      stars: [5, 4, 5],
      date_is_uncertain: false,
    });
    expect(sc.items[0]?.other_metadata).not.toHaveProperty('taper');
    expect(sc.items[1]?.other_metadata).toEqual({
      source: 'MAC>R>CD',
      taper: 'Jerry Moore',
      item_size: 0,
      year: 1977,
      date_is_uncertain: true,
    });
    expect(sc.items[1]?.other_metadata).not.toHaveProperty('lineage');
    const text = contentText(result);
    expect(text).toContain('**source:** 3 Source Matrix by Dusborne');
    expect(text).toContain('**year:** 1977');
    expect(text).not.toContain('1,977');
    expect(text).toContain('**item_size:** 1543384427');
    expect(text).toContain('**date_is_uncertain:** false');
    expect(text).toContain('**stars:**\n\n- 5\n- 4\n- 5');
    expect(text).toContain('**subject:**\n\n- Matrix\n- Soundboard\n- Dave Usborne');
  });

  it('returns null-prototype other_metadata from ArchiveSearchService directly and omits it when no requested field is present on a row', async () => {
    routeSearch(2, [{ identifier: 'has-one', source: 'SBD' }, { identifier: 'has-none' }]);

    const svc = getArchiveSearchService();
    const ctx = createMockContext({ errors: iaSearchItems.errors });
    const result = await svc.search(
      { query: '*:*', metadataFields: ['source', 'lineage'] },
      ctx,
      startCallDeadline(ctx.signal),
    );

    expect(Object.getPrototypeOf(result.items[0]?.other_metadata)).toBeNull();
    expect(result.items[0]?.other_metadata).toEqual({ source: 'SBD' });
    expect(result.items[1]).not.toHaveProperty('other_metadata');
    expect(result.metadataFields).toEqual({
      regular: [],
      disallowed: [],
      absent: ['lineage'],
    });
  });

  it('omits regular row fields and disallowed entries from fl[], reports them and page-absent fields in notice, and handles own constructor/toString safely', async () => {
    routeSearch(1, [
      {
        identifier: 'proto-row',
        title: 'Regular Title',
        'access-restricted-item': 'true',
        constructor: 'own-ctor',
        toString: 'own-str',
        source: 'Audience',
      },
    ]);

    const result = await runToolContract(iaSearchItems, {
      query: '*:*',
      metadata_fields: [
        'identifier',
        'title',
        'creator',
        'mediatype',
        'date',
        'publicdate',
        'downloads',
        'avg_rating',
        'num_reviews',
        'collection',
        'volume',
        'language',
        'access-restricted-item',
        'access_restricted',
        'creator_count',
        '*',
        'source*',
        'source,lineage',
        'source lineage',
        'source\tlineage',
        '__proto__',
        'constructor',
        'toString',
        'Source',
        'nonexistent_xyz',
        'source',
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    expect(sentFields()).toEqual([
      [...BASE_FIELDS, 'constructor', 'toString', 'Source', 'nonexistent_xyz', 'source'],
    ]);
    const sc = result.structuredContent as {
      items: Array<{ other_metadata?: Record<string, unknown>; access_restricted?: true }>;
      notice?: string;
    };
    expect(sc.items[0]?.access_restricted).toBe(true);
    const otherMeta = sc.items[0]?.other_metadata as Record<string, unknown>;
    expect(Object.entries(otherMeta)).toEqual([
      ['constructor', 'own-ctor'],
      ['toString', 'own-str'],
      ['source', 'Audience'],
    ]);
    expect(Object.hasOwn(otherMeta, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
    const notice = sc.notice ?? '';
    expect(notice).toContain('access-restricted-item (as access_restricted)');
    for (const token of [
      'identifier',
      'title',
      'creator',
      'mediatype',
      'date',
      'publicdate',
      'downloads',
      'avg_rating',
      'num_reviews',
      'collection',
      'volume',
      'language',
      'access_restricted',
      'creator_count',
      '"*"',
      '"source*"',
      '"source,lineage"',
      '"source lineage"',
      '"source\tlineage"',
      '"__proto__"',
      'Source',
      'nonexistent_xyz',
    ]) {
      expect(notice).toContain(token);
    }
    expect(notice).not.toContain('constructor');
    expect(notice).not.toContain('toString');
  });

  it('does not leak Object.prototype properties when constructor or toString is requested on a row without them', async () => {
    routeSearch(1, [{ identifier: 'plain-row' }]);

    const result = await runToolContract(iaSearchItems, {
      query: '*:*',
      metadata_fields: ['constructor', 'toString'],
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      items: Array<Record<string, unknown>>;
      notice?: string;
    };
    expect(sc.items[0]).not.toHaveProperty('other_metadata');
    expect(sc.notice).toContain('constructor, toString');
  });

  it('converts description via descriptionToText (string and list) while keeping notes and source verbatim', async () => {
    routeSearch(3, [
      {
        identifier: 'entity-desc',
        description: '<p>Set 1</p><br>Lazy Lightnin&#39; -&gt; Supplication',
        notes: '<b>raw</b> -&gt; kept',
        source: '<b>SBD</b> -&gt; DAT',
      },
      {
        identifier: 'list-desc',
        description: ['<p>First &amp; foremost</p>', '   ', '<i>Second</i>'],
      },
      {
        identifier: 'blank-desc',
        description: '<p>   </p>',
      },
    ]);

    const result = await runToolContract(iaSearchItems, {
      query: '*:*',
      metadata_fields: ['description', 'notes', 'source'],
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      items: Array<{ identifier: string; other_metadata?: Record<string, unknown> }>;
      notice?: string;
    };
    expect(sc.notice).toBeUndefined();
    expect(sc.items[0]?.other_metadata).toEqual({
      description: "Set 1\n\nLazy Lightnin' -> Supplication",
      notes: '<b>raw</b> -&gt; kept',
      source: '<b>SBD</b> -&gt; DAT',
    });
    expect(sc.items[1]?.other_metadata).toEqual({
      description: ['First & foremost', 'Second'],
    });
    expect(sc.items[2]).not.toHaveProperty('other_metadata');
  });

  it('drops empty strings, non-finite/unsupported values, empty arrays, and invalid mixed arrays from other_metadata', async () => {
    routeSearch(1, [
      {
        identifier: 'weird-values',
        empty_str: '',
        empty_arr: [],
        null_val: null,
        obj_val: { nested: 1 },
        bad_mixed: ['ok', null],
        bad_empty_elem: ['ok', ''],
        bad_obj_elem: ['ok', { x: 1 }],
        ok_mixed_primitives: ['ok', 42, true],
        ok_neg_float: -3.5,
        ok_bools: [true, false],
        description: ['   ', '<br>'],
      },
    ]);

    const result = await runToolContract(iaSearchItems, {
      query: '*:*',
      metadata_fields: [
        'empty_str',
        'empty_arr',
        'null_val',
        'obj_val',
        'bad_mixed',
        'bad_empty_elem',
        'bad_obj_elem',
        'ok_mixed_primitives',
        'ok_neg_float',
        'ok_bools',
        'description',
      ],
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      items: Array<{ other_metadata?: Record<string, unknown> }>;
      notice?: string;
    };
    expect(sc.items[0]?.other_metadata).toEqual({
      ok_mixed_primitives: ['ok', 42, true],
      ok_neg_float: -3.5,
      ok_bools: [true, false],
    });
    for (const dropped of [
      'empty_str',
      'empty_arr',
      'null_val',
      'obj_val',
      'bad_mixed',
      'bad_empty_elem',
      'bad_obj_elem',
      'description',
    ]) {
      expect(sc.notice).toContain(dropped);
    }
    expect(sc.notice).not.toContain('ok_mixed_primitives');
  });

  it('documents metadata_fields (including smaller rows advice) and other_metadata on the schema', () => {
    const inputDesc = iaSearchItems.input.shape.metadata_fields.description ?? '';
    expect(inputDesc).toContain('other_metadata');
    expect(inputDesc).toContain('smaller rows');
    expect(iaSearchItems.enrichment?.notice.description).toContain('metadata_fields');
    expect(iaSearchItems.description).toContain('metadata_fields');
  });

  it('suppresses absent-field notices on empty pages (0 results or past-end) while keeping regular and disallowed notices', async () => {
    routeSearch(0);

    const emptyResult = await runToolContract(iaSearchItems, {
      query: 'zzz',
      metadata_fields: ['source', 'title', 'bad*name'],
    });

    expect(emptyResult.isError).toBeFalsy();
    const emptyNotice = (emptyResult.structuredContent as { notice?: string }).notice ?? '';
    expect(emptyNotice).toContain('No items matched "zzz"');
    expect(emptyNotice).toContain('title');
    expect(emptyNotice).toContain('"bad*name"');
    expect(emptyNotice).not.toContain('source');

    http.reset();
    routeSearch(10);
    const pastEnd = await runToolContract(iaSearchItems, {
      query: 'tesla',
      page: 5,
      metadata_fields: ['source'],
    });
    expect(pastEnd.isError).toBeFalsy();
    const pastEndNotice = (pastEnd.structuredContent as { notice?: string }).notice ?? '';
    expect(pastEndNotice).toContain('Page 5 is past the last page');
    expect(pastEndNotice).not.toContain('source');
  });

  it('preserves metadata_fields across collection case-correction reruns', async () => {
    routeSearchWith((req) => {
      const params = new URL(req.url).searchParams;
      const q = params.get('q') ?? '';
      if (q.startsWith('identifier:')) {
        return Response.json({
          response: { numFound: 1, start: 0, docs: [{ identifier: 'GratefulDead' }] },
        });
      }
      if (q.includes('collection:"GratefulDead"')) {
        return Response.json({
          response: {
            numFound: 1,
            start: 0,
            docs: [{ identifier: 'gd1977-05-08', source: 'Matrix', year: 1977 }],
          },
        });
      }
      return Response.json({ response: { numFound: 0, start: 0, docs: [] } });
    });

    const result = await runToolContract(iaSearchItems, {
      query: '*:*',
      collection: 'gratefuldead',
      metadata_fields: ['source', 'year', 'lineage'],
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(3);
    expect(sentFields()).toEqual([
      [...BASE_FIELDS, 'source', 'year', 'lineage'],
      ['identifier'],
      [...BASE_FIELDS, 'source', 'year', 'lineage'],
    ]);
    const sc = result.structuredContent as {
      items: Array<{ other_metadata?: Record<string, unknown> }>;
      notice?: string;
    };
    expect(sc.items[0]?.other_metadata).toEqual({ source: 'Matrix', year: 1977 });
    expect(sc.notice).toContain('so this page searched "GratefulDead"');
    expect(sc.notice).toContain('lineage');
  });

  it.each([
    ['omitted', undefined],
    ['empty array', []],
    ['blank-only entries', ['', '   ']],
  ])(
    'keeps requests, output, and format identical when metadata_fields is %s',
    async (_label, metadata_fields) => {
      routeSearch(1, [{ identifier: 'a', title: 'Item A', source: 'should-not-appear' }]);

      const result = await runToolContract(iaSearchItems, {
        query: 'tesla',
        ...(metadata_fields !== undefined ? { metadata_fields } : {}),
      });

      expect(result.isError).toBeFalsy();
      expect(sentFields()).toEqual([BASE_FIELDS]);
      const sc = result.structuredContent as {
        items: Array<Record<string, unknown>>;
        notice?: string;
      };
      expect(sc.items[0]).toEqual({ identifier: 'a', title: 'Item A' });
      expect(sc.items[0]).not.toHaveProperty('other_metadata');
      expect(sc.notice).toBeUndefined();
      expect(contentText(result)).not.toContain('source');
    },
  );
});
