/**
 * @fileoverview Tool-level tests for ia_search_full_text and paired highlight marker stripping.
 * @module tests/tools/ia-search-full-text.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEDIATYPES } from '@/mcp-server/tools/search-filters.js';
import { stripHighlightMarkers } from '@/services/archive-search/full-text.js';
import type { CallDeadline } from '@/services/call-deadline.js';
import { firstTextBlock } from '../helpers/first-text-block.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

vi.mock('@/services/archive-search/archive-search-service.js', () => ({
  getArchiveSearchService: vi.fn(),
}));

const pageSizeSpy = vi.hoisted(() => vi.fn());
vi.mock('@/mcp-server/tools/page-size.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/mcp-server/tools/page-size.js')>();
  pageSizeSpy.mockImplementation(actual.pageSize);
  return { ...actual, pageSize: pageSizeSpy };
});

import { iaSearchFullText } from '@/mcp-server/tools/definitions/ia-search-full-text.tool.js';
import { getArchiveSearchService } from '@/services/archive-search/archive-search-service.js';

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

const mockService = {
  searchFullText: vi.fn(),
};

const EMPTY_RESULT = { hits: [], totalMatches: 0 };

const contentText = (result: ToolResult): string =>
  result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

const errorOf = (result: ToolResult) =>
  (
    result.structuredContent as {
      error: {
        code: number;
        message: string;
        data: { reason: string; recovery?: { hint: string } };
      };
    }
  ).error;

const noticeOf = (result: ToolResult) => (result.structuredContent as { notice?: string }).notice;

const makeHits = (count: number, prefix = 'item') =>
  Array.from({ length: count }, (_, i) => ({ identifier: `${prefix}-${i}`, snippets: [] }));

beforeEach(async () => {
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import('@/mcp-server/tools/page-size.js')>(
    '@/mcp-server/tools/page-size.js',
  );
  pageSizeSpy.mockImplementation(actual.pageSize);
  (getArchiveSearchService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('iaSearchFullText schema and metadata', () => {
  it('declares readOnlyHint and openWorldHint and defaults limit to 10, offset to 0', () => {
    expect(iaSearchFullText.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(iaSearchFullText.input.parse({ query: '  "smith tower"  ' })).toEqual({
      query: '"smith tower"',
      limit: 10,
      offset: 0,
    });
  });

  it('allows queries longer than 2,047 characters (POST has no GET cap)', () => {
    const longQuery = 'smith '.repeat(600).trim();
    expect(longQuery.length).toBeGreaterThan(2_047);
    expect(iaSearchFullText.input.parse({ query: longQuery }).query).toBe(longQuery);
    const schema = z.toJSONSchema(iaSearchFullText.input, { io: 'input' }) as {
      properties: Record<string, { maxLength?: number; minLength?: number }>;
    };
    expect(schema.properties.query?.minLength).toBe(1);
    expect(schema.properties.query?.maxLength).toBeUndefined();
  });

  it.each([
    { query: '' },
    { query: '   ' },
    { limit: 0 },
    { limit: 1.5 },
    { offset: -1 },
    { offset: 1.5 },
    { year_from: 1920.5 },
    { year_to: 1920.5 },
  ])('rejects invalid input %j without calling the service', async (bad) => {
    const result = await runToolContract(iaSearchFullText, { query: 'smith', ...bad });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(mockService.searchFullText).not.toHaveBeenCalled();
  });

  it.each(['include_counts', 'unknown'])('rejects invalid %s before HTTP', async (field) => {
    const result = await runToolContract(iaSearchFullText, { query: 'smith', [field]: 'yes' });
    expect(errorOf(result).data.reason).toBe('invalid_arguments');
    expect(contentText(result)).toContain(field);
    expect(mockService.searchFullText).not.toHaveBeenCalled();
  });

  it('documents unindexed-year exclusion and follow-up tool caveats', () => {
    expect(iaSearchFullText.input.shape.year_from.description).toMatch(/never match/i);
    expect(iaSearchFullText.input.shape.year_to.description).toMatch(/never match/i);
    expect(iaSearchFullText.description).toContain('ia_search_inside');
    expect(iaSearchFullText.description).toContain('ia_get_text');
    expect(iaSearchFullText.description).toContain('download_forbidden');
    expect(iaSearchFullText.description).toContain('invalid_file');
  });
});

describe('iaSearchFullText shared filter wiring', () => {
  it.each([
    ['texts', 'texts'],
    [' Books ', 'texts'],
    ['   ', undefined],
  ] as const)('forwards mediatype %j as %j', async (mediatype, expected) => {
    mockService.searchFullText.mockResolvedValue(EMPTY_RESULT);
    const result = await runToolContract(iaSearchFullText, { query: 'x', mediatype });
    expect(result.isError).toBeFalsy();
    expect(mockService.searchFullText).toHaveBeenCalledWith(
      expect.objectContaining({ mediatype: expected }),
      expect.anything(),
      expect.objectContaining({ budgetSeconds: 55 }),
    );
  });

  it('rejects unknown mediatype as invalid_mediatype listing all canonical values', async () => {
    const result = await runToolContract(iaSearchFullText, {
      query: 'x',
      mediatype: 'videogames',
    });
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_mediatype' },
    });
    for (const value of MEDIATYPES) {
      expect(error.data.recovery?.hint).toMatch(new RegExp(`\\b${value}\\b`));
    }
    expect(contentText(result)).toContain('invalid_mediatype');
    expect(mockService.searchFullText).not.toHaveBeenCalled();
  });

  it.each([
    ['https://archive.org/details/gutenberg', 'gutenberg'],
    ['USGovernmentDocuments', 'USGovernmentDocuments'],
    [
      'https://archive.org/download/gutenberg/a.txt',
      'https://archive.org/download/gutenberg/a.txt',
    ],
    ['  ', undefined],
  ] as const)('forwards collection %j as %j', async (collection, expected) => {
    mockService.searchFullText.mockResolvedValue(EMPTY_RESULT);
    const result = await runToolContract(iaSearchFullText, { query: 'x', collection });
    expect(result.isError).toBeFalsy();
    expect(mockService.searchFullText).toHaveBeenCalledWith(
      expect.objectContaining({ collection: expected }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('forwards year_from: 0 without treating it as omitted', async () => {
    mockService.searchFullText.mockResolvedValue(EMPTY_RESULT);
    await runToolContract(iaSearchFullText, { query: 'x', year_from: 0 });
    expect(mockService.searchFullText).toHaveBeenCalledWith(
      expect.objectContaining({ yearFrom: 0, yearTo: undefined }),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('iaSearchFullText window limit and pageSize ordering', () => {
  it('clamps offset 9850, limit 200 to 100 and emits clamp notice and next_offset 9950', async () => {
    mockService.searchFullText.mockResolvedValue({ hits: makeHits(100), totalMatches: 10_725 });
    const result = await runToolContract(iaSearchFullText, {
      query: 'smith',
      offset: 9_850,
      limit: 200,
    });
    expect(result.isError).toBeFalsy();
    expect(pageSizeSpy).toHaveBeenCalledTimes(1);
    expect(pageSizeSpy).toHaveBeenCalledWith(expect.anything(), 'limit', 200, 100);
    expect(mockService.searchFullText).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 9_850, limit: 100 }),
      expect.anything(),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ total_matches: 10_725, next_offset: 9_950 });
    expect(noticeOf(result)).toContain('limit 200 is above the cap of 100 per call.');
    expect(noticeOf(result)).toContain('9950');
  });

  it('rejects offset 9950, limit 200 before calling pageSize (no clamp increment) and names 50', async () => {
    const result = await runToolContract(iaSearchFullText, {
      query: 'smith',
      offset: 9_950,
      limit: 200,
    });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'page_limit_exceeded' },
    });
    expect(errorOf(result).message).toContain('50');
    expect(pageSizeSpy).not.toHaveBeenCalled();
    expect(mockService.searchFullText).not.toHaveBeenCalled();
  });

  it.each([10_000, 12_000])(
    'rejects offset %i without naming a zero or negative limit and without calling pageSize',
    async (offset) => {
      const result = await runToolContract(iaSearchFullText, { query: 'smith', offset, limit: 1 });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'page_limit_exceeded' },
      });
      expect(errorOf(result).message).not.toMatch(/limit 0\b|-\d+/);
      expect(pageSizeSpy).not.toHaveBeenCalled();
      expect(mockService.searchFullText).not.toHaveBeenCalled();
    },
  );

  it('allows exact boundary offset 9990, limit 10', async () => {
    mockService.searchFullText.mockResolvedValue({ hits: makeHits(10), totalMatches: 10_725 });
    const result = await runToolContract(iaSearchFullText, {
      query: 'smith',
      offset: 9_990,
      limit: 10,
    });
    expect(result.isError).toBeFalsy();
    expect(mockService.searchFullText).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 9_990, limit: 10 }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('honors IA_CLAMP_LIMITS=false by advertising maximum 100 and rejecting limit above 100', async () => {
    vi.stubEnv('IA_CLAMP_LIMITS', 'false');
    vi.resetModules();
    try {
      const { getServerConfig } = await import('@/config/server-config.js');
      expect(getServerConfig().clampLimits).toBe(false);
      const { iaSearchFullText: freshTool } = await import(
        '@/mcp-server/tools/definitions/ia-search-full-text.tool.js'
      );
      expect(() => freshTool.input.parse({ query: 'smith', limit: 101 })).toThrow(
        'Request at most 100 per call.',
      );
      expect(freshTool.input.parse({ query: 'smith', limit: 100 }).limit).toBe(100);
      const schema = z.toJSONSchema(freshTool.input, { io: 'input' }) as {
        properties: Record<string, { maximum?: number }>;
      };
      expect(schema.properties.limit?.maximum).toBe(100);
      expect(schema.properties).not.toHaveProperty('rows');
      const input = { query: 'smith', rows: 101 };
      const rejected = await runToolContract(freshTool, input);
      expect(errorOf(rejected).data.reason).toBe('invalid_arguments');
      expect(contentText(rejected)).toContain('Request at most 100 per call.');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('iaSearchFullText pagination and enrichment notices', () => {
  it('omits next_offset and notice on a complete unclamped final page', async () => {
    mockService.searchFullText.mockResolvedValue({ hits: makeHits(2), totalMatches: 10 });
    const result = await runToolContract(iaSearchFullText, { query: 'smith', offset: 8, limit: 5 });
    expect(result.structuredContent).not.toHaveProperty('next_offset');
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('discloses clamping even on a short or empty page', async () => {
    mockService.searchFullText.mockResolvedValueOnce({ hits: makeHits(2), totalMatches: 2 });
    const short = await runToolContract(iaSearchFullText, { query: 'smith', limit: 200 });
    expect(short.structuredContent).not.toHaveProperty('next_offset');
    expect(noticeOf(short)).toBe('limit 200 is above the cap of 100 per call.');

    mockService.searchFullText.mockResolvedValueOnce(EMPTY_RESULT);
    const empty = await runToolContract(iaSearchFullText, {
      query: 'zzz',
      mediatype: 'book',
      collection: 'gutenberg',
      year_from: 1900,
      year_to: 1920,
      limit: 200,
    });
    expect(noticeOf(empty)).toContain('limit 200 is above the cap of 100 per call.');
    expect(noticeOf(empty)).toContain(
      'No items matched "zzz" with mediatype "texts", collection "gutenberg", year_from 1900, year_to 1920.',
    );
  });

  it('explains an inverted year range and escapes caller Markdown in the content trailer', async () => {
    mockService.searchFullText.mockResolvedValue(EMPTY_RESULT);
    const result = await runToolContract(iaSearchFullText, {
      query: '*smith* [x](y)',
      year_from: 2020,
      year_to: 2000,
    });
    const notice = noticeOf(result) ?? '';
    expect(notice).toBe(
      'No items matched "*smith* [x](y)" with year_from 2020, year_to 2000; year_from is after year_to, so swap them or correct one.',
    );
    expect(contentText(result)).toContain('\\*smith\\* \\[x\\](y)');
  });

  it('reports past-end offset and omits next_offset when hits is empty with positive total', async () => {
    mockService.searchFullText.mockResolvedValue({ hits: [], totalMatches: 9 });
    const result = await runToolContract(iaSearchFullText, { query: 'smith', offset: 20 });
    expect(result.structuredContent).not.toHaveProperty('next_offset');
    expect(noticeOf(result)).toContain('Offset 20 is past the last match');
    expect(noticeOf(result)).toContain('below 9');
    expect(noticeOf(result)).not.toContain('No items matched');
  });

  it('omits next_offset at 10,000 and discloses the window only when total_matches > 10,000', async () => {
    mockService.searchFullText.mockResolvedValueOnce({ hits: makeHits(10), totalMatches: 10_725 });
    const over = await runToolContract(iaSearchFullText, {
      query: 'smith',
      offset: 9_990,
      limit: 10,
    });
    expect(over.structuredContent).not.toHaveProperty('next_offset');
    expect(noticeOf(over)).toContain('10,000');
    expect(noticeOf(over)).toContain('10,725');

    mockService.searchFullText.mockResolvedValueOnce({ hits: makeHits(10), totalMatches: 10_000 });
    const exact = await runToolContract(iaSearchFullText, {
      query: 'smith',
      offset: 9_990,
      limit: 10,
    });
    expect(exact.structuredContent).not.toHaveProperty('next_offset');
    expect(exact.structuredContent).not.toHaveProperty('notice');
  });
});

describe('iaSearchFullText signal forwarding and deadline', () => {
  it('forwards ctx.signal by identity and lets caller cancellation win past 55 s', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const cancelled = requestCancelled('aborted by caller');
    let seenSignal: AbortSignal | undefined;
    mockService.searchFullText.mockImplementation(
      (_params: unknown, ctx: { signal: AbortSignal }, deadline: CallDeadline) => {
        seenSignal = ctx.signal;
        vi.advanceTimersByTime(56_000);
        caller.abort();
        deadline.assertTimeLeft();
        return Promise.reject(cancelled);
      },
    );
    const ctx = createMockContext({ errors: iaSearchFullText.errors, signal: caller.signal });
    await expect(
      iaSearchFullText.handler(iaSearchFullText.input.parse({ query: 'smith' }), ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(seenSignal).toBe(caller.signal);
  });
});

describe('iaSearchFullText format', () => {
  it('renders a sparse hit and omits Next Offset and Snippets when absent/empty', () => {
    const block = firstTextBlock(
      iaSearchFullText.format!({
        total_matches: 1,
        hits: [{ identifier: 'only-id', snippets: [] }],
      }),
    );
    expect(block.text).toBe(
      '**Total Matches:** 1 (1 shown)\n\n## only-id\n**Identifier:** only-id\n',
    );
  });
});

describe('stripHighlightMarkers', () => {
  it.each([
    ['plain text', 'hello world', 'hello world'],
    ['single pair', '422 {{{Smith Tower}}} Bldg', '422 Smith Tower Bldg'],
    ['multiple pairs', '{{{a}}} and {{{b}}}', 'a and b'],
    ['empty pair', '{{{}}}', ''],
    ['nested pairs', '{{{one {{{two}}}}}}', 'one two'],
    ['unmatched opener', 'keep {{{open', 'keep {{{open'],
    ['unmatched closer', 'keep close}}}', 'keep close}}}'],
    ['unmatched surrounding pair', '}}} x {{{ *a* }}} <b>b</b> {{{', '}}} x  *a*  <b>b</b> {{{'],
    ['two braces untouched', '{{not a marker}}', '{{not a marker}}'],
    ['four braces keep outer literal brace', '{{{{inner}}}}', '{inner}'],
    ['raw OCR and newlines preserved', '{{{Smith}}}\n*a* \\\\ <b|c>', 'Smith\n*a* \\\\ <b|c>'],
  ])('%s: %j -> %j', (_label, input, expected) => {
    expect(stripHighlightMarkers(input)).toBe(expected);
  });
});
