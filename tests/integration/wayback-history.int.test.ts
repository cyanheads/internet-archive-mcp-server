/**
 * @fileoverview Wayback direction, group completeness and replay instrumentation at the HTTP boundary.
 * @module tests/integration/wayback-history.int.test
 */
import '../helpers/immediate-wayback.js';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { initWaybackService } from '@/services/wayback/wayback-service.js';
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

it('does not exclude a digest from a capped lookup and restores the original in the same year', async () => {
  http.route({
    match: () => true,
    respond: (request) => {
      const q = new URL(request.url).searchParams;
      if (!q.has('collapse')) return Response.json([columns, ...Array(1000).fill(redirect)]);
      return Response.json([
        columns,
        q.get('filter') === 'statuscode:200'
          ? ['20200201100000', url, '200', 'text/html', 'REDIRECT']
          : leading,
      ]);
    },
  });
  const result = await history({ status_filter: '200', collapse: 'timestamp:4' })({});
  expect(result.structuredContent).toMatchObject({ snapshots: [{ timestamp: '20200201100000' }] });
  expect(text(result)).toContain('20200201100000');
  expect(http.calls).toHaveLength(3);
  expect(new URL(http.calls[2]!.request.url).searchParams.getAll('filter')).toEqual([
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
