/**
 * @fileoverview Scan identity and page reads through the BookReader wrapper.
 * @module tests/integration/ia-get-text-leaf.int.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, createInMemoryStorage } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { iaGetText } from '@/mcp-server/tools/definitions/ia-get-text.tool.js';
import { iaSearchInside } from '@/mcp-server/tools/definitions/ia-search-inside.tool.js';
import { initArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const identifier = 'book';
const server = 'ia600609.us.archive.org';
const txt = { name: 'book_djvu.txt', format: 'DjVuTXT' };
const xml = { name: 'book_djvu.xml', format: 'Djvu XML' };
const item = { server, dir: '/7/items/book', files: [txt, xml] };
const pages = [{ leafNum: 1, pageNumber: '' }, { leafNum: 3 }, { leafNum: 5, pageNumber: 'iv' }];
const mapped = { ...item, page_numbers: { identifier, pages } };
const page = (name = 'book_0005.djvu') =>
  `<OBJECT><PARAM name="PAGE" value="${name}"/><HIDDENTEXT><PAGECOLUMN><REGION><PARAGRAPH><LINE><WORD coords="1">A</WORD><WORD>&amp;</WORD></LINE><LINE><WORD>B</WORD></LINE></PARAGRAPH></REGION></PAGECOLUMN></HIDDENTEXT></OBJECT>`;
const http = createFetchMock();
beforeAll(() => {
  initArchiveMetadataService(
    { mcpServerVersion: '0.0.0-test' } as AppConfig,
    createInMemoryStorage(),
    async (id) =>
      id === 'BOOK' ? { matches: ['book'], exactPresent: false, truncated: false } : undefined,
  );
  http.install();
});
afterEach(() => http.reset());
afterAll(() => http.restore());
const metadata = (record: unknown) =>
  http.route({ match: 'https://archive.org/metadata/book', respond: () => Response.json(record) });
const wrapper = (read: (url: URL) => Response) =>
  http.route({
    match: (r) => new URL(r.url).hostname === server,
    respond: (r) => read(new URL(r.url)),
  });
const run = (input: Record<string, unknown> = {}) =>
  runToolContract(iaGetText, { identifier, leaf: 5, ...input });
const text = (result: Awaited<ReturnType<typeof run>>) =>
  result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
function failure(result: Awaited<ReturnType<typeof run>>, reason: string) {
  const contract = iaGetText.errors?.find((e) => e.reason === reason);
  if (!contract) throw Error(reason);
  expect(result.structuredContent).toMatchObject({
    error: { code: contract.code, data: { reason, recovery: { hint: contract.recovery } } },
  });
  expect(text(result)).toContain(escapeMarkdownInline(contract.recovery));
  expect(text(result)).toContain(reason);
}

it('keeps the scan number distinct from display position and printed label in search', async () => {
  metadata(mapped);
  wrapper(() => Response.json({ indexed: true, matches: [{ text: 'A', par: [{ page: 5 }] }] }));
  const result = await runToolContract(iaSearchInside, { identifier, query: 'A' });
  expect(result.structuredContent).toMatchObject({
    source_file: 'book_djvu.txt',
    matches: [
      {
        leaf: 5,
        printed_page: 'iv',
        reader_url: 'https://archive.org/details/book/page/leaf5/mode/1up',
      },
    ],
  });
  expect(text(result)).toContain('Leaf 5');
});

it('uses the stored stem for a leaf with a decomposed explicit filename and corrected identifier', async () => {
  http.route({ match: 'https://archive.org/metadata/BOOK', respond: Response.json({}) });
  metadata({
    ...item,
    files: [txt, xml, { ...txt, name: 'ö_djvu.txt' }, { ...xml, name: 'ö_djvu.xml' }],
  });
  wrapper(() => new Response(page('ö_0005.djvu')));
  const result = await run({
    identifier: 'https://archive.org/download/BOOK/book_djvu.txt',
    file: 'o\u0308_djvu.txt',
  });
  expect(result.structuredContent).toMatchObject({
    source_file: 'ö_djvu.txt',
    reader_url: 'https://archive.org/details/book/%C3%B6/page/leaf5/mode/1up',
    notice: expect.stringContaining('"BOOK"'),
  });
  expect(text(result)).toContain('ö_djvu.txt');
  expect(text(result)).not.toContain('DjVuTXT files');
  expect(new URL(http.calls[2]!.request.url).searchParams.get('path')).toBe(
    '/7/items/book/ö_djvu.xml',
  );
});

it('requires an exact companion XML name even for canonically equivalent stems', async () => {
  metadata({
    ...item,
    files: [
      { ...txt, name: 'ö_djvu.txt' },
      { ...xml, name: 'o\u0308_djvu.xml' },
    ],
  });
  failure(await run({ file: 'ö_djvu.txt' }), 'no_text_file');
  expect(http.calls).toHaveLength(1);
});

it('counts unlabeled scans, reads words in line order and pages only this leaf', async () => {
  metadata(mapped);
  wrapper(() => new Response(page()));
  for (const [char_offset, slice, has_more] of [
    [0, 'A ', true],
    [2, '&\n', true],
    [4, 'B', false],
    [6, '', false],
  ] as const) {
    const result = await run({ char_offset, max_chars: 2 });
    expect(result.structuredContent).toMatchObject({
      leaf: 5,
      printed_page: 'iv',
      reader_url: 'https://archive.org/details/book/page/leaf5/mode/1up',
      source_file: 'book_djvu.txt',
      text: slice,
      char_offset,
      has_more,
    });
    expect(result.structuredContent).not.toHaveProperty('next_continuation');
    expect(text(result)).toContain(
      '[Leaf 5](<https://archive.org/details/book/page/leaf5/mode/1up>) · Printed page iv',
    );
    expect(text(result)).toContain(escapeMarkdownInline(slice));
    if (char_offset === 6) expect(text(result)).toContain('5 characters');
  }
  const url = new URL(http.calls[1]!.request.url);
  expect(url.pathname).toBe('/BookReader/BookReaderGetTextWrapper.php');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    path: '/7/items/book/book_djvu.xml',
    page: '2',
    mode: 'djvu_xml',
  });
});

it('uses the stored identifier for the wrapper path and citation after a case correction', async () => {
  http.route({ match: (r) => r.url.endsWith('/metadata/BOOK'), respond: Response.json({}) });
  metadata(mapped);
  wrapper(() => new Response(page()));
  const result = await run({ identifier: 'BOOK' });
  expect(new URL(http.calls[2]!.request.url).searchParams.get('path')).toBe(
    '/7/items/book/book_djvu.xml',
  );
  expect(result.structuredContent).toMatchObject({
    reader_url: 'https://archive.org/details/book/page/leaf5/mode/1up',
    notice: expect.stringContaining('"BOOK"'),
  });
  expect(text(result)).toContain('this read "book"');
});

it('propagates cancellation during the correction instead of returning a leaf miss', async () => {
  const controller = new AbortController();
  metadata(item);
  wrapper((url) => {
    if (url.searchParams.get('page') === '2') controller.abort();
    return new Response(page('book_0008.djvu'));
  });
  const result = await runToolContract(
    iaGetText,
    { identifier, leaf: 5 },
    { context: { signal: controller.signal } },
  );
  expect(result.structuredContent).toHaveProperty('error.code', JsonRpcErrorCode.RequestCancelled);
  expect(http.calls).toHaveLength(3);
});

it.each([{ find: 'needle' }, { continuation: 'token' }])(
  'rejects incompatible input %j before metadata',
  async (input) => {
    failure(await run(input), 'incompatible_leaf');
    expect(http.calls).toHaveLength(0);
  },
);
it.each(['', -1, 1.5, 2 ** 53])('rejects invalid leaf %j before metadata', async (leaf) => {
  const result = await run({ leaf });
  expect(result.structuredContent).toHaveProperty('error.data.reason', 'invalid_arguments');
  expect(text(result)).toContain('leaf');
  expect(http.calls).toHaveLength(0);
});
it.each([
  [{ ...item, files: [txt] }, 'no_text_file'],
  [{ ...item, files: [txt], files_count: 2 }, 'archive_unavailable'],
  [{ ...item, files: [txt, { ...xml, format: 'Metadata' }] }, 'no_text_file'],
  [
    {
      ...item,
      files: [
        { ...txt, name: '../book_djvu.txt' },
        { ...xml, name: '../book_djvu.xml' },
      ],
    },
    'archive_unavailable',
  ],
  [{ ...item, files: [{ ...txt, name: 'bad\\doc_djvu.txt' }] }, 'archive_unavailable'],
  [{ ...mapped, page_numbers: { pages: pages.slice(0, 2) } }, 'leaf_unavailable'],
] as const)('stops at metadata when selection is impossible (%#)', async (record, reason) => {
  metadata(record);
  failure(await run(), reason);
  expect(http.calls).toHaveLength(1);
});
it.each([401, 403])(
  'preserves a wrapper refusal (%d) without an automatic search',
  async (status) => {
    metadata({ ...item, files: [txt, { ...xml, private: 'true' }] });
    wrapper(() => new Response('secret text', { status }));
    const result = await run();
    failure(result, 'download_forbidden');
    expect(JSON.stringify(result)).not.toContain('secret text');
    expect(http.calls).toHaveLength(2);
  },
);
it.each([
  '',
  page('else_0005.djvu'),
  page('book_5x.djvu'),
  page('book_0012.djvu'),
  '<OBJECT/>',
  page().slice(0, -1),
  page().replace('value=', 'value="book_0006.djvu" value='),
  page().replace('<HIDDENTEXT>', `${'<a>'.repeat(65)}${'</a>'.repeat(65)}<HIDDENTEXT>`),
  page() + page(),
  page().replace('<HIDDENTEXT>', '<PARAM name="PAGE" value="book_0006.djvu"/><HIDDENTEXT>'),
  `<!DOCTYPE OBJECT>${page()}`,
  page().replace('&amp;', '&bogus;'),
])('rejects unverified or malformed scans (%#)', async (body) => {
  metadata(item);
  wrapper(() => new Response(body));
  failure(await run(), 'leaf_unavailable');
  expect(http.calls).toHaveLength(2);
});
it.each([true, false])(
  'uses the returned displacement once, requiring exact identity after correction (success %s)',
  async (success) => {
    metadata(item);
    wrapper(
      (url) =>
        new Response(
          url.searchParams.get('page') === '5'
            ? page('book_0008.djvu')
            : success
              ? page()
              : page('book_0004.djvu'),
        ),
    );
    const result = await run();
    expect(http.calls.slice(1).map((c) => new URL(c.request.url).searchParams.get('page'))).toEqual(
      ['5', '2'],
    );
    if (success) {
      expect(result.structuredContent).toMatchObject({ leaf: 5, text: 'A &\nB', has_more: false });
      expect(text(result)).toContain('Leaf 5');
    } else failure(result, 'leaf_unavailable');
  },
);
it('can recover from an empty body only with another mapped index', async () => {
  metadata({ ...mapped, page_numbers: { pages: [...pages, { leafNum: 5, pageNumber: 'v' }] } });
  wrapper((url) => new Response(url.searchParams.get('page') === '2' ? '' : page()));
  const result = await run();
  expect(result.structuredContent).toMatchObject({ leaf: 5, text: 'A &\nB' });
  expect(result.structuredContent).not.toHaveProperty('printed_page');
  expect(text(result)).not.toContain('Printed page');
  expect(http.calls).toHaveLength(3);
});
it('recognizes a verified blank scan at leaf zero and ignores blank options', async () => {
  metadata(item);
  wrapper(
    () => new Response('<OBJECT><PARAM value="book_0000.djvu" name="PAGE"/><HIDDENTEXT/></OBJECT>'),
  );
  const result = await run({ leaf: 0, find: ' ', continuation: ' ' });
  expect(result.structuredContent).toMatchObject({ leaf: 0, text: '', has_more: false });
  expect(text(result)).toContain('Leaf 0');
});
it('normalizes padded WORD boundaries and joins split text events', async () => {
  metadata(item);
  wrapper(
    () => new Response(page().replace('>A<', '>104  <').replace('&amp;', 'PRI<![CDATA[DE]]>   ')),
  );
  const result = await run();
  expect(result.structuredContent).toMatchObject({ text: '104 PRIDE\nB' });
  expect(text(result)).toContain('104 PRIDE');
});
it('selects a volume from a URL, ignores another volume’s map and reports the default', async () => {
  metadata({
    ...mapped,
    files: [
      txt,
      xml,
      { name: 'Vol 2_djvu.txt', format: 'djvutxt' },
      { name: 'Vol 2_djvu.xml', format: 'DjVu XML' },
    ],
  });
  wrapper(
    (url) =>
      new Response(
        url.searchParams.get('path') === '/7/items/book/Vol 2_djvu.xml'
          ? page('Vol 2_0005.djvu')
          : page(),
      ),
  );
  const selected = await run({ identifier: 'https://archive.org/download/book/Vol%202_djvu.txt' });
  expect(selected.structuredContent).toMatchObject({ source_file: 'Vol 2_djvu.txt', leaf: 5 });
  expect(selected.structuredContent).not.toHaveProperty('printed_page');
  expect(text(selected)).toContain('book/Vol%202/page/leaf5');
  expect(new URL(http.calls[1]!.request.url).searchParams.get('page')).toBe('5');
  const first = await run();
  expect(first.structuredContent).toMatchObject({
    source_file: 'book_djvu.txt',
    notice: expect.stringContaining('2 DjVuTXT'),
  });
  expect(text(first)).toContain('2 DjVuTXT');
});
it.each(['host', 'endpoint', 'query', 'valid'])(
  'checks every wrapper redirect (%s)',
  async (change) => {
    metadata(item);
    wrapper((url) => {
      url.hostname = 'ia800609.us.archive.org';
      return Response.redirect(url);
    });
    http.route({
      match: (r) => new URL(r.url).hostname === 'ia800609.us.archive.org',
      respond: (r) => {
        const url = new URL(r.url);
        url.hostname = change === 'host' ? 'example.org' : 'ia700609.us.archive.org';
        if (change === 'endpoint') url.pathname = '/fulltext/inside.php';
        if (change === 'query') url.searchParams.set('path', '/7/items/book/other_djvu.xml');
        return Response.redirect(url);
      },
    });
    http.route({
      match: (r) => new URL(r.url).hostname === 'ia700609.us.archive.org',
      respond: () => new Response(page()),
    });
    const result = await run();
    if (change === 'valid') {
      expect(result.structuredContent).toMatchObject({ leaf: 5 });
      expect(http.calls).toHaveLength(4);
    } else {
      failure(result, 'archive_unavailable');
      expect(http.calls).toHaveLength(3);
    }
  },
);
