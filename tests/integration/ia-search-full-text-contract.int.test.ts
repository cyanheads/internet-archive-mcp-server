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
  createMockContext,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { iaSearchBroadcasts } from '@/mcp-server/tools/definitions/ia-search-broadcasts.tool.js';
import { iaSearchFullText } from '@/mcp-server/tools/definitions/ia-search-full-text.tool.js';
import { iaSearchItems } from '@/mcp-server/tools/definitions/ia-search-items.tool.js';
import {
  getArchiveSearchService,
  initArchiveSearchService,
} from '@/services/archive-search/archive-search-service.js';
import { stripHighlightMarkers } from '@/services/archive-search/full-text.js';
import { startCallDeadline } from '@/services/call-deadline.js';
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

/** Captured from be-api.us.archive.org (2027-01-01): live nginx 502 wrapper response. */
const CAPTURE_WRAPPER_502 = {
  error: 'UPSTREAM_ERROR',
  message: 'The search service is temporarily unavailable, please try again later.',
  'ia-pub-fts-api-wrapper': true,
};

beforeAll(() => {
  http.install();
});

beforeEach(() => {
  initArchiveSearchService(
    { mcpServerVersion: '0.0.0-test' } as AppConfig,
    createInMemoryStorage(),
  );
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

describe('ia_search_full_text Retry-After cooldown across searches', () => {
  const BASE_TIME = Date.UTC(2027, 0, 2, 12, 0, 0); // Sat, 02 Jan 2027 12:00:00 GMT

  const expectCooldownShed = (result: Result, seconds: number) => {
    const unit = seconds === 1 ? 'second' : 'seconds';
    const err = errorOf(result);
    expect(result.isError).toBe(true);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'search_unavailable',
        retryable: true,
        retryAfter: seconds,
        recovery: { hint: expect.stringContaining(`Wait ${seconds} ${unit}`) },
      },
    });
    expect(err.data).not.toHaveProperty('status');
    expect(err.data.recovery?.hint).not.toContain('1 seconds');
    const text = contentText(result);
    expect(text).toContain(`Wait ${seconds} ${unit}`);
    expect(text).toContain('reason search_unavailable');
    expect(text).toContain('retryable');
    expect(text).toContain(`retry after ${seconds} s`);
  };

  it('dispatches concurrent healthy full-text queries without serializing them', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    const gate = Promise.withResolvers<void>();
    routeFts(async () => {
      starts.push(Date.now() - BASE_TIME);
      await gate.promise;
      return Response.json(EMPTY_RESPONSE);
    });
    const first = run({ query: 'alpha' });
    const second = run({ query: 'beta' });
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual([0, 0]);
    gate.resolve();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.isError).toBeFalsy();
    expect(r2.isError).toBeFalsy();
    expect(http.calls).toHaveLength(2);
  });

  it.each([
    ['429 without Retry-After', 429, undefined, 'rate limited'],
    ['429 with Retry-After: 0', 429, '0', 'rate limited'],
    ['429 with negative Retry-After', 429, '-5', 'rate limited'],
    ['429 with decimal Retry-After', 429, '1.5', 'rate limited'],
    ['429 with non-numeric Retry-After', 429, 'retry in 5', 'rate limited'],
    ['429 with over-MAX_SAFE_INTEGER Retry-After', 429, '9007199254740992', 'rate limited'],
    ['429 with past HTTP-date', 429, 'Sat, 02 Jan 2027 11:59:50 GMT', 'rate limited'],
    ['503 without Retry-After', 503, undefined, 'unavailable'],
    ['503 with Retry-After: 0', 503, '0', 'unavailable'],
    ['500 without Retry-After', 500, undefined, 'server error'],
    [
      '502 captured wrapper without Retry-After',
      502,
      undefined,
      JSON.stringify(CAPTURE_WRAPPER_502),
    ],
    ['502 captured wrapper with Retry-After: 5', 502, '5', JSON.stringify(CAPTURE_WRAPPER_502)],
    ['504 without Retry-After', 504, undefined, 'gateway timeout'],
  ] as const)('starts no shared cooldown on %s', async (_label, status, retryAfterHeader, body) => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    let n = 0;
    routeFts(() => {
      starts.push(Date.now() - BASE_TIME);
      n++;
      if (n === 1) {
        return new Response(body, {
          status,
          headers: retryAfterHeader !== undefined ? { 'Retry-After': retryAfterHeader } : {},
        });
      }
      return Response.json(EMPTY_RESPONSE);
    });
    const first = run({ query: 'first' });
    // For slow/non-retried 429, first settles at t=0; for fast 5xx, start second immediately at t=100.
    await vi.advanceTimersByTimeAsync(100);
    const second = await run({ query: 'second' });
    expect(second.isError).toBeFalsy();
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBe(100);
    await vi.runAllTimersAsync();
    await first;
  });

  it('honors delay-seconds Retry-After from HTTP 429 across sequential searches', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(CAPTURE_SMITH_TOWER_DIR);
        },
      ),
    );
    const first = await run({ query: '"space needle"', limit: 1 });
    expect(errorOf(first).data).toMatchObject({
      reason: 'search_unavailable',
      status: 429,
      retryAfter: 1,
    });
    expect(http.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100);
    const second = run({ query: '"smith tower"', limit: 1 });
    await vi.advanceTimersByTimeAsync(899);
    expect(http.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await second;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ total_matches: 9 });
    expect(contentText(result)).toContain('seattlecitydirec00seat');
    expect(starts).toEqual([0, 1_000]);
    expect(http.calls).toHaveLength(2);
  });

  it.each([
    ['429 IMF-fixdate (+2 s)', 429, 'Sat, 02 Jan 2027 12:00:02 GMT', 2_000],
    ['429 RFC 850 (+3 s)', 429, 'Saturday, 02-Jan-27 12:00:03 GMT', 3_000],
    ['429 asctime (+4 s)', 429, 'Sat Jan  2 12:00:04 2027', 4_000],
    ['503 IMF-fixdate (+2 s)', 503, 'Sat, 02 Jan 2027 12:00:02 GMT', 2_000],
  ] as const)(
    'honors RFC 9110 HTTP-date Retry-After on %s',
    async (_label, status, header, expectedStartMs) => {
      vi.useFakeTimers({ now: BASE_TIME });
      const starts: number[] = [];
      let count = 0;
      routeFts(() => {
        starts.push(Date.now() - BASE_TIME);
        count++;
        if (count === 1) {
          return new Response('limited', { status, headers: { 'Retry-After': header } });
        }
        return Response.json(EMPTY_RESPONSE);
      });
      const first = run({ query: 'first' });
      await vi.advanceTimersByTimeAsync(100);
      const second = run({ query: 'second' });
      await vi.advanceTimersByTimeAsync(expectedStartMs - 101);
      expect(http.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const secondResult = await second;
      expect(secondResult.isError).toBeFalsy();
      expect(starts[0]).toBe(0);
      expect(starts[1]).toBe(expectedStartMs);
      await vi.runAllTimersAsync();
      await first;
    },
  );

  it('overlaps a fast 503 retry wait with the shared cooldown instead of double-sleeping', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('busy', { status: 503, headers: { 'Retry-After': '3' } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    const first = run({ query: 'first' });
    await vi.advanceTimersByTimeAsync(500);
    const second = run({ query: 'second' });
    await vi.advanceTimersByTimeAsync(2_499);
    expect(http.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.isError).toBeFalsy();
    expect(r2.isError).toBeFalsy();
    expect(starts).toEqual([0, 3_000, 3_000]);
    expect(http.calls).toHaveLength(3);
  });

  it('keeps Call 1 original 503 when own Retry-After exceeds deadline while shedding Call 2 and waiting for Call 3', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('overloaded', { status: 503, headers: { 'Retry-After': '55' } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    const first = await run({ query: 'first' });
    expect(errorOf(first).data).toMatchObject({
      reason: 'search_unavailable',
      status: 503,
      retryAfter: 55,
    });
    expect(http.calls).toHaveLength(1);

    const second = await run({ query: 'second' });
    expectCooldownShed(second, 55);
    expect(http.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    const third = run({ query: 'third' });
    await vi.advanceTimersByTimeAsync(53_999);
    expect(http.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const thirdResult = await third;
    expect(thirdResult.isError).toBeFalsy();
    expect(starts).toEqual([0, 55_000]);
    expect(http.calls).toHaveLength(2);
  });

  it('records positive Retry-After from a slow 503 (> 5 s) before throwing HTTP 503', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        answerAfter(5_001, () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('slow overload', { status: 503, headers: { 'Retry-After': '4' } });
        }),
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    const first = run({ query: 'slow' });
    await vi.advanceTimersByTimeAsync(5_001);
    const firstResult = await first;
    expect(errorOf(firstResult).data).toMatchObject({
      reason: 'search_unavailable',
      status: 503,
      retryAfter: 4,
    });
    expect(http.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100);
    const second = run({ query: 'next' });
    await vi.advanceTimersByTimeAsync(3_899);
    expect(http.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await second).isError).toBeFalsy();
    expect(starts).toEqual([5_001, 9_001]);
    expect(http.calls).toHaveLength(2);
  });

  it('holds a fast 502 retry until a concurrent 429 cooldown expires', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    let count = 0;
    routeFts(() => {
      starts.push(Date.now() - BASE_TIME);
      count++;
      if (count === 1) return Response.json(CAPTURE_WRAPPER_502, { status: 502 });
      if (count === 2)
        return new Response('limited', { status: 429, headers: { 'Retry-After': '3' } });
      return Response.json(EMPTY_RESPONSE);
    });
    const first = run({ query: 'first' });
    await vi.advanceTimersByTimeAsync(100);
    const second = await run({ query: 'second' });
    expect(errorOf(second).data).toMatchObject({ status: 429, retryAfter: 3 });

    await vi.advanceTimersByTimeAsync(2_999);
    expect(http.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await first).isError).toBeFalsy();
    expect(starts).toEqual([0, 100, 3_100]);
    expect(http.calls).toHaveLength(3);
  });

  it('wakes and sheds a fast 502 retry immediately when a concurrent 429 exceeds its deadline', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    let count = 0;
    routeFts(() => {
      count++;
      if (count === 1) return Response.json(CAPTURE_WRAPPER_502, { status: 502 });
      return new Response('limited', { status: 429, headers: { 'Retry-After': '60' } });
    });
    let firstSettledAt: number | undefined;
    const first = run({ query: 'first' }).then((res) => {
      firstSettledAt = Date.now() - BASE_TIME;
      return res;
    });
    await vi.advanceTimersByTimeAsync(100);
    const second = await run({ query: 'second' });
    expect(errorOf(second).data).toMatchObject({ status: 429, retryAfter: 60 });

    const firstResult = await first;
    expect(firstSettledAt).toBe(100);
    expectCooldownShed(firstResult, 60);
    expect(http.calls).toHaveLength(2);
  });

  it('wakes and sheds a fast 503 waiter immediately when an in-flight 429 extends past its deadline', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    let count = 0;
    routeFts((request) => {
      count++;
      if (count === 1) {
        return new Response('busy', { status: 503, headers: { 'Retry-After': '3' } });
      }
      return answerAfter(
        500,
        () => new Response('limited', { status: 429, headers: { 'Retry-After': '60' } }),
      )(request);
    });
    let firstSettledAt: number | undefined;
    const first = run({ query: 'first' }).then((res) => {
      firstSettledAt = Date.now() - BASE_TIME;
      return res;
    });
    const second = run({ query: 'second' });

    await vi.advanceTimersByTimeAsync(500);
    const [r1, r2] = await Promise.all([first, second]);
    expect(firstSettledAt).toBe(500);
    expect(errorOf(r2).data).toMatchObject({ status: 429, retryAfter: 60 });
    expectCooldownShed(r1, 60);
    expect(http.calls).toHaveLength(2);
  });

  it('records Retry-After from a retry attempt 429/503 for subsequent callers', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(CAPTURE_WRAPPER_502, { status: 502 });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('limited on retry', { status: 429, headers: { 'Retry-After': '5' } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    const first = run({ query: 'first' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(errorOf(await first).data).toMatchObject({ status: 429, retryAfter: 5 });

    await vi.advanceTimersByTimeAsync(100);
    const second = run({ query: 'second' });
    await vi.advanceTimersByTimeAsync(4_899);
    expect(http.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await second).isError).toBeFalsy();
    expect(starts).toEqual([0, 1_000, 6_000]);
    expect(http.calls).toHaveLength(3);
  });

  it('never shortens an active cooldown on shorter, zero, past-date, missing, invalid, or concurrent 200 responses', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    const responses: Array<readonly [number, () => Response]> = [
      [100, () => new Response('10s', { status: 429, headers: { 'Retry-After': '10' } })],
      [200, () => new Response('2s', { status: 429, headers: { 'Retry-After': '2' } })],
      [5_001, () => new Response('0s', { status: 503, headers: { 'Retry-After': '0' } })],
      [
        400,
        () =>
          new Response('past', {
            status: 429,
            headers: { 'Retry-After': 'Sat, 02 Jan 2027 11:00:00 GMT' },
          }),
      ],
      [500, () => new Response('missing', { status: 429 })],
      [550, () => new Response('bad', { status: 429, headers: { 'Retry-After': 'invalid' } })],
      [600, () => Response.json(EMPTY_RESPONSE)],
    ];
    let idx = 0;
    routeFts((request) => {
      const entry = responses[idx++];
      if (entry) return answerAfter(entry[0], entry[1])(request);
      starts.push(Date.now() - BASE_TIME);
      return Response.json(EMPTY_RESPONSE);
    });

    const inflight = responses.map((_, i) => run({ query: `inflight-${i}` }));
    await vi.advanceTimersByTimeAsync(5_001);
    await Promise.all(inflight);

    const after = run({ query: 'after' });
    await vi.advanceTimersByTimeAsync(5_098);
    expect(starts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect((await after).isError).toBeFalsy();
    expect(starts).toEqual([10_100]);
    expect(http.calls).toHaveLength(responses.length + 1);
  });

  it.each([
    ['86400 s (24 h)', '86400', 86_400],
    ['Number.MAX_SAFE_INTEGER', String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
  ] as const)('caps shared cooldown at 1 hour for Retry-After %s', async (_label, header, raw) => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('huge', { status: 429, headers: { 'Retry-After': header } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    const first = await run({ query: 'first' });
    expect(errorOf(first).data).toMatchObject({ status: 429, retryAfter: raw });

    const shed = await run({ query: 'shed' });
    expectCooldownShed(shed, 3_600);
    expect(http.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_599_000);
    const afterCap = run({ query: 'after-cap' });
    await vi.advanceTimersByTimeAsync(999);
    expect(http.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await afterCap).isError).toBeFalsy();
    expect(starts).toEqual([0, 3_600_000]);
    expect(http.calls).toHaveLength(2);
  });

  it('enforces the exact deadline.remainingMs() - waitMs > 1 boundary', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('55s', { status: 429, headers: { 'Retry-After': '55' } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    await run({ query: 'trigger' });

    // At t=1 ms: waitMs=54_999, remainingMs=55_000 -> diff === 1 (must shed).
    await vi.advanceTimersByTimeAsync(1);
    const atBoundary = await run({ query: 'shed-at-1ms' });
    expectCooldownShed(atBoundary, 55);
    expect(http.calls).toHaveLength(1);

    // At t=2 ms: waitMs=54_998, remainingMs=55_000 -> diff === 2 > 1 (must wait and succeed).
    await vi.advanceTimersByTimeAsync(1);
    const fits = run({ query: 'fits-at-2ms' });
    await vi.advanceTimersByTimeAsync(54_997);
    expect(http.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await fits).isError).toBeFalsy();
    expect(starts).toEqual([0, 55_000]);
  });

  it('renders singular "Wait 1 second" when a second cooldown extension pushes 1 s past deadline', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    let count = 0;
    routeFts((request) => {
      count++;
      if (count === 1) return Response.json(CAPTURE_WRAPPER_502, { status: 502 });
      if (count === 2) {
        return answerAfter(
          500,
          () => new Response('54s', { status: 429, headers: { 'Retry-After': '54' } }),
        )(request);
      }
      return answerAfter(
        54_200,
        () => new Response('1s', { status: 429, headers: { 'Retry-After': '1' } }),
      )(request);
    });

    // Waiter gets fast 502 at t=0 (deadline ends 55_000).
    // At t=500, Call 2 sets 54 s cooldown (until 54_500 -> fits with 500 ms spare).
    // At t=54_200, Call 3 sets 1 s cooldown (until 55_200 -> 1_000 ms wait > 800 ms left -> sheds with retryAfter: 1).
    let waiterSettledAt: number | undefined;
    const waiter = run({ query: 'waiter' }).then((r) => {
      waiterSettledAt = Date.now() - BASE_TIME;
      return r;
    });
    const ext1 = run({ query: 'ext-1' });
    const ext2 = run({ query: 'ext-2' });

    await vi.advanceTimersByTimeAsync(500);
    await ext1;
    expect(waiterSettledAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(53_700); // t=54_200
    await ext2;
    const result = await waiter;
    expect(waiterSettledAt).toBe(54_200);
    expectCooldownShed(result, 1);
    expect(http.calls).toHaveLength(3);
  });

  it('handles concurrent waiters: one cancelled, one shed on extension, one completing after extended wait', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    let count = 0;
    routeFts((request) => {
      count++;
      if (count === 1) {
        starts.push(Date.now() - BASE_TIME);
        return new Response('5s', { status: 429, headers: { 'Retry-After': '5' } });
      }
      if (count === 2) {
        starts.push(Date.now() - BASE_TIME);
        return answerAfter(
          3_000,
          () => new Response('53s', { status: 429, headers: { 'Retry-After': '53' } }),
        )(request);
      }
      starts.push(Date.now() - BASE_TIME);
      return Response.json(EMPTY_RESPONSE);
    });

    const trigger = run({ query: 'trigger' });
    const extender = run({ query: 'extender' });
    await vi.advanceTimersByTimeAsync(0);
    await trigger;

    let shedSettledAt: number | undefined;
    const waiterShed = run({ query: 'waiter-shed' }).then((r) => {
      shedSettledAt = Date.now() - BASE_TIME;
      return r;
    });
    const cancelController = new AbortController();
    const waiterCancel = runToolContract(
      iaSearchFullText,
      { query: 'waiter-cancel' },
      { context: { signal: cancelController.signal } },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    cancelController.abort(new DOMException('Caller cancelled', 'AbortError'));
    const cancelResult = await waiterCancel;
    expect(errorOf(cancelResult).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(contentText(cancelResult)).toContain('aborted');

    await vi.advanceTimersByTimeAsync(1_000); // t=2_000
    const waiterSurvives = run({ query: 'waiter-survives' });

    await vi.advanceTimersByTimeAsync(1_000); // t=3_000 -> extender responds 429 Retry-After: 53 (until 56_000)
    await extender;
    const shedResult = await waiterShed;
    expect(shedSettledAt).toBe(3_000);
    expectCooldownShed(shedResult, 53);

    await vi.advanceTimersByTimeAsync(52_999);
    expect(http.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); // t=56_000
    expect((await waiterSurvives).isError).toBeFalsy();
    expect(starts).toEqual([0, 0, 56_000]);
    expect(http.calls).toHaveLength(3);
  });

  it('aborts pre-cancelled and mid-wait callers as RequestCancelled with zero POSTs', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    routeFts(
      inSequence(
        () => new Response('60s', { status: 429, headers: { 'Retry-After': '60' } }),
        () => Response.json(EMPTY_RESPONSE),
      ),
    );
    await run({ query: 'trigger' });
    expect(http.calls).toHaveLength(1);

    // Pre-aborted signal even during a 60 s cooldown must return RequestCancelled, not search_unavailable.
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Caller cancelled', 'AbortError'));
    const preResult = await runToolContract(
      iaSearchFullText,
      { query: 'pre-aborted' },
      { context: { signal: preAborted.signal } },
    );
    expect(errorOf(preResult).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(errorOf(preResult).data?.reason).not.toBe('search_unavailable');
    expect(contentText(preResult)).toContain('aborted');
    expect(http.calls).toHaveLength(1);

    // Mid-wait abort on a 10 s cooldown.
    initArchiveSearchService(
      { mcpServerVersion: '0.0.0-test' } as AppConfig,
      createInMemoryStorage(),
    );
    http.reset();
    routeFts(
      inSequence(
        () => new Response('10s', { status: 429, headers: { 'Retry-After': '10' } }),
        () => Response.json(EMPTY_RESPONSE),
      ),
    );
    await run({ query: 'trigger-10s' });
    const midAbort = new AbortController();
    const pending = runToolContract(
      iaSearchFullText,
      { query: 'mid-abort' },
      { context: { signal: midAbort.signal } },
    );
    await vi.advanceTimersByTimeAsync(2_000);
    midAbort.abort(new DOMException('Caller cancelled', 'AbortError'));
    const midResult = await pending;
    expect(errorOf(midResult).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(errorOf(midResult).data?.reason).not.toBe('search_unavailable');
    expect(contentText(midResult)).toContain('aborted');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(http.calls).toHaveLength(1);
  });

  it('keeps ia_search_items, ia_search_broadcasts, lookupIdentifiers, and fresh service instances unblocked', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    routeFts(
      inSequence(
        () => new Response('60s', { status: 429, headers: { 'Retry-After': '60' } }),
        () => Response.json(EMPTY_RESPONSE),
      ),
    );
    http.route({
      match: (r) => {
        const u = new URL(r.url);
        return u.hostname === 'archive.org' && u.pathname.startsWith('/advancedsearch.php');
      },
      respond: () =>
        Response.json({ response: { numFound: 1, start: 0, docs: [{ identifier: 'item-1' }] } }),
    });
    http.route({
      match: (r) => {
        const u = new URL(r.url);
        return (
          u.hostname === 'archive.org' &&
          u.pathname.startsWith('/services/search/beta/page_production/')
        );
      },
      respond: () =>
        Response.json({
          response: { header: { succeeded: true }, body: { hits: { total: 0, hits: [] } } },
        }),
    });

    await run({ query: 'trigger' });
    expectCooldownShed(await run({ query: 'blocked-fts' }), 60);

    const items = await runToolContract(iaSearchItems, { query: 'smith' });
    expect(items.isError).toBeFalsy();
    const broadcasts = await runToolContract(iaSearchBroadcasts, { query: 'smith' });
    expect(broadcasts.isError).toBeFalsy();
    const ctx = createMockContext();
    const lookup = await getArchiveSearchService().lookupIdentifiers(
      'item-1',
      ctx,
      startCallDeadline(ctx.signal),
    );
    expect(lookup).toEqual({ exactPresent: true, matches: ['item-1'], truncated: false });

    // Still only 1 FTS POST on the cooled-down instance.
    expect(http.calls.filter((c) => c.request.url === ENDPOINT)).toHaveLength(1);

    // A fresh ArchiveSearchService instance has an independent cooldown gate.
    initArchiveSearchService(
      { mcpServerVersion: '0.0.0-test' } as AppConfig,
      createInMemoryStorage(),
    );
    const fresh = await run({ query: 'fresh-instance' });
    expect(fresh.isError).toBeFalsy();
    expect(http.calls.filter((c) => c.request.url === ENDPOINT)).toHaveLength(2);
  });

  it('still retries a fast 502 after waiting more than 5 s in a shared cooldown', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('6s', { status: 429, headers: { 'Retry-After': '6' } });
        },
        answerAfter(100, () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(CAPTURE_WRAPPER_502, { status: 502 });
        }),
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    await run({ query: 'trigger' });
    const waited = run({ query: 'after-cooldown' });
    await vi.advanceTimersByTimeAsync(7_100);
    expect((await waited).isError).toBeFalsy();
    expect(starts).toEqual([0, 6_100, 7_100]);
    expect(http.calls).toHaveLength(3);
  });

  it('caps fast-503 retry delay at FTS_MAX_COOLDOWN_SECONDS (1 hour) when deadline exceeds 1 hour while preserving raw retryAfter when not retried', async () => {
    vi.useFakeTimers({ now: BASE_TIME });
    const starts: number[] = [];
    routeFts(
      inSequence(
        () => {
          starts.push(Date.now() - BASE_TIME);
          return new Response('overload', { status: 503, headers: { 'Retry-After': '5000' } });
        },
        () => {
          starts.push(Date.now() - BASE_TIME);
          return Response.json(EMPTY_RESPONSE);
        },
      ),
    );
    const ctx = createMockContext({ errors: iaSearchFullText.errors });
    const longDeadline = {
      budgetSeconds: 7200,
      requestTimeoutMs: 7_200_000,
      remainingMs: () => Math.max(0, BASE_TIME + 7_200_000 - Date.now()),
      nextTimeoutMs: () => Math.max(0, BASE_TIME + 7_200_000 - Date.now()),
      assertTimeLeft() {},
      isExpiry: () => false,
    };
    const pending = getArchiveSearchService().searchFullText(
      { query: 'cap-503', limit: 1, offset: 0 },
      ctx,
      longDeadline,
    );
    await vi.advanceTimersByTimeAsync(3_600_000);
    const result = await pending;
    expect(result.totalMatches).toBe(0);
    expect(starts).toEqual([0, 3_600_000]);

    // Under default 55 s deadline, a 503 with Retry-After: 5000 is not retried and surfaces raw retryAfter: 5000.
    initArchiveSearchService(
      { mcpServerVersion: '0.0.0-test' } as AppConfig,
      createInMemoryStorage(),
    );
    http.reset();
    routeFts(
      inSequence(
        () => new Response('overload', { status: 503, headers: { 'Retry-After': '5000' } }),
      ),
    );
    const fastFail = await run({ query: 'default-deadline-503' });
    expect(errorOf(fastFail)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable', status: 503, retryAfter: 5000 },
    });
    expect(http.calls).toHaveLength(1);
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
