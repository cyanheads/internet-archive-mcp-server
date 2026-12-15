/**
 * @fileoverview BookReader input, marker removal and volume-specific page labels.
 * @module tests/tools/ia-search-inside.tool.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { iaSearchInside } from '@/mcp-server/tools/definitions/ia-search-inside.tool.js';
import { bookVolume, insidePage } from '@/services/archive-metadata/book-reader.js';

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
