/**
 * @fileoverview BookReader search with real request handling and recorded response shapes.
 * @module tests/integration/ia-search-inside-contract.int.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { iaSearchInside } from '@/mcp-server/tools/definitions/ia-search-inside.tool.js';
import { initArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import {
  getArchiveSearchService,
  initArchiveSearchService,
} from '@/services/archive-search/archive-search-service.js';
import { answerAfter, inSequence } from '../helpers/fetch-responders.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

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
const noticeOf = (result: Result) => {
  const sc = result.structuredContent;
  return sc && typeof sc === 'object' && 'notice' in sc ? sc.notice : undefined;
};
function failure(result: Result, reason: string) {
  const contract = iaSearchInside.errors?.find((e) => e.reason === reason);
  if (!contract) throw Error(`Missing contract for ${reason}`);
  expect(result.structuredContent).toMatchObject({
    error: { code: contract.code, data: { reason, recovery: { hint: contract.recovery } } },
  });
  expect(text(result)).toContain(escapeMarkdownInline(contract.recovery));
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
  it('uses the stored document and reader link for an equivalent URL filename', async () => {
    metadata(
      Response.json({
        ...item,
        files: [...item.files, { name: 'Vo\u0308lker_djvu.txt', format: 'DjVuTXT' }],
      }),
    );
    search(Response.json(hits));
    const result = await run({
      identifier: `https://archive.org/stream/${identifier}/V%C3%B6lker_djvu.txt`,
      file: ' ',
      limit: 1,
    });
    const reader =
      'https://archive.org/details/seattlecitydirec00seat/Vo%CC%88lker/page/leaf25/mode/1up';
    expect(result.structuredContent).toMatchObject({
      source_file: 'Vo\u0308lker_djvu.txt',
      matches: [{ reader_url: reader }],
    });
    expect(text(result)).toContain('Vo\u0308lker_djvu.txt');
    expect(text(result)).toContain(reader);
    expect(text(result)).not.toContain('DjVuTXT files');
    expect(http.calls).toHaveLength(2);
    expect(new URL(http.calls[1]!.request.url).searchParams.get('doc')).toBe('Vo\u0308lker');
  });

  it('names ambiguous files even when only one is DjVuTXT', async () => {
    const names = ['Åö_djvu.txt', 'A\u030aö_djvu.txt'];
    metadata(
      Response.json({
        ...item,
        files: names.map((name, i) => ({ name, format: i ? 'Metadata' : 'DjVuTXT' })),
      }),
    );
    const result = await run({ file: 'Åo\u0308_djvu.txt' });
    failure(result, 'invalid_file');
    for (const name of names) {
      expect(result.structuredContent).toHaveProperty(
        'error.message',
        expect.stringContaining(name),
      );
      expect(text(result)).toContain(name);
    }
    expect(http.calls).toHaveLength(1);
  });

  it('requires a complete manifest for a nonexact selection', async () => {
    metadata(
      Response.json({
        ...item,
        files: [{ name: 'ö_djvu.txt', format: 'DjVuTXT' }],
        files_count: 2,
      }),
    );
    failure(await run({ file: 'o\u0308_djvu.txt' }), 'archive_unavailable');
    expect(http.calls).toHaveLength(1);
  });

  it.each(['ö', 'o\u0308'])(
    'checks the exact file format before any alternative (%j)',
    async (stem) => {
      metadata(
        Response.json({
          ...item,
          files: [
            { name: 'o\u0308_djvu.txt', format: 'DjVuTXT' },
            { name: 'ö_djvu.txt', format: 'Metadata' },
          ],
        }),
      );
      search(Response.json(hits));
      const result = await run({ file: `${stem}_djvu.txt` });
      if (stem === 'ö') {
        failure(result, 'invalid_file');
        expect(http.calls).toHaveLength(1);
      } else {
        expect(result.structuredContent).toMatchObject({ source_file: 'o\u0308_djvu.txt' });
        expect(http.calls).toHaveLength(2);
      }
    },
  );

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
    ['\u{201C}Pemberley House\u{201D}', '"Pemberley House"'],
    ['\u{00AB}Pemberley House\u{00BB}', '"Pemberley House"'],
    ['\u{FF02}Pemberley House\u{FF02}', '"Pemberley House"'],
    ['"the \u{201C}great\u{201D} war"', '"the \u{201C}great\u{201D} war"'],
    ['5\u{201D} disk', '5\u{201D} disk'],
  ])(
    'normalizes typographic double quotes in q (%j -> %j) without adding effective_query',
    async (rawQuery, expectedQ) => {
      const id = 'prideprejudice00aust';
      const prideHost = 'ia600609.us.archive.org';
      metadata(
        Response.json({
          server: prideHost,
          dir: `/7/items/${id}`,
          metadata: { identifier: id },
          files: [{ name: `${id}_djvu.txt`, format: 'DjVuTXT' }],
        }),
        id,
      );
      search(
        Response.json({
          ia: id,
          q: expectedQ,
          indexed: true,
          matches: [
            match(136, 'lose the influence of the <IA_FTS_MATCH>Pemberley House</IA_FTS_MATCH>'),
            match(333, 'instantly caught by <IA_FTS_MATCH>Pemberley House</IA_FTS_MATCH>'),
            match(342, 'that one spot of <IA_FTS_MATCH>Pemberley House</IA_FTS_MATCH>'),
          ],
        }),
        prideHost,
      );

      const result = await run({ identifier: id, query: rawQuery });

      expect(result.isError).toBeFalsy();
      expect(http.calls).toHaveLength(2);
      expect(new URL(http.calls[1]!.request.url).searchParams.get('q')).toBe(expectedQ);
      expect(result.structuredContent).toMatchObject({ total_matches: 3 });
      expect(result.structuredContent).not.toHaveProperty('effective_query');
    },
  );

  it('documents typographic double-quote normalization on query without claiming effective_query', () => {
    const description = iaSearchInside.input.shape.query.description ?? '';
    expect(description).toContain('typographic double quotes');
    expect(description).not.toContain('effective_query');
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
      const hint = iaSearchInside.errors?.find((e) => e.reason === 'download_forbidden')?.recovery;
      expect(hint).toContain('ia_search_full_text');
      expect(hint).toContain(
        'identifier:"polksseattleking0000vari" AND "Fremont Seattle Public Library"~5',
      );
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

  describe('multi-volume (#113) and multi-word (#121) notices', () => {
    const straboId = 'Strabo08Geography17AndIndex';
    const straboFiles = [
      'Strabo 01 Geography 1-2_djvu.txt',
      'Strabo 02 Geography 3-5_djvu.txt',
      'Strabo 03 Geography 6-7_djvu.txt',
      'Strabo 04 Geography 8-9_djvu.txt',
      'Strabo 05 Geography 10-12_djvu.txt',
      'Strabo 06 Geography 13-14_djvu.txt',
      'Strabo 07 Geography 15-16_djvu.txt',
      'Strabo 08 Geography 17 and index_djvu.txt',
    ].map((name) => ({ name, format: 'DjVuTXT' }));
    const straboItem = {
      server,
      dir: `/30/items/${straboId}`,
      metadata: { identifier: straboId },
      files: straboFiles,
    };
    const volumeNotice = (count: number, sourceFile: string) =>
      `This item lists ${count} DjVuTXT files; only "${sourceFile}" was searched. Call ia_get_item with format "DjVuTXT" to list them, then pass another filename as file to search it.`;
    const missNotice =
      'No matches in this volume\u{2019}s index. Drop a word the volume may not contain, check the spelling, or check the OCR with ia_get_text.';
    const unquotedNotice =
      'Each match can hold just one of the words; use double quotes to search for the phrase.';

    it.each([
      ['omitted file', {}],
      ['empty file', { file: '' }],
      ['spaces file', { file: '   ' }],
      ['tab/newline file', { file: '\t\n' }],
      ['details URL', { identifier: `https://archive.org/details/${straboId}` }],
      ['metadata URL', { identifier: `https://archive.org/metadata/${straboId}/ignored` }],
      ['embed URL', { identifier: `https://archive.org/embed/${straboId}/ignored` }],
      ['download URL without file', { identifier: `https://archive.org/download/${straboId}/` }],
      ['stream URL without file', { identifier: `https://archive.org/stream/${straboId}` }],
      ['storage URL without file', { identifier: `https://${server}/30/items/${straboId}` }],
    ])(
      'emits multi-volume notice on %s without leaking internal keys or adding requests',
      async (_label, overrides) => {
        metadata(Response.json(straboItem), straboId);
        search(Response.json({ indexed: true, matches: [] }));

        const result = await run({ identifier: straboId, query: 'Elephantine', ...overrides });
        const expected = `${missNotice} ${volumeNotice(8, 'Strabo 01 Geography 1-2_djvu.txt')}`;

        expect(http.calls).toHaveLength(2);
        expect(noticeOf(result)).toBe(expected);
        expect(noticeOf(result)).not.toContain('source_file');
        expect(noticeOf(result)).not.toContain('Try fewer terms');
        expect(text(result)).toContain(escapeMarkdownInline(expected));
        expect(result.structuredContent).not.toHaveProperty('volumeCount');
        expect(result.structuredContent).not.toHaveProperty('query');

        // Verify the raw handler return object itself strips internal fields (before Zod output parsing).
        const parsed = iaSearchInside.input.parse({
          identifier: straboId,
          query: 'Elephantine',
          ...overrides,
        });
        const rawReturn = await iaSearchInside.handler(
          parsed,
          createMockContext({ errors: iaSearchInside.errors }),
        );
        expect(Object.keys(rawReturn).sort()).toEqual([
          'identifier',
          'matches',
          'source_file',
          'total_matches',
        ]);
      },
    );

    it.each([
      ['explicit first file', straboId, { file: 'Strabo 01 Geography 1-2_djvu.txt' }],
      ['explicit later file', straboId, { file: 'Strabo 08 Geography 17 and index_djvu.txt' }],
      [
        'download URL naming file',
        `https://archive.org/download/${straboId}/Strabo%2002%20Geography%203-5_djvu.txt`,
        {},
      ],
      [
        'download URL naming file + blank file',
        `https://archive.org/download/${straboId}/Strabo%2002%20Geography%203-5_djvu.txt`,
        { file: '   ' },
      ],
      [
        'stream URL naming file + blank file',
        `https://archive.org/stream/${straboId}/Strabo%2002%20Geography%203-5_djvu.txt`,
        { file: '' },
      ],
      [
        'storage URL naming file',
        `https://${server}/30/items/${straboId}/Strabo%2002%20Geography%203-5_djvu.txt`,
        {},
      ],
      [
        'storage URL naming file + blank file',
        `https://${server}/30/items/${straboId}/Strabo%2002%20Geography%203-5_djvu.txt`,
        { file: ' ' },
      ],
    ])('omits multi-volume notice for %s', async (_label, targetId, overrides) => {
      metadata(Response.json(straboItem), straboId);
      search(Response.json({ indexed: true, matches: [match(1, 'Elephantine')] }));

      const result = await run({ identifier: targetId, query: 'Elephantine', ...overrides });
      expect(http.calls).toHaveLength(2);
      expect(noticeOf(result)).toBeUndefined();
      expect(result.structuredContent).not.toHaveProperty('volumeCount');
      expect(result.structuredContent).not.toHaveProperty('query');
    });

    it.each([
      ['complete single DjVuTXT', [{ name: 'one_djvu.txt', format: 'DjVuTXT' }], 1, undefined],
      [
        'single readable DjVuTXT with malformed/unreadable siblings on incomplete manifest',
        [
          null,
          'bad',
          { format: 'DjVuTXT' },
          { name: '', format: 'DjVuTXT' },
          { name: `${String.fromCharCode(0xd800)}_djvu.txt`, format: 'DjVuTXT' },
          { name: 'one_djvu.txt', format: 'DjVuTXT' },
        ],
        10,
        undefined,
      ],
      [
        'two readable DjVuTXT (mixed case) plus malformed sibling on incomplete manifest',
        [
          { name: 'one_djvu.txt', format: 'DjVuTXT' },
          { format: 'DjVuTXT' },
          { name: 'two_djvu.txt', format: 'djvutxt' },
        ],
        10,
        2,
      ],
      [
        'one public plus one private DjVuTXT (both are readable manifest entries)',
        [
          { name: 'one_djvu.txt', format: 'DjVuTXT' },
          { name: 'two_djvu.txt', format: 'DjVuTXT', private: 'true' },
        ],
        2,
        2,
      ],
      [
        'one public plus one private DjVuTXT on incomplete manifest',
        [
          null,
          { name: 'one_djvu.txt', format: 'DjVuTXT' },
          { name: 'two_djvu.txt', format: 'DjVuTXT', private: 'true' },
        ],
        8,
        2,
      ],
    ])(
      'counts only readable manifest DjVuTXT entries: %s',
      async (_label, files, filesCount, expectedCount) => {
        metadata(Response.json({ ...item, files, files_count: filesCount }));
        search(Response.json({ indexed: true, matches: [match(1, 'Abrahamsen')] }));

        const result = await run({ query: 'Abrahamsen' });
        if (expectedCount === undefined) {
          expect(noticeOf(result)).toBeUndefined();
        } else {
          expect(noticeOf(result)).toBe(volumeNotice(expectedCount, 'one_djvu.txt'));
        }
      },
    );

    it('keeps Markdown metacharacters in source_file raw in structuredContent.notice and escaped in content[]', async () => {
      const special = 'Vol *1* [a]_djvu.txt';
      metadata(
        Response.json({
          ...item,
          files: [
            { name: special, format: 'DjVuTXT' },
            { name: 'Vol 2_djvu.txt', format: 'DjVuTXT' },
          ],
        }),
      );
      search(Response.json({ indexed: true, matches: [match(1, 'Abrahamsen')] }));

      const result = await run({ query: 'Abrahamsen' });
      const expected = volumeNotice(2, special);
      expect(noticeOf(result)).toBe(expected);
      expect(text(result)).toContain(escapeMarkdownInline(expected));
      expect(text(result)).not.toContain(special);
    });

    it.each([
      ['space-separated', 'Pemberley House'],
      ['tab-separated', 'Pemberley\tHouse'],
      ['newline-separated', 'Pemberley\nHouse'],
      ['padded multi-word', '  Pemberley   House  '],
      ['unmatched typographic quote', '5\u{201D} disk'],
    ])('emits unquoted multi-word notice on hit for %s query (%j)', async (_label, rawQuery) => {
      metadata(Response.json(item));
      search(Response.json({ indexed: true, matches: [match(1, 'hit')] }));

      const result = await run({ query: rawQuery });
      expect(http.calls).toHaveLength(2);
      expect(noticeOf(result)).toBe(unquotedNotice);
      expect(text(result)).toContain(escapeMarkdownInline(unquotedNotice));
      expect(result.structuredContent).not.toHaveProperty('query');
    });

    it.each([
      ['single token', 'Pemberley'],
      ['padded single token', '  Pemberley  '],
      ['tab/newline padded single token', '\tPemberley\n'],
      ['straight-quoted phrase', '"Pemberley House"'],
      ['mixed unquoted + quoted', 'Pemberley "House"'],
      ['mixed quoted + unquoted', '"Pemberley" House'],
      ['straight quotes around curly quotes', '"the \u{201C}great\u{201D} war"'],
      ['curly double quotes', '\u{201C}Pemberley House\u{201D}'],
      ['low-high curly double quotes', '\u{201E}Pemberley House\u{201C}'],
      ['guillemets', '\u{00AB}Pemberley House\u{00BB}'],
      ['reversed guillemets', '\u{00BB}Pemberley House\u{00AB}'],
      ['fullwidth double quotes', '\u{FF02}Pemberley House\u{FF02}'],
      ['mixed unquoted + curly quoted', 'Pemberley \u{201C}House\u{201D}'],
      ['padded curly double quotes', '  \u{201C}Pemberley House\u{201D}  '],
    ])('omits unquoted multi-word notice on hit for %s (%j)', async (_label, rawQuery) => {
      metadata(Response.json(item));
      search(Response.json({ indexed: true, matches: [match(1, 'hit')] }));

      const result = await run({ query: rawQuery });
      expect(http.calls).toHaveLength(2);
      expect(noticeOf(result)).toBeUndefined();
    });

    it('orders clamp, outcome, unquoted multi-word, and multi-volume notices on a clamped multi-volume hit', async () => {
      metadata(Response.json(straboItem), straboId);
      search(
        Response.json({
          indexed: true,
          matches: Array.from({ length: 2005 }, (_, i) => match(1, `hit ${i}`)),
        }),
      );

      const result = await run({
        identifier: straboId,
        query: 'Pemberley House',
        limit: 3000,
      });
      const expected = [
        'limit 3000 is above the cap of 2,000 per call.',
        'Pass offset 2000 for the next page.',
        unquotedNotice,
        volumeNotice(8, 'Strabo 01 Geography 1-2_djvu.txt'),
      ].join(' ');
      expect(noticeOf(result)).toBe(expected);
      expect(text(result)).toContain(escapeMarkdownInline(expected));
    });

    it('omits unquoted multi-word notice and keeps volume notice last on miss and past-end empty pages', async () => {
      metadata(Response.json(straboItem), straboId);
      search(Response.json({ indexed: true, matches: [] }));
      const miss = await run({ identifier: straboId, query: 'Pemberley zzzqqq' });
      expect(noticeOf(miss)).toBe(
        `${missNotice} ${volumeNotice(8, 'Strabo 01 Geography 1-2_djvu.txt')}`,
      );
      expect(noticeOf(miss)).not.toContain('double quotes');

      http.reset();
      metadata(Response.json(straboItem), straboId);
      search(Response.json({ indexed: true, matches: [match(1), match(2), match(3)] }));
      const pastEnd = await run({ identifier: straboId, query: 'Pemberley House', offset: 3 });
      expect(noticeOf(pastEnd)).toBe(
        `Offset 3 is past the last match. Use an offset below 3. ${volumeNotice(8, 'Strabo 01 Geography 1-2_djvu.txt')}`,
      );
      expect(noticeOf(pastEnd)).not.toContain('double quotes');

      http.reset();
      metadata(Response.json(item));
      search(Response.json({ indexed: true, matches: [] }));
      const singleMiss = await run({ query: 'Pemberley zzzqqq' });
      expect(noticeOf(singleMiss)).toBe(missNotice);
    });
  });

  describe('case-insensitive identifier lookup (#117)', () => {
    const appConfig = { mcpServerVersion: '0.0.0-test' } as AppConfig;

    beforeAll(() => {
      initArchiveSearchService(appConfig, createInMemoryStorage());
      const searchSvc = getArchiveSearchService();
      initArchiveMetadataService(appConfig, createInMemoryStorage(), (value, ctx, deadline) =>
        searchSvc.lookupIdentifiers(value, ctx, deadline),
      );
    });

    afterAll(() => {
      initArchiveMetadataService(appConfig, createInMemoryStorage());
    });

    const routeLookup = (numFound: number, ids: string[]) =>
      http.route({
        match: (r) => r.url.startsWith('https://archive.org/advancedsearch.php?'),
        respond: () =>
          Response.json({
            response: { numFound, start: 0, docs: ids.map((id) => ({ identifier: id })) },
          }),
      });

    it('resolves a single different-case match, uses stored identifier everywhere, and prepends correction notice first', async () => {
      const stored = 'Strabo_08_Geo';
      const requested = 'strabo_08_geo';
      metadata(Response.json({}), requested);
      routeLookup(1, [stored]);
      metadata(
        Response.json({
          server,
          dir: `/25/items/${stored}`,
          metadata: { identifier: stored },
          files: [
            { name: 'Vol1_djvu.txt', format: 'DjVuTXT' },
            { name: 'Vol2_djvu.txt', format: 'DjVuTXT' },
          ],
        }),
        stored,
      );
      search(
        Response.json({
          indexed: true,
          ia: stored,
          matches: Array.from({ length: 2001 }, () => match(1, 'hit')),
        }),
      );

      const result = await run({ identifier: requested, query: 'Pemberley House', limit: 3000 });
      expect(http.calls).toHaveLength(4);
      const brUrl = new URL(http.calls[3]!.request.url);
      expect(brUrl.searchParams.get('item_id')).toBe(stored);
      expect(brUrl.searchParams.get('path')).toBe(`/25/items/${stored}`);
      expect(result.structuredContent).toMatchObject({
        identifier: stored,
        source_file: 'Vol1_djvu.txt',
        total_matches: 2001,
      });
      expect(result.structuredContent).not.toHaveProperty('query');
      expect(result.structuredContent).not.toHaveProperty('volumeCount');
      const expected = [
        `No item is named "${requested}"; identifiers are case-sensitive, so this searched "${stored}".`,
        'limit 3000 is above the cap of 2,000 per call.',
        'Pass offset 2000 for the next page.',
        'Each match can hold just one of the words; use double quotes to search for the phrase.',
        'This item lists 2 DjVuTXT files; only "Vol1_djvu.txt" was searched. Call ia_get_item with format "DjVuTXT" to list them, then pass another filename as file to search it.',
      ].join(' ');
      expect(noticeOf(result)).toBe(expected);
      expect(text(result)).toContain(escapeMarkdownInline(expected));
      expect(text(result)).toContain(
        `https://archive.org/details/${stored}/Vol1/page/leaf1/mode/1up`,
      );
    });

    it('skips lookup when is_dark is true', async () => {
      metadata(Response.json({ is_dark: true }), 'darkitem');
      const result = await run({ identifier: 'darkitem' });
      expect(http.calls).toHaveLength(1);
      failure(result, 'item_not_found');
    });

    it('keeps item_not_found with candidates in recovery.hint on multiple matches', async () => {
      metadata(Response.json({}), 'foobar');
      routeLookup(2, ['FooBar', 'FOOBAR']);
      const result = await run({ identifier: 'foobar' });
      expect(http.calls).toHaveLength(2);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: 'Item "foobar" not found in the Internet Archive.',
          data: {
            reason: 'item_not_found',
            identifier: 'foobar',
            recovery: {
              hint: 'Identifiers are case-sensitive; try one of the matching identifiers: "FooBar", "FOOBAR".',
            },
          },
        },
      });
    });

    it('preserves item_not_found on lookup failure and propagates caller cancellation', async () => {
      metadata(Response.json({}), 'foobar');
      http.route({
        match: (r) => r.url.startsWith('https://archive.org/advancedsearch.php?'),
        respond: () => new Response('down', { status: 503 }),
      });
      const failed = await run({ identifier: 'foobar' });
      expect(http.calls).toHaveLength(2);
      failure(failed, 'item_not_found');

      http.reset();
      metadata(Response.json({}), 'foobar');
      const controller = new AbortController();
      http.route({
        match: (r) => r.url.startsWith('https://archive.org/advancedsearch.php?'),
        respond: (req) =>
          new Promise((_, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason));
          }),
      });
      const pending = runToolContract(
        iaSearchInside,
        { identifier: 'foobar', query },
        { context: { signal: controller.signal } },
      );
      await vi.waitFor(() => expect(http.calls).toHaveLength(2));
      controller.abort();
      const cancelled = await pending;
      expect(cancelled.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
    });

    it('documents case-sensitive lookup in identifier and enrichment.notice descriptions', () => {
      expect(iaSearchInside.input.shape.identifier.description).toContain('case-sensitive');
      expect(iaSearchInside.enrichment?.notice.description).toContain('letter case');
    });
  });
});
