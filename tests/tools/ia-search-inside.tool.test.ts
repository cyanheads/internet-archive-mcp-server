/**
 * @fileoverview BookReader input, marker removal and volume-specific page labels.
 * @module tests/tools/ia-search-inside.tool.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { iaSearchInside } from '@/mcp-server/tools/definitions/ia-search-inside.tool.js';
import { bookVolume, insidePage } from '@/services/archive-metadata/book-reader.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const input = iaSearchInside.input.parse({ identifier: 'book', query: 'needle' });
const ctx = createMockContext({ errors: iaSearchInside.errors });
const raw = { server: 'ia801005.us.archive.org', dir: '/25/items/book' };
const file = (doc: string) => ({
  name: `${doc}_djvu.txt`,
  format: 'DjVuTXT',
  downloadUrl: `https://archive.org/download/book/${doc}_djvu.txt`,
});
const first = file('one');
const second = file('two');

describe('ia_search_inside', () => {
  it('defaults to twenty matches from the beginning and the first volume', () => {
    expect(input).toEqual({ identifier: 'book', query: 'needle', offset: 0, limit: 20 });
    const volume = bookVolume(input, raw, { files: [first, second], incomplete: false }, ctx);
    expect(volume.file).toBe('one_djvu.txt');
    expect(volume).toHaveProperty('volumeCount', 2);
  });

  it('reports volumeCount only when file is omitted and multiple DjVuTXT entries exist (case-insensitive)', () => {
    const mixed = [
      { ...first, format: 'DjVuTXT' },
      { ...second, format: 'djvutxt' },
      { ...file('three'), format: 'DJVUTXT' },
      {
        name: 'notes.txt',
        format: 'Text',
        downloadUrl: 'https://archive.org/download/book/notes.txt',
      },
      {
        name: 'book.pdf',
        format: 'Text PDF',
        downloadUrl: 'https://archive.org/download/book/book.pdf',
      },
      { name: 'book_meta.txt', downloadUrl: 'https://archive.org/download/book/book_meta.txt' },
    ];
    expect(bookVolume(input, raw, { files: mixed, incomplete: false }, ctx)).toHaveProperty(
      'volumeCount',
      3,
    );
    expect(bookVolume(input, raw, { files: mixed, incomplete: true }, ctx)).toHaveProperty(
      'volumeCount',
      3,
    );
    expect(bookVolume(input, raw, { files: [first], incomplete: false }, ctx)).not.toHaveProperty(
      'volumeCount',
    );
    expect(bookVolume(input, raw, { files: [first], incomplete: true }, ctx)).not.toHaveProperty(
      'volumeCount',
    );
    expect(
      bookVolume(
        { ...input, file: first.name },
        raw,
        { files: [first, second], incomplete: false },
        ctx,
      ),
    ).not.toHaveProperty('volumeCount');
    expect(
      bookVolume(
        { ...input, file: second.name },
        raw,
        { files: [first, second], incomplete: false },
        ctx,
      ),
    ).not.toHaveProperty('volumeCount');
  });

  it('forwards normalized query and optional volumeCount through insidePage', () => {
    const multi = bookVolume(
      { ...input, query: '\u{201C}Pemberley House\u{201D}' },
      raw,
      { files: [first, second], incomplete: false },
      ctx,
    );
    const multiPage = insidePage({ indexed: true, matches: [] }, multi, input, ctx);
    expect(multiPage).toMatchObject({ query: '"Pemberley House"', volumeCount: 2 });

    const single = bookVolume(input, raw, { files: [first], incomplete: false }, ctx);
    const singlePage = insidePage({ indexed: true, matches: [] }, single, input, ctx);
    expect(singlePage).toMatchObject({ query: 'needle' });
    expect(singlePage).not.toHaveProperty('volumeCount');
  });

  it('documents single-volume scope, multi-word semantics, and notices on tool metadata', () => {
    const toolDesc = iaSearchInside.description ?? '';
    const fileDesc = iaSearchInside.input.shape.file.description ?? '';
    const queryDesc = iaSearchInside.input.shape.query.description ?? '';
    const noticeDesc = iaSearchInside.enrichment?.notice.description ?? '';

    expect(toolDesc).toMatch(/each call.*one volume/i);
    expect(fileDesc).toMatch(/each call.*one volume/i);
    expect(noticeDesc).toMatch(/one call.*one volume/i);
    expect(noticeDesc).toContain('DjVuTXT');
    expect(noticeDesc).toMatch(/phrase/i);

    expect(queryDesc).toContain('"Pemberley House"');
    expect(queryDesc).toMatch(/volume-level AND/i);
    expect(queryDesc).toMatch(/passage-level OR/i);
    expect(queryDesc).toMatch(/AND.*literally.*"and"/);
    expect(queryDesc).toContain('typographic double quotes');
    expect(queryDesc).not.toContain('effective_query');
  });

  it.each([
    ['\u{201C}Pemberley House\u{201D}', '"Pemberley House"'],
    ['"the \u{201C}great\u{201D} war"', '"the \u{201C}great\u{201D} war"'],
    ['5\u{201D} disk', '5\u{201D} disk'],
  ])('sets normalized q and exposes query on bookVolume (%j -> %j)', (rawQuery, expected) => {
    const volume = bookVolume(
      { ...input, query: rawQuery },
      raw,
      { files: [first], incomplete: false },
      ctx,
    );
    expect(volume.url.searchParams.get('q')).toBe(expected);
    expect(volume.query).toBe(expected);
  });

  it.each([
    { query: '  ' },
    { identifier: '' },
    { limit: 0 },
    { limit: 2 ** 53 },
    { offset: -1 },
    { offset: 1.25 },
  ])('rejects %j before the service', async (bad) => {
    const result = await runToolContract(iaSearchInside, { ...input, ...bad });
    expect(result.structuredContent).toHaveProperty('error.code', -32602);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(Object.keys(bad)[0]!) }),
      ]),
    );
  });

  it('keeps unpaired markers and markup, strips matching pairs, and preserves repeated leaves', () => {
    const volume = bookVolume(input, raw, { files: [first], incomplete: false }, ctx);
    const matches = [
      '</IA_FTS_MATCH> x <IA_FTS_MATCH> *a* </IA_FTS_MATCH> <b>b</b> <IA_FTS_MATCH>',
      '<IA_FTS_MATCH>one</IA_FTS_MATCH> <IA_FTS_MATCH>two</IA_FTS_MATCH>',
      '<IA_FTS_MATCH>one <IA_FTS_MATCH>two</IA_FTS_MATCH></IA_FTS_MATCH>',
    ].map((text) => ({ text, par: [{ page: 0 }, { page: 3 }] }));
    const result = insidePage({ indexed: true, matches }, volume, input, ctx);
    expect(result.matches.map((m) => m.text)).toEqual([
      '</IA_FTS_MATCH> x  *a*  <b>b</b> <IA_FTS_MATCH>',
      'one two',
      'one two',
    ]);
    expect(result.matches.map((m) => m.leaf)).toEqual([0, 0, 0]);
  });

  it.each([
    [undefined, false, 'iv'],
    ['book', false, 'iv'],
    ['other', false, undefined],
    ['book', true, undefined],
    [undefined, true, undefined],
    ['two', true, 'iv'],
  ] as const)(
    'uses only page labels mapped to the selected volume (%j, multi %j)',
    (identifier, multi, label) => {
      const record = {
        ...raw,
        page_numbers: {
          identifier,
          pages: [
            null,
            { leafNum: 0, pageNumber: '  ' },
            { leafNum: 4, pageNumber: 'iv' },
            { leafNum: 1, pageNumber: 42 },
            { leafNum: 9, pageNumber: '9' },
            { leafNum: 9, pageNumber: '10' },
          ],
        },
      };
      const volume = bookVolume(
        { ...input, file: second.name },
        record,
        { files: multi ? [first, second] : [second], incomplete: false },
        ctx,
      );
      const matches = [4, 0, 1, 9].map((page) => ({ text: 'hit', par: [{ page }] }));
      const result = insidePage({ indexed: true, matches }, volume, input, ctx);
      expect(result.matches.map((m) => m.printed_page)).toEqual([
        label,
        undefined,
        undefined,
        undefined,
      ]);
    },
  );
});
