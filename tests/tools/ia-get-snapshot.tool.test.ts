/**
 * @fileoverview Tests for the ia_get_snapshot tool.
 * @module tests/tools/ia-get-snapshot.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, notFound, timeout } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import type { CallDeadline } from '@/services/call-deadline.js';
import { expectLinearDoubling } from '../helpers/cpu-time.js';
import { firstTextBlock } from '../helpers/first-text-block.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

vi.mock('@/services/wayback/wayback-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/wayback/wayback-service.js')>()),
  getWaybackService: vi.fn(),
}));

// Server config: a deterministic IA_MAX_SNAPSHOT_CHARS, so page sizes don't depend on the environment.
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    requestTimeoutMs: 30_000,
    allowOmittedTimestamp: true,
    clampLimits: true,
    maxSnapshotChars: 50_000,
    userAgent: undefined,
  }),
  getUserAgent: vi.fn().mockReturnValue('test-agent/0.0.0'),
}));

import { getWaybackService, WaybackService } from '@/services/wayback/wayback-service.js';

const mockService = {
  findClosest: vi.fn(),
  findLatestAvailable: vi.fn(),
  fetchContent: vi.fn(),
  buildReplayUrl: vi.fn(),
};

/** The call deadline the handler starts and passes on: 55 s at the 30 s request timeout. */
const CALL_DEADLINE = expect.objectContaining({ budgetSeconds: 55, requestTimeoutMs: 30_000 });
const FIRST_PAGE = { offset: 0, maxChars: 50_000, phrase: undefined };

beforeEach(() => {
  vi.clearAllMocks();
  (getWaybackService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
});

describe('iaGetSnapshot', () => {
  it('uses direct path (no Availability API) when exact 14-digit timestamp is given', async () => {
    // With a full 14-digit timestamp, the handler skips findClosest and calls buildReplayUrl
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200101120000/https://example.com',
    );
    mockService.fetchContent.mockResolvedValue({
      text: 'Hello world, this is the archived page text.',
      replayUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://example.com',
      timestamp: '20200101120000',
    });
    const result = await iaGetSnapshot.handler(input, ctx);

    expect(mockService.findClosest).not.toHaveBeenCalled();
    expect(mockService.buildReplayUrl).toHaveBeenCalledWith(
      '20200101120000',
      'https://example.com',
    );
    expect(result.text).toBe('Hello world, this is the archived page text.');
    expect(result.replay_url).toBe(
      'https://web.archive.org/web/20200101120000/https://example.com',
    );
    expect(result.resolved_timestamp).toBe('20200101120000');
    expect(result.resolved_status).toBe('200');
  });

  it('uses direct replay (no lookup) for imprecise timestamps (fewer than 14 digits) (#111)', async () => {
    const shortReplay = 'https://web.archive.org/web/20200101/https://example.com';
    const servedReplay = 'https://web.archive.org/web/20200101120000/https://example.com';
    mockService.buildReplayUrl.mockReturnValue(shortReplay);
    mockService.fetchContent.mockResolvedValue({
      text: 'Hello world, this is the archived page text.',
      replayUrl: servedReplay,
      timestamp: '20200101120000',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://example.com',
      timestamp: '20200101',
    });
    const result = await iaGetSnapshot.handler(input, ctx);

    expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
    expect(mockService.findClosest).not.toHaveBeenCalled();
    expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20200101', 'https://example.com');
    expect(result.resolved_timestamp).toBe('20200101120000');
    expect(result.resolved_status).toBe('200');
  });

  it('sends the trimmed short timestamp directly to buildReplayUrl (#111)', async () => {
    const replayUrl = 'https://web.archive.org/web/20200101/https://example.com';
    mockService.buildReplayUrl.mockReturnValue(replayUrl);
    mockService.fetchContent.mockResolvedValue({
      text: 'page',
      replayUrl: 'https://web.archive.org/web/20200101120000/https://example.com',
      timestamp: '20200101120000',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://example.com',
      timestamp: ' 20200101 ',
    });
    await iaGetSnapshot.handler(input, ctx);

    expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20200101', 'https://example.com');
    expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
  });

  it('throws no_snapshot_available when Availability API returns no latest capture for blank timestamp', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.findLatestAvailable.mockRejectedValue(
      notFound('No snapshot available for https://unknown.example.', {
        reason: 'no_snapshot_available',
      }),
    );

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://unknown.example',
      timestamp: '',
    });

    await expect(iaGetSnapshot.handler(input, ctx)).rejects.toThrow();
  });

  it('throws content_fetch_failed when archived page fetch fails (exact timestamp)', async () => {
    const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
    // With a 14-digit timestamp, the handler uses buildReplayUrl + fetchContent (no findClosest)
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200101120000/https://example.com',
    );
    mockService.fetchContent.mockRejectedValue(
      serviceUnavailable('Fetch failed.', { reason: 'content_fetch_failed' }),
    );

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://example.com',
      timestamp: '20200101120000',
    });

    await expect(iaGetSnapshot.handler(input, ctx)).rejects.toMatchObject({
      data: {
        reason: 'content_fetch_failed',
        recovery: { hint: expect.stringContaining('retry') },
      },
    });
  });

  it('maps Wayback 404 on exact-timestamp direct path to no_snapshot_available', async () => {
    // fetchContent receives a 404 from Wayback — should surface as no_snapshot_available
    // rather than the raw NotFound McpError with no recovery hint.
    const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200601000000/https://thisurldoesnotexist99999.com',
    );
    mockService.fetchContent.mockRejectedValue(
      new McpError(
        JsonRpcErrorCode.NotFound,
        'Fetch failed for https://web.archive.org/web/20200601000000/... Status: 404',
        { statusCode: 404, errorSource: 'FetchHttpError' },
      ),
    );

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://thisurldoesnotexist99999.com',
      timestamp: '20200601000000',
    });

    await expect(iaGetSnapshot.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_snapshot_available' },
    });
  });

  it('maps a 503 on exact-timestamp path to content_fetch_failed, not no_snapshot_available', async () => {
    const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200601000000/https://example.com',
    );
    mockService.fetchContent.mockRejectedValue(
      new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'Fetch failed for https://web.archive.org/web/20200601000000/... Status: 503',
        { statusCode: 503, errorSource: 'FetchHttpError' },
      ),
    );

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://example.com',
      timestamp: '20200601000000',
    });

    // The upstream 503 keeps its ServiceUnavailable code but reaches the caller
    // as the declared contract entry, carrying its recovery hint.
    await expect(iaGetSnapshot.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'content_fetch_failed' },
    });
  });

  it('propagates an unmapped upstream error unchanged', async () => {
    const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200601000000/https://example.com',
    );
    // A caller-side deadline: the one Timeout the service leaves as the fetch threw it.
    const timeoutError = new McpError(
      JsonRpcErrorCode.Timeout,
      "fetch GET https://web.archive.org/web/20200601000000/... timed out on the caller's signal.",
      { errorSource: 'FetchSignalTimeout' },
    );
    mockService.fetchContent.mockRejectedValue(timeoutError);

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({
      url: 'https://example.com',
      timestamp: '20200601000000',
    });

    await expect(iaGetSnapshot.handler(input, ctx)).rejects.toThrow(timeoutError);
  });

  it('names the capture and its archived status when the page fetch hit an archived error page', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    const archived = notFound('The capture at 20190419141856 is an archived HTTP 503 page.', {
      status: 503,
      captureTimestamp: '20190419141856',
    });
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20190419141856/https://httpstat.us/503',
    );
    mockService.fetchContent.mockRejectedValue(archived);

    const result = await runToolContract(iaGetSnapshot, {
      url: 'https://httpstat.us/503',
      timestamp: '20190419141856',
    });

    const recovery = iaGetSnapshot.errors?.find((e) => e.reason === 'no_snapshot_available')
      ?.recovery as string;
    const expectedHint = `To read the error page itself, call ia_get_snapshot with url "https://httpstat.us/503", timestamp 20190419141856, and as_archived true. ${recovery}`;
    const message =
      'The capture of https://httpstat.us/503 at 20190419141856 is an archived HTTP 503 error page';
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message: expect.stringContaining(message),
        data: { reason: 'no_snapshot_available', recovery: { hint: expectedHint } },
      },
    });
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(message);
    expect(text).toContain('as_archived true');
    expect(text).toContain(recovery);
    expect(recovery).toContain('status_filter "200"');
  });

  it('fails a non-text capture as non_text_capture naming its media type and replay URL, on both surfaces', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    const replayUrl =
      'https://web.archive.org/web/20200101164020/https://example.com/assets/logo.png';
    const nonText = notFound(`The capture at ${replayUrl} is image/png, not text.`, {
      mediaType: 'image/png',
      replayUrl,
    });
    mockService.buildReplayUrl.mockReturnValue(replayUrl);
    mockService.fetchContent.mockRejectedValue(nonText);

    const result = await runToolContract(iaGetSnapshot, {
      url: 'https://example.com/assets/logo.png',
      timestamp: '20200101164020',
    });

    const recovery = iaGetSnapshot.errors?.find((e) => e.reason === 'non_text_capture')
      ?.recovery as string;
    expect(recovery).toContain('ia_find_snapshots');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message: expect.stringMatching(/image\/png.*not text/),
        data: {
          reason: 'non_text_capture',
          mediaType: 'image/png',
          replayUrl,
          recovery: { hint: recovery },
        },
      },
    });
    const { message } = (result.structuredContent as { error: { message: string } }).error;
    expect(message).toContain(replayUrl);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('image/png');
    expect(text).toContain(`Recovery: ${recovery}`);
  });

  it('maps a page-fetch 404 on the lookup path to no_snapshot_available too', async () => {
    const { McpError } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.findClosest.mockResolvedValue({
      snapshotUrl: 'https://web.archive.org/web/20200101000000/https://example.com/',
      timestamp: '20200101000000',
      status: '200',
    });
    const missing = new McpError(
      JsonRpcErrorCode.NotFound,
      'Fetch failed for https://web.archive.org/…. Status: 404',
      { status: 404, body: '<html>playback</html>', errorSource: 'FetchHttpError' },
    );
    mockService.fetchContent.mockRejectedValue(missing);

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'example.com', timestamp: '20200101' });
    const err = await Promise.resolve(iaGetSnapshot.handler(input, ctx)).catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'No capture found at example.com for timestamp 20200101.',
      data: { reason: 'no_snapshot_available' },
    });
    expect((err as InstanceType<typeof McpError>).data).not.toHaveProperty('body');
    expect((err as Error).cause).toBe(missing);
  });

  it('reports the served capture when Wayback redirected an exact timestamp', async () => {
    const served = 'https://web.archive.org/web/20200104000551/https://example.com/';
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200104000000/example.com',
    );
    mockService.fetchContent.mockResolvedValue({
      text: 'Example Domain',
      replayUrl: served,
      timestamp: '20200104000551',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'example.com', timestamp: '20200104000000' });
    const result = await iaGetSnapshot.handler(input, ctx);

    expect(result.replay_url).toBe(served);
    expect(result.resolved_timestamp).toBe('20200104000551');
    const text = (iaGetSnapshot.format!(result)[0] as { text: string }).text;
    expect(text).toContain(`**Replay URL:** [${served}](<${served}>)`);
    expect(text).toContain('**Resolved Timestamp:** 20200104000551');
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('reports the served capture, status included, on the resolution path too', async () => {
    // The lookup resolved a 301 capture; Wayback followed it and served a different one.
    mockService.findClosest.mockResolvedValue({
      snapshotUrl: 'https://web.archive.org/web/20200101230622/http://nasa.gov/',
      timestamp: '20200101230622',
      status: '301',
    });
    mockService.fetchContent.mockResolvedValue({
      text: 'NASA',
      replayUrl: 'https://web.archive.org/web/20200101230626/https://www.nasa.gov/',
      timestamp: '20200101230626',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'nasa.gov', timestamp: '20200101' });
    const result = await iaGetSnapshot.handler(input, ctx);

    expect(result.replay_url).toBe(
      'https://web.archive.org/web/20200101230626/https://www.nasa.gov/',
    );
    expect(result.resolved_timestamp).toBe('20200101230626');
    expect(result.resolved_status).toBe('200');
    const text = (iaGetSnapshot.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Resolved Timestamp:** 20200101230626 | **Status:** 200');
  });

  it('reports the status Wayback served on the exact-timestamp path instead of assuming 200', async () => {
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200104000551/https://example.com/',
    );
    mockService.fetchContent.mockResolvedValue({
      text: 'Example Domain',
      replayUrl: 'https://web.archive.org/web/20200104000551/https://example.com/',
      timestamp: '20200104000551',
      status: '203',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'example.com', timestamp: '20200104000551' });
    await expect(iaGetSnapshot.handler(input, ctx)).resolves.toMatchObject({
      resolved_status: '203',
    });
  });

  it('discloses a scan that stopped before EOF in a notice', async () => {
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20240601000205/https://edition.cnn.com/',
    );
    mockService.fetchContent.mockResolvedValue({
      text: 'CNN',
      replayUrl: 'https://web.archive.org/web/20240601000205/https://edition.cnn.com/',
      timestamp: '20240601000205',
      status: '200',
      truncatedAtBytes: 4_194_304,
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'cnn.com', timestamp: '20240601000205' });
    await iaGetSnapshot.handler(input, ctx);

    expect(getEnrichment(ctx)).toMatchObject({
      notice: expect.stringContaining('first 4,194,304 bytes'),
    });
  });

  it('adds no notice for a body read in full', async () => {
    mockService.buildReplayUrl.mockReturnValue(
      'https://web.archive.org/web/20200104000551/https://example.com/',
    );
    mockService.fetchContent.mockResolvedValue({
      text: 'Example Domain',
      replayUrl: 'https://web.archive.org/web/20200104000551/https://example.com/',
      timestamp: '20200104000551',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'example.com', timestamp: '20200104000551' });
    await iaGetSnapshot.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('keeps the service’s own next step when the lookup was rate-limited', async () => {
    const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
    // Shaped as the service's rateLimitError throws it: no `retryable` — the retry predicate,
    // not the error, answers a 429 after one request.
    const limited = serviceUnavailable('Availability API returned HTTP 429 (rate limited).', {
      reason: 'availability_unavailable',
      status: 429,
      retryAfter: 120,
      recovery: {
        hint: 'The Availability API is rate-limiting requests; wait 120 seconds before retrying.',
      },
    });
    mockService.findLatestAvailable.mockRejectedValue(limited);

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'https://example.com', timestamp: '' });
    const err = await Promise.resolve(iaGetSnapshot.handler(input, ctx)).catch((e: unknown) => e);

    expect(err).toMatchObject({
      message: 'Availability API returned HTTP 429 (rate limited).',
      data: {
        reason: 'content_fetch_failed',
        retryAfter: 120,
        recovery: { hint: expect.stringContaining('wait 120 seconds') },
      },
    });
    expect((err as { data: object }).data).not.toHaveProperty('retryable');
  });

  it('keeps the message and history-mode hint of an incomplete CDX fallback', async () => {
    const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
    const message =
      'The Availability API found no capture of example.com near 20200101, and the CDX closest-capture check did not complete: CDX API returned HTTP 503.';
    const hint =
      'List nearby captures with ia_find_snapshots in history mode, passing from and to around the timestamp.';
    mockService.findLatestAvailable.mockRejectedValue(
      serviceUnavailable(message, { reason: 'cdx_unavailable', recovery: { hint } }),
    );

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'example.com', timestamp: '' });

    await expect(iaGetSnapshot.handler(input, ctx)).rejects.toMatchObject({
      message,
      data: { reason: 'content_fetch_failed', recovery: { hint } },
    });
  });

  it('maps a ServiceUnavailable from closest resolution to content_fetch_failed', async () => {
    const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
    const unavailable = serviceUnavailable('Wayback Availability API returned HTTP 503.', {
      reason: 'availability_unavailable',
    });
    mockService.findLatestAvailable.mockRejectedValue(unavailable);

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const input = iaGetSnapshot.input.parse({ url: 'https://example.com', timestamp: '' });
    const err = await Promise.resolve(iaGetSnapshot.handler(input, ctx)).catch((e: unknown) => e);

    expect(err).toMatchObject({
      data: {
        reason: 'content_fetch_failed',
        recovery: { hint: expect.stringContaining('retry') },
      },
    });
    expect((err as Error).cause).toBe(unavailable);
    expect(mockService.fetchContent).not.toHaveBeenCalled();
  });

  it('propagates a latest-lookup miss and a cancellation unchanged', async () => {
    const { notFound, requestCancelled } = await import('@cyanheads/mcp-ts-core/errors');
    const input = iaGetSnapshot.input.parse({ url: 'https://example.com', timestamp: '' });

    const miss = notFound('No snapshot available for https://example.com.', {
      reason: 'no_snapshot_available',
    });
    mockService.findLatestAvailable.mockRejectedValueOnce(miss);
    await expect(
      iaGetSnapshot.handler(input, createMockContext({ errors: iaGetSnapshot.errors })),
    ).rejects.toBe(miss);

    const cancelled = requestCancelled(
      'fetch GET https://archive.org/wayback/available was aborted.',
    );
    mockService.findLatestAvailable.mockRejectedValueOnce(cancelled);
    await expect(
      iaGetSnapshot.handler(input, createMockContext({ errors: iaGetSnapshot.errors })),
    ).rejects.toBe(cancelled);
  });

  describe('the call deadline (#55)', () => {
    it('starts one deadline and passes that same one to the lookup and the page fetch', async () => {
      const replayUrl = 'https://web.archive.org/web/20200101120000/https://example.com';
      mockService.findLatestAvailable.mockResolvedValue({
        snapshotUrl: replayUrl,
        timestamp: '20200101120000',
        status: '200',
      });
      mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });

      await runToolContract(iaGetSnapshot, { url: 'https://example.com', timestamp: '' });

      expect(mockService.fetchContent).toHaveBeenCalledWith(
        replayUrl,
        expect.anything(),
        CALL_DEADLINE,
        { page: FIRST_PAGE },
      );
      expect(mockService.fetchContent.mock.calls[0]?.[2]).toBe(
        mockService.findLatestAvailable.mock.calls[0]?.[2],
      );
    });

    it('passes the deadline to the page fetch of an exact timestamp, which needs no lookup', async () => {
      const replayUrl = 'https://web.archive.org/web/20200101120000/https://example.com';
      mockService.buildReplayUrl.mockReturnValue(replayUrl);
      mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });

      await runToolContract(iaGetSnapshot, {
        url: 'https://example.com',
        timestamp: '20200101120000',
      });

      expect(mockService.fetchContent).toHaveBeenCalledWith(
        replayUrl,
        expect.anything(),
        CALL_DEADLINE,
        { page: FIRST_PAGE },
      );
    });

    it('answers a page fetch the deadline cut as content_fetch_failed with its message, on both surfaces', async () => {
      const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
      mockService.buildReplayUrl.mockReturnValue(
        'https://web.archive.org/web/20200101120000/https://example.com',
      );
      // Shaped as the service's transportError throws it for the replay: no reason, no `retryable`.
      mockService.fetchContent.mockRejectedValue(
        serviceUnavailable('Wayback Machine did not finish within the 55 s call deadline.'),
      );

      const result = await runToolContract(iaGetSnapshot, {
        url: 'example.com',
        timestamp: '20200101120000',
      });

      const message =
        'Could not fetch the archived page for example.com near 20200101120000: Wayback Machine did not finish within the 55 s call deadline.';
      const recovery = iaGetSnapshot.errors?.find((e) => e.reason === 'content_fetch_failed')
        ?.recovery as string;
      const { error } = result.structuredContent as { error: { data: object } };
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message,
        data: { reason: 'content_fetch_failed', recovery: { hint: recovery } },
      });
      expect(error.data).not.toHaveProperty('retryable');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`Error: ${message}`);
      expect(text).toContain(`Recovery: ${recovery}`);
      expect(text).not.toContain('not retryable');
    });

    it('binds the deadline to the caller’s signal, so once the caller cancels it neither refuses a request nor claims a failure', async () => {
      vi.useFakeTimers();
      try {
        const replayUrl = 'https://web.archive.org/web/20200101120000/https://example.com';
        mockService.buildReplayUrl.mockReturnValue(replayUrl);
        mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });
        const caller = new AbortController();

        await runToolContract(
          iaGetSnapshot,
          { url: 'https://example.com', timestamp: '20200101120000' },
          { context: { signal: caller.signal } },
        );
        const deadline = mockService.fetchContent.mock.calls[0]?.[2] as CallDeadline;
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

  describe('blank inputs', () => {
    it.each([
      ['empty', ''],
      ['whitespace-only', '   '],
    ])('rejects the %s url as invalid_arguments without any Wayback call', async (_label, url) => {
      const result = await runToolContract(iaGetSnapshot, { url, timestamp: '20200104000551' });

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('url: Must not be blank');
      expect(mockService.buildReplayUrl).not.toHaveBeenCalled();
      expect(mockService.findClosest).not.toHaveBeenCalled();
      expect(mockService.fetchContent).not.toHaveBeenCalled();
    });

    it('trims surrounding whitespace from the url', async () => {
      const replayUrl = 'https://web.archive.org/web/20200104000551/https://example.com';
      mockService.buildReplayUrl.mockReturnValue(replayUrl);
      mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });

      const result = await runToolContract(iaGetSnapshot, {
        url: ' https://example.com  ',
        timestamp: '20200104000551',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.buildReplayUrl).toHaveBeenCalledWith(
        '20200104000551',
        'https://example.com',
      );
    });

    it.each([
      ['omitted', undefined],
      ['empty', ''],
      ['whitespace-only', '  '],
    ])(
      'resolves the %s timestamp to the latest capture, looking it up with findLatestAvailable',
      async (_label, timestamp) => {
        const replayUrl = 'https://web.archive.org/web/20260101000000/https://example.com';
        mockService.findLatestAvailable.mockResolvedValue({
          snapshotUrl: replayUrl,
          timestamp: '20260101000000',
          status: '200',
        });
        mockService.fetchContent.mockResolvedValue({ text: 'latest', replayUrl, status: '200' });

        const result = await runToolContract(iaGetSnapshot, {
          url: 'https://example.com',
          ...(timestamp !== undefined && { timestamp }),
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ resolved_timestamp: '20260101000000' });
        expect(result.content).toContainEqual(
          expect.objectContaining({ text: expect.stringContaining('latest') }),
        );
        expect(mockService.findLatestAvailable).toHaveBeenCalledWith(
          'https://example.com',
          expect.anything(),
          CALL_DEADLINE,
        );
      },
    );

    it('can require an explicit timestamp while still accepting blank for latest', async () => {
      const defaults = getServerConfig();
      await vi.mocked(getServerConfig).withImplementation(
        () => ({ ...defaults, allowOmittedTimestamp: false }),
        async () => {
          const url = 'https://example.com';
          const omitted = await runToolContract(iaGetSnapshot, { url });
          expect(omitted.structuredContent).toMatchObject({
            error: { data: { reason: 'invalid_timestamp', field: 'timestamp' } },
          });
          expect(omitted.content).toContainEqual(
            expect.objectContaining({ text: expect.stringContaining('invalid_timestamp') }),
          );
          expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
          expect(mockService.fetchContent).not.toHaveBeenCalled();

          const replayUrl = 'https://web.archive.org/web/20260101000000/https://example.com';
          mockService.findLatestAvailable.mockResolvedValue({
            snapshotUrl: replayUrl,
            timestamp: '20260101000000',
            status: '200',
          });
          mockService.fetchContent.mockResolvedValue({ text: 'latest', replayUrl, status: '200' });
          const blank = await runToolContract(iaGetSnapshot, { url, timestamp: '' });
          expect(blank.structuredContent).toMatchObject({ resolved_timestamp: '20260101000000' });
        },
      );
    });

    it('names the resolved latest capture, never an undefined timestamp, when its page fetch fails', async () => {
      const { notFound, serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
      const replayUrl = 'https://web.archive.org/web/20260101000000/https://example.com';
      mockService.findLatestAvailable.mockResolvedValue({
        snapshotUrl: replayUrl,
        timestamp: '20260101000000',
        status: '200',
      });

      mockService.fetchContent.mockRejectedValueOnce(
        serviceUnavailable('Wayback Machine returned HTTP 503.'),
      );
      const unavailable = await runToolContract(iaGetSnapshot, {
        url: 'example.com',
        timestamp: '',
      });
      expect((unavailable.structuredContent as { error: unknown }).error).toMatchObject({
        message:
          'Could not fetch the archived page for example.com near 20260101000000: Wayback Machine returned HTTP 503.',
        data: { reason: 'content_fetch_failed' },
      });

      mockService.fetchContent.mockRejectedValueOnce(notFound('Not found.'));
      const missing = await runToolContract(iaGetSnapshot, { url: 'example.com', timestamp: '' });
      expect((missing.structuredContent as { error: unknown }).error).toMatchObject({
        message: 'No capture found at example.com for timestamp 20260101000000.',
        data: { reason: 'no_snapshot_available' },
      });
    });
  });

  describe('a Wayback capture URL as url (#59)', () => {
    const ORIGINAL = 'https://digital.ucd.ie/';
    const CAPTURE = `https://web.archive.org/web/20241231012939/${ORIGINAL}`;
    const serveCapture = (timestamp = '20241231012939') => {
      const replayUrl = `https://web.archive.org/web/${timestamp}/${ORIGINAL}`;
      mockService.buildReplayUrl.mockReturnValue(replayUrl);
      mockService.fetchContent.mockResolvedValue({
        text: 'UCD',
        replayUrl,
        timestamp,
        status: '200',
      });
    };
    const errorOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.structuredContent as { error: unknown }).error;
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it.each([
      ['omitted', undefined],
      ['blank', ''],
      ['its own digits', '20241231012939'],
      ['its own digits as an ISO date-time', '2024-12-31T01:29:39Z'],
    ])(
      'reads the capture it names, by its original URL, for a timestamp %s',
      async (_label, timestamp) => {
        serveCapture();

        const result = await runToolContract(iaGetSnapshot, {
          url: CAPTURE,
          ...(timestamp !== undefined && { timestamp }),
        });

        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toContain('UCD');
        expect(result.structuredContent).toMatchObject({
          text: 'UCD',
          resolved_timestamp: '20241231012939',
        });
        expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20241231012939', ORIGINAL);
        expect(mockService.findClosest).not.toHaveBeenCalled();
      },
    );

    it('reads a capture URL’s shorter timestamp directly through buildReplayUrl on the original (#111)', async () => {
      const shortReplay = `https://web.archive.org/web/2024/${ORIGINAL}`;
      const replayUrl = `https://web.archive.org/web/20250101010646/${ORIGINAL}`;
      mockService.buildReplayUrl.mockReturnValue(shortReplay);
      mockService.fetchContent.mockResolvedValue({
        text: 'UCD',
        replayUrl,
        timestamp: '20250101010646',
        status: '200',
      });

      await runToolContract(iaGetSnapshot, {
        url: shortReplay,
        timestamp: '',
      });

      expect(mockService.buildReplayUrl).toHaveBeenCalledWith('2024', ORIGINAL);
      expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
    });

    it.each([
      ['a prefix of the URL’s timestamp', CAPTURE, '2024'],
      ['another capture', CAPTURE, '20250101000000'],
      [
        'a capture inside the URL’s period',
        `https://web.archive.org/web/2024/${ORIGINAL}`,
        '20241231012939',
      ],
    ])(
      'fails a timestamp naming %s as ambiguous_timestamp on both surfaces, before any request',
      async (_label, url, timestamp) => {
        const result = await runToolContract(iaGetSnapshot, { url, timestamp });

        const recovery = iaGetSnapshot.errors?.find(
          (e) => e.reason === 'ambiguous_timestamp',
        )?.recovery;
        expect(recovery).toBeDefined();
        expect(errorOf(result)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining(ORIGINAL),
          data: { reason: 'ambiguous_timestamp', recovery: { hint: recovery } },
        });
        const text = textOf(result);
        expect(text).toContain(`Recovery: ${recovery}`);
        expect(text).toContain('(reason ambiguous_timestamp');
        expect(mockService.buildReplayUrl).not.toHaveBeenCalled();
        expect(mockService.findClosest).not.toHaveBeenCalled();
        expect(mockService.fetchContent).not.toHaveBeenCalled();
      },
    );

    it('fails a capture URL’s impossible timestamp as invalid_timestamp naming url and that timestamp, before any request', async () => {
      const result = await runToolContract(iaGetSnapshot, {
        url: `https://web.archive.org/web/20241399/${ORIGINAL}`,
        timestamp: '',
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
      const text = textOf(result);
      expect(text).toContain('20241399');
      expect(text).toMatch(/^Recovery: .*\/web\//m);
      expect(mockService.findClosest).not.toHaveBeenCalled();
      expect(mockService.fetchContent).not.toHaveBeenCalled();
    });

    it('names the original URL when the capture it names cannot be read', async () => {
      const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
      mockService.buildReplayUrl.mockReturnValue(CAPTURE);
      mockService.fetchContent.mockRejectedValue(notFound('Not found.'));

      const result = await runToolContract(iaGetSnapshot, { url: CAPTURE, timestamp: '' });

      expect(errorOf(result)).toMatchObject({
        message: `No capture found at ${ORIGINAL} for timestamp 20241231012939.`,
        data: { reason: 'no_snapshot_available' },
      });
    });

    it('names the original URL, never the capture URL, when the capture it names cannot be fetched', async () => {
      const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
      mockService.buildReplayUrl.mockReturnValue(CAPTURE);
      // The replay answered 503 on every attempt, as the service reports it once retries are spent.
      mockService.fetchContent.mockRejectedValue(
        serviceUnavailable('Wayback Machine returned HTTP 503. (failed after 4 attempts)', {
          status: 503,
          retryAttempts: 4,
        }),
      );

      const result = await runToolContract(iaGetSnapshot, { url: CAPTURE, timestamp: '' });

      const message = `Could not fetch the archived page for ${ORIGINAL} near 20241231012939: Wayback Machine returned HTTP 503. (failed after 4 attempts)`;
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message,
        data: { reason: 'content_fetch_failed' },
      });
      expect(textOf(result)).toContain(`Error: ${message}`);
    });

    it('names the original URL in the next-page notice, which then reads the next page', async () => {
      const PAGE_URL = 'https://en.wikipedia.org/wiki/World_War_II';
      const served = `https://web.archive.org/web/20200101030925/${PAGE_URL}`;
      mockService.buildReplayUrl.mockReturnValue(served);
      mockService.fetchContent.mockResolvedValue({
        text: 'x'.repeat(60_000),
        replayUrl: served,
        timestamp: '20200101030925',
        status: '200',
      });

      const first = await runToolContract(iaGetSnapshot, {
        url: `https://web.archive.org/web/20200101030000/${PAGE_URL}`,
        timestamp: '',
      });
      const notice = (first.structuredContent as { notice?: string }).notice;
      expect(notice).toBe(
        `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp 20200101030925 (resolved_timestamp), and char_offset 50000 for the next page.`,
      );

      const next = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: '20200101030925',
        char_offset: 50_000,
      });
      expect(next.isError).toBeFalsy();
      expect(next.structuredContent).toMatchObject({ char_offset: 50_000, has_more: false });
    });

    // A capture of a Wayback capture URL: its original is itself a capture URL, which would read
    // back at its own timestamp, so the notice names the capture served instead.
    const INNER = 'https://web.archive.org/web/20191124173151/https://news.example.com/story';
    const NESTED = `https://web.archive.org/web/20201112015604/${INNER}`;
    it.each<[label: string, url: string, redirects: unknown[] | undefined]>([
      ['served as asked', NESTED, undefined],
      [
        'reached through an archived redirect',
        'https://web.archive.org/web/20201112015603/https://web.archive.org/web/2019/https://news.example.com/story',
        [{ status: 302, captureTimestamp: '20201112015603', target: INNER }],
      ],
    ])(
      'names a next page that reads back when the original of the capture %s is a capture URL',
      async (_label, url, redirects) => {
        mockService.buildReplayUrl.mockReturnValue(NESTED);
        mockService.fetchContent.mockResolvedValue({
          text: 'x'.repeat(60_000),
          replayUrl: NESTED,
          timestamp: '20201112015604',
          status: '200',
          ...(redirects && { redirects }),
        });

        const first = await runToolContract(iaGetSnapshot, { url, timestamp: '' });
        const notice = (first.structuredContent as { notice?: string }).notice ?? '';
        const printed =
          /More text follows: call ia_get_snapshot again with url `([^`]+)`, timestamp (\d{14}) \(resolved_timestamp\), and char_offset (\d+)/.exec(
            notice,
          );
        expect(printed).not.toBeNull();
        if (!printed?.[1] || !printed[2] || !printed[3])
          throw new Error('Missing next-page fields');
        const [, nextUrl, nextTimestamp, nextOffset] = printed;

        mockService.buildReplayUrl.mockClear();
        const next = await runToolContract(iaGetSnapshot, {
          url: nextUrl,
          timestamp: nextTimestamp,
          char_offset: Number(nextOffset),
        });
        expect(next.isError).toBeFalsy();
        expect(next.structuredContent).toMatchObject({ char_offset: 50_000, has_more: false });
        expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20201112015604', INNER);
      },
    );
  });

  describe('a wildcard url (#89)', () => {
    const errorOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.structuredContent as { error: { message: string } }).error;
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const recovery = iaGetSnapshot.errors?.find((e) => e.reason === 'wildcard_url')?.recovery;

    it('declares wildcard_url as a ValidationError warning whose recovery routes through history mode and the literal read', () => {
      expect(iaGetSnapshot.errors?.find((e) => e.reason === 'wildcard_url')).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        severity: 'warning',
        recovery: expect.stringMatching(
          /history mode.*collapse "urlkey".*original_url.*full 14-digit timestamp/,
        ),
      });
    });

    it.each([
      ['a trailing * and a blank timestamp', 'https://example.com/*', '', 'https://example.com/*'],
      [
        'a trailing * and a 4-digit timestamp',
        'https://example.com/*',
        '2020',
        'https://example.com/*',
      ],
      ['a leading *. and a blank timestamp', '*.example.com', '', '*.example.com'],
      [
        'a capture URL whose 4-digit timestamp leaves the lookup to run on its wildcard original',
        'web.archive.org/web/2020/https://example.com/*',
        '',
        'https://example.com/*',
      ],
    ])(
      'fails %s as wildcard_url on both surfaces, before any request',
      async (_label, url, timestamp, named) => {
        const result = await runToolContract(iaGetSnapshot, { url, timestamp });

        expect(mockService.findClosest).not.toHaveBeenCalled();
        expect(mockService.buildReplayUrl).not.toHaveBeenCalled();
        expect(mockService.fetchContent).not.toHaveBeenCalled();
        expect(recovery).toBeDefined();
        const error = errorOf(result);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'wildcard_url', recovery: { hint: recovery } },
        });
        expect(error.message.startsWith(`${named} `)).toBe(true);
        expect(error.message).toContain('a full 14-digit timestamp reads the URL literally');
        // content[] carries the message and recovery Markdown-escaped, so each `*` reads back as itself.
        const text = textOf(result);
        expect(text).toContain(`Error: ${escapeMarkdownInline(error.message)}`);
        expect(text).toContain(`Recovery: ${escapeMarkdownInline(recovery ?? '')}`);
        expect(text).toContain('(reason wildcard_url');
      },
    );

    it.each([
      ['a wildcard url', 'https://example.com/*', '20130828073248', 'https://example.com/*'],
      [
        'a capture URL whose 14-digit timestamp names its wildcard original',
        'https://web.archive.org/web/20130828073248/https://example.com/*',
        '',
        'https://example.com/*',
      ],
    ])(
      'reads %s literally with a 14-digit timestamp, skipping the lookup',
      async (_label, url, timestamp, literal) => {
        const replayUrl = `https://web.archive.org/web/20130828073248/${literal}`;
        mockService.buildReplayUrl.mockReturnValue(replayUrl);
        mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });

        const result = await runToolContract(iaGetSnapshot, { url, timestamp });

        expect(result.isError).toBeFalsy();
        expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20130828073248', literal);
        expect(mockService.findClosest).not.toHaveBeenCalled();
      },
    );

    it('says on the url description that wildcards are history-mode syntax a 14-digit read takes literally', () => {
      const described = iaGetSnapshot.input.shape.url.description ?? '';

      expect(described).toContain('wildcard syntax only ia_find_snapshots history mode reads');
      expect(described).toContain('with a full 14-digit timestamp it is read literally');
      expect(described).toContain('with a blank or shorter timestamp it fails as wildcard_url');
    });

    it('looks up a url with a * inside it unchanged when the timestamp is blank', async () => {
      const replayUrl = 'https://web.archive.org/web/20200101000000/https://example.com/*/page';
      mockService.findLatestAvailable.mockResolvedValue({
        snapshotUrl: replayUrl,
        timestamp: '20200101000000',
        status: '200',
      });
      mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });

      const result = await runToolContract(iaGetSnapshot, {
        url: 'https://example.com/*/page',
        timestamp: '',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.findLatestAvailable).toHaveBeenCalledWith(
        'https://example.com/*/page',
        expect.anything(),
        CALL_DEADLINE,
      );
    });
  });

  describe('Wayback URLs that name no single capture', () => {
    it('passes a timegate URL itself unchanged to buildReplayUrl (#111)', async () => {
      const url = 'https://web.archive.org/web/https://digital.ucd.ie/';
      const shortReplay = `https://web.archive.org/web/20200101/${url}`;
      const replayUrl = `https://web.archive.org/web/20200101000000/${url}`;
      mockService.buildReplayUrl.mockReturnValue(shortReplay);
      mockService.fetchContent.mockResolvedValue({
        text: 'page',
        replayUrl,
        timestamp: '20200101000000',
        status: '200',
      });

      const result = await runToolContract(iaGetSnapshot, { url, timestamp: '20200101' });

      expect(result.isError).toBeFalsy();
      expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20200101', url);
      expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
    });
  });

  describe('timestamp forms (#48)', () => {
    it('reads an ISO UTC date-time naming a second as an exact timestamp, skipping the lookup', async () => {
      const replayUrl = 'https://web.archive.org/web/20200615123456/https://example.com';
      mockService.buildReplayUrl.mockReturnValue(replayUrl);
      mockService.fetchContent.mockResolvedValue({ text: 'page', replayUrl, status: '200' });

      const result = await runToolContract(iaGetSnapshot, {
        url: 'https://example.com',
        timestamp: '2020-06-15T12:34:56Z',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.buildReplayUrl).toHaveBeenCalledWith(
        '20200615123456',
        'https://example.com',
      );
      expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
    });

    it('passes an ISO date as its digits straight to buildReplayUrl (#111)', async () => {
      const shortReplay = 'https://web.archive.org/web/20200615/https://www.nasa.gov/';
      const replayUrl = 'https://web.archive.org/web/20200615000524/https://www.nasa.gov/';
      mockService.buildReplayUrl.mockReturnValue(shortReplay);
      mockService.fetchContent.mockResolvedValue({
        text: 'page',
        replayUrl,
        timestamp: '20200615000524',
        status: '200',
      });

      await runToolContract(iaGetSnapshot, {
        url: 'https://www.nasa.gov/',
        timestamp: '2020-06-15',
      });

      expect(mockService.buildReplayUrl).toHaveBeenCalledWith('20200615', 'https://www.nasa.gov/');
      expect(mockService.findLatestAvailable).not.toHaveBeenCalled();
    });

    it.each([
      ['a month name', 'January 2015'],
      ['an impossible month', '20151345'],
      ['15 digits', '201506150527291'],
      ['slash separators', '2015/01/01'],
    ])(
      'rejects %s as invalid_timestamp on both surfaces without any Wayback call',
      async (_label, timestamp) => {
        const result = await runToolContract(iaGetSnapshot, { url: 'example.com', timestamp });

        const recovery = iaGetSnapshot.errors?.find(
          (e) => e.reason === 'invalid_timestamp',
        )?.recovery;
        expect(recovery).toBeDefined();
        expect((result.structuredContent as { error: unknown }).error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringMatching(/^timestamp .*1–14 digits.*ISO 8601/),
          data: { reason: 'invalid_timestamp', field: 'timestamp', recovery: { hint: recovery } },
        });
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(`Recovery: ${recovery}`);
        expect(mockService.findClosest).not.toHaveBeenCalled();
        expect(mockService.buildReplayUrl).not.toHaveBeenCalled();
        expect(mockService.fetchContent).not.toHaveBeenCalled();
      },
    );
  });

  describe('paging (#44)', () => {
    const PAGE_URL = 'https://en.wikipedia.org/wiki/World_War_II';
    const REPLAY = `https://web.archive.org/web/20200101030920/${PAGE_URL}`;
    /** The length of the World War II capture's text; each position's letter follows from its index. */
    const TEXT = Array.from({ length: 177_671 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(
      '',
    );

    type Page = {
      text: string;
      char_offset: number;
      max_chars: number;
      has_more: boolean;
      total_chars: number;
      notice?: string;
    };
    const serve = (text = TEXT, extra: Record<string, unknown> = {}) => {
      mockService.buildReplayUrl.mockReturnValue(REPLAY);
      mockService.fetchContent.mockResolvedValue({
        text,
        replayUrl: REPLAY,
        timestamp: '20200101030920',
        status: '200',
        ...extra,
      });
    };
    const read = async (input: Record<string, unknown> = {}) => {
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: '20200101030920',
        ...input,
      });
      expect(result.isError).toBeFalsy();
      const content = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { page: result.structuredContent as Page, content };
    };

    it('serves the first 50,000 characters without the new inputs, naming the next page', async () => {
      serve();

      const { page, content } = await read();

      expect(page).toMatchObject({
        text: TEXT.slice(0, 50_000),
        char_offset: 0,
        max_chars: 50_000,
        has_more: true,
        total_chars: 177_671,
      });
      expect(page.notice).toContain('char_offset 50000');
      expect(page.notice).toContain('timestamp 20200101030920');
      expect(content).toContain(page.notice);
      expect(content).toContain(
        '**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** 177,671 — more follows (next offset: 50,000)',
      );
    });

    it('joins its pages at 0, 50000, 100000, and 150000 into the whole text, with no gap or overlap', async () => {
      serve();

      const pages: Page[] = [];
      for (const char_offset of [0, 50_000, 100_000, 150_000]) {
        pages.push((await read({ char_offset })).page);
      }

      expect(pages.map((p) => p.text).join('')).toBe(TEXT);
      expect(pages.map((p) => p.has_more)).toEqual([true, true, true, false]);
      const last = pages[3] as Page;
      expect(last).toMatchObject({ char_offset: 150_000, max_chars: 50_000, total_chars: 177_671 });
      expect(last.text).toHaveLength(27_671);
      expect(last.notice).toBeUndefined();
    });

    it('says the last page reaches the end of the text on both surfaces', async () => {
      serve();

      const { page, content } = await read({ char_offset: 150_000 });

      expect(page.has_more).toBe(false);
      expect(content).toContain(
        '**Offset:** 150,000 | **Max Chars:** 50,000 | **Total Chars:** 177,671 — end of text',
      );
    });

    it.each([177_671, 177_672, 9_999_999])(
      'serves empty text with has_more false and a notice naming total_chars for char_offset %i, at or past the end, on both surfaces',
      async (char_offset) => {
        serve();

        const { page, content } = await read({ char_offset });

        const notice = `char_offset ${char_offset} is at or past the end of this capture's 177671 characters; use a char_offset below 177671.`;
        expect(page).toStrictEqual({
          text: '',
          replay_url: REPLAY,
          resolved_timestamp: '20200101030920',
          resolved_status: '200',
          char_offset,
          max_chars: 50_000,
          has_more: false,
          total_chars: 177_671,
          notice,
        });
        expect(content).toContain(`> ${notice}`);
        expect(content).toContain(
          `**Offset:** ${char_offset.toLocaleString('en-US')} | **Max Chars:** 50,000 | **Total Chars:** 177,671 — end of text`,
        );
      },
    );

    it('adds no notice at char_offset 177670, the last character', async () => {
      serve();

      const { page } = await read({ char_offset: 177_670 });

      expect(page).toMatchObject({ text: TEXT.slice(-1), has_more: false, total_chars: 177_671 });
      expect(page.notice).toBeUndefined();
    });

    it('serves an empty capture as one empty page', async () => {
      serve('');

      const { page, content } = await read();

      expect(page).toMatchObject({ text: '', has_more: false, total_chars: 0 });
      expect(page.notice).toBeUndefined();
      expect(content).toContain('**Total Chars:** 0 — end of text');
    });

    it('says an empty capture is empty for a char_offset past 0, on both surfaces', async () => {
      serve('');

      const { page, content } = await read({ char_offset: 5 });

      const notice = "char_offset 5 is past the end of this capture's text, which is empty.";
      expect(page).toMatchObject({
        text: '',
        char_offset: 5,
        has_more: false,
        total_chars: 0,
        notice,
      });
      expect(content).toContain(`> ${notice}`);
    });

    it.each([
      [
        'text',
        TEXT,
        200_000,
        "char_offset 200000 is at or past the end of this capture's 177671 characters; use a char_offset below 177671.",
      ],
      ['no text', '', 5, "char_offset 5 is past the end of this capture's text, which is empty."],
    ])(
      'names the confirmed end of a longer scan with %s after the clamp notice',
      async (_label, text, char_offset, pastEnd) => {
        serve('', { page: { totalChars: text.length } });

        const { page, content } = await read({ char_offset, max_chars: 60_000 });

        const notice = `max_chars 60,000 is above this server's maximum of 50,000 characters per call, so this page holds up to 50,000. ${pastEnd}`;
        expect(page.notice).toBe(notice);
        expect(content).toContain(`> ${notice}`);
      },
    );

    it('serves a smaller max_chars as asked and names the next offset', async () => {
      serve();

      const { page } = await read({ char_offset: 10, max_chars: 25 });

      expect(page).toMatchObject({
        text: TEXT.slice(10, 35),
        char_offset: 10,
        max_chars: 25,
        has_more: true,
      });
      expect(page.notice).toContain('char_offset 35');
    });

    it('serves a max_chars above IA_MAX_SNAPSHOT_CHARS at the maximum, joining every notice that fires', async () => {
      serve(TEXT, { truncatedAtBytes: 4_194_304 });

      const { page, content } = await read({ max_chars: 100_000_000 });

      expect(page).toMatchObject({ max_chars: 50_000, has_more: true });
      expect(page.text).toHaveLength(50_000);
      const notice = page.notice ?? '';
      expect(notice).toContain('first 4,194,304 bytes');
      expect(notice).toContain('max_chars 100,000,000');
      expect(notice).toContain("this server's maximum of 50,000");
      expect(notice).toContain('char_offset 50000');
      expect(content).toContain(notice);
    });

    it('keeps the clamp notice alone when the clamped page reaches the end', async () => {
      serve('short text');

      const { page } = await read({ max_chars: 60_000 });

      expect(page).toMatchObject({ text: 'short text', max_chars: 50_000, has_more: false });
      expect(page.notice).toContain('max_chars 60,000');
      expect(page.notice).not.toContain('char_offset');
    });

    it('names no next page when a page ends exactly at the end of the text', async () => {
      serve();

      const { page, content } = await read({ char_offset: 127_671 });

      expect(page).toMatchObject({ char_offset: 127_671, has_more: false, total_chars: 177_671 });
      expect(page.text).toHaveLength(50_000);
      expect(page.notice).toBeUndefined();
      expect(content).toContain('**Total Chars:** 177,671 — end of text');
    });

    it('adds no clamp notice for a max_chars equal to the maximum', async () => {
      serve();

      const { page } = await read({ max_chars: 50_000 });

      expect(page.max_chars).toBe(50_000);
      expect(page.notice).toBe(
        `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp 20200101030920 (resolved_timestamp), and char_offset 50000 for the next page.`,
      );
    });

    it('names the maximum as the clamped page size', async () => {
      serve('short text');

      const { page } = await read({ max_chars: 60_000 });

      expect(page.notice).toBe(
        "max_chars 60,000 is above this server's maximum of 50,000 characters per call, so this page holds up to 50,000.",
      );
    });

    it('names the next page by the capture Wayback served and the offset past this page, on both surfaces', async () => {
      const served = `https://web.archive.org/web/20200101030925/${PAGE_URL}`;
      serve(TEXT, { replayUrl: served, timestamp: '20200101030925' });

      const { page, content } = await read({ timestamp: '20200101030000', char_offset: 50_000 });

      expect(page.notice).toBe(
        `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp 20200101030925 (resolved_timestamp), and char_offset 100000 for the next page.`,
      );
      expect(content).toContain(
        `> More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp 20200101030925`,
      );
      expect(content).toContain(
        '**Offset:** 50,000 | **Max Chars:** 50,000 | **Total Chars:** 177,671 — more follows (next offset: 100,000)',
      );
    });

    it('names a url holding a backtick in a code span that reads back as exactly that url, on both surfaces', async () => {
      const url = 'https://example.com/a`b';
      serve(TEXT, { replayUrl: `https://web.archive.org/web/20200101030920/${url}` });

      const { page, content } = await read({ url });

      // CommonMark: a span opened by two backticks ends at the next run of exactly two, so the one inside stays literal.
      const notice =
        'More text follows: call ia_get_snapshot again with url ``https://example.com/a`b``, timestamp 20200101030920 (resolved_timestamp), and char_offset 50000 for the next page.';
      expect(page.notice).toBe(notice);
      expect(content).toContain(`> ${notice}`);
    });

    it('pages by UTF-16 code units, as ia_get_text does, so split surrogate pairs rejoin', async () => {
      const astral = '😀a😀';
      serve(astral);

      const pages: string[] = [];
      for (let char_offset = 0; char_offset < astral.length; char_offset++) {
        const { page } = await read({ char_offset, max_chars: 1 });
        expect(page.total_chars).toBe(5);
        pages.push(page.text);
      }

      expect(pages).toEqual(['\ud83d', '\ude00', 'a', '\ud83d', '\ude00']);
      expect(pages.join('')).toBe(astral);
    });

    it.each([
      ['a negative char_offset', 'char_offset', -1],
      ['a fractional char_offset', 'char_offset', 1.5],
      ['a zero max_chars', 'max_chars', 0],
      ['a fractional max_chars', 'max_chars', 2.5],
    ])('rejects %s by its constraint, without a Wayback call', async (_label, field, value) => {
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: '20200101030920',
        [field]: value,
      });

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`${field}:`);
      expect(text).not.toContain('Unrecognized key');
      expect(mockService.fetchContent).not.toHaveBeenCalled();
    });
  });

  describe('archived redirects (#63)', () => {
    const URL_ASKED = 'http://example.com/docs/report.pdf';
    const ASKED_AT = '20250805171636';
    const SERVED = 'https://web.archive.org/web/20250828072413/http://redirected.example.org/';
    const TO_TARGET = {
      status: 301,
      captureTimestamp: ASKED_AT,
      target: 'http://redirected.example.org/',
    };
    const NOTICE =
      'The capture at 20250805171636 is an archived HTTP 301 redirect to `http://redirected.example.org/`, and the text comes from the capture Wayback served for that URL (replay_url).';

    type Result = Awaited<ReturnType<typeof runToolContract>>;
    const textOf = (result: Result) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    const serveRedirected = (
      text: string,
      redirects: unknown[],
      extra: Record<string, unknown> = {},
    ) => {
      mockService.buildReplayUrl.mockReturnValue(
        `https://web.archive.org/web/${ASKED_AT}/${URL_ASKED}`,
      );
      mockService.fetchContent.mockResolvedValue({
        text,
        replayUrl: SERVED,
        timestamp: '20250828072413',
        status: '200',
        redirects,
        ...extra,
      });
    };
    const read = (input: Record<string, unknown> = {}) =>
      runToolContract(iaGetSnapshot, { url: URL_ASKED, timestamp: ASKED_AT, ...input });

    it('names the archived redirect and its target in a notice, on both surfaces', async () => {
      serveRedirected('home page', [TO_TARGET]);

      const result = await read();

      expect(result.structuredContent).toMatchObject({
        text: 'home page',
        replay_url: SERVED,
        resolved_timestamp: '20250828072413',
        resolved_status: '200',
        notice: NOTICE,
      });
      expect(textOf(result)).toContain(`> ${NOTICE}`);
    });

    it('names each archived redirect a chain passed, in order', async () => {
      serveRedirected('final', [
        TO_TARGET,
        {
          status: 302,
          captureTimestamp: '20250805171640',
          target: 'https://final.example.net/a`b',
        },
      ]);

      const result = await read();

      const notice =
        'The capture at 20250805171636 is an archived HTTP 301 redirect to `http://redirected.example.org/`, whose capture at 20250805171640 is an archived HTTP 302 redirect to ``https://final.example.net/a`b``, and the text comes from the capture Wayback served for that URL (replay_url).';
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(textOf(result)).toContain(`> ${notice}`);
    });

    it('opens the notice with the archived redirect when a partial read and max_chars notices fire too, on both surfaces', async () => {
      serveRedirected('home page', [TO_TARGET], {
        page: { totalChars: 9 },
        partial: true,
        truncatedAtBytes: 4_194_304,
      });

      const result = await read({ max_chars: 60_000 });

      const notice = `${NOTICE} The scan timed out after the first 4,194,304 bytes. Counts cover the portion read and can grow on later pages. max_chars 60,000 is above this server's maximum of 50,000 characters per call, so this page holds up to 50,000. The scan is incomplete: call ia_get_snapshot again with url \`http://redirected.example.org/\`, timestamp 20250828072413 (resolved_timestamp), and char_offset 9 for the next page.`;
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(textOf(result)).toContain(`> ${notice}`);
    });

    it('follows the archived redirect with the past-end notice, naming the served capture’s total_chars', async () => {
      serveRedirected('home page', [TO_TARGET]);

      const result = await read({ char_offset: 9 });

      const notice = `${NOTICE} char_offset 9 is at or past the end of this capture's 9 characters; use a char_offset below 9.`;
      expect(result.structuredContent).toMatchObject({ text: '', total_chars: 9, notice });
      expect(textOf(result)).toContain(`> ${notice}`);
    });

    it('names the served capture’s original URL in the next-page notice after an archived redirect', async () => {
      serveRedirected('a'.repeat(60_000), [TO_TARGET]);

      const result = await read();

      const next =
        'More text follows: call ia_get_snapshot again with url `http://redirected.example.org/`, timestamp 20250828072413 (resolved_timestamp), and char_offset 50000 for the next page.';
      expect((result.structuredContent as { notice?: string }).notice).toBe(`${NOTICE} ${next}`);
      expect(textOf(result)).toContain(next);
    });

    it.each<[label: string, redirects: unknown[] | undefined, message: string]>([
      [
        'served without a redirect, in the message it has always had',
        undefined,
        `The capture of ${URL_ASKED} that Wayback served is image/png, not text, so it has no text to return; the original file is at ${SERVED}.`,
      ],
      [
        'reached through an archived redirect, opening with the redirect',
        [TO_TARGET],
        `The capture of ${URL_ASKED} at ${ASKED_AT} is an archived HTTP 301 redirect to http://redirected.example.org/; the capture Wayback served for that URL is image/png, not text, so it has no text to return; the original file is at ${SERVED}.`,
      ],
    ])('fails a non-text capture %s, on both surfaces', async (_label, redirects, message) => {
      mockService.buildReplayUrl.mockReturnValue(
        `https://web.archive.org/web/${ASKED_AT}/${URL_ASKED}`,
      );
      mockService.fetchContent.mockRejectedValue(
        notFound(`The capture at ${SERVED} is image/png, not text.`, {
          mediaType: 'image/png',
          replayUrl: SERVED,
          ...(redirects && { redirects }),
        }),
      );

      const result = await read();

      const hint = iaGetSnapshot.errors?.find((e) => e.reason === 'non_text_capture')?.recovery;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message,
          data: {
            reason: 'non_text_capture',
            mediaType: 'image/png',
            replayUrl: SERVED,
            recovery: { hint },
          },
        },
      });
      const text = textOf(result);
      expect(text).toContain(`Error: ${message}`);
      expect(text).toContain(`Recovery: ${hint}`);
    });

    const recovery = () =>
      iaGetSnapshot.errors?.find((e) => e.reason === 'no_snapshot_available')?.recovery as string;
    const LOOP_A = `https://web.archive.org/web/${ASKED_AT}/http://loop-a.example.com/`;

    it.each<[ending: string, data: Record<string, unknown>, message: string]>([
      [
        'a target Wayback never archived',
        {
          status: 404,
          redirects: [
            { status: 302, captureTimestamp: ASKED_AT, target: 'http://parked.example.org/?s=1' },
          ],
          deadEnd: { kind: 'not_archived' },
        },
        'The capture of http://example.com/docs/report.pdf at 20250805171636 is an archived HTTP 302 redirect to http://parked.example.org/?s=1; the Wayback Machine has not archived that URL.',
      ],
      [
        'an archived error page of the target',
        {
          status: 404,
          redirects: [TO_TARGET],
          deadEnd: { kind: 'archived_error', status: 404, captureTimestamp: '20250805171640' },
        },
        'The capture of http://example.com/docs/report.pdf at 20250805171636 is an archived HTTP 301 redirect to http://redirected.example.org/; its capture at 20250805171640 is an archived HTTP 404 error page.',
      ],
      [
        'a refused replay of the target',
        { status: 403, redirects: [TO_TARGET], deadEnd: { kind: 'refused', status: 403 } },
        'The capture of http://example.com/docs/report.pdf at 20250805171636 is an archived HTTP 301 redirect to http://redirected.example.org/; the Wayback Machine refused to replay it with HTTP 403.',
      ],
      [
        'a loop',
        {
          status: 301,
          redirects: [
            { status: 301, captureTimestamp: ASKED_AT, target: 'http://loop-b.example.com/' },
            { status: 301, captureTimestamp: ASKED_AT, target: 'http://loop-a.example.com/' },
          ],
          deadEnd: { kind: 'loop', url: LOOP_A },
        },
        `The capture of http://example.com/docs/report.pdf at 20250805171636 is an archived HTTP 301 redirect to http://loop-b.example.com/, whose capture at 20250805171636 is an archived HTTP 301 redirect to http://loop-a.example.com/; the next redirect returns to ${LOOP_A}, which was already requested.`,
      ],
      [
        'an eleventh redirect',
        { status: 302, redirects: [], deadEnd: { kind: 'too_many_redirects' } },
        'No readable capture of http://example.com/docs/report.pdf at 20250805171636: the redirects continue past 10, the most this server follows.',
      ],
      [
        'an archived redirect with no Location',
        {
          status: 301,
          redirects: [],
          deadEnd: { kind: 'no_location', status: 301, captureTimestamp: ASKED_AT },
        },
        'No readable capture of http://example.com/docs/report.pdf at 20250805171636: the capture at 20250805171636 is an archived HTTP 301 redirect with no Location header.',
      ],
      [
        'a Wayback redirect with no Location, after an archived one',
        { status: 302, redirects: [TO_TARGET], deadEnd: { kind: 'no_location', status: 302 } },
        'The capture of http://example.com/docs/report.pdf at 20250805171636 is an archived HTTP 301 redirect to http://redirected.example.org/; the Wayback Machine answered HTTP 302 with no Location header.',
      ],
      [
        'an archived redirect to a Location that is not followed',
        {
          status: 302,
          redirects: [],
          deadEnd: {
            kind: 'bad_location',
            status: 302,
            location: 'ftp://files.example.com/report.pdf',
            captureTimestamp: ASKED_AT,
          },
        },
        'No readable capture of http://example.com/docs/report.pdf at 20250805171636: the capture at 20250805171636 is an archived HTTP 302 redirect to ftp://files.example.com/report.pdf, which is not an http(s) Wayback Machine URL, so it is not followed.',
      ],
      [
        'a Wayback redirect off the Wayback hosts, after an archived one',
        {
          status: 302,
          redirects: [TO_TARGET],
          deadEnd: {
            kind: 'bad_location',
            status: 302,
            location: 'https://redirected.example.org/elsewhere',
          },
        },
        'The capture of http://example.com/docs/report.pdf at 20250805171636 is an archived HTTP 301 redirect to http://redirected.example.org/; the Wayback Machine redirected to https://redirected.example.org/elsewhere, which is not an http(s) Wayback Machine URL, so it is not followed.',
      ],
    ])(
      'fails redirects ending on %s as no_snapshot_available naming the chain, on both surfaces',
      async (_ending, data, message) => {
        mockService.buildReplayUrl.mockReturnValue(
          `https://web.archive.org/web/${ASKED_AT}/${URL_ASKED}`,
        );
        const deadEnd = notFound("The replay's redirects reached no readable capture.", data);
        mockService.fetchContent.mockRejectedValue(deadEnd);

        const result = await read();

        const end = data.deadEnd as { kind: string; captureTimestamp?: string; replayUrl?: string };
        const expectedHint =
          end.kind === 'archived_error' && end.captureTimestamp
            ? `To read the error page itself, call ia_get_snapshot with url "http://redirected.example.org/", timestamp ${end.captureTimestamp}, and as_archived true. ${recovery()}`
            : recovery();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.NotFound,
            message,
            data: { reason: 'no_snapshot_available', recovery: { hint: expectedHint } },
          },
        });
        const text = textOf(result);
        expect(text).toContain(message);
        expect(text).toContain(recovery());
        if (end.kind === 'archived_error') expect(text).toContain('as_archived true');
      },
    );
  });

  describe('links (#67)', () => {
    const PAGE_URL = 'http://info.cern.ch/hypertext/WWW/TheProject.html';
    const TIMESTAMP = '20151231164925';
    const REPLAY = `https://web.archive.org/web/${TIMESTAMP}/${PAGE_URL}`;
    const TEXT =
      'The World Wide Web project\nThe WorldWideWeb (W3) is a wide-area hypermedia information retrieval initiative. Everything there is online about W3 is linked directly or indirectly to this document, including an executive summary of the project.';

    type ServiceLink = { offset: number; text: string; url: string };
    type Page = {
      text: string;
      char_offset: number;
      max_chars: number;
      has_more: boolean;
      total_chars: number;
      links?: { text: string; url: string }[];
      total_links?: number;
      notice?: string;
    };

    const link = (label: string, url: string): ServiceLink => ({
      offset: TEXT.indexOf(label),
      text: label,
      url,
    });
    const LINKS = [
      link('hypermedia', 'http://info.cern.ch/hypertext/WWW/WhatIs.html'),
      link('executive summary', 'http://info.cern.ch/hypertext/WWW/Summary.html'),
    ];
    const NEXT_PAGE = (charOffset: number, links: boolean) =>
      `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp ${TIMESTAMP} (resolved_timestamp), ${links ? `char_offset ${charOffset}, and include_links true` : `and char_offset ${charOffset}`} for the next page.`;

    /** Serves `text` as the capture, with `links` only when the fetch asks for them, as the service does. */
    const serve = (text = TEXT, links: ServiceLink[] = LINKS) => {
      mockService.buildReplayUrl.mockReturnValue(REPLAY);
      mockService.fetchContent.mockImplementation(
        async (_url: string, _ctx: unknown, _deadline: unknown, options?: { links?: boolean }) => ({
          text,
          replayUrl: REPLAY,
          timestamp: TIMESTAMP,
          status: '200',
          ...(options?.links && { links }),
        }),
      );
    };
    const read = async (input: Record<string, unknown> = {}) => {
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: TIMESTAMP,
        ...input,
      });
      expect(result.isError).toBeFalsy();
      const content = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { page: result.structuredContent as Page, content };
    };

    it('without include_links, fetches the page as before and returns neither links nor total_links, on both surfaces', async () => {
      serve();

      const { page, content } = await read({ max_chars: 100 });

      expect(mockService.fetchContent.mock.calls[0]?.[3]).toStrictEqual({
        page: { ...FIRST_PAGE, maxChars: 100 },
      });
      expect(page).toStrictEqual({
        text: TEXT.slice(0, 100),
        replay_url: REPLAY,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        char_offset: 0,
        max_chars: 100,
        has_more: true,
        total_chars: 242,
        notice: NEXT_PAGE(100, false),
      });
      expect(content).toBe(
        `**Replay URL:** [https://web.archive.org/web/20151231164925/http://info.cern.ch/hypertext/WWW/TheProject.html](<${REPLAY}>)\n**Resolved Timestamp:** 20151231164925 | **Status:** 200\n**Offset:** 0 | **Max Chars:** 100 | **Total Chars:** 242 — more follows (next offset: 100)\n\n---\n\nThe World Wide Web project\\\nThe WorldWideWeb (W3) is a wide-area hypermedia information retrieval ini\n\n\n> ${NEXT_PAGE(100, false)}`,
      );
    });

    it('with include_links, asks the service for links and returns the page’s as { text, url } with the total, on both surfaces', async () => {
      serve();

      const { page, content } = await read({ include_links: true });

      expect(mockService.fetchContent).toHaveBeenCalledWith(
        REPLAY,
        expect.anything(),
        CALL_DEADLINE,
        { links: true, page: FIRST_PAGE },
      );
      expect(page.links).toStrictEqual([
        { text: 'hypermedia', url: 'http://info.cern.ch/hypertext/WWW/WhatIs.html' },
        { text: 'executive summary', url: 'http://info.cern.ch/hypertext/WWW/Summary.html' },
      ]);
      expect(page.total_links).toBe(2);
      expect(page.notice).toBeUndefined();
      expect(content).toBe(
        `**Replay URL:** [https://web.archive.org/web/20151231164925/http://info.cern.ch/hypertext/WWW/TheProject.html](<${REPLAY}>)\n**Resolved Timestamp:** 20151231164925 | **Status:** 200\n**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** 242 — end of text\n\n---\n\nThe World Wide Web project\\\n${TEXT.split('\n')[1]}\n\n**Links on this page:** 2 of 2\n\n- [hypermedia](<http://info.cern.ch/hypertext/WWW/WhatIs.html>)\n- [executive summary](<http://info.cern.ch/hypertext/WWW/Summary.html>)`,
      );
    });

    it('names include_links in the next-page notice, so the next call keeps listing links, on both surfaces', async () => {
      serve();

      const { page, content } = await read({ include_links: true, max_chars: 100 });

      expect(page.notice).toBe(NEXT_PAGE(100, true));
      expect(content).toContain(`> ${NEXT_PAGE(100, true)}`);
      expect(page.links).toStrictEqual([
        { text: 'hypermedia', url: 'http://info.cern.ch/hypertext/WWW/WhatIs.html' },
      ]);
      expect(page.total_links).toBe(2);
      expect(content).toContain(
        '**Links on this page:** 1 of 2\n\n- [hypermedia](<http://info.cern.ch/hypertext/WWW/WhatIs.html>)',
      );
    });

    describe('which links a page holds', () => {
      const AT = [0, 9, 10, 55, 99, 100];
      const label = (offset: number) => `at ${offset}`;
      const serve100 = () =>
        serve(
          'abcdefghij'.repeat(10),
          AT.map((offset) => ({
            offset,
            text: label(offset),
            url: `https://example.com/${offset}`,
          })),
        );

      it.each<[charOffset: number, maxChars: number, at: number[], hasMore: boolean]>([
        [0, 10, [0, 9], true],
        [10, 10, [10], true],
        [50, 10, [55], true],
        [60, 30, [], true],
        // The last page, ending exactly at the end of the text, also takes the link there.
        [90, 10, [99, 100], false],
        [95, 10, [99, 100], false],
        [0, 200, AT, false],
        // At or past the end: no page of the text, so no link.
        [100, 10, [], false],
        [150, 10, [], false],
      ])(
        'lists the links starting in the page at %i of %i characters',
        async (char_offset, max_chars, at, hasMore) => {
          serve100();

          const { page } = await read({ include_links: true, char_offset, max_chars });

          expect(page.has_more).toBe(hasMore);
          expect(page.links).toStrictEqual(
            at.map((offset) => ({ text: label(offset), url: `https://example.com/${offset}` })),
          );
          expect(page.total_links).toBe(6);
        },
      );

      it('selects by the page served when max_chars is above the maximum', async () => {
        serve('x'.repeat(60_000), [
          { offset: 49_999, text: 'last on the page', url: 'https://example.com/a' },
          { offset: 50_000, text: 'first after it', url: 'https://example.com/b' },
        ]);

        const { page } = await read({ include_links: true, max_chars: 100_000 });

        expect(page.max_chars).toBe(50_000);
        expect(page.links).toStrictEqual([
          { text: 'last on the page', url: 'https://example.com/a' },
        ]);
        expect(page.total_links).toBe(2);
      });

      it('lists an empty capture’s image-only link on its one page, and none past it', async () => {
        serve('', [{ offset: 0, text: '', url: 'https://example.com/logo' }]);

        const first = await read({ include_links: true });
        const past = await read({ include_links: true, char_offset: 1 });

        expect(first.page).toMatchObject({ text: '', has_more: false, total_links: 1 });
        expect(first.page.links).toStrictEqual([{ text: '', url: 'https://example.com/logo' }]);
        expect(first.content).toContain(
          '**Links on this page:** 1 of 1\n\n- [](<https://example.com/logo>)',
        );
        expect(past.page.links).toStrictEqual([]);
        expect(past.page.total_links).toBe(1);
      });

      it('gives every link to exactly one page of a read that follows has_more, at every page size', async () => {
        /** Deterministic PRNG (mulberry32), so a failure reproduces. */
        let seed = 67;
        const random = () => {
          seed = (seed + 0x6d2b79f5) | 0;
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
        };
        const ctx = () => createMockContext({ errors: iaGetSnapshot.errors });
        const page = (char_offset: number, max_chars: number) =>
          iaGetSnapshot.handler(
            iaGetSnapshot.input.parse({
              url: PAGE_URL,
              timestamp: TIMESTAMP,
              include_links: true,
              char_offset,
              max_chars,
            }),
            ctx(),
          );

        for (let trial = 0; trial < 40; trial++) {
          // The first trials are the edges: an empty text, and one or two characters.
          const total = trial < 3 ? trial : Math.floor(random() * 40);
          const count = trial < 3 ? 2 : Math.floor(random() * 12);
          // Offsets run from 0 to the end of the text inclusive, ties included (an image-only link
          // starts where the next link does).
          const offsets = Array.from({ length: count }, () =>
            Math.floor(random() * (total + 1)),
          ).sort((a, b) => a - b);
          const links = offsets.map((offset, i) => ({
            offset,
            text: `link ${i}`,
            url: `https://example.com/${i}`,
          }));
          serve('t'.repeat(total), links);
          const whole = links.map(({ text, url }) => ({ text, url }));

          for (let maxChars = 1; maxChars <= total + 2; maxChars++) {
            const seen: { text: string; url: string }[] = [];
            for (let charOffset = 0; ; charOffset += maxChars) {
              const result = await page(charOffset, maxChars);
              expect(result.total_links).toBe(count);
              seen.push(...(result.links ?? []));
              if (!result.has_more) break;
            }
            expect(seen, `${count} links over ${total} characters, pages of ${maxChars}`).toEqual(
              whole,
            );
            if (total > 0) expect((await page(total, maxChars)).links).toEqual([]);
          }
        }
      });
    });

    it('returns no links for a capture that is not HTML, on both surfaces', async () => {
      serve('{"links": ["https://example.com/"]}', []);

      const { page, content } = await read({ include_links: true });

      expect(page.links).toStrictEqual([]);
      expect(page.total_links).toBe(0);
      expect(content).toMatch(/\*\*Links on this page:\*\* 0 of 0$/);
    });

    it('rejects an include_links that is not a boolean by its type, without a Wayback call', async () => {
      const malformed: Record<string, unknown> = { include_links: 'yes' };
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: TIMESTAMP,
        ...malformed,
      });

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('include_links:');
      expect(text).not.toContain('Unrecognized key');
      expect(mockService.fetchContent).not.toHaveBeenCalled();
    });
  });

  describe('find (#82)', () => {
    const PAGE_URL = 'https://policies.google.com/privacy';
    const TIMESTAMP = '20230101003632';
    const REPLAY = `https://web.archive.org/web/${TIMESTAMP}/${PAGE_URL}`;
    const TEXT = [
      'Google Privacy Policy',
      'When you use our services, you are trusting us with your information.',
      'You can export a copy of your content in your Google Account.',
      'We collect information to provide better services to all our users.',
      'Exporting and deleting your information',
      'You can EXPORT\tdata from Google products to back it up.',
    ].join('\n');

    type ServiceLink = { offset: number; text: string; url: string };
    const link = (label: string, url: string): ServiceLink => ({
      offset: TEXT.indexOf(label),
      text: label,
      url,
    });
    const LINKS = [
      link('Google Account', 'https://myaccount.google.com/'),
      link('better services', 'https://policies.google.com/technologies/'),
      link('Google products', 'https://takeout.google.com/'),
    ];

    type Result = Awaited<ReturnType<typeof runToolContract>>;
    const textOf = (result: Result) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    /** Serves `text` as the capture, with `links` only when the fetch asks for them, as the service does. */
    const serve = (extra: Record<string, unknown> = {}, text = TEXT) => {
      mockService.buildReplayUrl.mockReturnValue(REPLAY);
      mockService.fetchContent.mockImplementation(
        async (_url: string, _ctx: unknown, _deadline: unknown, options?: { links?: boolean }) => ({
          text,
          replayUrl: REPLAY,
          timestamp: TIMESTAMP,
          status: '200',
          ...(options?.links && { links: LINKS }),
          ...extra,
        }),
      );
    };
    const read = (input: Record<string, unknown> = {}) =>
      runToolContract(iaGetSnapshot, { url: PAGE_URL, timestamp: TIMESTAMP, ...input });

    it('pins a page read without find, links and next-page notice included, on both surfaces', async () => {
      serve();

      const result = await read({ char_offset: 92, max_chars: 80, include_links: true });

      const notice = `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp ${TIMESTAMP} (resolved_timestamp), char_offset 172, and include_links true for the next page.`;
      expect(result.structuredContent).toStrictEqual({
        text: 'You can export a copy of your content in your Google Account.\nWe collect informa',
        replay_url: REPLAY,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        char_offset: 92,
        max_chars: 80,
        has_more: true,
        total_chars: 317,
        links: [{ text: 'Google Account', url: 'https://myaccount.google.com/' }],
        total_links: 3,
        notice,
      });
      expect(textOf(result)).toBe(
        `**Replay URL:** [${REPLAY}](<${REPLAY}>)\n**Resolved Timestamp:** ${TIMESTAMP} | **Status:** 200\n**Offset:** 92 | **Max Chars:** 80 | **Total Chars:** 317 — more follows (next offset: 172)\n\n---\n\nYou can export a copy of your content in your Google Account.\\\nWe collect informa\n\n**Links on this page:** 1 of 3\n\n- [Google Account](<https://myaccount.google.com/>)\n\n\n> ${notice}`,
      );
    });

    /** The notice of a miss from `from` in the capture of `url` at `timestamp`. */
    const miss = (from: number, url = PAGE_URL, timestamp = TIMESTAMP) =>
      `No match for find in the capture of \`${url}\` at ${timestamp} (resolved_timestamp) from char_offset ${from} to the end of its text. Straight and curly quotes and dash variants match each other; other punctuation must match exactly.`;

    it('starts the page at the first match, reading it as the call at that offset without find does, with match_offset, on both surfaces', async () => {
      serve();
      const without = await read({ char_offset: 92, max_chars: 80, include_links: true });

      const found = await read({
        char_offset: 30,
        max_chars: 80,
        include_links: true,
        find: ' you  CAN\nexport ',
      });

      if (!without.structuredContent || typeof without.structuredContent !== 'object') {
        throw new Error('Missing page without find');
      }
      expect(found.structuredContent).toStrictEqual({
        ...without.structuredContent,
        match_offset: 92,
      });
      expect(textOf(found)).toBe(
        textOf(without).replace(
          '— more follows (next offset: 172)\n',
          '— more follows (next offset: 172) | **Match Offset:** 92\n',
        ),
      );
    });

    it('sends the same upstream requests with find as without it', async () => {
      serve();

      await read({ include_links: true });
      await read({ include_links: true, find: 'export' });

      expect(mockService.findClosest).not.toHaveBeenCalled();
      expect(mockService.buildReplayUrl.mock.calls).toEqual([
        [TIMESTAMP, PAGE_URL],
        [TIMESTAMP, PAGE_URL],
      ]);
      const fetched = [REPLAY, expect.anything(), CALL_DEADLINE];
      expect(mockService.fetchContent.mock.calls).toEqual([
        [...fetched, { links: true, page: FIRST_PAGE }],
        [
          ...fetched,
          { links: true, page: { ...FIRST_PAGE, phrase: expect.objectContaining({ length: 6 }) } },
        ],
      ]);
    });

    it('searches on to the next match when the same find is passed with the next-page notice’s char_offset', async () => {
      serve();

      const first = await read({ find: 'export', max_chars: 50 });
      const firstPage = first.structuredContent as { match_offset?: number; notice?: string };
      expect(firstPage.match_offset).toBe(100);
      expect(firstPage.notice).toContain('char_offset 150 for the next page');
      expect(firstPage.notice).not.toContain('find');

      const second = await read({ find: 'export', max_chars: 50, char_offset: 150 });
      expect(second.structuredContent).toMatchObject({
        char_offset: 222,
        match_offset: 222,
        text: TEXT.slice(222, 272),
      });

      // The EXPORT at 270 begins inside that page, so the search from its end passes it.
      const third = await read({ find: 'export', max_chars: 50, char_offset: 272 });
      expect(third.structuredContent).toMatchObject({
        text: '',
        char_offset: 272,
        notice: miss(272),
      });
    });

    it.each([
      [100, 100],
      [101, undefined],
    ])('from char_offset %i reports the match beginning at 100 as %s', async (from, match) => {
      serve();

      const result = await read({ find: 'export a copy', char_offset: from, max_chars: 20 });

      const page = result.structuredContent as { char_offset: number; match_offset?: number };
      expect(page.match_offset).toBe(match);
      expect(page.char_offset).toBe(match ?? from);
    });

    it('returns empty text, no match_offset, no links on the page, the total kept, and the miss notice, on both surfaces', async () => {
      serve();

      const result = await read({
        find: 'right to be forgotten',
        char_offset: 5,
        include_links: true,
      });

      expect(result.structuredContent).toStrictEqual({
        text: '',
        replay_url: REPLAY,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        char_offset: 5,
        max_chars: 50_000,
        has_more: false,
        total_chars: 317,
        links: [],
        total_links: 3,
        notice: miss(5),
      });
      expect(textOf(result)).toBe(
        `**Replay URL:** [${REPLAY}](<${REPLAY}>)\n**Resolved Timestamp:** ${TIMESTAMP} | **Status:** 200\n**Offset:** 5 | **Max Chars:** 50,000 | **Total Chars:** 317 — end of text\n\n---\n\n\n\n**Links on this page:** 0 of 3\n\n\n> ${miss(5)}`,
      );
    });

    it.each([317, 318, 9_999_999])(
      'reads a char_offset of %i, at or past total_chars, as a miss',
      async (char_offset) => {
        serve();

        const result = await read({ find: 'Google', char_offset });

        expect(result.structuredContent).toStrictEqual({
          text: '',
          replay_url: REPLAY,
          resolved_timestamp: TIMESTAMP,
          resolved_status: '200',
          char_offset,
          max_chars: 50_000,
          has_more: false,
          total_chars: 317,
          notice: miss(char_offset),
        });
        expect(textOf(result)).toContain(`> ${miss(char_offset)}`);
      },
    );

    it('reports a confirmed miss after an extended scan beside every other notice, on both surfaces', async () => {
      const target = 'https://policies.google.com/privacy?hl=en';
      serve({
        replayUrl: `https://web.archive.org/web/20230101003700/${target}`,
        timestamp: '20230101003700',
        redirects: [{ status: 301, captureTimestamp: TIMESTAMP, target }],
        page: { totalChars: 5_000_000 },
      });

      const result = await read({ find: 'right to be forgotten', max_chars: 60_000 });

      const notice = `The capture at ${TIMESTAMP} is an archived HTTP 301 redirect to \`${target}\`, and the text comes from the capture Wayback served for that URL (replay_url). max_chars 60,000 is above this server's maximum of 50,000 characters per call, so this page holds up to 50,000. ${miss(0, target, '20230101003700')}`;
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(textOf(result)).toContain(`> ${notice}`);
    });

    it.each(['   ', '\n\t ', '\u0085', '　'])(
      'returns exactly the output of the call without find for the blank find %j, on both surfaces',
      async (find) => {
        serve();
        const without = await read({ char_offset: 92, max_chars: 80, include_links: true });

        const blank = await read({ char_offset: 92, max_chars: 80, include_links: true, find });

        expect(blank.structuredContent).toStrictEqual(without.structuredContent);
        expect(blank.content).toStrictEqual(without.content);
      },
    );

    it('accepts a find of 500 characters and rejects one of 501 before any request', async () => {
      serve();

      const accepted = await read({ find: 'x'.repeat(500) });
      expect(accepted.isError).toBeFalsy();
      expect(mockService.fetchContent).toHaveBeenCalledTimes(1);

      const rejected = await read({ find: 'x'.repeat(501) });
      expect(rejected.isError).toBe(true);
      expect((rejected.structuredContent as { error: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(textOf(rejected)).toContain('find:');
      expect(mockService.fetchContent).toHaveBeenCalledTimes(1);
    });
  });

  describe('a replayed page read by the real WaybackService (#75, #76)', () => {
    const PAGE_URL = 'https://en.wikipedia.org/wiki/ISO_3166-1';
    const TIMESTAMP = '20141230091718';
    const REPLAY = `https://web.archive.org/web/${TIMESTAMP}/${PAGE_URL}`;
    /**
     * An ISO 3166-1 row, its hidden sort key holding a link, then inline links in an
     * emphasised run, and a template holding a link at the very end of the text.
     */
    const HTML =
      '<table><tr><td><span style="display:none;" class="sortkey">Aland Islands !<a href="/wiki/Sort_key">sort key</a></span><span class="sorttext"><a href="/wiki/%C3%85land_Islands" title="Åland Islands">Åland Islands</a></span></td><td>AX</td></tr></table><p>Name changes <i>(<a href="/wiki/Afghanistan">Afghanistan</a>, <a href="/wiki/Azerbaijan">Azerbaijan</a>)</i><template><a href="/wiki/Template_link">template</a></template></p>';
    const TEXT = 'Åland Islands\tAX\nName changes (Afghanistan, Azerbaijan)';
    const ALAND = {
      text: 'Åland Islands',
      url: 'https://en.wikipedia.org/wiki/%C3%85land_Islands',
    };
    const AFGHANISTAN = { text: 'Afghanistan', url: 'https://en.wikipedia.org/wiki/Afghanistan' };
    const AZERBAIJAN = { text: 'Azerbaijan', url: 'https://en.wikipedia.org/wiki/Azerbaijan' };
    const HEADER = `**Replay URL:** [${REPLAY}](<${REPLAY}>)\n**Resolved Timestamp:** ${TIMESTAMP} | **Status:** 200`;
    const listed = (...links: { text: string; url: string }[]) =>
      links.map((l) => `\n- [${l.text}](<${l.url}>)`).join('');

    let http: FetchMockHarness;

    beforeEach(() => {
      (getWaybackService as ReturnType<typeof vi.fn>).mockReturnValue(
        new WaybackService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          createInMemoryStorage(),
        ),
      );
      http = createFetchMock([
        {
          method: 'GET',
          match: REPLAY,
          respond: new Response(HTML, { headers: { 'content-type': 'text/html; charset=UTF-8' } }),
        },
      ]);
      http.install();
    });

    afterEach(() => {
      http.restore();
    });

    const read = async (input: Record<string, unknown> = {}) => {
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: TIMESTAMP,
        ...input,
      });
      expect(result.isError).toBeFalsy();
      const content = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { page: result.structuredContent as Record<string, unknown>, content };
    };

    it('reads the row without its hidden sort key, the links’ tags adding no space, and lists no links without include_links, on both surfaces', async () => {
      const { page, content } = await read();

      expect(page).toStrictEqual({
        text: TEXT,
        replay_url: REPLAY,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        char_offset: 0,
        max_chars: 50_000,
        has_more: false,
        total_chars: 55,
      });
      expect(content).toBe(
        `${HEADER}\n**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** 55 — end of text\n\n---\n\nÅland Islands\tAX\\\nName changes (Afghanistan, Azerbaijan)`,
      );
      expect(http.calls).toHaveLength(1);
    });

    it('lists the inline links and leaves out the hidden sort key’s and the template’s, with include_links, on both surfaces', async () => {
      const { page, content } = await read({ include_links: true });

      expect(page.text).toBe(TEXT);
      expect(page.total_chars).toBe(55);
      expect(page.links).toStrictEqual([ALAND, AFGHANISTAN, AZERBAIJAN]);
      expect(page.total_links).toBe(3);
      expect(content).toBe(
        `${HEADER}\n**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** 55 — end of text\n\n---\n\nÅland Islands\tAX\\\nName changes (Afghanistan, Azerbaijan)\n\n**Links on this page:** 3 of 3\n${listed(ALAND, AFGHANISTAN, AZERBAIJAN)}`,
      );
      expect(http.calls).toHaveLength(1);
    });

    it('pages the text past the removed hidden part by the text returned: has_more, total_chars, and each link on one page agree, and a page past the end is empty, on both surfaces', async () => {
      const first = await read({ include_links: true, max_chars: 28 });
      const second = await read({ include_links: true, max_chars: 28, char_offset: 28 });
      const past = await read({ include_links: true, max_chars: 28, char_offset: 56 });

      const next = `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp ${TIMESTAMP} (resolved_timestamp), char_offset 28, and include_links true for the next page.`;
      expect(first.page).toStrictEqual({
        text: 'Åland Islands\tAX\nName change',
        replay_url: REPLAY,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        char_offset: 0,
        max_chars: 28,
        has_more: true,
        total_chars: 55,
        links: [ALAND],
        total_links: 3,
        notice: next,
      });
      expect(first.content).toBe(
        `${HEADER}\n**Offset:** 0 | **Max Chars:** 28 | **Total Chars:** 55 — more follows (next offset: 28)\n\n---\n\nÅland Islands\tAX\\\nName change\n\n**Links on this page:** 1 of 3\n${listed(ALAND)}\n\n\n> ${next}`,
      );

      expect(second.page).toStrictEqual({
        text: 's (Afghanistan, Azerbaijan)',
        replay_url: REPLAY,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        char_offset: 28,
        max_chars: 28,
        has_more: false,
        total_chars: 55,
        links: [AFGHANISTAN, AZERBAIJAN],
        total_links: 3,
      });
      expect(second.content).toBe(
        `${HEADER}\n**Offset:** 28 | **Max Chars:** 28 | **Total Chars:** 55 — end of text\n\n---\n\ns (Afghanistan, Azerbaijan)\n\n**Links on this page:** 2 of 3\n${listed(AFGHANISTAN, AZERBAIJAN)}`,
      );
      expect(`${first.page.text}${second.page.text}`).toBe(TEXT);

      const pastEnd =
        "char_offset 56 is at or past the end of this capture's 55 characters; use a char_offset below 55.";
      expect(past.page).toMatchObject({
        text: '',
        char_offset: 56,
        has_more: false,
        total_chars: 55,
        links: [],
        total_links: 3,
        notice: pastEnd,
      });
      expect(past.content).toBe(
        `${HEADER}\n**Offset:** 56 | **Max Chars:** 28 | **Total Chars:** 55 — end of text\n\n---\n\n\n\n**Links on this page:** 0 of 3\n\n\n> ${pastEnd}`,
      );
      expect(http.calls).toHaveLength(3);
    });
  });

  describe('sibling links read by the real WaybackService (#75)', () => {
    const PAGE_URL = 'https://elpais.com/';
    const TIMESTAMP = '20210602012419';
    const REPLAY = `https://web.archive.org/web/${TIMESTAMP}/${PAGE_URL}`;
    /** An edition menu: sibling links the page's stylesheet spaces apart. */
    const HTML =
      '<p><a href="/?ed=esp">esp</a><a href="/?ed=ame">ame</a><a href="/?ed=mex">mex</a></p>';
    const ESP = { text: 'esp', url: 'https://elpais.com/?ed=esp' };
    const AME = { text: 'ame', url: 'https://elpais.com/?ed=ame' };
    const MEX = { text: 'mex', url: 'https://elpais.com/?ed=mex' };
    const HEADER = `**Replay URL:** [${REPLAY}](<${REPLAY}>)\n**Resolved Timestamp:** ${TIMESTAMP} | **Status:** 200`;

    let http: FetchMockHarness;

    beforeEach(() => {
      (getWaybackService as ReturnType<typeof vi.fn>).mockReturnValue(
        new WaybackService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          createInMemoryStorage(),
        ),
      );
      http = createFetchMock([
        {
          method: 'GET',
          match: REPLAY,
          respond: new Response(HTML, { headers: { 'content-type': 'text/html; charset=UTF-8' } }),
        },
      ]);
      http.install();
    });

    afterEach(() => {
      http.restore();
    });

    const read = async (input: Record<string, unknown>) => {
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: TIMESTAMP,
        include_links: true,
        ...input,
      });
      expect(result.isError).toBeFalsy();
      const content = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { page: result.structuredContent as Record<string, unknown>, content };
    };

    it('keeps a space between the links in text, outside each link’s text, and lists each link on the page its text starts on, on both surfaces', async () => {
      const whole = await read({});
      const first = await read({ max_chars: 4 });
      const second = await read({ max_chars: 4, char_offset: 4 });

      expect(whole.page).toMatchObject({
        text: 'esp ame mex',
        total_chars: 11,
        links: [ESP, AME, MEX],
        total_links: 3,
      });
      expect(whole.content).toContain('\n\n---\n\nesp ame mex\n\n**Links on this page:** 3 of 3');
      // The space after "esp" ends page 1, so a link whose offset took it in would be listed there.
      expect(first.page).toMatchObject({ text: 'esp ', links: [ESP], total_links: 3 });
      expect(first.content).toContain(
        `${HEADER}\n**Offset:** 0 | **Max Chars:** 4 | **Total Chars:** 11 — more follows (next offset: 4)\n\n---\n\nesp&#32;\n\n**Links on this page:** 1 of 3\n\n- [esp](<${ESP.url}>)`,
      );
      expect(second.page).toMatchObject({ text: 'ame ', links: [AME], total_links: 3 });
      expect(second.content).toContain(
        `**Offset:** 4 | **Max Chars:** 4 | **Total Chars:** 11 — more follows (next offset: 8)\n\n---\n\name&#32;\n\n**Links on this page:** 1 of 3\n\n- [ame](<${AME.url}>)`,
      );
    });
  });

  describe('as_archived (#87)', () => {
    const PAGE_URL = 'https://example.gov/';
    const TIMESTAMP = '20250203014353';
    const REPLAY = `https://web.archive.org/web/${TIMESTAMP}/${PAGE_URL}`;
    const RAW = `https://web.archive.org/web/${TIMESTAMP}id_/${PAGE_URL}`;
    const TEXT =
      'Example Agency for International Development\nExample Agency for International Development';
    const TARGET = 'https://www.example.gov/';

    type Page = Record<string, unknown> & { notice?: string };

    /** Serves the capture as the service reads it: its id_ form and redirect target only when the fetch asks for an as-archived read. */
    const serve = (text = TEXT, extra: Record<string, unknown> = {}) => {
      mockService.buildReplayUrl.mockReturnValue(REPLAY);
      mockService.fetchContent.mockImplementation(
        async (
          _url: string,
          _ctx: unknown,
          _deadline: unknown,
          options?: { asArchived?: boolean; links?: boolean },
        ) => ({
          text,
          replayUrl: options?.asArchived ? RAW : REPLAY,
          timestamp: TIMESTAMP,
          status: '200',
          ...(options?.links && { links: [] }),
          ...(options?.asArchived && { redirectTarget: TARGET }),
          ...extra,
        }),
      );
    };
    const read = async (input: Record<string, unknown> = {}) => {
      const result = await runToolContract(iaGetSnapshot, {
        url: PAGE_URL,
        timestamp: TIMESTAMP,
        ...input,
      });
      expect(result.isError).toBeFalsy();
      const content = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { page: result.structuredContent as Page, content };
    };

    it.each<[input: Record<string, unknown>, options: unknown[]]>([
      [{ as_archived: true }, [{ asArchived: true }]],
      [{ as_archived: true, include_links: true }, [{ links: true, asArchived: true }]],
      [{ as_archived: false, include_links: true }, [{ links: true }]],
      [{ as_archived: false }, []],
      [{}, []],
    ])('asks the page fetch for %o with options %o', async (input, options) => {
      serve();

      await read(input);

      expect(mockService.fetchContent.mock.calls).toEqual([
        [
          REPLAY,
          expect.anything(),
          CALL_DEADLINE,
          { page: FIRST_PAGE, ...Object.assign({}, ...options) },
        ],
      ]);
      expect(mockService.findClosest).not.toHaveBeenCalled();
    });

    it('returns redirect_target and the id_ replay URL on both surfaces', async () => {
      serve();

      const { page, content } = await read({ as_archived: true });

      expect(page).toStrictEqual({
        text: TEXT,
        replay_url: RAW,
        resolved_timestamp: TIMESTAMP,
        resolved_status: '200',
        redirect_target: TARGET,
        char_offset: 0,
        max_chars: 50_000,
        has_more: false,
        total_chars: TEXT.length,
      });
      expect(content).toBe(
        `**Replay URL:** [${RAW.replace('id_', 'id\\_')}](<${RAW}>)\n**Resolved Timestamp:** ${TIMESTAMP} | **Status:** 200\n**Redirect Target:** [${TARGET}](<${TARGET}>)\n**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** ${TEXT.length} — end of text\n\n---\n\nExample Agency for International Development\\\nExample Agency for International Development`,
      );
    });

    it('returns an archived redirect as the capture: its status, empty text, and redirect_target, with no notice', async () => {
      const PDF = 'http://www.example.org/documents/workflow.pdf';
      const PDF_RAW = `https://web.archive.org/web/20250805171636id_/${PDF}`;
      mockService.buildReplayUrl.mockReturnValue(
        `https://web.archive.org/web/20250805171636/${PDF}`,
      );
      mockService.fetchContent.mockResolvedValue({
        text: '',
        replayUrl: PDF_RAW,
        timestamp: '20250805171636',
        status: '301',
        redirectTarget: 'http://www.example.org/',
      });

      const result = await runToolContract(iaGetSnapshot, {
        url: PDF,
        timestamp: '20250805171636',
        as_archived: true,
      });

      expect(result.structuredContent).toStrictEqual({
        text: '',
        replay_url: PDF_RAW,
        resolved_timestamp: '20250805171636',
        resolved_status: '301',
        redirect_target: 'http://www.example.org/',
        char_offset: 0,
        max_chars: 50_000,
        has_more: false,
        total_chars: 0,
      });
      const content = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(content).toContain('**Resolved Timestamp:** 20250805171636 | **Status:** 301');
      expect(content).toContain(
        '**Redirect Target:** [http://www.example.org/](<http://www.example.org/>)',
      );
    });

    it('keys the past-end notice on the total_chars of the text the read sliced, as archived or replayed', async () => {
      const replayed = `${TEXT}\nreplay banner`;
      mockService.buildReplayUrl.mockReturnValue(REPLAY);
      mockService.fetchContent.mockImplementation(
        async (
          _url: string,
          _ctx: unknown,
          _deadline: unknown,
          options?: { asArchived?: boolean },
        ) => ({
          text: options?.asArchived ? TEXT : replayed,
          replayUrl: options?.asArchived ? RAW : REPLAY,
          timestamp: TIMESTAMP,
          status: '200',
        }),
      );

      const archived = await read({ as_archived: true, char_offset: TEXT.length });
      const replay = await read({ char_offset: TEXT.length });

      const notice = `char_offset ${TEXT.length} is at or past the end of this capture's ${TEXT.length} characters; use a char_offset below ${TEXT.length}.`;
      expect(archived.page).toMatchObject({ text: '', total_chars: TEXT.length, notice });
      expect(archived.content).toContain(`> ${notice}`);
      expect(replay.page).toMatchObject({ text: replayed.slice(TEXT.length) });
      expect(replay.page.notice).toBeUndefined();
    });

    it('says an archived redirect read as archived holds no text for a char_offset past 0', async () => {
      mockService.buildReplayUrl.mockReturnValue(REPLAY);
      mockService.fetchContent.mockResolvedValue({
        text: '',
        replayUrl: RAW,
        timestamp: TIMESTAMP,
        status: '301',
        redirectTarget: TARGET,
      });

      const { page, content } = await read({ as_archived: true, char_offset: 5 });

      const notice = "char_offset 5 is past the end of this capture's text, which is empty.";
      expect(page).toMatchObject({ text: '', resolved_status: '301', total_chars: 0, notice });
      expect(content).toContain(`> ${notice}`);
    });

    it('leaves redirect_target out, on both surfaces, when the service reads none', async () => {
      serve(TEXT, { redirectTarget: undefined });

      const { page, content } = await read({ as_archived: true });

      expect(page).not.toHaveProperty('redirect_target');
      expect(content).not.toContain('Redirect Target');
    });

    const NEXT_PAGE = (charOffset: number, options: string) =>
      `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp ${TIMESTAMP} (resolved_timestamp), char_offset ${charOffset}, ${options} for the next page.`;

    it.each([
      [{ as_archived: true }, NEXT_PAGE(10, 'and as_archived true')],
      [
        { as_archived: true, include_links: true },
        NEXT_PAGE(10, 'include_links true, and as_archived true'),
      ],
    ])(
      'names as_archived true in the next-page notice for %o, on both surfaces',
      async (input, notice) => {
        serve();

        const { page, content } = await read({ ...input, max_chars: 10 });

        expect(page.notice).toBe(notice);
        expect(content).toContain(`> ${notice}`);
      },
    );

    it('names as_archived true in the find-miss notice, on both surfaces', async () => {
      serve();

      const { page, content } = await read({ as_archived: true, find: 'not there' });

      const notice = `No match for find in the capture of \`${PAGE_URL}\` at ${TIMESTAMP} (resolved_timestamp), read with as_archived true, from char_offset 0 to the end of its text. Straight and curly quotes and dash variants match each other; other punctuation must match exactly.`;
      expect(page).toMatchObject({ text: '', has_more: false, notice });
      expect(content).toContain(`> ${notice}`);
    });

    it('joins the cut and next-page notices of an as-archived read into one', async () => {
      serve(TEXT, { truncatedAtBytes: 4_194_304 });

      const { page } = await read({ as_archived: true, max_chars: 10 });

      expect(page.notice).toBe(
        `The scan stopped after the first 4,194,304 bytes. Counts cover the portion read and can grow on later pages. ${NEXT_PAGE(10, 'and as_archived true')}`,
      );
    });

    it('keeps the notices of a read without as_archived as they were', async () => {
      serve();

      const next = await read({ max_chars: 10 });
      const missed = await read({ find: 'not there' });

      expect(next.page.notice).toBe(
        `More text follows: call ia_get_snapshot again with url \`${PAGE_URL}\`, timestamp ${TIMESTAMP} (resolved_timestamp), and char_offset 10 for the next page.`,
      );
      expect(missed.page.notice).toBe(
        `No match for find in the capture of \`${PAGE_URL}\` at ${TIMESTAMP} (resolved_timestamp) from char_offset 0 to the end of its text. Straight and curly quotes and dash variants match each other; other punctuation must match exactly.`,
      );
      expect(next.page).not.toHaveProperty('redirect_target');
    });
  });

  describe('format', () => {
    it('renders replay URL, resolved timestamp, status, paging, and text', () => {
      const output = {
        text: 'Archived page body text.',
        replay_url: 'https://web.archive.org/web/20200101120000/https://example.com',
        resolved_timestamp: '20200101120000',
        resolved_status: '200',
        char_offset: 0,
        max_chars: 50_000,
        has_more: false,
        total_chars: 24,
      };
      const blocks = iaGetSnapshot.format!(output);
      expect(blocks.some((b) => b.type === 'text')).toBe(true);
      const text = blocks.map((b) => (b as { type: string; text: string }).text).join('');
      expect(text).toContain(output.replay_url);
      expect(text).toContain(output.resolved_timestamp);
      expect(text).toContain(output.resolved_status);
      expect(text).toContain(
        '**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** 24 — end of text',
      );
      expect(text).toContain(output.text);
    });

    it('keeps a page’s leading tab and spaces, cell tabs, and blank line, so the text reads back exactly (#66)', () => {
      const replay =
        'https://web.archive.org/web/20150103131822/http://www.iana.org/domains/reserved';
      const text =
        '\tTitle\t\tReserved Top Level DNS Names\n   1. Introduction....1\nDomain\tLanguage\n\nEnd of text';
      const block = firstTextBlock(
        iaGetSnapshot.format!({
          text,
          replay_url: replay,
          resolved_timestamp: '20150103131822',
          resolved_status: '200',
          char_offset: 0,
          max_chars: 50_000,
          has_more: false,
          total_chars: text.length,
        }),
      );

      // A CommonMark parse reads the text back exactly: edge whitespace as character
      // references, each line break as a hard break, the blank line as one standing alone.
      expect(block.text).toBe(
        `**Replay URL:** [${replay}](<${replay}>)\n**Resolved Timestamp:** 20150103131822 | **Status:** 200\n**Offset:** 0 | **Max Chars:** 50,000 | **Total Chars:** 89 — end of text\n\n---\n\n&#9;Title\t\tReserved Top Level DNS Names\\\n&#32;  1. Introduction....1\\\nDomain\tLanguage\\\n\\\nEnd of text`,
      );
    });
  });

  describe('links list in format() in linear time (#67)', () => {
    const fill = (unit: string, n: number): string =>
      unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    const url = 'https://example.com/';

    /** Worst cases for the list: label escaping, a URL's destination escaping, and the link count. */
    const WORST_CASES: [name: string, build: (n: number) => { text: string; url: string }[]][] = [
      ['a label of brackets and backslashes', (n) => [{ text: fill('\\]', n), url }]],
      ['a label of backtick runs', (n) => [{ text: fill('``a', n), url }]],
      [
        'a label on one long line ending in a break',
        (n) => [{ text: `${fill('§1 x', n - 2)}\ny`, url }],
      ],
      ['a label of breaks throughout', (n) => [{ text: fill('  \r\n', n), url }]],
      [
        'a URL of near-entity ampersands',
        (n) => [{ text: 'a', url: `${url}?${fill('&#1234567', n)}` }],
      ],
      [
        'a URL of angle brackets and backslashes',
        (n) => [{ text: 'a', url: `${url}${fill('<\\>', n)}` }],
      ],
      [
        'many short links',
        (n) => Array.from({ length: n / 25 }, (_, i) => ({ text: `l${i}`, url: `${url}${i}` })),
      ],
    ];

    /** CPU ceiling per call: 1 µs per character, about 12× the slowest shape measured (a label of breaks throughout: 23 ms at 320k on Bun, 27 ms on Node). */
    const MAX_CPU_MS_PER_CHAR = 0.001;

    it.each(WORST_CASES)(
      'renders %s in linear time',
      async (_name, build) => {
        await expectLinearDoubling((n) => {
          const links = build(n);
          const result = {
            text: '',
            replay_url: 'https://web.archive.org/web/20200101000000/https://example.com/',
            resolved_timestamp: '20200101000000',
            resolved_status: '200',
            char_offset: 0,
            max_chars: 50_000,
            has_more: false,
            total_chars: 0,
            links,
            total_links: links.length,
          };
          return () => iaGetSnapshot.format!(result);
        }, MAX_CPU_MS_PER_CHAR);
      },
      0,
    );
  });

  describe('next-page notice url code span in linear time', () => {
    const fill = (unit: string, n: number): string =>
      unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    /** Worst cases for sizing a code span's delimiters: backtick runs, edge spaces, and line breaks. */
    const WORST_CASES: [name: string, build: (n: number) => string][] = [
      ['one backtick run', (n) => fill('`', n)],
      ['alternating backticks', (n) => fill('a`', n)],
      ['spaces at both ends', (n) => ` ${fill('a', n - 2)} `],
      ['a long URL', (n) => `https://example.com/${fill('a/', n - 20)}`],
      ['one long line ending in a break', (n) => `${fill('§1 x', n - 2)}\ny`],
      ['breaks throughout', (n) => fill('  \r\n', n)],
    ];

    /** CPU ceiling per call: 0.5 µs per character, about 35× the slowest shape measured (4.5 ms at 320k). */
    const MAX_CPU_MS_PER_CHAR = 0.0005;

    it.each(WORST_CASES)(
      'wraps %s in linear time',
      async (_name, build) => {
        await expectLinearDoubling((n) => {
          const url = build(n);
          return () => markdown().inlineCode(url).build();
        }, MAX_CPU_MS_PER_CHAR);
      },
      0,
    );
  });

  describe('as_archived error-page notice gating (#123)', () => {
    const REPLAY = 'https://web.archive.org/web/20250126161946id_/https://example.com/';

    it.each([
      ['400', true],
      ['403', true],
      ['500', true],
      ['599', true],
      ['200', false],
      ['301', false],
      ['302', false],
    ])('status %s with as_archived true -> error-page notice=%s', async (status, hasNotice) => {
      mockService.buildReplayUrl.mockReturnValue(REPLAY.replace('id_/', '/'));
      mockService.fetchContent.mockResolvedValue({
        text: status.startsWith('3') ? '' : 'body',
        replayUrl: REPLAY,
        timestamp: '20250126161946',
        status,
        ...(status.startsWith('3') && { redirectTarget: 'https://example.com/next' }),
      });

      const result = await runToolContract(iaGetSnapshot, {
        url: 'https://example.com/',
        timestamp: '20250126161946',
        as_archived: true,
      });

      const sc = result.structuredContent as { notice?: string };
      if (hasNotice) expect(sc.notice).toContain(`HTTP ${status} error page`);
      else expect(sc.notice).toBeUndefined();
    });
  });

  describe('PDF snapshot surface (#141)', () => {
    const PDF_URL = 'https://www.irs.gov/pub/irs-pdf/f1040.pdf';
    const PDF_TS = '20200101164020';
    const PDF_REPLAY = `https://web.archive.org/web/${PDF_TS}/${PDF_URL}`;
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('surfaces page_count on structuredContent and **Pages:** N in content[], keeping page markers unescaped', async () => {
      const pdfText = '--- Page 1 ---\nForm 1040\n\n--- Page 2 ---\nPage 2';
      mockService.buildReplayUrl.mockReturnValue(PDF_REPLAY);
      mockService.fetchContent.mockResolvedValue({
        text: pdfText,
        replayUrl: PDF_REPLAY,
        timestamp: PDF_TS,
        status: '200',
        pageCount: 2,
        page: { totalChars: pdfText.length },
      });

      const result = await runToolContract(iaGetSnapshot, { url: PDF_URL, timestamp: PDF_TS });

      expect(result.structuredContent).toMatchObject({
        text: pdfText,
        page_count: 2,
        has_more: false,
        total_chars: pdfText.length,
      });
      const rendered = textOf(result);
      expect(rendered).toContain(
        '**Resolved Timestamp:** 20200101164020 | **Status:** 200 | **Pages:** 2',
      );
      expect(rendered).toContain('--- Page 1 ---');
      expect(rendered).toContain('--- Page 2 ---');
    });

    it('omits page_count and **Pages:** on non-PDF captures', async () => {
      const htmlReplay = 'https://web.archive.org/web/20200101164020/https://example.com/';
      mockService.buildReplayUrl.mockReturnValue(htmlReplay);
      mockService.fetchContent.mockResolvedValue({
        text: 'Hello',
        replayUrl: htmlReplay,
        timestamp: PDF_TS,
        status: '200',
      });

      const result = await runToolContract(iaGetSnapshot, {
        url: 'https://example.com/',
        timestamp: PDF_TS,
      });

      expect(result.structuredContent).not.toHaveProperty('page_count');
      expect(textOf(result)).not.toContain('**Pages:**');
    });

    it('emits a no-text-layer notice naming replay_url for image-only PDFs on both surfaces', async () => {
      mockService.buildReplayUrl.mockReturnValue(PDF_REPLAY);
      mockService.fetchContent.mockResolvedValue({
        text: '',
        replayUrl: PDF_REPLAY,
        timestamp: PDF_TS,
        status: '200',
        pageCount: 3,
        pdfNoTextLayer: true,
        page: { totalChars: 0 },
      });

      const result = await runToolContract(iaGetSnapshot, { url: PDF_URL, timestamp: PDF_TS });

      expect(result.structuredContent).toMatchObject({
        text: '',
        page_count: 3,
        has_more: false,
        total_chars: 0,
        notice: expect.stringContaining('3-page PDF has no extractable text layer'),
      });
      expect((result.structuredContent as { notice: string }).notice).toContain(PDF_REPLAY);
      const rendered = textOf(result);
      expect(rendered).toContain('**Pages:** 3');
      expect(rendered).toContain('no extractable text layer');
      expect(rendered).toContain(PDF_REPLAY);
    });

    it('formats PDF-specific non_text_capture details (over-cap, encrypted, damaged) with redirects preserved', async () => {
      const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
      mockService.buildReplayUrl.mockReturnValue(PDF_REPLAY);
      mockService.fetchContent.mockRejectedValue(
        notFound(`The capture at ${PDF_REPLAY} is a password-protected (encrypted) PDF.`, {
          mediaType: 'application/pdf',
          replayUrl: PDF_REPLAY,
          detail: 'is a password-protected (encrypted) PDF, so its text cannot be extracted',
          redirects: [
            {
              status: 301,
              captureTimestamp: PDF_TS,
              target: 'https://www.irs.gov/pub/irs-pdf/f1040.pdf',
            },
          ],
        }),
      );

      const result = await runToolContract(iaGetSnapshot, {
        url: 'https://example.com/old.pdf',
        timestamp: PDF_TS,
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining(
            `archived HTTP 301 redirect to https://www.irs.gov/pub/irs-pdf/f1040.pdf; the capture Wayback served for that URL is a password-protected (encrypted) PDF, so its text cannot be extracted; the original file is at ${PDF_REPLAY}.`,
          ),
          data: {
            reason: 'non_text_capture',
            mediaType: 'application/pdf',
            replayUrl: PDF_REPLAY,
          },
        },
      });
      const rendered = textOf(result);
      expect(rendered).toContain('password-protected (encrypted) PDF');
      expect(rendered).toContain(PDF_REPLAY);
    });
  });
});
