/**
 * @fileoverview Unit tests for bounded PDF download, single-flight abortable parse mutex,
 * and page-by-page PDF text extraction.
 * @module tests/services/pdf-snapshot
 */

import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallDeadline } from '@/services/call-deadline.js';
import { compilePhrase } from '@/services/phrase-matcher.js';
import {
  createPdfParseMutex,
  extractPdfSnapshot,
  MAX_PDF_BYTES,
  type PdfCaptureMeta,
  readPdfBytes,
} from '@/services/wayback/pdf-snapshot.js';
import { buildTestPdf } from '../helpers/test-pdf.js';

const META: PdfCaptureMeta = {
  mediaType: 'application/pdf',
  replayUrl: 'https://web.archive.org/web/20200101164020/https://example.com/report.pdf',
  redirects: [],
};

const REDIRECT_META: PdfCaptureMeta = {
  mediaType: 'application/pdf',
  replayUrl: 'https://web.archive.org/web/20200101164020/https://example.org/final.pdf',
  redirects: [
    { status: 301, captureTimestamp: '20200101164020', target: 'https://example.org/final.pdf' },
  ],
};

function makeDeadline(remainingMs = 55_000, budgetSeconds = 55): CallDeadline {
  const endsAt = Date.now() + remainingMs;
  const remaining = () => Math.max(0, endsAt - Date.now());
  return {
    budgetSeconds,
    requestTimeoutMs: 30_000,
    remainingMs: remaining,
    nextTimeoutMs: () => Math.min(30_000, remaining()),
    assertTimeLeft() {
      if (remaining() <= 1) {
        throw Object.assign(new Error('expired'), {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded', retryable: false },
        });
      }
    },
    isExpiry: () => false,
  };
}

/** Minimal encrypted PDF that triggers pdf.js `PasswordException` (no password supplied). */
function buildEncryptedPdf(): Uint8Array {
  const raw = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>
endobj
4 0 obj
<< /Filter /Standard /V 1 /R 2 /O (01234567890123456789012345678901) /U (01234567890123456789012345678901) /P -4 >>
endobj
trailer
<< /Size 5 /Root 1 0 R /Encrypt 4 0 R /ID [(0123456789abcdef) (0123456789abcdef)] >>
startxref
0
%%EOF
`;
  return new TextEncoder().encode(raw);
}

function trackedStream(chunks: Uint8Array[]) {
  let index = 0;
  const stats = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        stats.pulled++;
        const next = chunks[index++];
        if (!next) return controller.close();
        controller.enqueue(next);
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, stats };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('readPdfBytes', () => {
  it('accepts the full 25 MiB with or without a declared size', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    for (const headers of [new Headers(), new Headers({ 'content-length': '26214400' })]) {
      const { stream, stats } = trackedStream(Array.from({ length: 25 }, () => chunk));
      const bytes = await readPdfBytes(
        new Response(stream, { headers }),
        META,
        makeDeadline(),
        new AbortController().signal,
      );
      expect(bytes.byteLength).toBe(26_214_400);
      expect(stats.cancelled).toBe(false);
    }
  });
  it('cancels body unread when Content-Length exceeds 25 MiB, preserving redirects', async () => {
    const { stream, stats } = trackedStream([new Uint8Array([1, 2, 3])]);
    const declared = MAX_PDF_BYTES + 1;
    const response = new Response(stream, {
      headers: {
        'content-type': 'application/pdf',
        'content-length': String(declared),
      },
    });

    const err = await readPdfBytes(
      response,
      REDIRECT_META,
      makeDeadline(),
      new AbortController().signal,
    ).catch((e: unknown) => e);

    expect(stats).toEqual({ pulled: 0, cancelled: true });
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('26,214,401 bytes'),
      data: {
        mediaType: 'application/pdf',
        replayUrl: REDIRECT_META.replayUrl,
        redirects: REDIRECT_META.redirects,
        detail: expect.stringContaining('25 MiB'),
      },
    });
  });

  it('aborts and cancels a chunked stream that exceeds 25 MiB mid-transfer', async () => {
    const chunk = new Uint8Array(1024 * 1024); // 1 MiB
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          if (pulled > 30) return controller.close();
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(stream, {
      headers: { 'content-type': 'application/pdf' },
    });

    const err = await readPdfBytes(
      response,
      META,
      makeDeadline(),
      new AbortController().signal,
    ).catch((e: unknown) => e);

    expect(cancelled).toBe(true);
    expect(pulled).toBe(26);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        mediaType: 'application/pdf',
        replayUrl: META.replayUrl,
        detail: expect.stringContaining('25 MiB'),
      },
    });
  });

  it('rejects null and 0-byte bodies as non-text empty PDF', async () => {
    const nullRes = new Response(null, { headers: { 'content-type': 'application/pdf' } });
    const emptyRes = new Response(new Uint8Array(0), {
      headers: { 'content-type': 'application/pdf' },
    });

    for (const res of [nullRes, emptyRes]) {
      const err = await readPdfBytes(res, META, makeDeadline(), new AbortController().signal).catch(
        (e: unknown) => e,
      );
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: {
          mediaType: 'application/pdf',
          replayUrl: META.replayUrl,
          detail: expect.stringContaining('0-byte'),
        },
      });
    }
  });

  it('returns a plain Uint8Array (not a Node Buffer) even when stream yields Buffer chunks', async () => {
    const { stream } = trackedStream([Buffer.from('%PDF-1.4\n'), Buffer.from('body')]);
    const response = new Response(stream, { headers: { 'content-type': 'application/pdf' } });

    const bytes = await readPdfBytes(response, META, makeDeadline(), new AbortController().signal);

    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(bytes)).toBe(false);
    expect(new TextDecoder().decode(bytes)).toBe('%PDF-1.4\nbody');
  });

  it('cancels stream and throws RequestCancelled when signal aborts mid-download', async () => {
    const ac = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { headers: { 'content-type': 'application/pdf' } });

    const promise = readPdfBytes(response, META, makeDeadline(), ac.signal);
    await Promise.resolve();
    ac.abort();

    const err = await promise.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(cancelled).toBe(true);
  });

  it('cancels stream and throws retry_deadline_exceeded Timeout when deadline expires mid-download', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { headers: { 'content-type': 'application/pdf' } });

    const pending = readPdfBytes(
      response,
      META,
      makeDeadline(30, 55),
      new AbortController().signal,
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30);
    const err = await pending;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', retryable: false },
    });
    expect(cancelled).toBe(true);
  });

  it('maps mid-stream connection drop to retryable BodyReadNetworkError', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        queueMicrotask(() => controller.error(new TypeError('terminated')));
      },
    });
    const response = new Response(stream, { headers: { 'content-type': 'application/pdf' } });

    const err = await readPdfBytes(
      response,
      META,
      makeDeadline(),
      new AbortController().signal,
    ).catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { errorSource: 'BodyReadNetworkError' },
    });
  });
});

describe('createPdfParseMutex', () => {
  it('serializes concurrent acquisitions in FIFO order and ignores duplicate releases', async () => {
    const mutex = createPdfParseMutex();
    const signal = new AbortController().signal;
    const deadline = makeDeadline();
    const order: string[] = [];

    const release1 = await mutex.acquire(signal, deadline);
    order.push('acquired-1');

    const p2 = mutex.acquire(signal, deadline).then((rel) => {
      order.push('acquired-2');
      return rel;
    });
    const p3 = mutex.acquire(signal, deadline).then((rel) => {
      order.push('acquired-3');
      return rel;
    });

    release1();
    release1(); // duplicate release must not disrupt holder 2
    const release2 = await p2;
    expect(order).toEqual(['acquired-1', 'acquired-2']);

    release2();
    const release3 = await p3;
    expect(order).toEqual(['acquired-1', 'acquired-2', 'acquired-3']);
    release3();
  });

  it('aborts a queued waiter immediately on signal without disrupting the active parse or later waiters', async () => {
    const mutex = createPdfParseMutex();
    const activeSignal = new AbortController().signal;
    const waiter2Ac = new AbortController();
    const waiter3Signal = new AbortController().signal;
    const deadline = makeDeadline();

    const release1 = await mutex.acquire(activeSignal, deadline);
    const p2 = mutex.acquire(waiter2Ac.signal, deadline);
    const p3 = mutex.acquire(waiter3Signal, deadline);

    waiter2Ac.abort();
    const err2 = await p2.catch((e: unknown) => e);
    expect(err2).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    release1();
    const release3 = await p3;
    release3();
  });

  it('rejects a queued waiter immediately on deadline expiry without stranding subsequent waiters', async () => {
    vi.useFakeTimers();
    const mutex = createPdfParseMutex();
    const signal = new AbortController().signal;

    const release1 = await mutex.acquire(signal, makeDeadline(55_000));
    const p2 = mutex.acquire(signal, makeDeadline(25, 55));
    const p3 = mutex.acquire(signal, makeDeadline(55_000));

    const expired = p2.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(25);
    const err2 = await expired;
    expect(err2).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringContaining('55 s call deadline'),
    });

    release1();
    const release3 = await p3;
    release3();
  });

  it('rejects pre-aborted or pre-expired callers immediately without locking the mutex', async () => {
    const mutex = createPdfParseMutex();
    const aborted = new AbortController();
    aborted.abort();

    await expect(mutex.acquire(aborted.signal, makeDeadline())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await expect(
      mutex.acquire(new AbortController().signal, makeDeadline(0, 55)),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringContaining('55 s call deadline'),
    });

    // Mutex remains unlocked and immediately acquirable.
    const release = await mutex.acquire(new AbortController().signal, makeDeadline());
    release();
  });
});

describe('extractPdfSnapshot', () => {
  it('opens a Latin PDF when the local character map directory uses Windows separators', async () => {
    const directory = fileURLToPath('file:///C:/Program%20Files/archive/cmaps/', { windows: true });
    vi.resetModules();
    vi.doMock('node:url', { spy: true });
    try {
      const url = await import('node:url');
      vi.mocked(url.fileURLToPath).mockReturnValue(directory);
      const windows = await import('@/services/wayback/pdf-snapshot.js');
      const result = await windows.extractPdfSnapshot(
        buildTestPdf([['Alphabet']]),
        META,
        {},
        makeDeadline(),
        new AbortController().signal,
      );
      expect(result.text).toBe('--- Page 1 ---\nAlphabet');
      expect(url.fileURLToPath).toHaveBeenCalled();
    } finally {
      vi.doUnmock('node:url');
      vi.resetModules();
    }
  });

  it('extracts multi-page PDF with page-break markers and pageCount, and accepts Node Buffer input', async () => {
    const pdf = buildTestPdf([
      ['First page title', 'Line two on page one'],
      ['Second page heading', 'Closing line'],
    ]);
    const nodeBuffer = Buffer.from(pdf);

    const result = await extractPdfSnapshot(
      nodeBuffer,
      META,
      { page: { offset: 0, maxChars: 50_000 } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );

    expect(result).toEqual({
      text: '--- Page 1 ---\nFirst page title\nLine two on page one\n\n--- Page 2 ---\nSecond page heading\nClosing line',
      pageCount: 2,
      page: {
        totalChars:
          '--- Page 1 ---\nFirst page title\nLine two on page one\n\n--- Page 2 ---\nSecond page heading\nClosing line'
            .length,
      },
    });
    expect(result.pdfNoTextLayer).toBeUndefined();
  });

  it('skips blank pages when emitting markers while preserving true page numbers and pageCount', async () => {
    const pdf = buildTestPdf([[], ['Body on page two'], [], ['Appendix on page four']]);

    const result = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: 50_000 } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );

    expect(result.pageCount).toBe(4);
    expect(result.text).toBe(
      '--- Page 2 ---\nBody on page two\n\n--- Page 4 ---\nAppendix on page four',
    );
  });

  it('flags image-only / blank PDFs with empty text, pageCount, and pdfNoTextLayer: true', async () => {
    const pdf = buildTestPdf([[], [], []]);

    const result = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: 50_000 }, links: true },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );

    expect(result).toEqual({
      text: '',
      pageCount: 3,
      pdfNoTextLayer: true,
      page: { totalChars: 0, totalLinks: 0 },
      links: [],
    });
  });

  it('stops extracting pages early once char_offset + max_chars + 1 lookahead is filled', async () => {
    const pdf = buildTestPdf([
      ['Page one has plenty of text to fill the first small window easily.'],
      ['Page two content should never need to be counted when page one already fills lookahead.'],
      ['Page three content is far past the early stop point.'],
    ]);
    const pageOneFormatted =
      '--- Page 1 ---\nPage one has plenty of text to fill the first small window easily.';

    const first = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: 30 } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );

    expect(first.pageCount).toBe(3);
    expect(first.text).toBe(pageOneFormatted.slice(0, 30));
    expect(first.page?.totalChars).toBe(pageOneFormatted.length);
    expect(first.text.length).toBeLessThan(first.page!.totalChars);

    // Continuation spanning page 1 -> page 2 boundary slices seamlessly.
    const across = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: pageOneFormatted.length - 10, maxChars: 40 } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );
    expect(across.text).toContain('--- Page 2 ---');
    expect(across.text.length).toBe(40);
  });

  it('does not stop prematurely when page 1 ends at exact char_offset + max_chars (reads next page for lookahead)', async () => {
    const pdf = buildTestPdf([['Exact'], ['Next']]);
    const pageOneLen = '--- Page 1 ---\nExact'.length;

    const result = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: pageOneLen } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );

    expect(result.text).toBe('--- Page 1 ---\nExact');
    expect(result.page?.totalChars).toBe('--- Page 1 ---\nExact\n\n--- Page 2 ---\nNext'.length);
  });

  it('supports find with case/whitespace/punctuation folding, early stop, cross-page match, and miss', async () => {
    const pdf = buildTestPdf([
      ['Header line', 'Standard', 'deduction rules apply here and continue with extra text.'],
      ['Section two mentions non-standard items later.'],
      ['Third page filler text.'],
    ]);

    // Match on page 1 with case + newline whitespace folding, stopping early after page 1.
    const hit = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: 35, phrase: compilePhrase('STANDARD DEDUCTION') } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );
    const page1Full =
      '--- Page 1 ---\nHeader line\nStandard\ndeduction rules apply here and continue with extra text.';
    expect(hit.pageCount).toBe(3);
    expect(hit.page?.matchOffset).toBe(page1Full.indexOf('Standard\ndeduction'));
    expect(hit.text).toBe(page1Full.slice(hit.page!.matchOffset!, hit.page!.matchOffset! + 35));
    expect(hit.page?.totalChars).toBe(page1Full.length);

    // Match on page 2 using dash folding (en dash matches ASCII hyphen).
    const hit2 = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: 30, phrase: compilePhrase('non\u2013standard') } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );
    expect(hit2.text.startsWith('non-standard')).toBe(true);
    expect(hit2.page?.matchOffset).toBeGreaterThan(page1Full.length);

    // Find miss scans all pages and returns empty text + no matchOffset.
    const miss = await extractPdfSnapshot(
      pdf,
      META,
      { page: { offset: 0, maxChars: 100, phrase: compilePhrase('absent phrase') } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );
    expect(miss.text).toBe('');
    expect(miss.page?.matchOffset).toBeUndefined();
    expect(miss.page?.totalChars).toBeGreaterThan(page1Full.length);
  });

  it('rejects 0-byte, encrypted, and damaged PDFs as non-retried NotFound preserving redirects', async () => {
    const zeroErr = await extractPdfSnapshot(
      new Uint8Array(0),
      REDIRECT_META,
      {},
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    ).catch((e: unknown) => e);
    expect(zeroErr).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        mediaType: 'application/pdf',
        replayUrl: REDIRECT_META.replayUrl,
        redirects: REDIRECT_META.redirects,
        detail: expect.stringContaining('0-byte'),
      },
    });

    const encErr = await extractPdfSnapshot(
      buildEncryptedPdf(),
      REDIRECT_META,
      {},
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    ).catch((e: unknown) => e);
    expect(encErr).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        mediaType: 'application/pdf',
        replayUrl: REDIRECT_META.replayUrl,
        redirects: REDIRECT_META.redirects,
        detail: expect.stringContaining('encrypted'),
      },
    });

    const corruptErr = await extractPdfSnapshot(
      new TextEncoder().encode('%PDF-1.7\nnot valid objects'),
      REDIRECT_META,
      {},
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    ).catch((e: unknown) => e);
    expect(corruptErr).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        mediaType: 'application/pdf',
        replayUrl: REDIRECT_META.replayUrl,
        redirects: REDIRECT_META.redirects,
        detail: expect.stringContaining('damaged or invalid'),
      },
    });
  });

  it('returns links: [] and totalLinks: 0 when include_links is enabled', async () => {
    const pdf = buildTestPdf([['See https://example.com for details']]);
    const result = await extractPdfSnapshot(
      pdf,
      META,
      { links: true, page: { offset: 0, maxChars: 1000 } },
      makeDeadline(),
      new AbortController().signal,
      createPdfParseMutex(),
    );
    expect(result.links).toEqual([]);
    expect(result.page?.totalLinks).toBe(0);
  });

  it('serializes concurrent PDF parses cleanly through a shared mutex', async () => {
    const mutex = createPdfParseMutex();
    const pdfA = buildTestPdf([['Alpha document'], ['Alpha page two']]);
    const pdfB = buildTestPdf([['Beta document'], ['Beta page two']]);

    const [a, b] = await Promise.all([
      extractPdfSnapshot(
        pdfA,
        META,
        { page: { offset: 0, maxChars: 50_000 } },
        makeDeadline(),
        new AbortController().signal,
        mutex,
      ),
      extractPdfSnapshot(
        pdfB,
        META,
        { page: { offset: 0, maxChars: 50_000 } },
        makeDeadline(),
        new AbortController().signal,
        mutex,
      ),
    ]);

    expect(a.text).toContain('Alpha document');
    expect(a.pageCount).toBe(2);
    expect(b.text).toContain('Beta document');
    expect(b.pageCount).toBe(2);
  });
});
