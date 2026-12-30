/**
 * @fileoverview Tool-contract integration coverage for ia_search_full_text with captured ES8 shapes.
 * @module tests/integration/ia-search-full-text-contract.int.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { iaSearchFullText } from '@/mcp-server/tools/definitions/ia-search-full-text.tool.js';
import { initArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import { stripHighlightMarkers } from '@/services/archive-search/full-text.js';
import { expectLinearDoubling } from '../helpers/cpu-time.js';
import { answerAfter, inSequence } from '../helpers/fetch-responders.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const ENDPOINT = 'https://be-api.us.archive.org/ia-pub-fts-api';

const http = createFetchMock();
const routeFts = (respond: FetchMockResponder) =>
  http.route({ match: (r) => r.url === ENDPOINT && r.method === 'POST', respond });

const run = (input: z.input<typeof iaSearchFullText.input>) =>
  runToolContract(iaSearchFullText, input);
type Result = Awaited<ReturnType<typeof run>>;

const contentText = (result: Result) =>
  result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');

const errorOf = (result: Result) =>
  (
    result.structuredContent as {
      error: {
        code: number;
        message: string;
        data: Record<string, unknown> & { reason?: string; recovery?: { hint: string } };
      };
    }
  ).error;

const sentBody = async (index = 0) =>
  JSON.parse(await http.calls[index]!.request.clone().text()) as Record<string, unknown>;

const EMPTY_RESPONSE = {
  took: 656,
  timed_out: false,
  hits: { total: 0, max_score: null, hits: [] },
  'ia-pub-fts-api-wrapper': true,
};

/** Captured from be-api.us.archive.org (01-smith-tower-dir, 2026-12-16). */
const CAPTURE_SMITH_TOWER_DIR = {
  took: 1998,
  timed_out: false,
  hits: {
    total: 9,
    max_score: 42.078472,
    hits: [
      {
        _id: 'seattlecitydirec00seat|b33a31ba014081376d62f9b439ce75be279859e1',
        fields: {
          identifier: ['seattlecitydirec00seat'],
          meta_title: ['Seattle city directory ..'],
          meta_date: ['1889-01-01T00:00:00Z'],
          filename: ['seattlecitydirec00seat_hocr_searchtext.txt.gz'],
          file_basename: 'seattlecitydirec00seat',
        },
        highlight: {
          text: [
            '605 "  Elsie  V  ({{{Smith  Tower}}}  Stenographic  Service) pub  sten  422  {{{Smith  Tower}}}  rl2237  3d  av  NW',
          ],
        },
      },
      {
        _id: '1978seattlecityd0000unse|015b2e1ee38725ca9646213b1c6ba21e0f88995b',
        fields: {
          identifier: ['1978seattlecityd0000unse'],
          meta_title: ['1978 Seattle City Directory'],
          meta_creator: ['various'],
          filename: ['1978seattlecityd0000unse_hocr_searchtext.txt.gz'],
          file_basename: '1978seattlecityd0000unse',
        },
        highlight: {
          text: [
            'Northwest Trading Corp 30th Fl {{{Smith Tower}}} Bldg\n*BROKERS\u{2014}REAL ESTATE',
          ],
        },
      },
      {
        _id: 'micro_IA41159437_0077|multi',
        fields: {
          identifier: ['micro_IA41159437_0077'],
          meta_title: ['Directory for Household Hazardous Waste Disposal in Seattle-King County'],
          meta_creator: [
            'Ridgley, S.',
            'Fey, J.',
            'Municipality of Metropolitan Seattle-METRO, WA. Water Quality Div.',
            'Environmental Protection Agency, Seattle, WA. Region X.',
          ],
          meta_date: ['1982-01-01T00:00:00Z'],
          filename: ['micro_IA41159437_0077_hocr_searchtext.txt.gz'],
          file_basename: 'micro_IA41159437_0077',
        },
      },
    ],
  },
  'ia-pub-fts-api-wrapper': true,
};

/** Captured from be-api.us.archive.org (04-non-texts, 2026-12-16): _abbyy.gz, subdirectory, duplicate identifier. */
const CAPTURE_NON_TEXTS = {
  took: 722,
  timed_out: false,
  hits: {
    total: 11,
    max_score: 14.726997,
    hits: [
      {
        fields: {
          identifier: ['BerniceStern22-june-2001WeavingWomensWords'],
          meta_title: ['Bernice Stern - 22-June -2001'],
          meta_creator: ["Jewish Women's Archive"],
          filename: ['Stern_Bernice20010622-TRANSCRIPT_abbyy.gz'],
          file_basename: 'Stern_Bernice20010622-TRANSCRIPT',
        },
        highlight: { text: ['I opened an office in the {{{Smith Tower}}} down there'] },
      },
      {
        fields: {
          identifier: ['nixon-files'],
          meta_title: ['nixon'],
          filename: ['(WHSF) Contested Files Box 31/Contested-31-01_hocr_searchtext.txt.gz'],
          file_basename: '(WHSF) Contested Files Box 31/Contested-31-01',
        },
        highlight: { text: ['H.A. {{{Smith, Tower}}}, Allott,\nDole'] },
      },
      {
        fields: {
          identifier: ['freemasonry-mithras-golden-dawn-zoroastrian-hermeticism-secret-societies'],
          meta_title: ['Freemasonry, Mithras'],
          filename: [
            'Vol I - History of the War Between English & French Freemasonry ( PDFDrive.com )_hocr_searchtext.txt.gz',
          ],
          file_basename:
            'Vol I - History of the War Between English & French Freemasonry ( PDFDrive.com )',
        },
        highlight: { text: ['known as the {{{Smith-Tower}}} Educational Bill'] },
      },
      {
        fields: {
          identifier: ['freemasonry-mithras-golden-dawn-zoroastrian-hermeticism-secret-societies'],
          meta_title: ['Freemasonry, Mithras'],
          filename: ['Scarlet and the Beast, John Daniel (1995)_hocr_searchtext.txt.gz'],
          file_basename: 'Scarlet and the Beast, John Daniel (1995)',
        },
        highlight: { text: ['known as the {{{Smith-Tower}}} Educational Bill'] },
      },
    ],
  },
  'ia-pub-fts-api-wrapper': true,
};

/** Captured from be-api.us.archive.org (over-10k & malformed, 2026-12-16). */
const CAPTURE_OVER_10K = {
  user_message: {
    msg_type: 'ERROR',
    text: 'from + size must not exceed 10000; use cursor pagination to walk further',
  },
  'ia-pub-fts-api-wrapper': true,
};

const CAPTURE_MALFORMED = {
  user_message: {
    msg_type: 'ERROR',
    text: 'invalid query: the search engine could not parse or run it',
  },
  'ia-pub-fts-api-wrapper': true,
};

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
  vi.restoreAllMocks();
});

afterAll(() => http.restore());

describe('ia_search_full_text request and response mapping', () => {
  it('accepts rows with the same clamp, notice and offset window as limit', async () => {
    routeFts(() => Response.json(EMPTY_RESPONSE));
    const input = { query: 'smith', rows: 200, offset: 9900 };
    const result = await run(input);
    expect(await sentBody()).toMatchObject({ from: 9900, size: 100 });
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining('limit 200'),
    });
    expect(contentText(result)).toContain('limit 200');
    expect(errorOf(await run({ ...input, offset: 9901 })).data.reason).toBe('page_limit_exceeded');
    expect(http.calls).toHaveLength(1);
  });

  it.each([5, 6])('rejects rows beside limit %i before fetching', async (limit) => {
    const input = { query: 'smith', rows: 5, limit };
    const result = await run(input);
    expect(errorOf(result).data.recovery?.hint).toContain('rows is an alias of limit');
    expect(contentText(result)).toContain('rows is an alias of limit');
    expect(http.calls).toHaveLength(0);
  });

  it('warns once for several five-snippet hits alongside the page and clamp notices', async () => {
    const snippets = ['a', 'b', 'c', 'd', 'e'];
    const hits = ['first', 'second'].map((id) => ({
      fields: { identifier: [id] },
      highlight: { text: snippets },
    }));
    routeFts(Response.json({ hits: { total: 103, hits } }));
    const result = await run({ query: 'smith', limit: 101 });
    expect(result.structuredContent).toMatchObject({
      hits: [{ snippets }, { snippets }],
      next_offset: 2,
    });
    const { notice } = result.structuredContent as { notice: string };
    for (const text of [notice, contentText(result)]) {
      expect(text.match(/five snippets/gi)).toHaveLength(1);
      expect(text).toContain('limit 101');
      expect(text).toContain('offset 2');
      expect(text).toContain('quoted phrase');
    }
  });

  it('keeps usable counts past the last hit despite malformed siblings', async () => {
    routeFts(
      Response.json({
        hits: { total: 1, hits: [] },
        aggregations: {
          'top-year': null,
          'top-collection': { buckets: [{ key: 'fav-only', doc_count: 1 }] },
          'top-subject': {
            buckets: [null, { key: 'history', doc_count: 1 }, { key: 'unknown', doc_count: -1 }],
            sum_other_doc_count: null,
          },
        },
      }),
    );
    const result = await run({ query: 'smith', offset: 2, include_counts: true });
    expect(result.structuredContent).toHaveProperty('counts', {
      collection: { values: [] },
      subject: { values: [{ value: 'history', count: 1 }] },
    });
    expect(contentText(result)).toContain('history: 1');
    expect(contentText(result)).toContain('past the last match');
    expect(contentText(result)).not.toContain('fav-only');
  });

  it('passes through short highlights without a five-snippet warning', async () => {
    const snippets = ['A', 'B', 'C', 'D'];
    routeFts(
      Response.json({
        hits: {
          total: 1,
          hits: [{ fields: { identifier: ['book'] }, highlight: { text: snippets } }],
        },
      }),
    );
    const result = await run({ query: 'smith' });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('five snippets');
    expect(result.structuredContent).toHaveProperty('hits', [{ identifier: 'book', snippets }]);
  });

  it('returns selected query counts on both surfaces, preserving upstream order, uncertainty and zeros', async () => {
    const buckets = (keys: (string | number)[]) =>
      keys.map((key, i) => ({ key, doc_count: 3 - i }));
    const aggregations = {
      'top-year': {
        buckets: buckets([2012, 2011]),
        sum_other_doc_count: 0,
        doc_count_error_upper_bound: 0,
      },
      'top-subject': {
        buckets: buckets(['*Law*']),
        sum_other_doc_count: 77,
        doc_count_error_upper_bound: 2,
      },
      'top-collection': {
        buckets: buckets(['books', 'fav-user', 'library']),
        sum_other_doc_count: 9,
      },
      'top-creator': { buckets: buckets(['Archive']), doc_count_error_upper_bound: -1 },
      'top-languages': { buckets: [] },
      'top-mediatype': { buckets: buckets(['texts']) },
    };
    routeFts(() =>
      Response.json({
        aggregations,
        hits: { total: 5, hits: [{ fields: { identifier: ['item'] } }] },
      }),
    );
    const input = { query: 'smith', rows: 1, include_counts: true, year_from: 2011 };
    const result = await run(input);
    expect(http.calls).toHaveLength(1);
    expect(await sentBody()).toEqual({
      q: '!L (smith) AND year:[2011 TO *]',
      from: 0,
      size: 1,
      scroll: false,
    });
    expect(result.structuredContent).toHaveProperty('counts', {
      year: {
        values: [
          { value: '2012', count: 3 },
          { value: '2011', count: 2 },
        ],
        other_count: 0,
        max_error: 0,
      },
      subject: { values: [{ value: '*Law*', count: 3 }], other_count: 77, max_error: 2 },
      collection: {
        values: [
          { value: 'books', count: 3 },
          { value: 'library', count: 1 },
        ],
        other_count: 9,
      },
      creator: { values: [{ value: 'Archive', count: 3 }] },
      language: { values: [] },
      mediatype: { values: [{ value: 'texts', count: 3 }] },
    });
    expect(result.structuredContent).toHaveProperty('next_offset', 1);
    const text = contentText(result);
    for (const value of [
      '2012: 3',
      '2011: 2',
      'other_count: 0',
      'max_error: 0',
      'other_count: 77',
      'max_error: 2',
      'books: 3',
      'library: 1',
      'Archive: 3',
      'language',
      'texts: 3',
      '\\*Law\\*',
    ]) {
      expect(text).toContain(value);
    }
    expect(text).not.toContain('fav-user');
    const plain = await run({ query: 'smith' });
    expect(plain.structuredContent).not.toHaveProperty('counts');
    expect(contentText(plain)).not.toContain('other_count');
  });

  it.each([undefined, null, { 'top-year': { buckets: [null, { key: 1999 }] } }])(
    'ignores unavailable counts %j without losing the page',
    async (aggregations) => {
      routeFts(Response.json({ ...EMPTY_RESPONSE, aggregations }));
      const input = { query: 'smith', include_counts: true };
      const result = await run(input);
      expect(result.structuredContent).toMatchObject({ total_matches: 0, hits: [] });
      expect(result.structuredContent).not.toHaveProperty('counts');
      expect(contentText(result)).toContain('No items matched');
    },
  );

  it.each(['title:("-" AND "oliver")', 'title:("oliver" "÷")'])(
    'forwards mixed groups to Full-Text Search: %s',
    async (query) => {
      routeFts(Response.json(EMPTY_RESPONSE));
      expect((await run({ query })).isError).toBeFalsy();
      expect(await sentBody()).toMatchObject({ q: `!L ${query}` });
    },
  );

  it('returns indexed metadata per file and filters favorites before unwrapping', async () => {
    const rows = [
      {
        meta_collection: ['printdisabled', 'fav-user', 'inlibrary'],
        meta_languageSorter: ['English', '', null, 'French'],
        meta_mediatype: ['texts'],
        meta_publisher: 'Local Press',
      },
      {
        meta_collection: ['fav-user', 'library'],
        meta_languageSorter: 'Spanish',
        meta_mediatype: ['audio', 'movies'],
        meta_publisher: ['West', 'East'],
      },
      {
        meta_collection: ['fav-user'],
        meta_languageSorter: {},
        meta_publisher: ['', false],
        meta_mediatype: '',
      },
      { meta_collection: 'fav-user' },
      { meta_collection: 'other' },
    ];
    routeFts(
      Response.json({
        hits: {
          total: 5,
          hits: rows.map((fields) => ({ fields: { identifier: ['volume'], ...fields } })),
        },
      }),
    );
    const result = await run({ query: 'seattle' });
    expect(http.calls).toHaveLength(1);
    const base = { identifier: 'volume', snippets: [] };
    expect(result.structuredContent).toEqual({
      total_matches: 5,
      hits: [
        {
          ...base,
          collection: ['printdisabled', 'inlibrary'],
          language: ['English', 'French'],
          mediatype: 'texts',
          publisher: 'Local Press',
        },
        {
          ...base,
          collection: 'library',
          language: 'Spanish',
          mediatype: ['audio', 'movies'],
          publisher: ['West', 'East'],
        },
        base,
        base,
        { ...base, collection: 'other' },
      ],
    });
    const text = contentText(result);
    expect(text).not.toContain('fav-user');
    for (const value of [
      'printdisabled',
      'inlibrary',
      'library',
      'other',
      'English',
      'French',
      'Spanish',
      'texts',
      'audio',
      'movies',
      'Local Press',
      'West',
      'East',
    ])
      expect(text).toContain(value);
  });

  it('POSTs JSON with !L prefix and maps captured ES8 fields, multi-creators, absent highlight, and snippets', async () => {
    routeFts(Response.json(CAPTURE_SMITH_TOWER_DIR));

    const result = await run({
      query: '"smith tower" AND title:seattle AND title:directory',
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    const req = http.calls[0]!.request;
    expect(req.headers.get('content-type')).toBe('application/json');
    expect(req.headers.get('user-agent')).toContain('internet-archive-mcp-server/0.0.0-test');
    expect(await sentBody()).toEqual({
      q: '!L "smith tower" AND title:seattle AND title:directory',
      size: 3,
      from: 0,
      scroll: false,
    });

    expect(result.structuredContent).toEqual({
      total_matches: 9,
      next_offset: 3,
      notice: 'Pass offset 3 for the next page.',
      hits: [
        {
          identifier: 'seattlecitydirec00seat',
          title: 'Seattle city directory ..',
          date: '1889-01-01T00:00:00Z',
          file: 'seattlecitydirec00seat_djvu.txt',
          snippets: [
            '605 "  Elsie  V  (Smith  Tower  Stenographic  Service) pub  sten  422  Smith  Tower  rl2237  3d  av  NW',
          ],
        },
        {
          identifier: '1978seattlecityd0000unse',
          title: '1978 Seattle City Directory',
          creator: 'various',
          file: '1978seattlecityd0000unse_djvu.txt',
          snippets: [
            'Northwest Trading Corp 30th Fl Smith Tower Bldg\n*BROKERS\u{2014}REAL ESTATE',
          ],
        },
        {
          identifier: 'micro_IA41159437_0077',
          title: 'Directory for Household Hazardous Waste Disposal in Seattle-King County',
          creator: [
            'Ridgley, S.',
            'Fey, J.',
            'Municipality of Metropolitan Seattle-METRO, WA. Water Quality Div.',
            'Environmental Protection Agency, Seattle, WA. Region X.',
          ],
          date: '1982-01-01T00:00:00Z',
          file: 'micro_IA41159437_0077_djvu.txt',
          snippets: [],
        },
      ],
    });
    const text = contentText(result);
    expect(text).not.toContain('{{{');
    expect(text).not.toContain('}}}');
    expect(text).toContain('**Total Matches:** 9 (3 shown)');
    expect(text).toContain('**Next Offset:** 3');
    expect(text).toContain('seattlecitydirec00seat_djvu.txt');
    expect(text).toContain('Ridgley, S.');
    expect(text).toContain('\\*BROKERS');
  });

  it('derives _djvu.txt for _abbyy.gz and subdirectory basenames and keeps repeated identifiers', async () => {
    routeFts(Response.json(CAPTURE_NON_TEXTS));

    const result = await run({ query: '"smith tower"' });
    expect(result.isError).toBeFalsy();
    const { hits } = result.structuredContent as {
      hits: Array<{ identifier: string; file?: string; snippets: string[] }>;
    };
    expect(hits).toHaveLength(4);
    expect(hits[0]?.file).toBe('Stern_Bernice20010622-TRANSCRIPT_djvu.txt');
    expect(hits[1]?.file).toBe('(WHSF) Contested Files Box 31/Contested-31-01_djvu.txt');
    expect(hits[2]?.identifier).toBe(
      'freemasonry-mithras-golden-dawn-zoroastrian-hermeticism-secret-societies',
    );
    expect(hits[3]?.identifier).toBe(hits[2]?.identifier);
    expect(hits[2]?.file).toBe(
      'Vol I - History of the War Between English & French Freemasonry ( PDFDrive.com )_djvu.txt',
    );
    expect(hits[3]?.file).toBe('Scarlet and the Beast, John Daniel (1995)_djvu.txt');
  });

  it('drops empty/non-strings in meta_* arrays, accepts bare filename string, and omits unknown/blank file', async () => {
    routeFts(
      Response.json({
        timed_out: false,
        hits: {
          total: 4,
          max_score: 1,
          hits: [
            {
              fields: {
                identifier: ['bare-fn'],
                meta_title: ['Only', '', 42, null],
                meta_creator: ['A', '', 'B', {}],
                meta_date: ['', null, 1999],
                filename: 'dir/vol_abbyy.gz',
                file_basename: 'dir/vol',
              },
              highlight: {},
            },
            {
              fields: {
                identifier: ['unknown-suffix'],
                meta_title: '',
                filename: ['vol_djvu.xml'],
                file_basename: 'vol',
              },
              highlight: { text: ['}}} {{{keep}}} {{{', 123] },
            },
            {
              fields: {
                identifier: ['blank-basename'],
                filename: ['vol_hocr_searchtext.txt.gz'],
                file_basename: '   ',
              },
            },
            {
              fields: {
                identifier: ['array-basename'],
                filename: ['vol_hocr_searchtext.txt.gz'],
                file_basename: ['vol'],
              },
            },
          ],
        },
      }),
    );

    const result = await run({ query: 'test' });
    expect(result.structuredContent).toEqual({
      total_matches: 4,
      hits: [
        {
          identifier: 'bare-fn',
          title: 'Only',
          creator: ['A', 'B'],
          file: 'dir/vol_djvu.txt',
          snippets: [],
        },
        {
          identifier: 'unknown-suffix',
          snippets: ['}}} keep {{{'],
        },
        { identifier: 'blank-basename', snippets: [] },
        { identifier: 'array-basename', snippets: [] },
      ],
    });
  });

  it('handles zero hits with max_score: null and inverted year range', async () => {
    routeFts(Response.json(EMPTY_RESPONSE));
    const result = await run({ query: '"smith tower"', year_from: 2020, year_to: 2000 });
    expect(result.isError).toBeFalsy();
    expect(await sentBody()).toMatchObject({ q: '!L ("smith tower") AND year:[2020 TO 2000]' });
    expect(result.structuredContent).toEqual({
      total_matches: 0,
      hits: [],
      notice:
        'No items matched ""smith tower"" with year_from 2020, year_to 2000; year_from is after year_to, so swap them or correct one.',
    });
  });

  it('supports totals above 10,000, clamping at 9850/200, and boundary 9990/10', async () => {
    const makeRaw = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ fields: { identifier: [`id-${i}`] } }));
    routeFts(
      Response.json({
        timed_out: false,
        hits: { total: 10_725, max_score: 17.9, hits: makeRaw(100) },
      }),
    );
    const clamped = await run({ query: '"smith tower"', offset: 9_850, limit: 200 });
    expect(await sentBody()).toMatchObject({ from: 9_850, size: 100 });
    expect(clamped.structuredContent).toMatchObject({ total_matches: 10_725, next_offset: 9_950 });

    const rejected = await run({ query: '"smith tower"', offset: 9_950, limit: 200 });
    expect(rejected.isError).toBe(true);
    expect(errorOf(rejected).data.reason).toBe('page_limit_exceeded');
    expect(errorOf(rejected).message).toContain('50');
    expect(http.calls).toHaveLength(1);

    http.reset();
    routeFts(
      Response.json({
        timed_out: false,
        hits: { total: 10_725, max_score: 17.9, hits: makeRaw(10) },
      }),
    );
    const tail = await run({ query: '"smith tower"', offset: 9_990, limit: 10 });
    expect(await sentBody()).toMatchObject({ from: 9_990, size: 10 });
    expect(tail.structuredContent).not.toHaveProperty('next_offset');
    expect(contentText(tail)).toContain('10,725');
  });
});

describe('ia_search_full_text query preparation', () => {
  it('keeps scoped filters and aliases outside a normalized OR expression', async () => {
    routeFts(Response.json(EMPTY_RESPONSE));
    await run({
      query: '“Smith Tower” OR Space',
      mediatype: 'book',
      collection: 'a/b',
      year_from: 1910,
    });
    expect(await sentBody()).toEqual({
      q: '!L ("Smith Tower" OR Space) AND mediatype:"texts" AND collection:"a\\/b" AND year:[1910 TO *]',
      from: 0,
      size: 10,
      scroll: false,
    });
  });

  it.each(['year_from', 'year_to'])(
    'rejects a blank %s before broadening a search',
    async (key) => {
      const result = await run({ query: 'smith', [key]: '' });
      expect(errorOf(result).data.reason).toBe('invalid_arguments');
      expect(contentText(result)).toContain(key);
      expect(http.calls).toHaveLength(0);
    },
  );

  it('passes the item-scoped proximity example intact and infers no restriction from a miss', async () => {
    const query = 'identifier:"polksseattleking0000vari" AND "Fremont Seattle Public Library"~5';
    routeFts(Response.json(EMPTY_RESPONSE));
    const result = await run({ query });
    expect(await sentBody()).toMatchObject({ q: `!L ${query}` });
    expect(result.structuredContent).toMatchObject({ total_matches: 0, hits: [] });
    expect(contentText(result)).not.toMatch(/restricted|forbidden/i);
    expect(iaSearchFullText.input.shape.query.description).toContain(query);
  });

  it.each([
    [
      'wraps OR query when filtered',
      { query: '"smith tower" OR "space needle"', year_from: 1910, year_to: 1920 },
      '!L ("smith tower" OR "space needle") AND year:[1910 TO 1920]',
    ],
    ['open upper year', { query: 'smith', year_from: 2000 }, '!L (smith) AND year:[2000 TO *]'],
    ['open lower year', { query: 'smith', year_to: 1920 }, '!L (smith) AND year:[* TO 1920]'],
    [
      'mediatype alias and escaped collection URL',
      {
        query: 'smith',
        mediatype: 'Book',
        collection: 'https://archive.org/details/USGovernmentDocuments',
      },
      '!L (smith) AND mediatype:"texts" AND collection:"USGovernmentDocuments"',
    ],
    [
      'collection with slash, backslash, and quote',
      { query: 'smith', collection: 'a/b\\c"d' },
      '!L (smith) AND collection:"a\\/b\\\\c d"',
    ],
    [
      'normalizes typographic double quotes',
      { query: '\u{201C}smith tower\u{201D}' },
      '!L "smith tower"',
    ],
    ['allows even trailing backslashes', { query: 'foo\\\\' }, '!L foo\\\\'],
    [
      'replaces lone surrogates with U+FFFD',
      { query: `a${String.fromCharCode(0xd800)}b` },
      '!L a\u{FFFD}b',
    ],
  ])('%s', async (_label, input, expectedQ) => {
    routeFts(Response.json(EMPTY_RESPONSE));
    const result = await run(input);
    expect(result.isError).toBeFalsy();
    expect((await sentBody()).q).toBe(expectedQ);
  });

  it.each([
    ['single trailing backslash', 'smith\\'],
    ['triple trailing backslash', 'smith\\\\\\'],
    ['ignored symbol-only field term', 'title:"\u{00F7}" AND "smith tower"'],
    [
      'ignored symbol-only term after curly-quote normalization',
      'title:\u{201C}\u{00F7}\u{201D} AND "smith tower"',
    ],
  ])('rejects %s (%j) as invalid_query before HTTP', async (_label, query) => {
    const result = await run({ query });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_query' },
    });
    expect(http.calls).toHaveLength(0);
  });
});

describe('ia_search_full_text errors, fast retries, timeouts, and cancellation', () => {
  it.each([
    [500, 0, undefined, 1000],
    [502, 5000, '0', 1000],
    [503, 1, '3', 3000],
    [504, 1, undefined, 1000],
  ] as const)(
    'retries a fast %i once under the original deadline',
    async (status, elapsed, wait, delay) => {
      vi.useFakeTimers();
      routeFts(
        inSequence(
          answerAfter(
            elapsed,
            () => new Response('gateway', { status, headers: wait ? { 'Retry-After': wait } : {} }),
          ),
          () => Response.json(EMPTY_RESPONSE),
        ),
      );
      const pending = run({ query: 'smith' });
      await vi.advanceTimersByTimeAsync(elapsed + delay - 1);
      expect(http.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(http.calls).toHaveLength(2);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({ total_matches: 0 });
      expect(contentText(result)).toContain('No items matched');
      expect(await sentBody(1)).toEqual(await sentBody());
    },
  );

  it('reports the second error without a third attempt or response body', async () => {
    vi.useFakeTimers();
    routeFts(
      inSequence(
        () => new Response(null, { status: 502 }),
        () => new Response('PRIVATE', { status: 503, headers: { 'Retry-After': '2' } }),
      ),
    );
    const pending = run({ query: 'smith' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(http.calls).toHaveLength(2);
    expect(errorOf(result).data).toMatchObject({
      reason: 'search_unavailable',
      status: 503,
      retryAfter: 2,
    });
    expect(contentText(result)).toContain('HTTP 503');
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it('keeps the first status if Retry-After consumes the deadline', async () => {
    routeFts(() => new Response(null, { status: 503, headers: { 'Retry-After': '55' } }));
    expect(errorOf(await run({ query: 'smith' })).data).toMatchObject({
      status: 503,
      retryAfter: 55,
    });
    expect(http.calls).toHaveLength(1);
  });

  it('propagates cancellation during the wait without a second POST', async () => {
    vi.useFakeTimers();
    routeFts(() => new Response(null, { status: 502 }));
    const controller = new AbortController();
    const pending = runToolContract(
      iaSearchFullText,
      { query: 'smith' },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const result = await pending;
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(contentText(result)).toContain('aborted');
    expect(http.calls).toHaveLength(1);
  });
  it.each([
    ['over-10k', CAPTURE_OVER_10K],
    ['malformed', CAPTURE_MALFORMED],
  ])(
    'maps captured HTTP 400 %s to invalid_query without leaking raw body in data',
    async (_label, body) => {
      routeFts(Response.json(body, { status: 400 }));
      const result = await run({ query: '"unclosed' });
      expect(http.calls).toHaveLength(1);
      const err = errorOf(result);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_query' },
      });
      expect(err.message).toContain(body.user_message.text);
      expect(err.data).not.toHaveProperty('body');
      expect(err.data).not.toHaveProperty('responseBody');
    },
  );

  it('reads HTTP 400 user_message.text past the default 500-byte cap (up to 4,096 bytes)', async () => {
    routeFts(
      Response.json(
        { padding: 'p'.repeat(1_500), user_message: { text: 'bad field syntax' } },
        { status: 400 },
      ),
    );
    const result = await run({ query: 'bad:' });
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message: 'Full-Text Search rejected the request: bad field syntax',
      data: { reason: 'invalid_query' },
    });
  });

  it('collapses multiline HTTP 400 user_message.text to one line capped at 500 chars', async () => {
    const raw = `line1\n  line2\t${'x'.repeat(600)}UPSTREAM_SECRET`;
    routeFts(Response.json({ user_message: { text: raw } }, { status: 400 }));
    const result = await run({ query: 'bad' });
    const err = errorOf(result);
    expect(err.data.reason).toBe('invalid_query');
    expect(err.message).not.toContain('\n');
    expect(err.message).toContain('line1 line2 ');
    expect(err.message.endsWith('x'.repeat(20))).toBe(true);
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
  });

  it.each([
    ['empty JSON object', Response.json({ detail: 'UPSTREAM_SECRET' }, { status: 400 })],
    [
      'blank user_message.text',
      Response.json({ user_message: { text: '   ' }, secret: 'UPSTREAM_SECRET' }, { status: 400 }),
    ],
    ['HTML 400', new Response('<html>UPSTREAM_SECRET</html>', { status: 400 })],
    ['403', new Response('UPSTREAM_SECRET', { status: 403 })],
    ['404', new Response('UPSTREAM_SECRET', { status: 404 })],
  ])(
    'maps HTTP %s to non-retryable search_unavailable without leaking body',
    async (_label, response) => {
      routeFts(response);
      const result = await run({ query: 'smith' });
      expect(http.calls).toHaveLength(1);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'search_unavailable', status: response.status, retryable: false },
      });
      expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
    },
  );

  it.each([500, 501, 502, 503, 504])(
    'maps a slow HTTP %i to search_unavailable with zero retries',
    async (status) => {
      vi.useFakeTimers();
      routeFts(
        answerAfter(status === 501 ? 0 : 5001, () => new Response('UPSTREAM_SECRET', { status })),
      );
      const pending = run({ query: 'smith' });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(http.calls).toHaveLength(1);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'search_unavailable', status },
      });
      expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
    },
  );

  it('maps HTTP 429 via rateLimitError preserving Retry-After with zero retries', async () => {
    routeFts(
      () => new Response('UPSTREAM_SECRET', { status: 429, headers: { 'Retry-After': '42' } }),
    );
    const result = await run({ query: 'smith' });
    expect(http.calls).toHaveLength(1);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable', status: 429, retryAfter: 42 },
    });
    expect(contentText(result)).toContain('wait 42 seconds');
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
  });

  it('maps network errors to search_unavailable with zero retries', async () => {
    routeFts(() => Promise.reject(new TypeError('fetch failed')));
    const result = await run({ query: 'smith' });
    expect(http.calls).toHaveLength(1);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable' },
    });
  });

  it('refuses redirects after one POST without following Location', async () => {
    routeFts(
      () =>
        new Response('UPSTREAM_SECRET', {
          status: 302,
          headers: { location: 'https://evil.example/steal' },
        }),
    );
    const result = await run({ query: 'smith' });
    expect(http.calls).toHaveLength(1);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable', status: 302, retryable: false },
    });
    expect(JSON.stringify(result)).not.toContain('evil.example');
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
  });

  it('reports FetchTimeout against the 55 s call deadline even on early timer jitter (not 30 s)', async () => {
    vi.useFakeTimers();
    const baseNow = Date.now();
    let skewBack = false;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const realFake = vi.getMockedSystemTime()?.getTime() ?? baseNow;
      return skewBack ? realFake - 10 : realFake;
    });
    routeFts(
      (request) =>
        new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => {
            skewBack = true;
            reject(request.signal.reason);
          });
        }),
    );
    const pending = run({ query: 'smith' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(http.calls).toHaveLength(1);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Full-Text Search did not finish within the 55 s call deadline.',
      data: { reason: 'search_unavailable' },
    });
  });

  it.each([
    ['HTML 200', () => new Response('<!DOCTYPE html><html>UPSTREAM_SECRET</html>')],
    ['bad JSON', () => new Response('{UPSTREAM_SECRET')],
    [
      'timed_out true',
      () => Response.json({ timed_out: true, hits: { total: 0, max_score: null, hits: [] } }),
    ],
    ['missing hits', () => Response.json({ timed_out: false })],
    [
      'object total',
      () => Response.json({ timed_out: false, hits: { total: { value: 1 }, hits: [] } }),
    ],
    ['negative total', () => Response.json({ timed_out: false, hits: { total: -1, hits: [] } })],
    ['float total', () => Response.json({ timed_out: false, hits: { total: 1.5, hits: [] } })],
    ['null hits array', () => Response.json({ timed_out: false, hits: { total: 0, hits: null } })],
    [
      'hit missing fields',
      () => Response.json({ timed_out: false, hits: { total: 1, hits: [{}] } }),
    ],
    [
      'hit missing identifier',
      () => Response.json({ timed_out: false, hits: { total: 1, hits: [{ fields: {} }] } }),
    ],
    [
      'hit blank identifier',
      () =>
        Response.json({
          timed_out: false,
          hits: { total: 1, hits: [{ fields: { identifier: ['   '] } }] },
        }),
    ],
    [
      'hit empty identifier array',
      () =>
        Response.json({
          timed_out: false,
          hits: { total: 1, hits: [{ fields: { identifier: [] } }] },
        }),
    ],
    [
      'hit non-string identifier',
      () =>
        Response.json({
          timed_out: false,
          hits: { total: 1, hits: [{ fields: { identifier: [123] } }] },
        }),
    ],
  ])('maps %s to search_unavailable with zero retries', async (_label, respond) => {
    routeFts(respond);
    const result = await run({ query: 'smith' });
    expect(http.calls).toHaveLength(1);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable' },
    });
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_SECRET');
  });

  it('propagates caller cancellation during fetch without mapping to search_unavailable', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    routeFts(answerAfter(5_000, () => Response.json(EMPTY_RESPONSE)));
    const pending = runToolContract(
      iaSearchFullText,
      { query: 'smith' },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new Error('stop fts'));
    const result = await pending;
    expect(http.calls).toHaveLength(1);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(errorOf(result).data.reason).not.toBe('search_unavailable');
    expect(contentText(result)).toContain('was aborted');
  });
});

describe('stripHighlightMarkers linear-time scaling', () => {
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const MAX_CPU_MS_PER_CHAR = 0.001;

  const WORST_CASES: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ['repeated unmatched openers', (n) => fill('{{{', n)],
    ['repeated unmatched closers', (n) => fill('}}}', n)],
    ['overlapping brace prefixes after unclosed opener', (n) => `{{{${fill('{{', n - 3)}`],
    [
      'deeply nested matched markers',
      (n) => `${fill('{{{', Math.floor(n / 2))}${fill('}}}', Math.ceil(n / 2))}`,
    ],
    ['alternating matched markers', (n) => fill('{{{a}}}', n)],
    ['one long line ending in a break', (n) => `${fill('{{{a', n - 2)}\ny`],
    ['line breaks throughout', (n) => fill('{{{  \r\n', n)],
  ];

  it.each(WORST_CASES)(
    'runs in linear time on %s (5k to 320k)',
    async (_label, build) => {
      await expectLinearDoubling((n) => {
        const input = build(n);
        return () => stripHighlightMarkers(input);
      }, MAX_CPU_MS_PER_CHAR);
    },
    0,
  );
});
