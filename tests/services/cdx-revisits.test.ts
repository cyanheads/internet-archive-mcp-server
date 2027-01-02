/**
 * @fileoverview Unit tests for Wayback CDX revisit detection, filter building, and digest resolution.
 * @module tests/services/cdx-revisits.test
 */

import { describe, expect, it } from 'vitest';
import type { CdxRecord } from '@/services/wayback/cdx-page.js';
import {
  applyRevisitResolution,
  buildConflictMatchParams,
  buildDigestFollowUpParams,
  buildPositiveMatchParams,
  cdxMimetypeFilter,
  cdxStatusFilter,
  collectUnknownDigests,
  FOLLOWUP_CDX_LIMIT,
  fillTimeGroups,
  indexNonRevisitDigests,
  isAmbiguousForConfig,
  isIncompleteForConfig,
  isMismatchForConfig,
  isRevisitRecord,
  joinNotices,
  normalizeMimetype,
  originalOnlyFilterNotice,
  pickCdxClosest,
  REVISIT_MIMETYPE,
  revisitFilterConfig,
  unresolvedRevisitsNotice,
} from '@/services/wayback/cdx-revisits.js';

const rec = (overrides: Partial<CdxRecord> = {}): CdxRecord => ({
  timestamp: '20261212011551',
  original: 'https://www.irs.gov/pub/irs-pdf/p1.pdf',
  statuscode: '200',
  mimetype: 'application/pdf',
  digest: 'IT65GEMZULF5YK2C5KS5Q2WE2QRLO7UM',
  length: '276543',
  ...overrides,
});

const revisit = (overrides: Partial<CdxRecord> = {}): CdxRecord =>
  rec({
    timestamp: '20261218023517',
    statuscode: '-',
    mimetype: REVISIT_MIMETYPE,
    length: '953',
    ...overrides,
  });

describe('isRevisitRecord & normalizeMimetype', () => {
  it.each([
    ['status "-" and warc/revisit', { statuscode: '-', mimetype: 'warc/revisit' }, true],
    ['status "-" alone', { statuscode: '-' }, true],
    ['uppercase WARC/REVISIT', { statuscode: '200', mimetype: 'WARC/REVISIT' }, true],
    ['normal 200 capture', { statuscode: '200', mimetype: 'text/html' }, false],
    ['sparse row with neither field', {}, false],
  ])('classifies %s as revisit=%s', (_label, row, expected) => {
    expect(isRevisitRecord(row)).toBe(expected);
  });

  it.each([
    ['application/pdf', 'application/pdf'],
    ['Application/PDF', 'application/pdf'],
    ['text/html; charset=utf-8', 'text/html'],
    ['application/http;msgtype=response', 'application/http'],
    ['UNK', 'unk'],
  ])('normalizes %s → %s', (input, expected) => {
    expect(normalizeMimetype(input)).toBe(expected);
  });
});

describe('revisitFilterConfig & originalOnlyFilterNotice', () => {
  it('activates only for exact-URL non-urlkey filtered queries, skipping mimetype resolution for warc/revisit', () => {
    expect(revisitFilterConfig({}, true)).toBeUndefined();
    expect(revisitFilterConfig({ statusFilter: '200' }, false)).toBeUndefined();
    expect(revisitFilterConfig({ statusFilter: '200', collapse: 'urlkey' }, true)).toBeUndefined();
    expect(revisitFilterConfig({ mimetypeFilter: 'warc/revisit' }, true)).toBeUndefined();

    expect(revisitFilterConfig({ statusFilter: '200' }, true)).toEqual({ statusFilter: '200' });
    expect(revisitFilterConfig({ mimetypeFilter: 'application/pdf' }, true)).toEqual({
      resolvedMimetypeFilter: 'application/pdf',
    });
    expect(
      revisitFilterConfig({ statusFilter: '200', mimetypeFilter: 'application/pdf' }, true),
    ).toEqual({
      statusFilter: '200',
      resolvedMimetypeFilter: 'application/pdf',
    });
    expect(
      revisitFilterConfig({ statusFilter: '200', mimetypeFilter: 'warc/revisit' }, true),
    ).toEqual({
      statusFilter: '200',
    });
  });

  it('emits original-only coverage notice only on filtered urlkey or wildcard queries (not warc/revisit alone)', () => {
    expect(originalOnlyFilterNotice({ statusFilter: '200' }, true)).toBeUndefined();
    expect(originalOnlyFilterNotice({ collapse: 'urlkey' }, true)).toBeUndefined();
    expect(originalOnlyFilterNotice({ collapse: 'urlkey' }, false)).toBeUndefined();
    expect(
      originalOnlyFilterNotice({ collapse: 'urlkey', mimetypeFilter: 'warc/revisit' }, false),
    ).toBeUndefined();

    expect(originalOnlyFilterNotice({ collapse: 'urlkey', statusFilter: '200' }, true)).toContain(
      'Filtered urlkey listings match original captures only',
    );
    expect(
      originalOnlyFilterNotice({ collapse: 'urlkey', mimetypeFilter: 'text/html' }, false),
    ).toContain('Filtered urlkey listings match original captures only');
    expect(originalOnlyFilterNotice({ statusFilter: '200' }, false)).toContain(
      'Filtered wildcard listings match original captures only',
    );
  });
});

describe('CDX filter and follow-up builders', () => {
  it('builds CDX-compatible regexes without non-capturing status groups or inner (?i)', () => {
    expect(cdxStatusFilter('200', false)).toBe('statuscode:200');
    expect(cdxStatusFilter('200', true)).toBe('statuscode:(200|-)');

    expect(cdxMimetypeFilter('application/pdf', false)).toBe('mimetype:(?i)application/pdf(?:$|;)');
    expect(cdxMimetypeFilter('application/pdf', true)).toBe(
      'mimetype:(?i)(?:application/pdf(?:$|;)|warc/revisit)',
    );
    expect(cdxMimetypeFilter('image/svg+xml', true)).toBe(
      'mimetype:(?i)(?:image/svg\\+xml(?:$|;)|warc/revisit)',
    );
  });

  it('builds a single bounded follow-up query with timestamp, original, !statuscode:-, and no from/collapse', () => {
    const single = buildDigestFollowUpParams('https://example.com/a', ['D1']);
    expect(single.get('fl')).toBe('timestamp,original,statuscode,mimetype,digest');
    expect(single.get('limit')).toBe(String(FOLLOWUP_CDX_LIMIT));
    expect(single.getAll('filter')).toEqual(['digest:D1', '!statuscode:-']);
    expect(single.has('from')).toBe(false);
    expect(single.has('to')).toBe(false);
    expect(single.has('collapse')).toBe(false);

    const multi = buildDigestFollowUpParams('https://example.com/a', ['D1', 'D+2']);
    expect(multi.getAll('filter')).toEqual(['digest:(D1|D\\+2)', '!statuscode:-']);
  });

  it('builds positive-match settlement queries with limit=1 for one digest and collapse=digest limit=1000 for several', () => {
    const one = buildPositiveMatchParams('https://example.com/a', ['D1'], { statusFilter: '200' });
    expect(one.get('limit')).toBe('1');
    expect(one.has('collapse')).toBe(false);
    expect(one.getAll('filter')).toEqual([
      'digest:D1',
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      'statuscode:200',
    ]);

    const many = buildPositiveMatchParams('https://example.com/a', ['D1', 'D+2'], {
      statusFilter: '200',
      resolvedMimetypeFilter: 'image/svg+xml',
    });
    expect(many.get('limit')).toBe(String(FOLLOWUP_CDX_LIMIT));
    expect(many.get('collapse')).toBe('digest');
    expect(many.getAll('filter')).toEqual([
      'digest:(D1|D\\+2)',
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      'statuscode:200',
      'mimetype:(?i)image/svg\\+xml(?:$|;)',
    ]);

    const mimeOnly = buildPositiveMatchParams('https://example.com/a', ['D1'], {
      resolvedMimetypeFilter: 'application/pdf',
    });
    expect(mimeOnly.getAll('filter')).toEqual([
      'digest:D1',
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      'mimetype:(?i)application/pdf(?:$|;)',
    ]);
  });

  it('builds conflict-check queries with limit=1 for one digest and collapse=digest limit=1000 for several', () => {
    const oneStatus = buildConflictMatchParams('https://example.com/a', ['D1'], {
      field: 'status',
      value: '200',
    });
    expect(oneStatus.get('limit')).toBe('1');
    expect(oneStatus.has('collapse')).toBe(false);
    expect(oneStatus.getAll('filter')).toEqual([
      'digest:D1',
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      '!statuscode:200',
    ]);

    const manyMime = buildConflictMatchParams('https://example.com/a', ['D1', 'D+2'], {
      field: 'mimetype',
      value: 'image/svg+xml',
    });
    expect(manyMime.get('limit')).toBe(String(FOLLOWUP_CDX_LIMIT));
    expect(manyMime.get('collapse')).toBe('digest');
    expect(manyMime.getAll('filter')).toEqual([
      'digest:(D1|D\\+2)',
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      '!mimetype:(?i)image/svg\\+xml(?:$|;)',
    ]);
  });

  it('identifies incomplete digest info per active filter config via isIncompleteForConfig', () => {
    expect(isIncompleteForConfig(undefined, { statusFilter: '200' })).toBe(true);
    expect(
      isIncompleteForConfig({ status: undefined, mimetype: 'text/html' }, { statusFilter: '200' }),
    ).toBe(true);
    expect(
      isIncompleteForConfig(
        { status: '200', mimetype: undefined },
        { resolvedMimetypeFilter: 'text/html' },
      ),
    ).toBe(true);
    expect(
      isIncompleteForConfig({ status: '200', mimetype: undefined }, { statusFilter: '200' }),
    ).toBe(false);
    expect(
      isIncompleteForConfig(
        { status: '200', mimetype: 'application/pdf' },
        { statusFilter: '200', resolvedMimetypeFilter: 'application/pdf' },
      ),
    ).toBe(false);
  });
});

describe('indexNonRevisitDigests, collectUnknownDigests, and applyRevisitResolution', () => {
  const D_PDF = 'IT65GEMZULF5YK2C5KS5Q2WE2QRLO7UM';
  const D_EMPTY = '3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ';

  it('indexes unique metadata, merges parameter variants, skips revisits, and marks disagreements ambiguous', () => {
    const map = indexNonRevisitDigests([
      revisit({ digest: D_PDF }),
      rec({ digest: D_PDF, statuscode: '200', mimetype: 'application/pdf' }),
      rec({ digest: D_PDF, statuscode: '200', mimetype: 'Application/PDF; name=p1.pdf' }),
      // Captured multi-status empty-body digest (repro-digest-lookup.json)
      rec({ digest: D_EMPTY, statuscode: '302', mimetype: 'unk' }),
      rec({ digest: D_EMPTY, statuscode: '301', mimetype: 'unk' }),
      rec({ digest: D_EMPTY, statuscode: '301', mimetype: 'text/plain' }),
      // Sparse rows merging cleanly
      {
        timestamp: '20200101000000',
        original: 'https://example.com/',
        digest: 'DSPARSE',
        statuscode: '200',
      },
      {
        timestamp: '20200102000000',
        original: 'https://example.com/',
        digest: 'DSPARSE',
        mimetype: 'text/html',
      },
    ]);

    expect(map.get(D_PDF)).toEqual({ status: '200', mimetype: 'application/pdf' });
    expect(map.get(D_EMPTY)).toEqual({ status: 'ambiguous', mimetype: 'ambiguous' });
    expect(map.get('DSPARSE')).toEqual({ status: '200', mimetype: 'text/html' });
  });

  it('collects unknown digests only up to targetCount definite matches', () => {
    const rows = [
      revisit({ timestamp: '20261218023517', digest: 'D_UNKNOWN_1' }),
      rec({ timestamp: '20261212011551', digest: D_PDF }),
      rec({ timestamp: '20261111164228', digest: D_PDF }),
      revisit({ timestamp: '20261001000000', digest: 'D_PAST_LOOKAHEAD' }),
    ];
    const onPage = indexNonRevisitDigests(rows);

    expect(collectUnknownDigests(rows, onPage, { statusFilter: '200' }, 2)).toEqual([
      'D_UNKNOWN_1',
    ]);
  });

  it('keeps positive evidence at the row cap and restores only jointly matching originals', () => {
    const filters = { statusFilter: '200', resolvedMimetypeFilter: 'application/pdf' };
    const resolution = applyRevisitResolution(
      [revisit(), revisit({ timestamp: '20261219000000', digest: D_EMPTY })],
      indexNonRevisitDigests([rec(), rec({ digest: D_EMPTY, statuscode: '302' })]),
      filters,
      2,
      undefined,
      new Set([D_EMPTY]),
    );
    expect(resolution.mismatches.size).toBe(0);
    expect(resolution.lookupCapped).toBe(true);
    expect(resolution.unresolved.map((slot) => slot.rawIndex)).toEqual([1]);
    const replacement = rec({
      timestamp: '20261219040000',
      mimetype: 'Application/PDF; name=test',
    });
    expect(
      fillTimeGroups(
        resolution,
        [
          rec({ timestamp: '20261218000000' }),
          rec({ timestamp: '20261219010000', statuscode: '302' }),
          rec({ timestamp: '20261219020000', mimetype: 'text/plain' }),
          rec({ timestamp: '20261219030000', mimetype: undefined }),
          replacement,
          rec({ timestamp: '20261219050000' }),
          rec({ timestamp: '20261220000000' }),
        ],
        8,
        filters,
      ),
    ).toBe(1);
    expect(resolution.kept).toEqual([
      { rawIndex: 0, record: revisit({ statuscode: '200' }) },
      { rawIndex: 1, record: replacement },
    ]);
  });

  it('resolves matching revisits, drops non-matching without counting unresolved, and counts ambiguous/missing/overflow as unresolved', () => {
    const map = indexNonRevisitDigests([
      rec({ digest: D_PDF, statuscode: '200', mimetype: 'application/pdf' }),
      rec({ digest: 'D_301', statuscode: '301', mimetype: 'text/html' }),
      rec({ digest: D_EMPTY, statuscode: '302', mimetype: 'unk' }),
      rec({ digest: D_EMPTY, statuscode: '301', mimetype: 'text/plain' }),
    ]);
    const rows = [
      revisit({ timestamp: '20261218000001', digest: D_PDF }),
      revisit({ timestamp: '20261218000002', digest: 'D_301' }), // non-matching (not unresolved)
      revisit({ timestamp: '20261218000003', digest: D_EMPTY }), // ambiguous -> unresolved
      revisit({ timestamp: '20261218000004', digest: undefined }), // missing digest -> unresolved
      revisit({ timestamp: '20261218000005', digest: 'D_OVERFLOW' }), // over cap -> unresolved
      rec({ timestamp: '20261218000006', digest: D_PDF }), // targetCount=2 lookahead
      revisit({ timestamp: '20261218000007', digest: 'D_NEVER_CONSUMED' }), // past targetCount
    ];

    const res = applyRevisitResolution(
      rows,
      map,
      { statusFilter: '200', resolvedMimetypeFilter: 'application/pdf' },
      2,
      new Set(['D_OVERFLOW']),
    );

    expect(res.kept).toEqual([
      {
        record: revisit({ timestamp: '20261218000001', digest: D_PDF, statuscode: '200' }),
        rawIndex: 0,
      },
      { record: rec({ timestamp: '20261218000006', digest: D_PDF }), rawIndex: 5 },
    ]);
    expect(res.unresolved.map((slot) => slot.rawIndex)).toEqual([2, 3, 4]);
    expect(res.hitDigestCap).toBe(true);
  });

  it('allows mimetype disagreement when only status_filter is set, but treats status disagreement as unresolved even for mimetype_filter alone', () => {
    const map = indexNonRevisitDigests([
      rec({ digest: 'D_MULTI_MIME', statuscode: '200', mimetype: 'text/html' }),
      rec({ digest: 'D_MULTI_MIME', statuscode: '200', mimetype: 'text/plain' }),
      rec({ digest: 'D_MULTI_STATUS', statuscode: '200', mimetype: 'application/pdf' }),
      rec({ digest: 'D_MULTI_STATUS', statuscode: '206', mimetype: 'application/pdf' }),
    ]);

    const statusOnly = applyRevisitResolution(
      [revisit({ digest: 'D_MULTI_MIME' })],
      map,
      { statusFilter: '200' },
      5,
    );
    expect(statusOnly.kept).toHaveLength(1);
    expect(statusOnly.kept[0]?.record.statuscode).toBe('200');
    expect(statusOnly.unresolved).toEqual([]);

    const mimeOnly = applyRevisitResolution(
      [revisit({ digest: 'D_MULTI_STATUS' })],
      map,
      { resolvedMimetypeFilter: 'application/pdf' },
      5,
    );
    expect(mimeOnly.kept).toHaveLength(0);
    expect(mimeOnly.unresolved).toEqual([{ rawIndex: 0, timestamp: '20261218023517' }]);
  });

  it('tracks settled vs unsettled capped digests per digest and exposes lookupCapped only when an unsettled capped row is unresolved', () => {
    const map = indexNonRevisitDigests([
      rec({ digest: 'D_CONFIRMED_301', statuscode: '301', mimetype: 'text/html' }),
      rec({ digest: 'D_UNSETTLED_301', statuscode: '301', mimetype: 'text/html' }),
      rec({ digest: 'D_MIXED', statuscode: '301', mimetype: 'text/html' }),
      rec({ digest: 'D_MIXED', statuscode: '200', mimetype: 'text/html' }),
    ]);

    expect(isAmbiguousForConfig(map.get('D_MIXED'), { statusFilter: '200' })).toBe(true);
    expect(isMismatchForConfig(map.get('D_CONFIRMED_301'), { statusFilter: '200' })).toBe(true);
    expect(isMismatchForConfig(map.get('D_MIXED'), { statusFilter: '200' })).toBe(false);

    const mixedRes = applyRevisitResolution(
      [
        revisit({ timestamp: '20261218000001', digest: 'D_CONFIRMED_301' }),
        revisit({ timestamp: '20261218000002', digest: 'D_UNSETTLED_301' }),
        revisit({ timestamp: '20261218000003', digest: 'D_MIXED' }),
      ],
      map,
      { statusFilter: '200' },
      5,
      undefined,
      new Set(['D_UNSETTLED_301']),
    );
    expect([...mixedRes.mismatches]).toEqual(['D_CONFIRMED_301']);
    expect(mixedRes.unresolved.map((slot) => slot.rawIndex)).toEqual([1, 2]);
    expect(mixedRes.lookupCapped).toBe(true);

    // When only settled ambiguous rows are unresolved (no unsettled capped rows in prefix), lookupCapped is false.
    const settledOnly = applyRevisitResolution(
      [
        revisit({ timestamp: '20261218000001', digest: 'D_CONFIRMED_301' }),
        revisit({ timestamp: '20261218000003', digest: 'D_MIXED' }),
      ],
      map,
      { statusFilter: '200' },
      5,
      undefined,
      new Set(['D_UNSETTLED_301']),
    );
    expect([...settledOnly.mismatches]).toEqual(['D_CONFIRMED_301']);
    expect(settledOnly.unresolved.map((slot) => slot.rawIndex)).toEqual([1]);
    expect(settledOnly.lookupCapped).toBe(false);

    // An unsettled capped matching revisit stays unresolved, while an on-page non-revisit original with the same digest is still kept.
    const cappedMatchMap = indexNonRevisitDigests([
      rec({ digest: D_EMPTY, statuscode: '200', mimetype: 'text/plain' }),
    ]);
    const cappedMatchRes = applyRevisitResolution(
      [
        rec({
          timestamp: '20261218000001',
          digest: D_EMPTY,
          statuscode: '200',
          mimetype: 'text/plain',
        }),
        revisit({ timestamp: '20261218000002', digest: D_EMPTY }),
      ],
      cappedMatchMap,
      { statusFilter: '200' },
      5,
      undefined,
      new Set([D_EMPTY]),
    );
    expect(cappedMatchRes.kept).toHaveLength(1);
    expect(cappedMatchRes.kept[0]?.rawIndex).toBe(0);
    expect(cappedMatchRes.unresolved).toEqual([{ rawIndex: 1, timestamp: '20261218000002' }]);
    expect(cappedMatchRes.lookupCapped).toBe(true);
  });
});

describe('unresolvedRevisitsNotice & joinNotices', () => {
  it('formats singular/plural notices with the right reason clause', () => {
    expect(unresolvedRevisitsNotice(0)).toBeUndefined();
    expect(unresolvedRevisitsNotice(1)).toBe(
      '1 revisit capture could not be resolved against the filter (missing or ambiguous original capture metadata) and was omitted.',
    );
    expect(unresolvedRevisitsNotice(3, { lookupFailed: true })).toBe(
      '3 revisit captures could not be resolved against the filter (the digest lookup failed) and were omitted.',
    );
    expect(unresolvedRevisitsNotice(2, { hitDigestCap: true })).toBe(
      '2 revisit captures could not be resolved against the filter (the per-page digest lookup cap was reached) and were omitted.',
    );
    expect(joinNotices(undefined, 'A', '', 'B')).toBe('A B');
    expect(joinNotices(undefined, undefined)).toBeUndefined();
  });
});

describe('pickCdxClosest', () => {
  it('picks a revisit resolved uniquely to 200 in the window, skips ambiguous or non-200 revisits, and falls back to records[0]', () => {
    const r0 = {
      timestamp: '20261218023517',
      original: 'https://example.com/p1.pdf',
      statuscode: '-',
      digest: 'D_OK',
    };
    const r1 = {
      timestamp: '20261212011551',
      original: 'https://example.com/p1.pdf',
      statuscode: '200',
      digest: 'D_OK',
    };
    expect(pickCdxClosest([r0, r1])).toEqual({ ...r0, statuscode: '200' });

    // Digest has both 200 and 301 -> ambiguous -> skip revisit, take the 200 row
    const ambig0 = {
      timestamp: '20261218023517',
      original: 'https://example.com/p1.pdf',
      statuscode: '-',
      digest: 'D_AMB',
    };
    const ambig1 = {
      timestamp: '20261212011551',
      original: 'https://example.com/p1.pdf',
      statuscode: '301',
      digest: 'D_AMB',
    };
    const ambig2 = {
      timestamp: '20261111164228',
      original: 'https://example.com/p1.pdf',
      statuscode: '200',
      digest: 'D_AMB',
    };
    expect(pickCdxClosest([ambig0, ambig1, ambig2])).toEqual(ambig2);

    // No 200 at all -> fallback to records[0] untouched
    const only301 = {
      timestamp: '20261218023517',
      original: 'https://example.com/p1.pdf',
      statuscode: '-',
      digest: 'D_301',
    };
    const orig301 = {
      timestamp: '20261212011551',
      original: 'https://example.com/p1.pdf',
      statuscode: '301',
      digest: 'D_301',
    };
    expect(pickCdxClosest([only301, orig301])).toEqual(only301);

    expect(pickCdxClosest([])).toBeUndefined();
  });
});
