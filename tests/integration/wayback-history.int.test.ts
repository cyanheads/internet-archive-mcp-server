/**
 * @fileoverview Wayback direction, group completeness and replay instrumentation at the HTTP boundary.
 * @module tests/integration/wayback-history.int.test
 */
import '../helpers/immediate-wayback.js';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { EMPTY_BODY_DIGEST } from '@/services/wayback/cdx-revisits.js';
import { initWaybackService } from '@/services/wayback/wayback-service.js';
import {
  APACHE_DIGESTS,
  APACHE_MARCH_2023_TS14,
  APACHE_MARCH_2023_TS14_EXCLUDED,
  APACHE_URL,
  buildAlternatingPositiveRows,
  buildCappedFollowUpRows,
  CC_AFTER_EXCLUDE_BOTH_APR24,
  CC_AFTER_EXCLUDE_EWIZ_APR24,
  CC_DIGESTS,
  CC_MARCH_2022,
  CC_MARCH_2022_AFTER_EXCLUDE_EWIZ,
  CC_NEWEST_20220424,
  CC_URL,
} from '../fixtures/cdx-revisit-captures.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const record = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    createHistogram: (name: string, _description: string, unit: string) => ({
      record: (seconds: number, attrs: unknown) => record(name, unit, seconds, attrs),
    }),
  };
});
const http = createFetchMock();
const url = 'https://example.com/';
const timestamp = '20200101120000';
const headers = {
  'Memento-Datetime': 'Wed, 01 Jan 2020 12:00:00 GMT',
  'Content-Type': 'text/html',
};
const history = (params: Record<string, unknown>, shared = createMockContext()) => {
  const definition = {
    ...iaFindSnapshots,
    handler: (
      input: Parameters<typeof iaFindSnapshots.handler>[0],
      ctx: Parameters<typeof iaFindSnapshots.handler>[1],
    ) => iaFindSnapshots.handler(input, { ...ctx, state: shared.state }),
  };
  return (args: Record<string, unknown>) =>
    runToolContract(definition, { mode: 'history', url, ...params, ...args });
};
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
beforeEach(() => {
  http.reset();
  http.install();
  record.mockClear();
  initWaybackService({ mcpServerVersion: '0.0.0-test' } as AppConfig, createInMemoryStorage());
});
afterEach(() => http.restore());

it('keeps broad prefix, root, domain, query and literal stars unfiltered', async () => {
  http.route({ match: () => true, respond: () => Response.json([]) });
  for (const target of [
    'host/docs*',
    'host/*',
    '*.example.org',
    'host/docs/*?a=1',
    'host/?a=/*',
    'host/a*b',
  ]) {
    const result = await history({ url: target })({});
    expect(result.structuredContent).toMatchObject({ snapshots: [] });
    expect(new URL(http.calls.at(-1)!.request.url).searchParams.has('filter')).toBe(false);
  }
});

it('records one duration per direct replay including redirects, method fallback and archived errors', async () => {
  const replies = [
    new Response(null, { status: 405 }),
    new Response(null, {
      status: 302,
      headers: { location: 'https://web.archive.org/web/20200101120000/https://example.com/' },
    }),
    new Response('ok', { headers }),
    new Response('oops', { status: 404, headers }),
  ];
  http.route({ match: () => true, respond: () => replies.shift()! });
  const result = await runToolContract(iaFindSnapshots, {
    url,
    timestamp: '2020',
    mode: 'closest',
    order: 'newest',
  });
  const archived = await runToolContract(iaGetSnapshot, { url, timestamp, as_archived: true });
  expect(archived.isError, text(archived)).toBeFalsy();
  expect(record.mock.calls).toEqual(
    [405, 302, 200, 404].map((status, i) => [
      'http.client.request.duration',
      's',
      expect.any(Number),
      {
        'server.address': 'web.archive.org',
        'http.request.method': i ? 'GET' : 'HEAD',
        'http.response.status_code': status,
      },
    ]),
  );
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('ignores order'),
  });
  expect(text(result)).toContain('ignores order');
});

it.each([true, false])(
  'records no status when no headers arrive (cancelled %s)',
  async (cancel) => {
    const controller = new AbortController();
    http.route({
      match: () => true,
      respond: (request) => {
        if (request.method !== 'HEAD') return new Response(null, { status: 403 });
        if (cancel) controller.abort();
        throw new TypeError('offline');
      },
    });
    const result = await runToolContract(
      iaFindSnapshots,
      { mode: 'closest', url },
      { context: { signal: controller.signal } },
    );
    expect(result.isError).toBe(true);
    expect(record.mock.calls).toEqual([
      [
        'http.client.request.duration',
        's',
        expect.any(Number),
        { 'server.address': 'web.archive.org', 'http.request.method': 'HEAD' },
      ],
    ]);
  },
);

it.each(['*.example.org', 'host/docs/*'])('rejects newest on %s before HTTP', async (target) => {
  const result = await history({ url: target })({ order: 'newest' });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'wildcard_url', recovery: { hint: expect.stringContaining('exact URL') } },
    },
  });
  expect(text(result)).toContain('exact URL');
  expect(http.calls).toHaveLength(0);
});

it.each([
  ['host/docs/*', 'docs-old', false],
  ['host/docs/*', 'docs%2Ehtm', false],
  ['host/docs/*', 'Docs', true],
  ['host/docs/*', 'docs?view=all', true],
  ['host/docs/*', 'docs%252Fchapter', true],
  ['host/Café/*', 'caf%C3%A9/intro', true],
  ['host/Café/*', 'caf%C3%A9s', false],
  ['host/docs*', 'docs-old', true],
  ['host/*', 'docs-old', true],
] as const)('resumes a legacy %s cursor ending with %s', async (target, path, keep) => {
  const ctx = createMockContext();
  const resume_key = `ia-history-v1/${crypto.randomUUID()}`;
  const original = `https://host/${path}`;
  await ctx.state.set(resume_key, {
    url: target,
    collapse: 'urlkey',
    carried: { timestamp, original },
  });
  const result = await history({ url: target }, ctx)({ resume_key, order: 'oldest' });
  const data = iaFindSnapshots.output.parse(result.structuredContent);
  expect(data.snapshots.map((s) => s.original_url)).toEqual(keep ? [original] : []);
  expect(text(result).includes(original)).toBe(keep);
  expect(data.resume_key).toBeUndefined();
  expect(http.calls).toHaveLength(0);
});

it('fills a legacy sibling’s slot from the following CDX key without restarting', async () => {
  const ctx = createMockContext();
  const resume_key = `ia-history-v1/${crypto.randomUUID()}`;
  const target = 'host/docs/*';
  await ctx.state.set(resume_key, {
    url: target,
    collapse: 'urlkey',
    carried: { timestamp, original: 'https://host/docs-old' },
    cdxResumeKey: 'FOLLOW',
  });
  http.route({
    match: () => true,
    respond: () =>
      Response.json([
        ['original', 'timestamp'],
        ['https://host/docs/one', timestamp],
      ]),
  });
  const result = await history({ url: target, limit: 1 }, ctx)({ resume_key });
  const data = iaFindSnapshots.output.parse(result.structuredContent);
  expect(data.snapshots.map((s) => s.original_url)).toEqual(['https://host/docs/one']);
  expect(text(result)).toContain('https://host/docs/one');
  expect(text(result)).not.toContain('docs-old');
  expect(data.resume_key).toBeUndefined();
  expect(http.calls).toHaveLength(1);
  const q = new URL(http.calls[0]!.request.url).searchParams;
  expect(q.get('resumeKey')).toBe('FOLLOW');
  expect(q.get('limit')).toBe('2');
  expect(q.get('filter')).toBe('urlkey:[^)]*\\)/docs(?:$|[/?]).*');
});

it('retains a complete carried group, then carries a partial group without its counts', async () => {
  const end = '20200102120000';
  const header = ['original', 'timestamp', 'endtimestamp', 'groupcount', 'uniqcount'];
  const row = (name: string) => [url + name, timestamp, end, '5', '2'];
  http.route({
    match: () => true,
    respond: (r) =>
      Response.json(
        new URL(r.url).searchParams.has('resumeKey')
          ? [header, row('c')]
          : [header, row('a'), row('b'), [], ['K']],
      ),
  });
  const page = history({ url: 'host/docs/*', limit: 1 });
  let next = await page({ collapse: 'urlkey', status_filter: '200', mimetype_filter: 'text/html' });
  for (const name of ['a', 'b', 'c']) {
    const complete = name !== 'c';
    expect(next.structuredContent).toMatchObject({
      snapshots: [
        {
          original_url: url + name,
          last_timestamp: end,
          ...(complete
            ? { capture_count: 5, distinct_content_count: 2, first_timestamp: timestamp }
            : {}),
        },
      ],
    });
    expect(text(next)).toContain(end);
    expect(text(next).includes('**Captures:** 5')).toBe(complete);
    expect(text(next).includes('**Distinct content:** 2')).toBe(complete);
    expect(text(next).includes(`**First capture:** ${timestamp}`)).toBe(complete);
    if (!complete) {
      expect(iaFindSnapshots.output.parse(next.structuredContent).snapshots).toEqual([
        {
          timestamp,
          replay_url: `https://web.archive.org/web/${timestamp}/${url}${name}`,
          original_url: url + name,
          last_timestamp: end,
        },
      ]);
      break;
    }
    next = await page({
      resume_key: iaFindSnapshots.output.parse(next.structuredContent).resume_key,
    });
  }
  expect(http.calls).toHaveLength(2);
  for (const c of http.calls) {
    const q = new URL(c.request.url).searchParams;
    expect(q.get('fl')).toContain('endtimestamp,groupcount,uniqcount');
    expect(q.getAll('filter')).toEqual([
      'statuscode:200',
      'mimetype:(?i)text/html(?:$|;)',
      'urlkey:[^)]*\\)/docs(?:$|[/?]).*',
    ]);
  }
});

it('maps reverse group endpoints independently of sparse counts and preserves the representative', async () => {
  const first = '20191231120000';
  const header = ['original', 'timestamp', 'endtimestamp', 'groupcount', 'uniqcount'];
  http.route({
    match: () => true,
    respond: () =>
      Response.json([
        header,
        [url, timestamp, first, '-', '3'],
        [url, timestamp, '20190230000000', '12', 'NaN'],
        [url, timestamp, '-', '9007199254740992'],
      ]),
  });
  const page = history({ collapse: 'urlkey', order: 'newest' });
  const result = await page({});
  const base = {
    timestamp,
    replay_url: `https://web.archive.org/web/${timestamp}/${url}`,
    original_url: url,
    last_timestamp: timestamp,
  };
  expect(iaFindSnapshots.output.parse(result.structuredContent).snapshots).toEqual([
    { ...base, first_timestamp: first, distinct_content_count: 3 },
    { ...base, capture_count: 12 },
    base,
  ]);
  expect(text(result)).toContain(`**First capture:** ${first}`);
  expect(text(result)).toContain('**Captures:** 12');
  expect(text(result)).not.toMatch(/NaN|20190230000000|9007199254740992/);
  const resumed = await page({ resume_key: 'RAW' });
  expect(iaFindSnapshots.output.parse(resumed.structuredContent).snapshots[0]).toEqual({
    timestamp,
    original_url: url,
    replay_url: base.replay_url,
    first_timestamp: first,
  });
  expect(text(resumed)).toContain('can omit captures');
});

it.each(['digest', 'timestamp:14', 'timestamp:8', 'timestamp:0', 'urlkey'])(
  'pages newest %s with inclusive seeks, retaining the original bounds',
  async (collapse) => {
    const input = ['4A', '3A', '3B', '3A', '3B', '2B', '2C', '1D'].map((x) => [
      `2025010100000${x[0]}`,
      url,
      x[1]!,
    ]);
    const key = (row: string[]) =>
      collapse === 'digest'
        ? row[2]
        : collapse === 'urlkey'
          ? url
          : row[0]!.slice(0, Number(collapse.split(':')[1]));
    http.route({
      match: () => true,
      respond: (r) => {
        const q = new URL(r.url).searchParams;
        const rows = input.filter((row) => row[0]! <= q.get('to')!.padEnd(14, '9'));
        return Response.json([
          ['timestamp', 'original', 'digest'],
          ...rows
            .filter((row, i) => !i || key(rows[i - 1]!) !== key(row))
            .slice(0, Number(q.get('limit'))),
        ]);
      },
    });
    const page = history({});
    const query = {
      order: 'newest',
      collapse,
      from: '2024',
      to: '2025',
      status_filter: '200',
      mimetype_filter: 'text/html',
    };
    const all = await page(query);
    const seen: unknown[] = [];
    let next = await page({ ...query, limit: 1 });
    for (let i = 0; i < 10; i++) {
      expect(next.isError, text(next)).toBeFalsy();
      const data = iaFindSnapshots.output.parse(next.structuredContent);
      seen.push(...data.snapshots);
      for (const row of data.snapshots) expect(text(next)).toContain(row.timestamp);
      if (!data.resume_key) break;
      if (i === 0) {
        const conflict = await page({ resume_key: data.resume_key, order: 'oldest' });
        expect(conflict.structuredContent).toMatchObject({
          error: { data: { reason: 'resume_key_conflict' } },
        });
        expect(text(conflict)).toContain('conflicts with order');
      }
      next = await page({
        resume_key: data.resume_key,
        limit: i < 2 ? 1 : 2,
        order: '',
        to: '2025',
      });
    }
    expect(seen).toEqual(iaFindSnapshots.output.parse(all.structuredContent).snapshots);
    expect(seen).toHaveLength(collapse === 'digest' ? 6 : collapse === 'timestamp:14' ? 4 : 1);
    for (const c of http.calls) {
      const q = new URL(c.request.url).searchParams;
      expect(q.get('sort')).toBe('reverse');
      expect(q.get('from')).toBe('2024');
      expect(q.getAll('filter')).toEqual(
        collapse === 'urlkey'
          ? ['statuscode:200', 'mimetype:(?i)text/html(?:$|;)']
          : ['statuscode:(200|-)', 'mimetype:(?i)(?:text/html(?:$|;)|warc/revisit)'],
      );
      expect(q.has('resumeKey')).toBe(false);
    }
  },
);

it('encodes every * as %2A in outbound CDX URLs and filters at the HTTP boundary (#137)', async () => {
  const epaRows = [
    [
      'timestamp',
      'statuscode',
      'mimetype',
      'original',
      'digest',
      'length',
      'endtimestamp',
      'groupcount',
      'uniqcount',
    ],
    [
      '20161004190440',
      '200',
      'text/html',
      'https://www.epa.gov/climate-change',
      'GH4PDT3P5YXCTZG3V7AILI37NBZO7RMX',
      '9029',
      '20261222015422',
      '68137',
      '6201',
    ],
  ];
  http.route({ match: () => true, respond: () => Response.json(epaRows) });
  const result = await history({
    url: 'https://www.epa.gov/climate-change/*',
    collapse: 'urlkey',
    status_filter: '200',
    mimetype_filter: 'text/html',
    limit: 5,
  })({});

  expect(result.isError, text(result)).toBeFalsy();
  expect(http.calls).toHaveLength(1);
  const rawUrl = http.calls[0]!.request.url;
  const queryPart = rawUrl.slice(rawUrl.indexOf('?') + 1);
  expect(queryPart).not.toContain('*');
  expect(queryPart).toContain('url=https%3A%2F%2Fwww.epa.gov%2Fclimate-change%2F%2A');
  expect(queryPart).toContain('%2A');
  expect(new URL(rawUrl).searchParams.get('url')).toBe('https://www.epa.gov/climate-change/*');
  expect(new URL(rawUrl).searchParams.getAll('filter')).toEqual([
    'statuscode:200',
    'mimetype:(?i)text/html(?:$|;)',
    'urlkey:[^)]*\\)/climate-change(?:$|[/?]).*',
  ]);
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('Filtered urlkey listings match original captures only'),
  });
  expect(text(result)).toContain('Filtered urlkey listings match original captures only');
});

it('resolves exact-URL revisits and surfaces unresolved notices on both structuredContent and content[] (#136)', async () => {
  const p1 = 'https://www.irs.gov/pub/irs-pdf/p1.pdf';
  const dPdf = 'IT65GEMZULF5YK2C5KS5Q2WE2QRLO7UM';
  const dEmpty = '3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ';
  http.route({
    match: () => true,
    respond: (r) => {
      const filters = new URL(r.url).searchParams.getAll('filter');
      if (filters.includes('statuscode:200'))
        return Response.json([
          ['timestamp', 'original', 'statuscode'],
          ['20261212011551', p1, '200'],
        ]);
      if (filters.some((f) => f.startsWith('digest:'))) {
        return Response.json([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20200101000000', p1, '302', 'unk', dEmpty],
          ['20200102000000', p1, '301', 'text/plain', dEmpty],
        ]);
      }
      return Response.json([
        ['timestamp', 'statuscode', 'mimetype', 'original', 'digest', 'length'],
        ['20261218023517', '-', 'warc/revisit', p1, dPdf, '953'],
        ['20261215000000', '-', 'warc/revisit', p1, dEmpty, '500'],
        ['20261212011551', '200', 'application/pdf', p1, dPdf, '276543'],
      ]);
    },
  });

  const result = await history({
    url: p1,
    order: 'newest',
    to: '20261219',
    status_filter: '200',
    mimetype_filter: 'application/pdf',
    limit: 5,
  })({});

  expect(result.isError, text(result)).toBeFalsy();
  expect(http.calls).toHaveLength(3);
  expect(new URL(http.calls[2]!.request.url).searchParams.getAll('filter')).toEqual([
    'statuscode:200',
    'mimetype:(?i)application/pdf(?:$|;)',
  ]);
  const data = iaFindSnapshots.output.parse(result.structuredContent);
  expect(data.snapshots.map((s) => [s.timestamp, s.statuscode, s.mimetype])).toEqual([
    ['20261218023517', '200', 'warc/revisit'],
    ['20261212011551', '200', 'application/pdf'],
  ]);
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('1 revisit capture could not be resolved'),
  });
  const rendered = text(result);
  expect(rendered).toContain('## 20261218023517');
  expect(rendered).toContain('**Status:** 200');
  expect(rendered).toContain('**MIME:** warc/revisit');
  expect(rendered).toContain('1 revisit capture could not be resolved');
});

const columns = ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'];
const redirect = ['20190101000000', url, '302', 'text/plain', 'REDIRECT'];
const hidden = ['20200101110000', url, '200', 'text/html', 'BODY'];
const leading = [timestamp, url, '-', 'warc/revisit', 'REDIRECT'];
const older = ['20191231220000', url, '200', 'text/html', 'BODY'];

it.each(['oldest', 'newest'])('fills only unresolved groups and pages %s (#155)', async (order) => {
  const newest = order === 'newest';
  const days = ['01', '02', '03'];
  if (newest) days.reverse();
  const rows = days.map((day) => [
    `202001${day}120000`,
    url,
    '-',
    'warc/revisit',
    day === '02' ? 'BODY' : 'EMPTY',
  ]);
  const originals = days.map((day) => [
    `202001${day}${newest ? '11' : '13'}0000`,
    url,
    '200',
    'text/html',
    day === '02' ? 'BODY' : 'EMPTY',
  ]);
  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      if (!q.has('collapse')) {
        return Response.json([columns, older, [...redirect.slice(0, 4), 'EMPTY'], originals[0]]);
      }
      const from = (q.get('from') ?? '').padEnd(14, '0');
      const to = (q.get('to') ?? '').padEnd(14, '9');
      const listing =
        q.get('filter') === 'statuscode:200'
          ? originals
          : rows.flatMap((row, i) => [row, originals[i]!]);
      const inRange = listing.filter(([ts]) => ts! >= from && ts! <= to);
      return Response.json([
        columns,
        ...inRange
          .filter(([ts], i) => ts!.slice(0, 8) !== inRange[i - 1]?.[0]?.slice(0, 8))
          .slice(0, Number(q.get('limit'))),
      ]);
    },
  });
  const page = history({ limit: 1 });
  let next = await page({ order, status_filter: '200', mimetype_filter: 'Text/HTML' });
  for (const expected of [originals[0]!, rows[1]!, originals[2]!]) {
    const data = iaFindSnapshots.output.parse(next.structuredContent);
    expect(data.snapshots).toMatchObject([
      { timestamp: expected[0], mimetype: expected[3], statuscode: '200' },
    ]);
    expect(text(next)).toContain(expected[0]);
    if (expected === originals[2]) {
      expect(data.resume_key).toBeUndefined();
      break;
    }
    expect(data.resume_key).toBeTruthy();
    next = await page({ resume_key: data.resume_key });
  }
  const refill = new URL(http.calls[2]!.request.url).searchParams;
  expect(refill.getAll('filter')).toEqual(['statuscode:200', 'mimetype:(?i)text/html(?:$|;)']);
  expect(refill.get('sort')).toBe(newest ? 'reverse' : null);
});

it.each(['oldest', 'newest'])(
  'limits the %s originals read to the missing group within the requested bounds',
  async (order) => {
    const newest = order === 'newest';
    const replacement = newest ? '20200101130000' : '20200101110000';
    const from = newest ? '20191231' : '20200101100000';
    const to = newest ? '20200101140000' : '20200102';
    const other = newest ? older : ['20200102020000', url, '200', 'text/html', 'BODY'];
    http.route({
      match: () => true,
      respond: (request) => {
        const q = new URL(request.url).searchParams;
        if (!q.has('collapse')) return Response.json([]);
        if (q.get('filter') !== 'statuscode:200') return Response.json([columns, leading, other]);
        return Response.json([columns, [replacement, url, '200', 'text/html', 'OTHER']]);
      },
    });
    const result = await history({ order, from, to, status_filter: '200' })({});
    expect(result.structuredContent).toMatchObject({
      snapshots: [{ timestamp: replacement }, { timestamp: other[0] }],
    });
    expect(text(result)).toContain(replacement);
    expect(Object.fromEntries(new URL(http.calls[2]!.request.url).searchParams)).toMatchObject({
      from: newest ? '20200101' : from,
      to: newest ? to : '20200101',
      limit: '1',
    });
  },
);

it('does not exclude a mixed digest from a capped lookup and restores the original in the same year', async () => {
  const mixed200 = ['20200201100000', url, '200', 'text/html', 'REDIRECT'];
  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      const filters = q.getAll('filter');
      if (!q.has('collapse')) {
        // Positive-match settlement discovers the hidden 200 original for the mixed digest.
        if (filters.includes('!mimetype:(?i)warc/revisit')) {
          return Response.json([columns, mixed200]);
        }
        return Response.json([columns, ...Array(1000).fill(redirect)]);
      }
      return Response.json([columns, q.get('filter') === 'statuscode:200' ? mixed200 : leading]);
    },
  });
  const result = await history({ status_filter: '200', collapse: 'timestamp:4' })({});
  expect(result.structuredContent).toMatchObject({ snapshots: [{ timestamp: '20200201100000' }] });
  expect(text(result)).toContain('20200201100000');
  // primary + capped follow-up + positive-match settlement (proves mixed) + originals recovery
  expect(http.calls).toHaveLength(4);
  expect(new URL(http.calls[2]!.request.url).searchParams.get('limit')).toBe('1');
  expect(new URL(http.calls[3]!.request.url).searchParams.getAll('filter')).toEqual([
    'statuscode:200',
  ]);
});

it('retains verified matches and warns about hidden groups after an originals lookup failure', async () => {
  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      if (!q.has('collapse')) return Response.json([]);
      if (q.get('filter') === 'statuscode:200') return new Response(null, { status: 429 });
      return Response.json([columns, older, leading]);
    },
  });
  const result = await history({ status_filter: '200' })({});
  expect(result.structuredContent).toMatchObject({
    snapshots: [{ timestamp: older[0] }],
    notice: expect.stringContaining('may hide matching captures'),
  });
  expect(text(result)).toContain('may hide matching captures');
  expect(http.calls).toHaveLength(3);
});

it('keeps a filtered revisit-only listing restricted to revisits even if its digest is ambiguous', async () => {
  http.route({
    match: () => true,
    respond: (r) =>
      Response.json(
        new URL(r.url).searchParams.has('collapse')
          ? [columns, leading]
          : [columns, redirect, [...hidden.slice(0, 4), 'REDIRECT']],
      ),
  });
  const result = await history({ status_filter: '200', mimetype_filter: 'warc/revisit' })({});
  expect(result.structuredContent).toMatchObject({ snapshots: [] });
  expect(text(result)).toContain('1 revisit capture could not be resolved');
  expect(http.calls).toHaveLength(2);
});

it('keeps a matching revisit as the group representative without another listing', async () => {
  http.route({
    match: () => true,
    respond: () => Response.json([columns, [timestamp, url, '-', 'warc/revisit', 'BODY'], older]),
  });
  const result = await history({ status_filter: '200', order: 'newest', limit: 1 })({});
  expect(result.structuredContent).toMatchObject({
    snapshots: [{ timestamp, statuscode: '200', mimetype: 'warc/revisit' }],
  });
  expect(text(result)).toContain(timestamp);
  expect(http.calls).toHaveLength(1);
});

it.each([
  { status_filter: '200' },
  { mimetype_filter: 'text/html' },
  { status_filter: '200', mimetype_filter: 'text/html' },
])(
  'recovers a later match in a collapsed group and resumes at the next day for %o',
  async (filter) => {
    http.route({
      match: () => true,
      respond: (request) => {
        const params = new URL(request.url).searchParams;
        const filters = params.getAll('filter');
        if (filters.includes('digest:REDIRECT')) return Response.json([columns, redirect]);
        if (params.get('to') === older[0]) return Response.json([columns, older]);
        if (filters.includes('!digest:REDIRECT')) {
          return Response.json([columns, [hidden[0], url, '-', 'warc/revisit', 'BODY'], older]);
        }
        return Response.json([columns, leading, older]);
      },
    });
    const page = history({ limit: 1 });
    const first = await page({ ...filter, order: 'newest', to: '20200101' });
    const data = iaFindSnapshots.output.parse(first.structuredContent);
    expect(data.snapshots).toMatchObject([
      { timestamp: '20200101110000', statuscode: '200', mimetype: 'warc/revisit' },
    ]);
    expect(text(first)).toContain('20200101110000');
    expect(data.resume_key).toBeTruthy();
    const retry = new URL(http.calls[2]!.request.url).searchParams;
    expect(retry.get('sort')).toBe('reverse');
    expect(retry.get('collapse')).toBe('timestamp:8');
    expect(retry.get('to')).toBe('20200101');
    const second = await page({ resume_key: data.resume_key });
    expect(second.structuredContent).toMatchObject({
      snapshots: [{ timestamp: '20191231220000' }],
    });
    expect(second.structuredContent).not.toHaveProperty('resume_key');
  },
);

it('excludes only known mismatches across successive rounds and keeps the original filter', async () => {
  http.route({
    match: () => true,
    respond: (r) => {
      const filters = new URL(r.url).searchParams.getAll('filter');
      if (filters.some((f) => f.startsWith('digest:'))) {
        return Response.json([columns, redirect, [...redirect.slice(0, 4), 'OTHER']]);
      }
      const excluded = filters.find((f) => f.startsWith('!digest:'));
      if (excluded?.includes('OTHER') && excluded.includes('REDIRECT'))
        return Response.json([columns, hidden]);
      return Response.json([columns, excluded ? [...leading.slice(0, 4), 'OTHER'] : leading]);
    },
  });
  const result = await history({ status_filter: '200', collapse: 'timestamp:4' })({});
  expect(result.structuredContent).toMatchObject({ snapshots: [{ timestamp: '20200101110000' }] });
  expect(text(result)).toContain('20200101110000');
  const last = new URL(http.calls.at(-1)!.request.url).searchParams;
  expect(last.getAll('filter')).toContain('statuscode:(200|-)');
  expect(last.get('collapse')).toBe('timestamp:4');
});

it.each([true, false])(
  'discloses a failed refill without losing verified rows (has match %s)',
  async (hasMatch) => {
    http.route({
      match: () => true,
      respond: (r) => {
        const filters = new URL(r.url).searchParams.getAll('filter');
        if (filters.includes('digest:REDIRECT')) return Response.json([columns, redirect]);
        if (filters.includes('!digest:REDIRECT')) return new Response(null, { status: 429 });
        return Response.json([columns, leading, ...(hasMatch ? [older] : [])]);
      },
    });
    const result = await history({ status_filter: '200', order: 'newest' })({});
    const data = iaFindSnapshots.output.parse(result.structuredContent);
    expect(data.snapshots.map((row) => row.timestamp)).toEqual(hasMatch ? ['20191231220000'] : []);
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining('may hide matching captures'),
    });
    expect(text(result)).toContain('may hide matching captures');
    expect(text(result)).not.toContain('No captures of this URL match');
    expect(http.calls).toHaveLength(3);
  },
);

it('stops after two replacement listings and warns when a third mismatch still leads the group', async () => {
  const digests = ['FIRST', 'SECOND', 'THIRD'];
  let listings = 0;
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      if (filters.some((f) => f.startsWith('digest:'))) {
        return Response.json([columns, [...redirect.slice(0, 4), digests[listings - 1]]]);
      }
      const digest = digests[listings++];
      if (!digest) throw new Error('Unexpected fourth listing');
      return Response.json([columns, [...leading.slice(0, 4), digest], older]);
    },
  });
  const result = await history({ status_filter: '200', order: 'newest' })({});
  expect(listings).toBe(3);
  expect(result.structuredContent).toMatchObject({
    snapshots: [{ timestamp: '20191231220000' }],
    notice: expect.stringContaining('may hide matching captures'),
  });
  expect(text(result)).toContain('may hide matching captures');
});

it('characterization: uncapped revisit follow-up stays 1 follow-up request and timestamp:8 advises timestamp:14', async () => {
  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      if (!q.has('collapse')) {
        return Response.json([
          columns,
          ['20190101000000', url, '200', 'text/html', 'D_OK'],
          ['20190102000000', url, '301', 'text/html', 'D_MIX'],
          ['20190103000000', url, '200', 'text/html', 'D_MIX'],
        ]);
      }
      if (q.get('filter') === 'statuscode:200') return Response.json([]);
      return Response.json([
        columns,
        ['20200101120000', url, '-', 'warc/revisit', 'D_OK'],
        ['20200102120000', url, '-', 'warc/revisit', 'D_MIX'],
      ]);
    },
  });
  const result = await history({ status_filter: '200', collapse: 'timestamp:8' })({});
  expect(result.structuredContent).toMatchObject({
    snapshots: [{ timestamp: '20200101120000', statuscode: '200', mimetype: 'warc/revisit' }],
    notice: expect.stringContaining('Narrow the date range or try collapse "timestamp:14".'),
  });
  expect(text(result)).toContain('Narrow the date range or try collapse "timestamp:14".');
  // 1 primary + 1 uncapped follow-up + 1 originals recovery for unresolved D_MIX
  expect(http.calls).toHaveLength(3);
});

it('resolves CC April 24 newest limit:1 past two consecutive 1,000-row redirect digests in 7 CDX requests (#162)', async () => {
  const ewFollowUp = buildCappedFollowUpRows(
    'http://creativecommons.org/licenses/by/4.0/',
    '301',
    'text/html',
    CC_DIGESTS.ewiz,
  );
  const pjFollowUp = buildCappedFollowUpRows(
    'https://creativecommons.org/licenses/by/4.0',
    '302',
    'text/plain',
    CC_DIGESTS.pjwu,
  );
  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      const filters = q.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (filters.includes('statuscode:200')) return Response.json([]);
        if (digFilter.includes(CC_DIGESTS.ewiz)) return Response.json(ewFollowUp);
        if (digFilter.includes(CC_DIGESTS.pjwu)) return Response.json(pjFollowUp);
        return Response.json([]);
      }
      const negFilter = filters.find((f) => f.startsWith('!digest:')) ?? '';
      if (negFilter.includes(CC_DIGESTS.ewiz) && negFilter.includes(CC_DIGESTS.pjwu)) {
        return Response.json(CC_AFTER_EXCLUDE_BOTH_APR24);
      }
      if (negFilter.includes(CC_DIGESTS.ewiz)) {
        return Response.json(CC_AFTER_EXCLUDE_EWIZ_APR24);
      }
      if (q.get('to') === '20220423230542') {
        return Response.json([
          CC_AFTER_EXCLUDE_BOTH_APR24[0]!,
          ...CC_AFTER_EXCLUDE_BOTH_APR24.slice(2, 6),
        ]);
      }
      return Response.json(CC_NEWEST_20220424);
    },
  });

  const page = history({ url: CC_URL, status_filter: '200', order: 'newest', limit: 1 });
  const first = await page({ to: '20220424' });
  expect(first.isError, text(first)).toBeFalsy();
  const data = iaFindSnapshots.output.parse(first.structuredContent);
  expect(data.snapshots).toMatchObject([
    {
      timestamp: '20220424221459',
      statuscode: '200',
      mimetype: 'warc/revisit',
      digest: CC_DIGESTS.z4ex,
    },
  ]);
  expect(text(first)).toContain('20220424221459');
  expect(text(first)).toContain('**MIME:** warc/revisit');
  expect(data.resume_key).toMatch(/^ia-history-v1\//);
  // Round 0 (primary + EWIZRO capped + EWIZRO positive limit=1)
  // + Round 1 (primary + PJWU capped + PJWU positive limit=1)
  // + Round 2 (primary resolved on-page) = 7 CDX requests.
  expect(http.calls).toHaveLength(7);

  // Page 2 resumes cleanly at the lookahead (20220423230542) without skipping a day.
  const second = await page({ resume_key: data.resume_key });
  expect(iaFindSnapshots.output.parse(second.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220423230542', statuscode: '200', mimetype: 'warc/revisit' },
  ]);
});

it('resolves CC March 2022 past a 1,000-row redirect digest to 20220306002342 in 4 CDX requests (#162)', async () => {
  const ewFollowUp = buildCappedFollowUpRows(
    'http://creativecommons.org/licenses/by/4.0/',
    '301',
    'text/html',
    CC_DIGESTS.ewiz,
  );
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (filters.includes('statuscode:200')) return Response.json([]);
        return Response.json(ewFollowUp);
      }
      if (filters.some((f) => f.startsWith('!digest:') && f.includes(CC_DIGESTS.ewiz))) {
        return Response.json(CC_MARCH_2022_AFTER_EXCLUDE_EWIZ);
      }
      return Response.json(CC_MARCH_2022);
    },
  });

  const result = await history({
    url: CC_URL,
    from: '20220301',
    to: '20220331',
    status_filter: '200',
  })({});
  expect(result.isError, text(result)).toBeFalsy();
  const data = iaFindSnapshots.output.parse(result.structuredContent);
  expect(data.snapshots).toHaveLength(31);
  expect(data.snapshots.find((s) => s.timestamp.startsWith('20220306'))).toMatchObject({
    timestamp: '20220306002342',
    statuscode: '200',
    mimetype: 'warc/revisit',
  });
  expect(text(result)).toContain('20220306002342');
  expect(result.structuredContent).not.toHaveProperty('notice');
  expect(http.calls).toHaveLength(4);
});

it('settles Apache LICENSE-2.0.txt March 2023 EMPTY_BODY_DIGEST at timestamp:14 with no unresolved revisits in 4 CDX requests (#162)', async () => {
  const emptyFollowUp = buildCappedFollowUpRows(
    'http://www.apache.org/licenses/LICENSE-2.0.txt',
    '301',
    'unk',
    APACHE_DIGESTS.empty,
  );
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      if (filters.some((f) => f.startsWith('digest:'))) {
        if (filters.includes('statuscode:200')) return Response.json([]);
        return Response.json(emptyFollowUp);
      }
      if (filters.some((f) => f.startsWith('!digest:') && f.includes(APACHE_DIGESTS.empty))) {
        return Response.json(APACHE_MARCH_2023_TS14_EXCLUDED);
      }
      return Response.json(APACHE_MARCH_2023_TS14);
    },
  });

  const result = await history({
    url: APACHE_URL,
    from: '20230301',
    to: '20230331',
    collapse: 'timestamp:14',
    status_filter: '200',
  })({});
  expect(result.isError, text(result)).toBeFalsy();
  const data = iaFindSnapshots.output.parse(result.structuredContent);
  expect(data.snapshots).toHaveLength(6);
  expect(result.structuredContent).not.toHaveProperty('notice');
  expect(http.calls).toHaveLength(4);
});

it.each([
  ['timestamp:8', 'oldest', 5],
  ['timestamp:8', 'newest', 5],
  ['timestamp:14', 'oldest', 5],
  ['timestamp:14', 'newest', 5],
] as const)(
  'recovers all 31 revisits-only days under a 1,200-row redirect digest at %s (%s) in %i CDX requests (#162)',
  async (collapse, order, expectedCalls) => {
    const D_REDIR = 'D_HEAVY_REDIR_000000000000000001';
    const D_200 = 'D_VERIFIED_200_00000000000000002';
    const redirOrigs = Array.from({ length: 1200 }, (_, i) => [
      `20180101${String(Math.floor(i / 3600)).padStart(2, '0')}${String(Math.floor((i % 3600) / 60)).padStart(2, '0')}${String(i % 60).padStart(2, '0')}`,
      url,
      '301',
      'text/html',
      D_REDIR,
    ]);
    const okOrig = ['20220228120000', url, '200', 'text/html', D_200];
    const marchRevisits = Array.from({ length: 31 }, (_, i) => {
      const day = String(i + 1).padStart(2, '0');
      return [
        [`202203${day}000100`, url, '-', 'warc/revisit', D_REDIR],
        [`202203${day}000200`, url, '-', 'warc/revisit', D_200],
        [`202203${day}000300`, url, '-', 'warc/revisit', D_REDIR],
      ];
    }).flat();
    const allRows = [...redirOrigs, okOrig, ...marchRevisits];

    http.route({
      match: () => true,
      respond: (request) => {
        const q = new URL(request.url).searchParams;
        const filters = q.getAll('filter');
        const from = (q.get('from') ?? '00000000000000').padEnd(14, '0');
        const to = (q.get('to') ?? '99999999999999').padEnd(14, '9');
        let rows = allRows.filter((r) => r[0]! >= from && r[0]! <= to);
        for (const f of filters) {
          if (f === '!statuscode:-') rows = rows.filter((r) => r[2] !== '-');
          else if (f === '!mimetype:(?i)warc/revisit')
            rows = rows.filter((r) => r[3]!.toLowerCase() !== 'warc/revisit');
          else if (f === 'statuscode:200') rows = rows.filter((r) => r[2] === '200');
          else if (f === 'statuscode:(200|-)')
            rows = rows.filter((r) => r[2] === '200' || r[2] === '-');
          else if (f.startsWith('digest:')) {
            const pat = new RegExp(`^(?:${f.slice('digest:'.length)})$`);
            rows = rows.filter((r) => pat.test(r[4]!));
          } else if (f.startsWith('!digest:')) {
            const pat = new RegExp(`^(?:${f.slice('!digest:'.length)})$`);
            rows = rows.filter((r) => !pat.test(r[4]!));
          }
        }
        if (q.get('sort') === 'reverse') rows = rows.slice().reverse();
        const col = q.get('collapse');
        if (col?.startsWith('timestamp:')) {
          const w = Number(col.slice('timestamp:'.length));
          rows = rows.filter((r, i) => !i || r[0]!.slice(0, w) !== rows[i - 1]![0]!.slice(0, w));
        } else if (col === 'digest') {
          rows = rows.filter((r, i) => !i || r[4] !== rows[i - 1]![4]);
        }
        const limit = Number(q.get('limit') ?? '100');
        rows = rows.slice(0, limit);
        return Response.json(rows.length ? [columns, ...rows] : []);
      },
    });

    const result = await history({
      from: '20220301',
      to: '20220331',
      collapse,
      order,
      status_filter: '200',
    })({});
    expect(result.isError, text(result)).toBeFalsy();
    const data = iaFindSnapshots.output.parse(result.structuredContent);
    expect(data.snapshots).toHaveLength(31);
    expect(data.snapshots.every((s) => s.digest === D_200 && s.statuscode === '200')).toBe(true);
    expect(data.snapshots[0]?.timestamp).toBe(
      order === 'newest' ? '20220331000200' : '20220301000200',
    );
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(http.calls).toHaveLength(expectedCalls);
  },
);

it('settles alternating mixed digests hitting collapse=digest limit=1000 without excluding mixed digests (capture 06 shape) (#162)', async () => {
  const M1 = CC_DIGESTS.z4ex;
  const M2 = CC_DIGESTS.nsqf;
  const PURE_301 = CC_DIGESTS.ewiz;
  const cappedUnfiltered = [
    ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
    ['20200410000001', url, '301', 'text/html', M1],
    ['20200410000002', url, '301', 'text/html', M2],
    ...Array.from({ length: 998 }, (_, i) => [
      `20200410${String(Math.floor((i + 3) / 60)).padStart(4, '0')}${String((i + 3) % 60).padStart(2, '0')}`,
      url,
      '301',
      'text/html',
      PURE_301,
    ]),
  ];
  const alternating200 = buildAlternatingPositiveRows(url, M1, M2);

  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      const filters = q.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (filters.includes('statuscode:200')) {
          // Multi-digest positive query returns 1,000 alternating M1/M2 rows; single PURE_301 returns [].
          if (digFilter.includes(M1) || digFilter.includes(M2))
            return Response.json(alternating200);
          return Response.json([]);
        }
        return Response.json(cappedUnfiltered);
      }
      if (filters.some((f) => f.startsWith('!digest:'))) {
        return Response.json([
          columns,
          ['20220301120000', url, '200', 'text/html', 'D_PURE_200'],
          ['20220302120000', url, '-', 'warc/revisit', M1],
          ['20220303120000', url, '-', 'warc/revisit', M2],
        ]);
      }
      if (filters.includes('statuscode:200')) return Response.json([]);
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', PURE_301],
        ['20220302120000', url, '-', 'warc/revisit', M1],
        ['20220303120000', url, '-', 'warc/revisit', M2],
      ]);
    },
  });

  const result = await history({ status_filter: '200' })({});
  expect(result.isError, text(result)).toBeFalsy();
  const data = iaFindSnapshots.output.parse(result.structuredContent);
  expect(data.snapshots.map((s) => s.timestamp)).toEqual(['20220301120000']);
  // Verify ONLY PURE_301 was placed in !digest:, never mixed M1 or M2!
  const excludeCall = http.calls.find((c) =>
    new URL(c.request.url).searchParams.getAll('filter').some((f) => f.startsWith('!digest:')),
  );
  expect(excludeCall).toBeDefined();
  const neg = new URL(excludeCall!.request.url).searchParams
    .getAll('filter')
    .filter((f) => f.startsWith('!digest:'));
  expect(neg).toEqual([`!digest:${PURE_301}`]);
  // M1 and M2 are proven ambiguous (not lookupCapped!).
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('missing or ambiguous original capture metadata'),
  });
  expect(text(result)).not.toContain('digest lookup reached its row limit');
});

it('keeps candidates unresolved with lookupCapped notice when positive-match settlement stays capped past retry bound (#162)', async () => {
  const mk = (n: number) => `D_CAND_${n}`;
  const cands = [mk(1), mk(2), mk(3), mk(4), mk(5), mk(6), mk(7)];
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter && filters.includes('statuscode:200')) {
        // Each positive-match query returns 1,000 alternating rows of two mixed digests,
        // exhausting MAX_SETTLE_RETRIES while D_CAND_7 stays unsettled!
        if (digFilter.includes(mk(1)))
          return Response.json(buildAlternatingPositiveRows(url, mk(1), mk(2)));
        if (digFilter.includes(mk(3)))
          return Response.json(buildAlternatingPositiveRows(url, mk(3), mk(4)));
        if (digFilter.includes(mk(5)))
          return Response.json(buildAlternatingPositiveRows(url, mk(5), mk(6)));
        return Response.json([]);
      }
      if (digFilter) {
        return Response.json([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ...cands.map((d, i) => [`2020010100000${i}`, url, '301', 'text/html', d]),
          ...Array.from({ length: 1000 - cands.length }, (_, i) => [
            `20200102${String(i).padStart(6, '0')}`,
            url,
            '301',
            'text/html',
            mk(7),
          ]),
        ]);
      }
      if (filters.includes('statuscode:200')) return Response.json([]);
      return Response.json([
        columns,
        ...cands.map((d, i) => [`2022010${i + 1}120000`, url, '-', 'warc/revisit', d]),
      ]);
    },
  });

  const result = await history({ status_filter: '200' })({});
  expect(result.isError, text(result)).toBeFalsy();
  // D_CAND_7 was never settled -> never excluded with !digest:!
  const excludedCalls = http.calls.filter((c) =>
    new URL(c.request.url).searchParams.getAll('filter').some((f) => f.startsWith('!digest:')),
  );
  expect(excludedCalls).toHaveLength(0);
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('the digest lookup reached its row limit'),
  });
  expect(text(result)).toContain('the digest lookup reached its row limit');
});

it('applies lookupCapped uniformly under collapse "digest": rescues starved siblings and protects mixed digests (#162)', async () => {
  // Subcase A: mixed digest (1,000 301s + hidden 200) + starved sibling D_200 under collapse "digest".
  const D_MIXED = 'D_MIXED_DIGEST_00000000000000001';
  const D_SIBLING = 'D_SIBLING_200_000000000000000002';
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (filters.includes('statuscode:200')) {
          return Response.json([columns, ['20210101000000', url, '200', 'text/html', D_MIXED]]);
        }
        if (digFilter.includes(D_MIXED)) {
          return Response.json(buildCappedFollowUpRows(url, '301', 'text/html', D_MIXED));
        }
        return Response.json([columns, ['20210102000000', url, '200', 'text/html', D_SIBLING]]);
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', D_MIXED],
        ['20220302120000', url, '-', 'warc/revisit', D_SIBLING],
      ]);
    },
  });

  const mixedRes = await history({ collapse: 'digest', status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(mixedRes.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220302120000', statuscode: '200', mimetype: 'warc/revisit', digest: D_SIBLING },
  ]);
  // Mixed digest was NOT silently dropped as a mismatch — it is disclosed as 1 unresolved revisit!
  expect(mixedRes.structuredContent).toMatchObject({
    notice: expect.stringContaining('1 revisit capture could not be resolved'),
  });
  expect(text(mixedRes)).toContain('1 revisit capture could not be resolved');

  // Subcase B: confirmed pure 301 digest + starved sibling under collapse "digest" -> clean drop, no notice.
  http.reset();
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (filters.includes('statuscode:200')) return Response.json([]);
        if (digFilter.includes(D_MIXED)) {
          return Response.json(buildCappedFollowUpRows(url, '301', 'text/html', D_MIXED));
        }
        return Response.json([columns, ['20210102000000', url, '200', 'text/html', D_SIBLING]]);
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', D_MIXED],
        ['20220302120000', url, '-', 'warc/revisit', D_SIBLING],
      ]);
    },
  });
  const pureRes = await history({ collapse: 'digest', status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(pureRes.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220302120000', statuscode: '200', mimetype: 'warc/revisit', digest: D_SIBLING },
  ]);
  expect(pureRes.structuredContent).not.toHaveProperty('notice');
});

it.each([
  ['timestamp:0', true],
  ['timestamp:4', true],
  ['timestamp:8', true],
  ['timestamp:14', false],
  ['timestamp:16', false],
  ['timestamp:20', false],
] as const)(
  'incomplete-grouping notice for %s advises timestamp:14=%s (#162)',
  async (collapse, expectsTimestamp14Advice) => {
    http.route({
      match: () => true,
      respond: (request) => {
        const q = new URL(request.url).searchParams;
        if (!q.has('collapse')) {
          return Response.json([
            columns,
            ['20190101000000', url, '301', 'text/html', 'D_MIX'],
            ['20190102000000', url, '200', 'text/html', 'D_MIX'],
          ]);
        }
        if (q.get('filter') === 'statuscode:200') return Response.json([]);
        return Response.json([columns, ['20200101120000', url, '-', 'warc/revisit', 'D_MIX']]);
      },
    });
    const result = await history({ collapse, status_filter: '200' })({});
    const expectedTail = expectsTimestamp14Advice
      ? 'The time grouping may hide matching captures behind omitted revisits. Narrow the date range or try collapse "timestamp:14".'
      : 'The time grouping may hide matching captures behind omitted revisits. Narrow the date range.';
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining(expectedTail),
    });
    expect(text(result)).toContain(expectedTail);
    if (!expectsTimestamp14Advice) {
      expect(text(result)).not.toContain('try collapse "timestamp:14"');
    }
  },
);

it.each([
  [
    'mimetype_filter alone',
    { mimetype_filter: 'application/pdf' },
    ['mimetype:(?i)application/pdf(?:$|;)'],
  ],
  [
    'status_filter + mimetype_filter combined',
    { status_filter: '200', mimetype_filter: 'application/pdf' },
    ['statuscode:200', 'mimetype:(?i)application/pdf(?:$|;)'],
  ],
] as const)(
  'settles capped mismatch under %s with exact positive-match filters (#162)',
  async (_label, filterArgs, expectedPositiveFilters) => {
    const D_WRONG_MIME = 'D_WRONG_MIME_0000000000000000001';
    const positiveFilterCalls: string[][] = [];
    http.route({
      match: () => true,
      respond: (request) => {
        const filters = new URL(request.url).searchParams.getAll('filter');
        if (filters.some((f) => f.startsWith('digest:'))) {
          if (filters.includes('!mimetype:(?i)warc/revisit')) {
            positiveFilterCalls.push(filters);
            return Response.json([]);
          }
          return Response.json(buildCappedFollowUpRows(url, '200', 'text/html', D_WRONG_MIME));
        }
        if (filters.some((f) => f.startsWith('!digest:'))) {
          return Response.json([
            columns,
            ['20220301120000', url, '200', 'application/pdf', 'D_PDF'],
          ]);
        }
        return Response.json([columns, ['20220301120000', url, '-', 'warc/revisit', D_WRONG_MIME]]);
      },
    });

    const result = await history(filterArgs)({});
    expect(iaFindSnapshots.output.parse(result.structuredContent).snapshots).toMatchObject([
      { timestamp: '20220301120000', statuscode: '200', mimetype: 'application/pdf' },
    ]);
    expect(positiveFilterCalls).toEqual([
      [
        `digest:${D_WRONG_MIME}`,
        '!statuscode:-',
        '!mimetype:(?i)warc/revisit',
        ...expectedPositiveFilters,
      ],
    ]);
  },
);

it('never lets a heavy mixed digest starve sibling revisits and never excludes mixed EMPTY_BODY_DIGEST (#162)', async () => {
  const D_200 = 'D_SIBLING_OK_0000000000000000001';
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (digFilter.includes(EMPTY_BODY_DIGEST)) {
          // 500 301s + 500 200s = 1,000 rows (already ambiguous in sample, starving D_200).
          return Response.json([
            ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
            ...Array.from({ length: 1000 }, (_, i) => [
              `20200101${String(i).padStart(6, '0')}`,
              url,
              i % 2 === 0 ? '301' : '200',
              'text/html',
              EMPTY_BODY_DIGEST,
            ]),
          ]);
        }
        return Response.json([columns, ['20210101000000', url, '200', 'text/html', D_200]]);
      }
      if (filters.includes('statuscode:200')) return Response.json([]);
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', EMPTY_BODY_DIGEST],
        ['20220302120000', url, '-', 'warc/revisit', D_200],
      ]);
    },
  });

  const result = await history({ status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(result.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220302120000', statuscode: '200', mimetype: 'warc/revisit', digest: D_200 },
  ]);
  // No !digest: exclusion for mixed EMPTY_BODY_DIGEST, and no wasted positive-match query!
  expect(
    http.calls.filter((c) =>
      new URL(c.request.url).searchParams.getAll('filter').some((f) => f.startsWith('!digest:')),
    ),
  ).toHaveLength(0);
  expect(
    http.calls.filter((c) =>
      new URL(c.request.url).searchParams.getAll('filter').includes('!mimetype:(?i)warc/revisit'),
    ),
  ).toHaveLength(0);
});

it('degrades cleanly on transient failure mid-settlement (keeping rescued matches) and propagates cancellation (#162)', async () => {
  const D_HEAVY = 'D_HEAVY_FAIL_0000000000000000001';
  const D_OK = 'D_RESCUED_OK_0000000000000000002';
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (filters.includes('!mimetype:(?i)warc/revisit')) {
          return new Response(null, { status: 429, headers: { 'retry-after': '45' } });
        }
        if (digFilter.includes(D_HEAVY)) {
          return Response.json(buildCappedFollowUpRows(url, '301', 'text/html', D_HEAVY));
        }
        return Response.json([columns, ['20210101000000', url, '200', 'text/html', D_OK]]);
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', D_HEAVY],
        ['20220302120000', url, '-', 'warc/revisit', D_OK],
      ]);
    },
  });

  const degraded = await history({ status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(degraded.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220302120000', statuscode: '200', mimetype: 'warc/revisit', digest: D_OK },
  ]);
  expect(degraded.structuredContent).toMatchObject({
    notice: expect.stringContaining('the digest lookup failed'),
  });
  expect(text(degraded)).toContain('wait 45 seconds');
  expect(
    http.calls.filter((c) =>
      new URL(c.request.url).searchParams.getAll('filter').some((f) => f.startsWith('!digest:')),
    ),
  ).toHaveLength(0);

  // Caller cancellation mid-rescue must propagate RequestCancelled.
  http.reset();
  const ac = new AbortController();
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter && !digFilter.includes(D_HEAVY)) {
        ac.abort(new Error('cancel rescue'));
        throw ac.signal.reason;
      }
      if (digFilter) {
        return Response.json(buildCappedFollowUpRows(url, '301', 'text/html', D_HEAVY));
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', D_HEAVY],
        ['20220302120000', url, '-', 'warc/revisit', D_OK],
      ]);
    },
  });
  const cancelled = await runToolContract(
    iaFindSnapshots,
    { url, mode: 'history', status_filter: '200' },
    { context: { signal: ac.signal } },
  );
  expect(cancelled.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });

  // Transient failure mid-rescue preserves on-page verified rows and does not exclude unsettled heavy digest.
  http.reset();
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const digFilter = filters.find((f) => f.startsWith('digest:'));
      if (digFilter) {
        if (!digFilter.includes(D_HEAVY)) {
          return new Response(null, { status: 429, headers: { 'retry-after': '30' } });
        }
        return Response.json(buildCappedFollowUpRows(url, '301', 'text/html', D_HEAVY));
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', D_HEAVY],
        ['20220302120000', url, '-', 'warc/revisit', D_OK],
        ['20220303120000', url, '200', 'text/html', 'D_ON_PAGE'],
      ]);
    },
  });
  const rescueFailed = await history({ status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(rescueFailed.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220303120000', statuscode: '200', mimetype: 'text/html' },
  ]);
  expect(rescueFailed.structuredContent).toMatchObject({
    notice: expect.stringContaining('the digest lookup failed'),
  });
  expect(text(rescueFailed)).toContain('the digest lookup reached its row limit');
  expect(text(rescueFailed)).toContain('wait 30 seconds');
  expect(
    http.calls.filter((c) =>
      new URL(c.request.url).searchParams.getAll('filter').some((f) => f.startsWith('!digest:')),
    ),
  ).toHaveLength(0);
});

it('verifies candidate matching digests from a capped follow-up via isolated lookup and conflict checks before accepting or caching', async () => {
  // 1) Mixed EMPTY_BODY_DIGEST sharing a capped batch with D_HEAVY (999 x 301 + 1 x 200) must NOT be accepted as 200.
  const D_HEAVY = 'D_HEAVY_CAP_MATCH_00000000000001';
  const cappedWithEmpty = [
    ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
    ...Array.from({ length: 999 }, (_, i) => [
      `20180101${String(Math.floor(i / 60)).padStart(4, '0')}${String(i % 60).padStart(2, '0')}`,
      url,
      '301',
      'text/html',
      D_HEAVY,
    ]),
    ['20200101000000', url, '200', 'text/plain', EMPTY_BODY_DIGEST],
  ];
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const dig = filters.find((f) => f.startsWith('digest:'));
      if (dig) {
        if (filters.includes('statuscode:200')) return Response.json([]);
        if (dig.includes(D_HEAVY)) return Response.json(cappedWithEmpty);
        return Response.json([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20200101000000', url, '200', 'text/plain', EMPTY_BODY_DIGEST],
          ['20210101000000', url, '302', 'text/html', EMPTY_BODY_DIGEST],
        ]);
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', EMPTY_BODY_DIGEST],
        ['20220302120000', url, '-', 'warc/revisit', D_HEAVY],
      ]);
    },
  });
  const emptyMixed = await history({ collapse: 'digest', status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(emptyMixed.structuredContent).snapshots).toEqual([]);
  expect(emptyMixed.structuredContent).toMatchObject({
    notice: expect.stringContaining('1 revisit capture could not be resolved'),
  });

  // 2) Pure D_OK sharing a capped batch with D_HEAVY is settled in Round 0 and NOT re-queried in Round 1.
  http.reset();
  const D_OK = 'D_PURE_200_CAP_MATCH_00000000002';
  let seenExclude = false;
  let round1Requeried = false;
  const cappedWithPure = [
    ...cappedWithEmpty.slice(0, 1000),
    ['20200101000000', url, '200', 'text/plain', D_OK],
  ];
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      const dig = filters.find((f) => f.startsWith('digest:'));
      if (filters.some((f) => f.startsWith('!digest:'))) {
        seenExclude = true;
        return Response.json([
          columns,
          ['20220301120000', url, '-', 'warc/revisit', D_OK],
          ['20220302120000', url, '-', 'warc/revisit', D_OK],
        ]);
      }
      if (dig) {
        if (seenExclude && dig.includes(D_OK)) round1Requeried = true;
        if (filters.includes('statuscode:200')) return Response.json([]);
        if (dig.includes(D_HEAVY)) return Response.json(cappedWithPure);
        return Response.json([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20200101000000', url, '200', 'text/plain', D_OK],
        ]);
      }
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', D_HEAVY],
        ['20220302120000', url, '-', 'warc/revisit', D_OK],
      ]);
    },
  });
  const purePeer = await history({ status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(purePeer.structuredContent).snapshots).toHaveLength(2);
  expect(round1Requeried).toBe(false);

  // 3) Single capped digest (1,000 x 200) runs !statuscode:200 conflict check:
  //    (a) hidden 302 -> proven ambiguous, omitted; (b) 0 conflicts -> proven pure 200, kept!
  const cappedPure200 = buildCappedFollowUpRows(url, '200', 'application/pdf', EMPTY_BODY_DIGEST);
  http.reset();
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      if (filters.includes('!statuscode:200')) {
        return Response.json([
          ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'],
          ['20210501000000', url, '302', 'text/html', EMPTY_BODY_DIGEST],
        ]);
      }
      if (filters.some((f) => f.startsWith('digest:'))) return Response.json(cappedPure200);
      if (filters.includes('statuscode:200')) return Response.json([]);
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', EMPTY_BODY_DIGEST],
      ]);
    },
  });
  const singleMixed = await history({ status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(singleMixed.structuredContent).snapshots).toEqual([]);
  expect(singleMixed.structuredContent).toMatchObject({
    notice: expect.stringContaining('missing or ambiguous original capture metadata'),
  });

  // (b) Single capped pure digest under status_filter + mimetype_filter checks both !statuscode and !mimetype and keeps revisit when clean.
  http.reset();
  const conflictFilters: string[][] = [];
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      if (filters.includes('!mimetype:(?i)warc/revisit')) {
        conflictFilters.push(filters);
        return Response.json([]);
      }
      if (filters.some((f) => f.startsWith('digest:'))) return Response.json(cappedPure200);
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', EMPTY_BODY_DIGEST],
      ]);
    },
  });
  const singlePure = await history({
    status_filter: '200',
    mimetype_filter: 'application/pdf',
  })({});
  expect(iaFindSnapshots.output.parse(singlePure.structuredContent).snapshots).toMatchObject([
    { timestamp: '20220301120000', statuscode: '200', mimetype: 'warc/revisit' },
  ]);
  expect(singlePure.structuredContent).not.toHaveProperty('notice');
  expect(conflictFilters).toEqual([
    [
      `digest:${EMPTY_BODY_DIGEST}`,
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      '!statuscode:200',
    ],
    [
      `digest:${EMPTY_BODY_DIGEST}`,
      '!statuscode:-',
      '!mimetype:(?i)warc/revisit',
      '!mimetype:(?i)application/pdf(?:$|;)',
    ],
  ]);

  // (c) Transient failure during conflict check leaves capped match unresolved (never accepted unverified).
  http.reset();
  http.route({
    match: () => true,
    respond: (request) => {
      const filters = new URL(request.url).searchParams.getAll('filter');
      if (filters.includes('!statuscode:200')) {
        return new Response(null, { status: 429, headers: { 'retry-after': '20' } });
      }
      if (filters.some((f) => f.startsWith('digest:'))) return Response.json(cappedPure200);
      return Response.json([
        columns,
        ['20220301120000', url, '-', 'warc/revisit', EMPTY_BODY_DIGEST],
      ]);
    },
  });
  const conflictFailed = await history({ status_filter: '200' })({});
  expect(iaFindSnapshots.output.parse(conflictFailed.structuredContent).snapshots).toEqual([]);
  expect(conflictFailed.structuredContent).toMatchObject({
    notice: expect.stringContaining(
      'the digest lookup failed; the digest lookup reached its row limit',
    ),
  });
});
