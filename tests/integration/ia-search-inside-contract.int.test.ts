/**
 * @fileoverview BookReader search with real request handling and recorded response shapes.
 * @module tests/integration/ia-search-inside-contract.int.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockResponder,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { iaSearchInside } from '@/mcp-server/tools/definitions/ia-search-inside.tool.js';
import { initArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { answerAfter, inSequence } from '../helpers/fetch-responders.js';

const identifier = 'seattlecitydirec00seat';
const server = 'ia801005.us.archive.org';
const query = 'Abrahamsen';
const item = {
  server,
  dir: '/25/items/seattlecitydirec00seat',
  metadata: { identifier },
  files: [{ name: 'seattlecitydirec00seat_djvu.txt', format: 'DjVuTXT' }],
  page_numbers: {
    identifier,
    pages: [
      { leafNum: 3, pageNumber: '' },
      { leafNum: 25, pageNumber: '19' },
      { leafNum: 28, pageNumber: '22' },
    ],
  },
};
const match = (page: number, text = '<IA_FTS_MATCH>Abrahamsen</IA_FTS_MATCH>  Carl') => ({
  text,
  par: [{ page }],
});
const hits = { indexed: true, matches: [25, 2045, 2190, 2308, 2659].map((leaf) => match(leaf)) };
const http = createFetchMock();
const metadata = (respond: FetchMockResponder, id = identifier) =>
  http.route({ match: `https://archive.org/metadata/${id}`, respond });
const search = (respond: FetchMockResponder, host = server) =>
  http.route({ match: (r) => new URL(r.url).origin === `https://${host}`, respond });
const run = (input: Record<string, unknown> = {}) =>
  runToolContract(iaSearchInside, { identifier, query, ...input });
type Result = Awaited<ReturnType<typeof run>>;
const text = (result: Result) =>
  result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
function failure(result: Result, reason: string) {
  const contract = iaSearchInside.errors?.find((e) => e.reason === reason);
  if (!contract) throw Error(`Missing contract for ${reason}`);
  expect(result.structuredContent).toMatchObject({
    error: { code: contract.code, data: { reason, recovery: { hint: contract.recovery } } },
  });
  expect(text(result)).toContain(contract.recovery);
  expect(text(result)).toContain(reason);
  expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
}

beforeAll(() => {
  initArchiveMetadataService(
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

describe('BookReader search inside', () => {
  it('joins by leaf and sends the item directory, document and terms as parameters', async () => {
    metadata(Response.json(item));
    search(Response.json(hits));
    const result = await run({
      identifier: `https://archive.org/details/${identifier}`,
      query: '  Abe & Carl  ',
    });
    const url = new URL(http.calls[1]!.request.url);
    expect(url.pathname).toBe('/fulltext/inside.php');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      item_id: identifier,
      doc: identifier,
      path: item.dir,
      q: 'Abe & Carl',
    });
    const reader = 'https://archive.org/details/seattlecitydirec00seat/page/leaf25/mode/1up';
    expect(result.structuredContent).toMatchObject({
      identifier,
      source_file: 'seattlecitydirec00seat_djvu.txt',
      total_matches: 5,
      matches: [
        { text: 'Abrahamsen  Carl', leaf: 25, printed_page: '19', reader_url: reader },
        { leaf: 2045 },
        { leaf: 2190 },
        { leaf: 2308 },
        { leaf: 2659 },
      ],
    });
    expect(text(result)).toContain(`[Leaf 25](<${reader}>) · Printed page 19`);
    expect(text(result)).toContain('Abrahamsen  Carl');
    expect(text(result)).not.toContain('IA_FTS_MATCH');
    expect(text(result)).toContain('seattlecitydirec00seat_djvu.txt');
    expect(text(result)).toContain('Total Matches:** 5');
    expect(text(result).match(/Printed page/g)).toHaveLength(1);
  });

  it.each([
    ['Strabo 02 Geography 3-5_djvu.txt', 'Strabo 02 Geography 3-5'],
    [' ', 'Strabo 01 Geography 1-2'],
  ])(
    'uses an explicit file %j before the URL, keeping the volume in every link',
    async (file, doc) => {
      const id = 'Strabo08Geography17AndIndex';
      metadata(
        Response.json({
          server,
          dir: `/30/items/${id}`,
          files: ['Strabo 01 Geography 1-2_djvu.txt', 'Strabo 02 Geography 3-5_djvu.txt'].map(
            (name) => ({ name, format: 'DjVuTXT' }),
          ),
          page_numbers: { identifier: id, pages: [{ leafNum: 4, pageNumber: 'x' }] },
        }),
        id,
      );
      search(
        Response.json({ indexed: true, matches: [match(4, '<IA_FTS_MATCH>Spain</IA_FTS_MATCH>')] }),
      );
      const result = await run({
        identifier: `https://archive.org/download/${id}/Strabo%2001%20Geography%201-2_djvu.txt`,
        query: 'Spain',
        file,
      });
      expect(new URL(http.calls[1]!.request.url).searchParams.get('doc')).toBe(doc);
      const url = `https://archive.org/details/${id}/${encodeURIComponent(doc)}/page/leaf4/mode/1up`;
      expect(result.structuredContent).toMatchObject({
        source_file: `${doc}_djvu.txt`,
        matches: [{ text: 'Spain', leaf: 4, reader_url: url }],
      });
      expect(result.structuredContent).not.toHaveProperty('matches.0.printed_page');
      expect(text(result)).toContain(url);
      expect(text(result)).not.toContain('Printed page');
    },
  );

  it('pages repeated leaves through the cap, last and past-end pages with both notices', async () => {
    metadata(Response.json(item));
    search(
      Response.json({
        indexed: true,
        matches: Array.from({ length: 4080 }, (_, i) => match(25, `the ${i}`)),
      }),
    );
    for (const [offset, length] of [
      [0, 2000],
      [2000, 2000],
      [4000, 80],
      [4080, 0],
    ] as const) {
      const result = await run({ query: 'the', offset, limit: 3000 });
      expect(result.structuredContent).toMatchObject({
        total_matches: 4080,
        notice: expect.stringContaining('limit 3000'),
      });
      const body = text(result);
      expect(body).toContain('limit 3000 is above the cap of 2,000');
      expect(body.match(/\[Leaf 25\]/g) ?? []).toHaveLength(length);
      const matches = iaSearchInside.output.parse(result.structuredContent).matches;
      expect(matches.map((m) => m.text)).toEqual(
        Array.from({ length }, (_, i) => `the ${offset + i}`),
      );
      expect(body.match(/^the \d+$/gm) ?? []).toEqual(matches.map((m) => m.text));
      if (offset < 4000) {
        expect(result.structuredContent).toHaveProperty('next_offset', offset + length);
        expect(body).toContain(`Pass offset ${offset + length}`);
      } else expect(result.structuredContent).not.toHaveProperty('next_offset');
      if (offset === 4080) {
        expect(body).toContain('past the last match');
        expect(result.structuredContent).toMatchObject({
          notice: expect.stringContaining('past the last match'),
        });
      }
    }
  });

  it('only treats indexed empty results as a miss', async () => {
    metadata(Response.json(item));
    search(Response.json({ indexed: true, matches: [] }));
    const result = await run({ query: 'zxvqzzrt98765432' });
    expect(result.structuredContent).toMatchObject({
      total_matches: 0,
      matches: [],
      notice: expect.stringContaining('No matches'),
    });
    expect(text(result)).toContain('No matches');
  });
  it.each([
    ['invalid_identifier', {}, { identifier: 'https://example.org/details/other' }],
    ['item_not_found', {}, {}],
    ['item_not_found', { ...item, is_dark: true }, {}],
    ['invalid_file', item, { file: 'missing.txt' }],
    ['invalid_file', { ...item, files: [null, { name: 'x', format: 'PDF' }] }, { file: 'x' }],
    ['archive_unavailable', { ...item, files: [null] }, {}],
    ['archive_unavailable', { ...item, files_count: 2 }, { file: 'missing.txt' }],
    ['archive_unavailable', { ...item, files: null }, {}],
    ['archive_unavailable', { ...item, files: [{ name: 'odd.txt', format: 'DjVuTXT' }] }, {}],
    ['no_text_file', { ...item, files: [] }, {}],
  ] as const)('reports %s without sending a search request (%#)', async (reason, raw, input) => {
    metadata(Response.json(raw));
    failure(await run(input), reason);
    expect(http.calls).toHaveLength(reason === 'invalid_identifier' ? 0 : 1);
  });

  it.each([
    { server: 'archive.org' },
    { server: 'ia800000.us.archive.org.example.org' },
    { server: 'ia800000.us.archive.org@example.com' },
    { server: 'web.archive.org' },
    { server: 'ia800000.us.archive.org:8080' },
    { server: 'ia800000.us.archive.org/path' },
    { dir: '/25/items/other' },
    { dir: null },
    { dir: '/items/seattlecitydirec00seat' },
  ])('rejects invalid Archive routing %j', async (overrides) => {
    metadata(Response.json({ ...item, ...overrides }));
    failure(await run(), 'archive_unavailable');
    expect(http.calls).toHaveLength(1);
  });

  it.each([401, 403])(
    'reports a lending refusal HTTP %i without exposing upstream text',
    async (status) => {
      metadata(Response.json({ ...item, files: [{ ...item.files[0], private: 'true' }] }));
      search(new Response('UPSTREAM_SECRET', { status }));
      failure(await run(), 'download_forbidden');
      expect(http.calls).toHaveLength(2);
    },
  );

  it.each([
    [{ ...hits, error: 'No hOCR or Abbyy file present' }, 'no_text_file'],
    [{ ...hits, error: 'UPSTREAM_SECRET' }, 'archive_unavailable'],
    [{ indexed: false, matches: [] }, 'archive_unavailable'],
    [{ matches: [] }, 'archive_unavailable'],
    [{ ...hits, ia: 'wrong' }, 'archive_unavailable'],
    [{ indexed: true, matches: null }, 'archive_unavailable'],
    ...[null, {}, { text: 'x', par: [] }, { par: [{ page: 1 }] }, match(-1), match(1.1)].map(
      (bad) => [{ indexed: true, matches: [match(1), bad] }, 'archive_unavailable'] as const,
    ),
  ] as const)(
    'does not treat missing OCR or an invalid result as a hit or miss (%#)',
    async (raw, reason) => {
      metadata(Response.json(item));
      search(Response.json(raw));
      failure(await run({ limit: 1 }), reason);
      expect(http.calls).toHaveLength(2);
    },
  );

  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  const target = 'https://ia601005.us.archive.org/fulltext/inside.php';
  it('follows Archive storage redirects and retries a transient response under one deadline', async () => {
    vi.useFakeTimers();
    metadata(Response.json(item));
    search(redirect(target));
    search(
      inSequence(
        () => new Response(null, { status: 503 }),
        () => Response.json(hits),
      ),
      'ia601005.us.archive.org',
    );
    const result = run();
    await vi.runAllTimersAsync();
    expect((await result).structuredContent).toMatchObject({ total_matches: 5 });
    expect(http.calls).toHaveLength(5);
  });

  it.each([
    'https://example.org',
    'http://ia800000.us.archive.org/fulltext/inside.php',
    'https://user@ia800000.us.archive.org/fulltext/inside.php',
    'https://ia800000.us.archive.org:8123/fulltext/inside.php',
    '/details/other',
    'https://web.archive.org/fulltext/inside.php',
    target,
  ])('stops before a refused second redirect to %s', async (location) => {
    metadata(Response.json(item));
    search(redirect(target));
    search(redirect(location), 'ia601005.us.archive.org');
    failure(await run(), 'archive_unavailable');
    expect(http.calls).toHaveLength(3);
  });

  it('does not follow a metadata redirect to another host', async () => {
    metadata(redirect('https://example.org'));
    const result = await run();
    expect(result.structuredContent).toHaveProperty('error.data.reason', 'archive_unavailable');
    expect(http.calls).toHaveLength(1);
  });

  it('retries an HTML error page and a broken body without rereading metadata', async () => {
    vi.useFakeTimers();
    metadata(Response.json(item));
    search(
      inSequence(
        () => new Response('<html>UPSTREAM_SECRET</html>'),
        () => new Response('{'),
        () => Response.json(hits),
      ),
    );
    const result = run();
    await vi.runAllTimersAsync();
    expect((await result).structuredContent).toMatchObject({ total_matches: 5 });
    expect(http.calls).toHaveLength(4);
  });

  it('distinguishes a missing search endpoint from a missing item', async () => {
    metadata(Response.json(item));
    search(new Response('UPSTREAM_SECRET', { status: 404 }));
    const result = await run();
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'archive_unavailable', status: 404, retryable: false } },
    });
    expect(text(result)).toContain('HTTP 404');
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
    expect(http.calls).toHaveLength(2);
  });

  it('honors a file URL even when the selected volume is not the first and a sibling is unreadable', async () => {
    metadata(
      Response.json({
        ...item,
        files: [...item.files, null, { name: 'other_djvu.txt', format: 'DjVuTXT' }],
      }),
    );
    search(Response.json(hits));
    const result = await run({
      identifier: `https://archive.org/stream/${identifier}/other_djvu.txt`,
    });
    expect(result.structuredContent).toHaveProperty('source_file', 'other_djvu.txt');
    expect(text(result)).toContain('/other/page/leaf25/');
    expect(text(result)).not.toContain('Printed page');
  });

  it('honors the server’s rate limit without a retry', async () => {
    metadata(Response.json(item));
    search(new Response('UPSTREAM_SECRET', { status: 429, headers: { 'Retry-After': '24' } }));
    const result = await run();
    expect(result.structuredContent).toHaveProperty('error.data.reason', 'archive_unavailable');
    expect(text(result)).toContain('wait 24 seconds');
    expect(text(result)).not.toContain('UPSTREAM_SECRET');
    expect(http.calls).toHaveLength(2);
  });

  it('shares the deadline with the metadata request', async () => {
    vi.useFakeTimers();
    metadata(answerAfter(29000, () => Response.json(item)));
    search(answerAfter(29000, () => Response.json(hits)));
    const result = run();
    await vi.runAllTimersAsync();
    const answer = await result;
    failure(answer, 'archive_unavailable');
    expect(text(answer)).toContain('55 s call deadline');
    expect(http.calls).toHaveLength(2);
  });

  it('stops on cancellation during the search', async () => {
    const controller = new AbortController();
    metadata(Response.json(item));
    search(() => {
      controller.abort(new Error('stop search'));
      return Response.json(hits);
    });
    const answer = await runToolContract(
      iaSearchInside,
      { identifier, query },
      { context: { signal: controller.signal } },
    );
    expect(answer.structuredContent).toHaveProperty(
      'error.code',
      JsonRpcErrorCode.RequestCancelled,
    );
    expect(text(answer)).toContain('stop search');
    expect(http.calls).toHaveLength(2);
  });
});
