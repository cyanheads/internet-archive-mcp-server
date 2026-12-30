/**
 * @fileoverview Tests for the ia_find_snapshots tool.
 * @module tests/tools/ia-find-snapshots.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import type { CallDeadline } from '@/services/call-deadline.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

/** Every text block of the assembled result. */
const contentText = (result: ToolResult): string =>
  result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

// Mock the wayback service so no real HTTP calls are made; its pure helpers stay real.
vi.mock('@/services/wayback/wayback-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/wayback/wayback-service.js')>()),
  getWaybackService: vi.fn(),
}));

import { getWaybackService } from '@/services/wayback/wayback-service.js';

const mockService = {
  findClosest: vi.fn(),
  fetchHistory: vi.fn(),
};

/** The call deadline the handler starts and passes on: 55 s at the default 30 s request timeout. */
const CALL_DEADLINE = expect.objectContaining({ budgetSeconds: 55, requestTimeoutMs: 30_000 });

beforeEach(() => {
  vi.clearAllMocks();
  (getWaybackService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
});

describe('iaFindSnapshots', () => {
  describe('mode: closest', () => {
    it.each(['from', 'to', 'status_filter', 'mimetype_filter', 'collapse', 'resume_key'] as const)(
      'names %s alone when the other history fields are unset (#101)',
      async (field) => {
        mockService.findClosest.mockResolvedValue({
          snapshotUrl: 'https://web.archive.org/web/20150601000000/https://example.com',
          timestamp: '20150601000000',
        });
        const fields = {
          from: 'nonsense',
          to: 'nonsense',
          status_filter: '404',
          mimetype_filter: 'unk',
          collapse: 'digest',
          resume_key: 'private',
        };
        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'closest',
          [field]: fields[field],
        });
        const notice = `Closest mode ignores ${field}. Use history mode to apply it.`;
        expect(result.structuredContent).toMatchObject({ notice });
        expect(contentText(result)).toContain(notice);
        expect(mockService.fetchHistory).not.toHaveBeenCalled();
      },
    );

    it('surfaces the service fallback notice alone and joins it with ignored-field notices (#111)', async () => {
      const fallback =
        'The Wayback replay did not return a capture, so this lookup fell back to the Availability API (and CDX), which prefers 2xx captures; a nearer non-2xx capture may exist.';
      mockService.findClosest.mockResolvedValue({
        snapshotUrl: 'https://web.archive.org/web/20150601000000/https://example.com',
        timestamp: '20150601000000',
        status: '200',
        notice: fallback,
      });

      const alone = await runToolContract(iaFindSnapshots, {
        url: 'example.com',
        mode: 'closest',
        timestamp: '20150601',
      });
      expect(alone.structuredContent).toMatchObject({ notice: fallback });
      expect(contentText(alone)).toContain(fallback);

      const joined = await runToolContract(iaFindSnapshots, {
        url: 'example.com',
        mode: 'closest',
        timestamp: '20150601',
        from: '2014',
      });
      const expected = `Closest mode ignores from. Use history mode to apply it. ${fallback}`;
      expect(joined.structuredContent).toMatchObject({ notice: expected });
      expect(contentText(joined)).toContain(expected);
    });

    it('returns a single snapshot for a valid closest lookup', async () => {
      mockService.findClosest.mockResolvedValue({
        snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
        timestamp: '20200101120000',
        status: '200',
      });

      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const input = iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'closest',
        timestamp: '20200101',
      });
      const result = await iaFindSnapshots.handler(input, ctx);

      expect(result.snapshots).toHaveLength(1);
      expect(result.snapshots[0]?.timestamp).toBe('20200101120000');
      expect(result.snapshots[0]?.replay_url).toBe(
        'https://web.archive.org/web/20200101120000/https://example.com',
      );
      expect(result.snapshots[0]?.statuscode).toBe('200');
      expect(result.resume_key).toBeUndefined();
    });

    it.each([
      ['omitted', undefined],
      ['empty', ''],
      ['whitespace-only', '   '],
    ])(
      'returns the latest capture on both surfaces when the timestamp is %s, looking it up with none',
      async (_label, timestamp) => {
        const replayUrl =
          'https://web.archive.org/web/20260515165835/https://www.parliament.uk/robots.txt';
        mockService.findClosest.mockResolvedValue({
          snapshotUrl: replayUrl,
          timestamp: '20260515165835',
          status: '200',
        });

        const result = await runToolContract(iaFindSnapshots, {
          url: 'https://www.parliament.uk/robots.txt',
          mode: 'closest',
          ...(timestamp !== undefined && { timestamp }),
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          snapshots: [{ timestamp: '20260515165835', replay_url: replayUrl, statuscode: '200' }],
        });
        const text = contentText(result);
        expect(text).toContain('## 20260515165835');
        expect(text).toContain(`**Replay URL:** [${replayUrl}](<${replayUrl}>)`);
        expect(mockService.findClosest).toHaveBeenCalledWith(
          'https://www.parliament.uk/robots.txt',
          undefined,
          expect.anything(),
          CALL_DEADLINE,
        );
      },
    );

    it('declares no missing_timestamp, which a blank timestamp no longer raises', () => {
      expect(iaFindSnapshots.errors?.map((e) => e.reason)).not.toContain('missing_timestamp');
    });

    it('propagates no_snapshot_available from the service (empty archived_snapshots)', async () => {
      const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
      mockService.findClosest.mockRejectedValue(
        notFound('No snapshot available for https://example.com near 20200101.', {
          reason: 'no_snapshot_available',
        }),
      );

      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const input = iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'closest',
        timestamp: '20200101',
      });

      await expect(iaFindSnapshots.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_snapshot_available' },
      });
      expect(mockService.findClosest).toHaveBeenCalledWith(
        'https://example.com',
        '20200101',
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    it.each([
      ['an ISO date', '2020-06-15', '20200615'],
      ['an ISO UTC date-time', ' 2020-06-15T12:34:56Z ', '20200615123456'],
      ['a 3-digit prefix', '201', '201'],
    ])('looks up %s as its digit timestamp', async (_label, timestamp, digits) => {
      mockService.findClosest.mockResolvedValue({
        snapshotUrl: 'https://web.archive.org/web/20200615000000/https://www.nasa.gov/',
        timestamp: '20200615000000',
        status: '200',
      });

      const result = await runToolContract(iaFindSnapshots, {
        url: 'https://www.nasa.gov/',
        mode: 'closest',
        timestamp,
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.findClosest).toHaveBeenCalledWith(
        'https://www.nasa.gov/',
        digits,
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    it.each([
      ['a month name', 'January 2015'],
      ['an impossible month', '20151345'],
      ['15 digits', '201506150527291'],
      ['a UTC offset', '2020-06-15T12:34:56+02:00'],
    ])(
      'rejects %s as invalid_timestamp naming timestamp on both surfaces, without a lookup',
      async (_label, timestamp) => {
        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'closest',
          timestamp,
        });

        const recovery = iaFindSnapshots.errors?.find(
          (e) => e.reason === 'invalid_timestamp',
        )?.recovery;
        expect(recovery).toBeDefined();
        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: unknown }).error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringMatching(/^timestamp .*1–14 digits.*ISO 8601/),
          data: { reason: 'invalid_timestamp', field: 'timestamp', recovery: { hint: recovery } },
        });
        const text = contentText(result);
        expect(text).toContain(`Recovery: ${recovery}`);
        expect(text).toContain('(reason invalid_timestamp');
        expect(mockService.findClosest).not.toHaveBeenCalled();
      },
    );

    it('does not read from or to, which only history mode uses', async () => {
      mockService.findClosest.mockResolvedValue({
        snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
        timestamp: '20200101120000',
        status: '200',
      });

      const result = await runToolContract(iaFindSnapshots, {
        url: 'example.com',
        mode: 'closest',
        timestamp: '20200101',
        from: 'January 2015',
        to: '2015/12/31',
      });

      expect(result.isError).toBeFalsy();
    });

    it('propagates a service-thrown availability_unavailable unchanged', async () => {
      const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
      const unavailable = serviceUnavailable('Wayback Availability API returned HTTP 503.', {
        reason: 'availability_unavailable',
      });
      mockService.findClosest.mockRejectedValue(unavailable);

      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const input = iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'closest',
        timestamp: '20200101',
      });

      await expect(iaFindSnapshots.handler(input, ctx)).rejects.toBe(unavailable);
    });

    it('binds the deadline to the caller’s signal, so once the caller cancels it neither refuses a request nor claims a failure', async () => {
      vi.useFakeTimers();
      try {
        mockService.findClosest.mockResolvedValue({
          snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
          timestamp: '20200101120000',
          status: '200',
        });
        const caller = new AbortController();

        await runToolContract(
          iaFindSnapshots,
          { url: 'https://example.com', mode: 'closest', timestamp: '20200101' },
          { context: { signal: caller.signal } },
        );
        const deadline = mockService.findClosest.mock.calls[0]?.[3] as CallDeadline;
        const expiry = timeout('Deadline exceeded.', { reason: 'retry_deadline_exceeded' });
        vi.advanceTimersByTime(55_000);

        expect(() => deadline.assertTimeLeft()).toThrow(/call deadline ran out/);
        expect(deadline.isExpiry(expiry)).toBe(true);
        caller.abort();
        expect(() => deadline.assertTimeLeft()).not.toThrow();
        expect(deadline.isExpiry(expiry)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('mode: history', () => {
    it('returns CDX records with replay URLs', async () => {
      mockService.fetchHistory.mockResolvedValue({
        records: [
          {
            timestamp: '20200601120000',
            statuscode: '200',
            mimetype: 'text/html',
            original: 'https://example.com/',
            digest: 'ABCDEF1234',
          },
        ],
      });

      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const input = iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'history',
      });
      const result = await iaFindSnapshots.handler(input, ctx);

      expect(result.snapshots).toHaveLength(1);
      expect(result.snapshots[0]?.timestamp).toBe('20200601120000');
      expect(result.snapshots[0]?.replay_url).toContain('20200601120000');
      expect(result.snapshots[0]?.statuscode).toBe('200');
      expect(result.snapshots[0]?.mimetype).toBe('text/html');
      expect(result.resume_key).toBeUndefined();
    });

    it('includes resume_key in output when service returns one', async () => {
      mockService.fetchHistory.mockResolvedValue({
        records: [
          {
            timestamp: '20200601120000',
            statuscode: '200',
            mimetype: 'text/html',
            original: 'https://example.com/',
            digest: 'XYZ',
          },
        ],
        resumeKey: 'abc123resumekey',
      });

      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const input = iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'history',
      });
      const result = await iaFindSnapshots.handler(input, ctx);

      expect(result.resume_key).toBe('abc123resumekey');
    });

    it('renders a page of captures on both surfaces block for block', async () => {
      mockService.fetchHistory.mockResolvedValue({
        records: [
          {
            timestamp: '20200601120000',
            statuscode: '200',
            mimetype: 'text/html',
            original: 'https://example.com/',
            digest: 'ABCDEF1234',
            length: '481',
          },
          {
            timestamp: '20200602120000',
            statuscode: '301',
            mimetype: 'text/html',
            original: 'https://example.com/',
            digest: 'GHIJ5678',
          },
        ],
        resumeKey: 'ia-history-v1/key',
      });

      const result = await runToolContract(iaFindSnapshots, {
        url: 'example.com',
        mode: 'history',
        limit: 2,
      });

      const first = 'https://web.archive.org/web/20200601120000/https://example.com/';
      const second = 'https://web.archive.org/web/20200602120000/https://example.com/';
      const guidance =
        "This page holds 2 captures, the limit. Pass this response's resume_key as resume_key for the next page.";
      expect(result.structuredContent).toEqual({
        snapshots: [
          {
            timestamp: '20200601120000',
            replay_url: first,
            statuscode: '200',
            mimetype: 'text/html',
            original_url: 'https://example.com/',
            digest: 'ABCDEF1234',
            length: '481',
          },
          {
            timestamp: '20200602120000',
            replay_url: second,
            statuscode: '301',
            mimetype: 'text/html',
            original_url: 'https://example.com/',
            digest: 'GHIJ5678',
          },
        ],
        resume_key: 'ia-history-v1/key',
        truncated: true,
        shown: 2,
        cap: 2,
        notice: guidance,
      });
      expect(result.content).toEqual([
        {
          type: 'text',
          text: [
            '## 20200601120000',
            `**Replay URL:** [${first}](<${first}>)`,
            '**Status:** 200',
            '**MIME:** text/html',
            '**Original URL:** [https://example.com/](<https://example.com/>)',
            '**Digest:** ABCDEF1234',
            '**Record Length:** 481',
            '',
            '## 20200602120000',
            `**Replay URL:** [${second}](<${second}>)`,
            '**Status:** 301',
            '**MIME:** text/html',
            '**Original URL:** [https://example.com/](<https://example.com/>)',
            '**Digest:** GHIJ5678',
            '',
            '---',
            '**Resume Key:** ia-history-v1/key _(pass as resume_key to get the next page)_',
          ].join('\n'),
        },
        {
          type: 'text',
          text: `\n\n**truncated:** true\n**shown:** 2\n**cap:** 2\n> ${guidance}`,
        },
      ]);
    });

    describe('a page CDX lists no rows for', () => {
      /** The service's own continuation notice, as it reports one. */
      const OMISSION = 'SERVICE CONTINUATION NOTICE.';

      it.each([
        [
          'no from, to, or status_filter',
          { url: 'https://no-snapshots.example.com' },
          { records: [] },
          'The Wayback Machine lists no captures of this URL.',
        ],
        [
          'from, to, and status_filter',
          { url: 'iana.org/domains/reserved', from: '2015', to: '2015', status_filter: '301' },
          { records: [] },
          'No captures of this URL match from "2015", to "2015", status_filter "301"; widen from and to, or remove status_filter.',
        ],
        [
          'an ISO from alone, quoted as sent to CDX',
          { url: 'example.com', from: '2015-06-15' },
          { records: [] },
          'No captures of this URL match from "20150615"; widen from.',
        ],
        [
          'to alone',
          { url: 'example.com', to: '2015-06-15T12:34:56Z' },
          { records: [] },
          'No captures of this URL match to "20150615123456"; widen to.',
        ],
        [
          'status_filter alone',
          { url: 'example.com', status_filter: '404' },
          { records: [] },
          'No captures of this URL match status_filter "404"; remove status_filter.',
        ],
        [
          'a reversed range',
          { url: 'example.com', from: '20160101', to: '20150101' },
          { records: [] },
          'No captures of this URL match from "20160101", to "20150101"; from is after to, so swap them or correct one.',
        ],
        [
          'a reversed range with status_filter and mimetype_filter, still naming both',
          {
            url: 'example.com',
            from: '2025',
            to: '2020',
            status_filter: '200',
            mimetype_filter: 'Text/HTML',
          },
          { records: [] },
          'No captures of this URL match from "2025", to "2020", status_filter "200", mimetype_filter "text/html"; from is after to, so swap them or correct one.',
        ],
        [
          'a reversed range under a prefix',
          { url: 'example.com/*', from: '2025', to: '2020' },
          { records: [] },
          'No captures under this prefix match from "2025", to "2020"; from is after to, so swap them or correct one.',
        ],
        [
          'a reversed range sent with a CDX key, which keeps the resume_key notice',
          { url: 'example.com', resume_key: 'RAW', from: '2025', to: '2020' },
          { records: [], notice: OMISSION },
          `No captures remain past this resume_key. ${OMISSION}`,
        ],
        [
          'status_filter and mimetype_filter under a prefix, quoting the media type as sent',
          { url: 'www.w3.org/WAI/*', status_filter: '200', mimetype_filter: 'Application/PDF' },
          { records: [] },
          'No captures under this prefix match status_filter "200", mimetype_filter "application/pdf"; remove status_filter, or remove mimetype_filter.',
        ],
        [
          'from and mimetype_filter',
          { url: 'example.com', from: '2015', mimetype_filter: 'unk' },
          { records: [] },
          'No captures of this URL match from "2015", mimetype_filter "unk"; widen from, or remove mimetype_filter.',
        ],
        [
          'a url ending in *',
          { url: 'example.com/_a_[b]*' },
          { records: [] },
          'No URL under this prefix has captures.',
        ],
        [
          'a url ending in * with filters',
          { url: 'example.com/*', from: '2015', status_filter: '200' },
          { records: [] },
          'No captures under this prefix match from "2015", status_filter "200"; widen from, or remove status_filter.',
        ],
        [
          'a domain wildcard',
          { url: '*.example.com' },
          { records: [] },
          'No URL under this domain has captures.',
        ],
        [
          'a * inside the url, which CDX matches literally',
          { url: 'example.com/a*b' },
          { records: [] },
          'The Wayback Machine lists no captures of this URL.',
        ],
        [
          'a server cursor whose range emptied',
          { url: 'example.com', resume_key: 'ia-history-v1/key' },
          { records: [] },
          'No captures remain past this resume_key.',
        ],
        [
          'a CDX key whose next page is empty, joining the service notice',
          { url: 'example.com/*', resume_key: 'RAW', from: '2015' },
          { records: [], notice: OMISSION },
          `No captures remain past this resume_key. ${OMISSION}`,
        ],
      ])(
        'returns an empty list and one notice on both surfaces for %s',
        async (_label, input, page, notice) => {
          mockService.fetchHistory.mockResolvedValue(page);

          const result = await runToolContract(iaFindSnapshots, { mode: 'history', ...input });

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toEqual({ snapshots: [], notice });
          expect(result.content).toEqual([
            { type: 'text', text: '**0 snapshots**\n' },
            { type: 'text', text: `\n\n> ${notice}` },
          ]);
          expect(notice).not.toContain(input.url);
          expect(mockService.fetchHistory).toHaveBeenCalledTimes(1);
        },
      );

      describe('an inverted from/to range (#91)', () => {
        it.each([
          ['2025', '2020', '2025', '2020', true],
          ['2016', '20151231235959', '2016', '20151231235959', true],
          ['20160101000000', '2015', '20160101000000', '2015', true],
          ['20150615120000', '20150615115959', '20150615120000', '20150615115959', true],
          ['2015-07', '2015-06-30T23:59:59Z', '201507', '20150630235959', true],
          ['2016-01-01', '20150101', '20160101', '20150101', true],
          ['2015', '2015', '2015', '2015', false],
          ['20150615120000', '20150615120000', '20150615120000', '20150615120000', false],
          ['2015', '20151231235959', '2015', '20151231235959', false],
          ['2014-12-31T23:59:59Z', '2015', '20141231235959', '2015', false],
          ['2015-06', '2015', '201506', '2015', false],
          ['20150615', '2015', '20150615', '2015', false],
          ['201', '2015', '201', '2015', false],
          ['2015', '2015-06', '2015', '201506', false],
        ])(
          'from %j, to %j (sent as %s, %s), inverted: %s',
          async (from, to, cdxFrom, cdxTo, inverted) => {
            mockService.fetchHistory.mockResolvedValue({ records: [] });

            const result = await runToolContract(iaFindSnapshots, {
              url: 'example.com',
              mode: 'history',
              from,
              to,
            });

            const notice = `No captures of this URL match from "${cdxFrom}", to "${cdxTo}"; ${inverted ? 'from is after to, so swap them or correct one' : 'widen from and to'}.`;
            expect(result.structuredContent).toEqual({ snapshots: [], notice });
            expect(result.content).toEqual([
              { type: 'text', text: '**0 snapshots**\n' },
              { type: 'text', text: `\n\n> ${notice}` },
            ]);
            expect(mockService.fetchHistory).toHaveBeenCalledOnce();
            expect(mockService.fetchHistory).toHaveBeenCalledWith(
              expect.objectContaining({ from: cdxFrom, to: cdxTo }),
              expect.anything(),
              CALL_DEADLINE,
            );
          },
        );

        it('rejects a bound no date begins with before any query, naming no inverted range', async () => {
          const result = await runToolContract(iaFindSnapshots, {
            url: 'example.com',
            mode: 'history',
            from: '2025',
            to: '20152',
          });

          expect((result.structuredContent as { error: unknown }).error).toMatchObject({
            data: { reason: 'invalid_timestamp', field: 'to' },
          });
          expect(contentText(result)).not.toContain('swap');
          expect(mockService.fetchHistory).not.toHaveBeenCalled();
        });
      });

      it('returns the resume_key CDX sent with a page holding no rows, with a rule under the count', async () => {
        mockService.fetchHistory.mockResolvedValue({
          records: [],
          resumeKey: 'eJxLzs_VSa1I',
          notice: OMISSION,
        });

        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com/*',
          mode: 'history',
          status_filter: '301',
        });

        const notice = `This page holds no captures; pass this response's resume_key as resume_key for the next page. ${OMISSION}`;
        expect(result.structuredContent).toEqual({
          snapshots: [],
          resume_key: 'eJxLzs_VSa1I',
          notice,
        });
        expect(result.content).toEqual([
          {
            type: 'text',
            text: '**0 snapshots**\n\n---\n**Resume Key:** eJxLzs_VSa1I _(pass as resume_key to get the next page)_',
          },
          { type: 'text', text: `\n\n> ${notice}` },
        ]);
      });

      it('returns the next resume_key CDX sent with an empty page a resume_key reached, saying the next page may hold captures', async () => {
        mockService.fetchHistory.mockResolvedValue({
          records: [],
          resumeKey: 'K2',
          notice: OMISSION,
        });

        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com/*',
          mode: 'history',
          resume_key: 'K1',
        });

        const notice = `This page holds no captures; pass this response's resume_key as resume_key for the next page. ${OMISSION}`;
        expect(result.structuredContent).toEqual({ snapshots: [], resume_key: 'K2', notice });
        expect(result.content).toEqual([
          {
            type: 'text',
            text: '**0 snapshots**\n\n---\n**Resume Key:** K2 _(pass as resume_key to get the next page)_',
          },
          { type: 'text', text: `\n\n> ${notice}` },
        ]);
      });
    });

    const oneRecord = {
      records: [
        {
          timestamp: '20150105000000',
          statuscode: '200',
          mimetype: 'text/html',
          original: 'https://example.com/',
          digest: 'X',
        },
      ],
    };

    it.each([
      ['ISO dates', '2015-01-01', '2015-02-01', '20150101', '20150201'],
      [
        'ISO date-times',
        '2015-01-01T00:00Z',
        '2015-02-01T23:59:59Z',
        '201501010000',
        '20150201235959',
      ],
      ['3-digit prefixes', '201', '201', '201', '201'],
      ['an 8-digit from and a year to', '20150615', '2015', '20150615', '2015'],
      ['a reversed range', '20160101', '20150101', '20160101', '20150101'],
    ])('sends %s to CDX as their digit timestamps', async (_label, from, to, cdxFrom, cdxTo) => {
      mockService.fetchHistory.mockResolvedValue(oneRecord);

      const result = await runToolContract(iaFindSnapshots, {
        url: 'example.com',
        mode: 'history',
        from,
        to,
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.fetchHistory).toHaveBeenCalledWith(
        expect.objectContaining({ from: cdxFrom, to: cdxTo }),
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    it.each([
      ['from', 'January 2015'],
      ['from', '2015/01/01'],
      ['to', '20151345'],
      ['to', '2015-06-15T12:34:56+02:00'],
    ] as const)(
      'rejects %s %s as invalid_timestamp naming that field, without a CDX query',
      async (field, value) => {
        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'history',
          [field]: value,
        });

        expect((result.structuredContent as { error: unknown }).error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringMatching(new RegExp(`^${field} `)),
          data: { reason: 'invalid_timestamp', field },
        });
        expect(contentText(result)).toContain('(reason invalid_timestamp');
        expect(mockService.fetchHistory).not.toHaveBeenCalled();
      },
    );

    it('does not read timestamp, which only closest mode uses', async () => {
      mockService.fetchHistory.mockResolvedValue(oneRecord);

      const result = await runToolContract(iaFindSnapshots, {
        url: 'example.com',
        mode: 'history',
        timestamp: 'January 2015',
      });

      expect(result.isError).toBeFalsy();
    });

    it.each([
      [
        'a calendar URL',
        'https://web.archive.org/web/2*/http://abcnews.go.com/Technology/wireStory/plastic-surgery-clinics-hacked-25000-photos-data-online-47728631',
      ],
      ['an archive.org/web URL', 'https://archive.org/web/20241231012939/https://digital.ucd.ie/'],
    ])('lists the captures of %s itself, unchanged', async (_label, url) => {
      mockService.fetchHistory.mockResolvedValue(oneRecord);

      const result = await runToolContract(iaFindSnapshots, { url, mode: 'history' });

      expect(result.isError).toBeFalsy();
      expect(mockService.fetchHistory).toHaveBeenCalledWith(
        expect.objectContaining({ url }),
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    it('passes collapse="" as undefined to service, which applies its timestamp:8 default', async () => {
      mockService.fetchHistory.mockResolvedValue({
        records: [
          {
            timestamp: '20200601120000',
            statuscode: '200',
            mimetype: 'text/html',
            original: 'https://example.com/',
            digest: 'X',
          },
        ],
      });

      const ctx = createMockContext({ errors: iaFindSnapshots.errors });
      const input = iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'history',
        collapse: '',
      });
      await iaFindSnapshots.handler(input, ctx);

      expect(mockService.fetchHistory).toHaveBeenCalledWith(
        expect.objectContaining({ collapse: undefined }),
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    describe('collapse keys (#69)', () => {
      it('keeps a padded collapse key after argument repair', async () => {
        mockService.fetchHistory.mockResolvedValue(oneRecord);
        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'history',
          collapse: 'digest ',
        });

        expect(result.isError).toBeFalsy();
        expect(mockService.fetchHistory).toHaveBeenCalledWith(
          expect.objectContaining({ collapse: 'digest' }),
          expect.anything(),
          CALL_DEADLINE,
        );
      });

      it.each([
        'timestamp:0',
        'timestamp:8',
        'timestamp:14',
        'timestamp:20',
        'timestamp:99',
        'digest',
        'urlkey',
      ])('passes collapse %s to the service as given', async (collapse) => {
        mockService.fetchHistory.mockResolvedValue(oneRecord);

        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'history',
          collapse,
        });

        expect(result.isError).toBeFalsy();
        expect(mockService.fetchHistory).toHaveBeenCalledWith(
          expect.objectContaining({ collapse }),
          expect.anything(),
          CALL_DEADLINE,
        );
      });

      it.each([
        'Digest',
        'DIGEST',
        'urlKey',
        'original',
        'timestamp',
        'timestamp:',
        'timestamp:100',
        'timestamp:8,digest',
      ])('rejects collapse %j at the schema, before any lookup', async (collapse) => {
        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'history',
          collapse,
        });

        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
        });
        expect(contentText(result)).toContain('collapse');
        expect(mockService.fetchHistory).not.toHaveBeenCalled();
      });

      it('describes what every accepted collapse value lists and the prefix url form', () => {
        const collapse = iaFindSnapshots.input.shape.collapse.description ?? '';

        expect(collapse).not.toContain('1–14');
        for (const named of [
          '"timestamp:0" lists only the first capture in range',
          'an N above 14 reads as 14',
          '"digest" keys on content',
          '"urlkey" lists one row per URL',
          'status_filter applies before the collapse',
        ])
          expect(collapse).toContain(named);
        expect(iaFindSnapshots.input.shape.url.description).toContain('a url ending in "*"');
        expect(iaFindSnapshots.description).toContain('"digest"');
      });
    });

    describe('mimetype_filter (#81)', () => {
      /** A media type of 255 characters, the longest accepted. */
      const LONGEST = `${'a'.repeat(127)}/${'b'.repeat(127)}`;

      it.each([
        ['application/pdf', 'application/pdf', 'application/pdf'],
        ['Application/PDF', 'Application/PDF', 'application/pdf'],
        ['leading whitespace', ' application/pdf', 'application/pdf'],
        ['a trailing line break', 'application/pdf\n', 'application/pdf'],
        ['image/svg+xml', 'image/svg+xml', 'image/svg+xml'],
        ['application/vnd.ms-excel', 'application/vnd.ms-excel', 'application/vnd.ms-excel'],
        ['unk', 'unk', 'unk'],
        ['UNK', 'UNK', 'unk'],
        ['warc/revisit', 'warc/revisit', 'warc/revisit'],
        ['255 characters', LONGEST, LONGEST],
      ])('sends %s to the service lowercased', async (_label, mimetype_filter, sent) => {
        mockService.fetchHistory.mockResolvedValue(oneRecord);

        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com/*',
          mode: 'history',
          mimetype_filter,
        });

        expect(result.isError).toBeFalsy();
        expect(mockService.fetchHistory).toHaveBeenCalledWith(
          expect.objectContaining({ mimetypeFilter: sent }),
          expect.anything(),
          CALL_DEADLINE,
        );
      });

      it.each([
        ['blank', { mimetype_filter: '' }],
        ['omitted', {}],
      ])('sends no mimetype filter when mimetype_filter is %s', async (_label, rest) => {
        mockService.fetchHistory.mockResolvedValue(oneRecord);

        await runToolContract(iaFindSnapshots, { url: 'example.com', mode: 'history', ...rest });

        expect(mockService.fetchHistory).toHaveBeenCalledWith(
          expect.objectContaining({ mimetypeFilter: undefined }),
          expect.anything(),
          CALL_DEADLINE,
        );
      });

      it.each([
        ['no "/"', 'pdf'],
        ['a type alone', 'application'],
        ['an empty subtype', 'application/'],
        ['an empty type', '/pdf'],
        ['a parameter', 'application/pdf;charset=utf-8'],
        ['a wildcard subtype', 'application/*'],
        ['a second "/"', 'text/html/x'],
        ['inner whitespace', 'application/ pdf'],
        ['256 characters', `${LONGEST}b`],
      ])('rejects %s at the schema, before any lookup', async (_label, mimetype_filter) => {
        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'history',
          mimetype_filter,
        });

        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
        });
        expect(contentText(result)).toMatch(
          /mimetype_filter: (?:Invalid string: must match pattern|Too big: expected string to have <=255 characters)/,
        );
        expect(mockService.fetchHistory).not.toHaveBeenCalled();
      });

      it('is read in history mode only', async () => {
        mockService.findClosest.mockResolvedValue({
          snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
          timestamp: '20200101120000',
          status: '200',
        });

        const result = await runToolContract(iaFindSnapshots, {
          url: 'example.com',
          mode: 'closest',
          mimetype_filter: 'application/pdf',
        });

        expect(result.isError).toBeFalsy();
        expect(mockService.findClosest).toHaveBeenCalledWith(
          'example.com',
          undefined,
          expect.anything(),
          CALL_DEADLINE,
        );
      });

      it('describes revisit resolution on exact URLs, direct warc/revisit matching, and original-only urlkey/wildcard filtering', () => {
        const described = iaFindSnapshots.input.shape.mimetype_filter.description ?? '';

        expect(described).toContain('history mode only');
        expect(described).toContain('"warc/revisit"');
        expect(described).toContain('"unk"');
        expect(described).toContain('original captures only');
        expect(iaFindSnapshots.input.shape.status_filter.description).toContain('"warc/revisit"');
        expect(iaFindSnapshots.input.shape.status_filter.description).toContain(
          'original captures only',
        );
        expect(iaFindSnapshots.input.shape.collapse.description).toContain(
          'original captures only',
        );
        expect(
          iaFindSnapshots.output.shape.snapshots.element.shape.statuscode.description,
        ).toContain('resolved status code');
      });

      it('advertises a JSON Schema pattern that accepts what the server accepts', () => {
        /** Every `pattern` under mimetype_filter in the input's JSON Schema, as a client reads it. */
        const patterns: string[] = [];
        const collect = (node: unknown): void => {
          if (!node || typeof node !== 'object') return;
          for (const [key, value] of Object.entries(node)) {
            if (key === 'pattern' && typeof value === 'string') patterns.push(value);
            else collect(value);
          }
        };
        const schema = z.toJSONSchema(iaFindSnapshots.input, { io: 'input' }) as {
          properties: Record<string, unknown>;
        };
        collect(schema.properties.mimetype_filter);

        expect(patterns).toHaveLength(1);
        const advertised = new RegExp(patterns[0] as string);
        for (const value of ['application/pdf', 'Application/PDF', 'unk', 'UNK', 'Unk']) {
          expect(advertised.test(value), value).toBe(true);
        }
        for (const value of ['pdf', 'application/', 'unknown', 'application/pdf;charset=utf-8']) {
          expect(advertised.test(value), value).toBe(false);
        }
      });
    });
  });

  describe('a Wayback capture URL as url (#59)', () => {
    const ORIGINAL = 'https://digital.ucd.ie/';
    const CAPTURE = `https://web.archive.org/web/20241231012939/${ORIGINAL}`;
    const errorOf = (result: ToolResult) => (result.structuredContent as { error: unknown }).error;

    it.each([
      ['omitted', {}],
      ['blank', { timestamp: ' ' }],
      ['its own digits as an ISO date-time', { timestamp: '2024-12-31T01:29:39Z' }],
    ])(
      'closest mode looks up the original URL at the URL’s timestamp when timestamp is %s',
      async (_label, rest) => {
        mockService.findClosest.mockResolvedValue({
          snapshotUrl: CAPTURE,
          timestamp: '20241231012939',
          status: '200',
        });

        const result = await runToolContract(iaFindSnapshots, {
          url: CAPTURE,
          mode: 'closest',
          ...rest,
        });

        expect(result.isError).toBeFalsy();
        expect(mockService.findClosest).toHaveBeenCalledWith(
          ORIGINAL,
          '20241231012939',
          expect.anything(),
          CALL_DEADLINE,
        );
      },
    );

    it('closest mode fails a timestamp naming a different capture as ambiguous_timestamp on both surfaces, without a lookup', async () => {
      const result = await runToolContract(iaFindSnapshots, {
        url: CAPTURE,
        mode: 'closest',
        timestamp: '2024',
      });

      const recovery = iaFindSnapshots.errors?.find(
        (e) => e.reason === 'ambiguous_timestamp',
      )?.recovery;
      expect(recovery).toBeDefined();
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining(ORIGINAL),
        data: { reason: 'ambiguous_timestamp', recovery: { hint: recovery } },
      });
      const text = contentText(result);
      expect(text).toContain(`Recovery: ${recovery}`);
      expect(text).toContain('(reason ambiguous_timestamp');
      expect(mockService.findClosest).not.toHaveBeenCalled();
    });

    it('history mode lists the original URL’s captures, reading neither the URL’s timestamp nor timestamp', async () => {
      mockService.fetchHistory.mockResolvedValue({
        records: [
          {
            timestamp: '20200601120000',
            statuscode: '200',
            original: 'http://example.com/other',
            digest: 'X',
          },
        ],
      });

      const result = await runToolContract(iaFindSnapshots, {
        url: CAPTURE,
        mode: 'history',
        timestamp: '2015',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.fetchHistory).toHaveBeenCalledWith(
        expect.objectContaining({ url: ORIGINAL, from: undefined, to: undefined }),
        expect.anything(),
        CALL_DEADLINE,
      );
      expect(result.structuredContent).toMatchObject({
        snapshots: [
          { replay_url: 'https://web.archive.org/web/20200601120000/http://example.com/other' },
        ],
        notice: 'History mode ignores timestamp. Set the date range with from and to.',
      });
    });

    it('history mode answers an original URL with no captures with an empty list', async () => {
      mockService.fetchHistory.mockResolvedValue({ records: [] });

      const result = await runToolContract(iaFindSnapshots, { url: CAPTURE, mode: 'history' });

      expect(result.structuredContent).toEqual({
        snapshots: [],
        notice: 'The Wayback Machine lists no captures of this URL.',
      });
      expect(mockService.fetchHistory).toHaveBeenCalledWith(
        expect.objectContaining({ url: ORIGINAL }),
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    it.each(['closest', 'history'] as const)(
      '%s mode fails a capture URL’s impossible timestamp as invalid_timestamp naming url, without a request',
      async (mode) => {
        const result = await runToolContract(iaFindSnapshots, {
          url: `https://web.archive.org/web/20241399/${ORIGINAL}`,
          mode,
        });

        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('20241399'),
          data: {
            reason: 'invalid_timestamp',
            field: 'url',
            recovery: { hint: expect.stringContaining('/web/') },
          },
        });
        expect(contentText(result)).toMatch(/^Recovery: .*\/web\//m);
        expect(mockService.findClosest).not.toHaveBeenCalled();
        expect(mockService.fetchHistory).not.toHaveBeenCalled();
      },
    );
  });

  describe('a wildcard url (#89)', () => {
    const errorOf = (result: ToolResult) => (result.structuredContent as { error: unknown }).error;
    const recovery = iaFindSnapshots.errors?.find((e) => e.reason === 'wildcard_url')?.recovery;

    it('declares wildcard_url as a ValidationError warning whose recovery routes through history mode', () => {
      expect(iaFindSnapshots.errors?.find((e) => e.reason === 'wildcard_url')).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        severity: 'warning',
        recovery: expect.stringMatching(/history mode.*collapse "urlkey".*original_url/),
      });
    });

    it.each([
      ['a trailing *', 'https://example.com/*', 'https://example.com/* ends in "*"'],
      ['a leading *.', '*.example.com', '*.example.com starts with "*."'],
      [
        'a capture URL whose original ends in *',
        'web.archive.org/web/2020/https://example.com/*',
        'https://example.com/* ends in "*"',
      ],
    ])(
      'closest mode fails %s as wildcard_url on both surfaces, without a lookup',
      async (_label, url, opening) => {
        const result = await runToolContract(iaFindSnapshots, { url, mode: 'closest' });

        expect(mockService.findClosest).not.toHaveBeenCalled();
        expect(recovery).toBeDefined();
        const error = errorOf(result) as { message: string };
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'wildcard_url', recovery: { hint: recovery } },
        });
        expect(error.message.startsWith(opening)).toBe(true);
        expect(error.message).toMatch(/Wildcards apply to history mode only\.$/);
        // content[] carries the message and recovery Markdown-escaped, so each `*` reads back as itself.
        const text = contentText(result);
        expect(text).toContain(`Error: ${escapeMarkdownInline(error.message)}`);
        expect(text).toContain(`Recovery: ${escapeMarkdownInline(recovery ?? '')}`);
        expect(text).toContain('(reason wildcard_url');
      },
    );

    it('says on the tool, url, and mode descriptions that wildcards apply to history mode only', () => {
      const { url, mode } = iaFindSnapshots.input.shape;

      expect(iaFindSnapshots.description).toContain(
        'A wildcard url, ending in "*" or starting with "*.", fails as wildcard_url',
      );
      expect(url.description).toContain('Wildcards apply to history mode only');
      expect(url.description).toContain('Closest mode fails either form as wildcard_url');
      expect(mode.description).toContain('fails a wildcard url as wildcard_url');
    });

    it('closest mode looks up a url with a * inside it unchanged', async () => {
      mockService.findClosest.mockResolvedValue({
        snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com/a*b',
        timestamp: '20200101120000',
        status: '200',
      });

      const result = await runToolContract(iaFindSnapshots, {
        url: 'https://example.com/a*b',
        mode: 'closest',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.findClosest).toHaveBeenCalledWith(
        'https://example.com/a*b',
        undefined,
        expect.anything(),
        CALL_DEADLINE,
      );
    });

    it('history mode still lists the captures under a wildcard url', async () => {
      mockService.fetchHistory.mockResolvedValue({
        records: [
          { timestamp: '20200601120000', statuscode: '200', original: 'https://example.com/a' },
        ],
      });

      const result = await runToolContract(iaFindSnapshots, {
        url: 'https://example.com/*',
        mode: 'history',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.fetchHistory).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/*' }),
        expect.anything(),
        CALL_DEADLINE,
      );
    });
  });

  describe('blank url', () => {
    it.each([
      ['empty', 'closest', ''],
      ['whitespace-only', 'closest', '  '],
      ['empty', 'history', ''],
      ['whitespace-only', 'history', '  '],
    ] as const)(
      'rejects the %s url in %s mode as invalid_arguments without a lookup',
      async (_label, mode, url) => {
        const result = await runToolContract(iaFindSnapshots, {
          url,
          mode,
          timestamp: '20200101',
        });

        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: unknown }).error).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        });
        expect(contentText(result)).toContain('url: Must not be blank');
        expect(mockService.findClosest).not.toHaveBeenCalled();
        expect(mockService.fetchHistory).not.toHaveBeenCalled();
      },
    );

    it('trims surrounding whitespace from the url before the lookup', async () => {
      mockService.findClosest.mockResolvedValue({
        snapshotUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
        timestamp: '20200101120000',
        status: '200',
      });

      await runToolContract(iaFindSnapshots, {
        url: '  https://example.com ',
        mode: 'closest',
        timestamp: '20200101',
      });

      expect(mockService.findClosest).toHaveBeenCalledWith(
        'https://example.com',
        '20200101',
        expect.anything(),
        CALL_DEADLINE,
      );
    });
  });

  describe('format', () => {
    it('describes length as the archive record’s size, not the page’s, pointing at digest (#80)', () => {
      const snapshot = iaFindSnapshots.output.shape.snapshots.element;
      const described = snapshot.shape.length.description ?? '';

      expect(described).toContain('compressed archive record');
      expect(described).toContain('headers included');
      expect(described).toContain('not the size of the page');
      expect(described).toContain('digest');
    });

    it('renders snapshot timestamp and replay URL in text', () => {
      const result = {
        snapshots: [
          {
            timestamp: '20200101120000',
            replay_url: 'https://web.archive.org/web/20200101120000/https://example.com',
            statuscode: '200',
          },
        ],
      };
      const blocks = iaFindSnapshots.format!(result);
      expect(blocks.some((b) => b.type === 'text')).toBe(true);
      const text = blocks.map((b) => (b as { type: string; text: string }).text).join('');
      expect(text).toContain('20200101120000');
      expect(text).toContain('https://web.archive.org/web/20200101120000/https://example.com');
    });

    it('renders resume_key line when present', () => {
      const result = {
        snapshots: [
          {
            timestamp: '20200101120000',
            replay_url: 'https://web.archive.org/web/20200101120000/https://example.com',
          },
        ],
        resume_key: 'token123',
      };
      const blocks = iaFindSnapshots.format!(result);
      const text = blocks.map((b) => (b as { type: string; text: string }).text).join('');
      expect(text).toContain('token123');
    });
  });
});
