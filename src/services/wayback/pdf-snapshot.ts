/**
 * @fileoverview Bounded PDF snapshot download, abortable single-flight parse serialization,
 * and page-by-page text extraction via `unpdf` with event-loop yielding and early lookahead stop.
 * @module services/wayback/pdf-snapshot
 */

import { fileURLToPath } from 'node:url';
import {
  McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { getDocumentProxy } from 'unpdf';
import type { CallDeadline } from '../call-deadline.js';
import { PhraseMatcher } from '../phrase-matcher.js';
import { bodyReadError } from '../upstream-errors.js';
import type { ReplayOptions } from './read-replay.js';
import type { ArchivedRedirect, SnapshotContent } from './types.js';

/** Maximum PDF size read or parsed (25 MiB). */
export const MAX_PDF_BYTES = 25 * 1024 * 1024;

// Source runs use the development dependency. Installed builds carry only its packed maps.
const cMapDirectory = fileURLToPath(
  import.meta.url.endsWith('.ts')
    ? new URL('./cmaps/', import.meta.resolve('pdfjs-dist/package.json'))
    : new URL('../../cmaps/', import.meta.url),
);
// PDF.js requires a trailing slash. A backslash inside a POSIX directory name is literal.
const cMapUrl = cMapDirectory.endsWith('\\') ? cMapDirectory.replaceAll('\\', '/') : cMapDirectory;

const EMPTY_PDF_DETAIL = 'is an empty (0-byte) PDF, so it has no text to return';
const OVERSIZED_PDF_DETAIL = `is a PDF larger than the 25 MiB (${MAX_PDF_BYTES.toLocaleString('en-US')} bytes) limit`;
const DOWNLOAD_ABORT_MESSAGE = 'Wayback Machine PDF download was aborted.';
const MUTEX_ABORT_MESSAGE =
  'PDF text extraction was aborted while waiting for an earlier PDF parse to finish.';

/** Metadata carried into PDF download and extraction error reporting. */
export interface PdfCaptureMeta {
  mediaType: string;
  redirects: readonly ArchivedRedirect[];
  replayUrl: string;
}

/** Extracted PDF snapshot body returned to `WaybackService.fetchContent`. */
export type PdfSnapshotResult = Pick<
  SnapshotContent,
  'text' | 'links' | 'page' | 'pageCount' | 'pdfNoTextLayer'
>;

/** A single-flight lock whose queued waiters abort immediately on signal or call deadline. */
export interface PdfParseMutex {
  acquire(signal: AbortSignal, deadline: CallDeadline): Promise<() => void>;
}

interface MutexWaiter {
  cleanup: () => void;
  grant: () => void;
  settled: boolean;
}

/** Non-retried `NotFound` carrying the PDF failure cause for `non_text_capture` mapping. */
function nonTextPdfError(meta: PdfCaptureMeta, detail: string, cause?: unknown): McpError {
  return notFound(
    `The capture at ${meta.replayUrl} ${detail}.`,
    {
      mediaType: meta.mediaType,
      replayUrl: meta.replayUrl,
      detail,
      ...(meta.redirects.length > 0 && { redirects: meta.redirects }),
    },
    cause !== undefined ? { cause } : undefined,
  );
}

/** `ServiceUnavailable` for a PDF mutex wait or parse that ran out of the call deadline. */
function pdfDeadlineError(deadline: CallDeadline): McpError {
  return serviceUnavailable(
    `Reading the archived PDF did not finish within the ${deadline.budgetSeconds} s call deadline.`,
  );
}

/** Check caller cancellation first, then call deadline expiry. */
function checkAbortOrDeadline(signal: AbortSignal, deadline: CallDeadline): void {
  if (signal.aborted) {
    throw requestCancelled('PDF text extraction was aborted.');
  }
  if (deadline.remainingMs() <= 1) {
    throw pdfDeadlineError(deadline);
  }
}

/**
 * Create a single-flight mutex for serializing PDF parses.
 * Queued waiters reject immediately on `signal` abort (`RequestCancelled`) or `deadline`
 * expiry (`ServiceUnavailable` naming the deadline), removing themselves cleanly without
 * disrupting the active parse or stranding subsequent waiters, and leaving no dangling timers.
 */
export function createPdfParseMutex(): PdfParseMutex {
  let locked = false;
  const queue: MutexWaiter[] = [];

  const createRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      locked = false;
      admitNext();
    };
  };

  const admitNext = (): void => {
    if (locked) return;
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next || next.settled) continue;
      locked = true;
      next.grant();
      return;
    }
  };

  return {
    acquire(signal: AbortSignal, deadline: CallDeadline): Promise<() => void> {
      if (signal.aborted) {
        return Promise.reject(requestCancelled(MUTEX_ABORT_MESSAGE));
      }
      if (deadline.remainingMs() <= 1) {
        return Promise.reject(pdfDeadlineError(deadline));
      }
      if (!locked) {
        locked = true;
        return Promise.resolve(createRelease());
      }

      return new Promise<() => void>((resolve, reject) => {
        const waiter: MutexWaiter = {
          settled: false,
          cleanup: () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
          },
          grant: () => {
            waiter.settled = true;
            waiter.cleanup();
            resolve(createRelease());
          },
        };

        const leave = () => {
          const idx = queue.indexOf(waiter);
          if (idx !== -1) queue.splice(idx, 1);
          if (!locked) admitNext();
        };

        const fail = (err: McpError) => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          leave();
          reject(err);
        };

        const onAbort = () => fail(requestCancelled(MUTEX_ABORT_MESSAGE));
        const onDeadline = () =>
          fail(signal.aborted ? requestCancelled(MUTEX_ABORT_MESSAGE) : pdfDeadlineError(deadline));

        const timer = setTimeout(onDeadline, Math.max(0, deadline.remainingMs()));
        timer.unref?.();
        signal.addEventListener('abort', onAbort, { once: true });
        queue.push(waiter);
      });
    },
  };
}

/** Shared single-flight mutex serializing PDF parses across concurrent snapshot calls. */
const defaultPdfParseMutex = createPdfParseMutex();

function declaredPdfBytes(headers: Headers): number | undefined {
  const length = headers.get('content-length')?.trim();
  return length !== undefined && /^\d+$/.test(length) ? Number(length) : undefined;
}

/** Report the served capture even when the retry deadline aborts the download first. */
export function pdfDownloadExpired(
  replayUrl: string,
  headers: Headers,
  deadline: CallDeadline,
  cause: unknown,
): McpError {
  const bytes = declaredPdfBytes(headers);
  const size =
    bytes === undefined ? 'size unknown' : `${bytes.toLocaleString('en-US')} bytes declared`;
  return serviceUnavailable(
    `The PDF download (${size}) did not finish within the ${deadline.budgetSeconds} s call deadline.`,
    {
      retryable: false,
      recovery: {
        hint: `Download the PDF directly from ${replayUrl} or use ia_find_snapshots to choose another capture.`,
      },
    },
    { cause },
  );
}

/**
 * Download an archived PDF response body into a plain `Uint8Array`, enforcing the 25 MiB cap
 * on `Content-Length` before reading any byte and on streamed (including decompressed) bytes
 * while reading. Rejects 0-byte bodies before parsing, and honors caller cancellation and the
 * call deadline throughout.
 */
export async function readPdfBytes(
  response: Response,
  meta: PdfCaptureMeta,
  deadline: CallDeadline,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    throw requestCancelled(DOWNLOAD_ABORT_MESSAGE);
  }
  deadline.assertTimeLeft();

  const declaredBytes = declaredPdfBytes(response.headers);
  if (declaredBytes !== undefined && declaredBytes > MAX_PDF_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    const mib = (declaredBytes / (1024 * 1024)).toFixed(1);
    throw nonTextPdfError(
      meta,
      `is a ${mib} MiB (${declaredBytes.toLocaleString('en-US')} bytes) PDF, which exceeds the 25 MiB (${MAX_PDF_BYTES.toLocaleString('en-US')} bytes) limit`,
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw nonTextPdfError(meta, EMPTY_PDF_DETAIL);
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let done = false;
  let stopError: McpError | undefined;
  const { promise: stopPromise, reject: rejectStop } = Promise.withResolvers<never>();
  // Prevent unhandledRejection if stop fires after Promise.race has already settled.
  stopPromise.catch(() => undefined);

  const triggerStop = (err: McpError) => {
    if (stopError) return;
    stopError = err;
    rejectStop(err);
    void reader.cancel().catch(() => undefined);
  };

  const onAbort = () => {
    triggerStop(requestCancelled(DOWNLOAD_ABORT_MESSAGE));
  };

  const onDeadline = () => {
    if (signal.aborted) {
      onAbort();
      return;
    }
    triggerStop(
      timeout(
        `The ${deadline.budgetSeconds} s call deadline ran out while downloading the archived PDF.`,
        { reason: 'retry_deadline_exceeded', retryable: false },
      ),
    );
  };

  const timer = setTimeout(onDeadline, Math.max(0, deadline.remainingMs()));
  timer.unref?.();
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        throw requestCancelled(DOWNLOAD_ABORT_MESSAGE);
      }
      deadline.assertTimeLeft();

      let step: Awaited<ReturnType<typeof reader.read>>;
      try {
        step = await Promise.race([reader.read(), stopPromise]);
      } catch (err) {
        if (stopError) throw stopError;
        throw bodyReadError(err, 'Wayback Machine');
      }
      if (stopError) throw stopError;

      if (step.done) {
        done = true;
        break;
      }
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_PDF_BYTES) {
        throw nonTextPdfError(meta, OVERSIZED_PDF_DETAIL);
      }
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    if (!done) {
      await reader.cancel().catch(() => undefined);
    }
  }

  if (totalBytes === 0) {
    throw nonTextPdfError(meta, EMPTY_PDF_DETAIL);
  }

  // Always return a fresh plain Uint8Array (never a Node Buffer) owning its exact byte range.
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Yield one macrotask between pages so long PDF parses never starve other requests. */
function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** Reconstruct readable text from one PDF.js page's `getTextContent().items`. */
function formatPdfPageText(items: readonly unknown[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null || !('str' in item)) continue;
    const str = (item as { str?: unknown }).str;
    if (typeof str !== 'string') continue;
    const hasEOL = (item as { hasEOL?: unknown }).hasEOL === true;
    parts.push(hasEOL ? `${str}\n` : str);
  }
  return parts
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Map a pdf.js load/parse error onto `non_text_capture`, preserving `McpError` and loader errors. */
function classifyPdfParseError(err: unknown, meta: PdfCaptureMeta): unknown {
  if (err instanceof McpError) return err;
  if (err instanceof Error && err.message.startsWith('PDF.js could not be resolved:')) return err;
  const name = err instanceof Error ? err.name : '';
  if (name === 'PasswordException') {
    return nonTextPdfError(
      meta,
      'is a password-protected (encrypted) PDF, so its text cannot be extracted',
      err,
    );
  }
  return nonTextPdfError(meta, 'is a damaged or invalid PDF, so its text cannot be extracted', err);
}

/**
 * Extract readable text page by page from `bytes` under the single-flight PDF parse mutex.
 *
 * - Rejects 0-byte and over-25 MiB inputs before touching `pdf.js`.
 * - Passes a plain `Uint8Array` (never a Node `Buffer`) to `getDocumentProxy` and destroys
 *   `loadingTask` in `finally` on every exit path.
 * - Yields to the event loop between pages, checking `signal` and `deadline` before and after
 *   each page.
 * - Embeds `--- Page N ---` markers in `text` for pages with text, stops early once the
 *   requested window (`char_offset + max_chars + 1`, or `match_offset + max_chars + 1` with
 *   `find`) has lookahead, and flags image-only PDFs with `pdfNoTextLayer: true`.
 */
export async function extractPdfSnapshot(
  bytes: Uint8Array,
  meta: PdfCaptureMeta,
  options: ReplayOptions,
  deadline: CallDeadline,
  signal: AbortSignal,
  mutex: PdfParseMutex = defaultPdfParseMutex,
): Promise<PdfSnapshotResult> {
  if (bytes.byteLength === 0) {
    throw nonTextPdfError(meta, EMPTY_PDF_DETAIL);
  }
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw nonTextPdfError(meta, OVERSIZED_PDF_DETAIL);
  }

  // pdf.js rejects a Node Buffer and detaches the ArrayBuffer it reads, so pass a fresh plain copy.
  const pdfBytes = new Uint8Array(bytes);

  const release = await mutex.acquire(signal, deadline);
  try {
    return await parsePdfPages(pdfBytes, meta, options, deadline, signal);
  } finally {
    release();
  }
}

async function parsePdfPages(
  pdfBytes: Uint8Array,
  meta: PdfCaptureMeta,
  options: ReplayOptions,
  deadline: CallDeadline,
  signal: AbortSignal,
): Promise<PdfSnapshotResult> {
  checkAbortOrDeadline(signal, deadline);

  let pdfProxy: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdfProxy = await getDocumentProxy(pdfBytes, { verbosity: 0, cMapUrl, cMapPacked: true });
  } catch (err) {
    throw classifyPdfParseError(err, meta);
  }

  let succeeded = false;
  try {
    const pageCount = pdfProxy.numPages;
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      throw nonTextPdfError(meta, 'is a damaged or invalid PDF with no readable pages');
    }

    const queryOffset = options.page?.offset ?? 0;
    const queryMaxChars = options.page?.maxChars ?? Number.POSITIVE_INFINITY;
    const phrase = options.page?.phrase;
    const matcher = phrase ? new PhraseMatcher(phrase) : undefined;

    const selectedParts: string[] = [];
    const retained: { start: number; text: string }[] = [];
    let totalChars = 0;
    let hasText = false;
    let matchOffset: number | undefined;

    const appendWindowSlice = (start: number, text: string, windowStart: number): void => {
      const windowEnd = windowStart + queryMaxChars;
      if (start < windowEnd && start + text.length > windowStart) {
        selectedParts.push(
          text.slice(Math.max(0, windowStart - start), Math.min(text.length, windowEnd - start)),
        );
      }
    };

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      checkAbortOrDeadline(signal, deadline);

      let pageText: string;
      try {
        const page = await pdfProxy.getPage(pageNumber);
        try {
          const content = await page.getTextContent();
          pageText = formatPdfPageText(content.items);
        } finally {
          page.cleanup();
        }
      } catch (err) {
        throw classifyPdfParseError(err, meta);
      }

      if (pageText.length > 0) {
        const chunk = hasText
          ? `\n\n--- Page ${pageNumber} ---\n${pageText}`
          : `--- Page ${pageNumber} ---\n${pageText}`;
        hasText = true;
        const chunkStart = totalChars;
        const chunkEnd = chunkStart + chunk.length;

        if (matcher && matchOffset === undefined) {
          for (let i = Math.max(0, queryOffset - chunkStart); i < chunk.length; ) {
            const cp = chunk.codePointAt(i) as number;
            if (matcher.push(cp, chunkStart + i, 0)) {
              matchOffset = matcher.offsetOf(0);
              break;
            }
            i += cp > 0xffff ? 2 : 1;
          }
          retained.push({ start: chunkStart, text: chunk });
          if (matchOffset === undefined) {
            const earliest = matcher.length > 0 ? matcher.offsetOf(0) : chunkEnd;
            while (retained.length > 0) {
              const head = retained[0];
              if (!head || head.start + head.text.length > earliest) break;
              retained.shift();
            }
          } else {
            for (const entry of retained) {
              appendWindowSlice(entry.start, entry.text, matchOffset);
            }
            retained.length = 0;
          }
        } else {
          appendWindowSlice(chunkStart, chunk, matchOffset ?? queryOffset);
        }

        totalChars = chunkEnd;
      }

      const targetStart = matcher ? matchOffset : queryOffset;
      if (targetStart !== undefined && totalChars > targetStart + queryMaxChars) {
        break;
      }

      if (pageNumber < pageCount) {
        await yieldEventLoop();
        checkAbortOrDeadline(signal, deadline);
      }
    }

    const missed = matcher !== undefined && matchOffset === undefined;
    const result: PdfSnapshotResult = {
      text: !hasText || missed ? '' : selectedParts.join(''),
      pageCount,
      ...(!hasText && { pdfNoTextLayer: true }),
      ...(options.page && {
        page: {
          totalChars,
          ...(matchOffset !== undefined && { matchOffset }),
          ...(options.links && { totalLinks: 0 }),
        },
      }),
      ...(options.links && { links: [] }),
    };

    succeeded = true;
    return result;
  } finally {
    await pdfProxy.loadingTask.destroy().catch((err: unknown) => {
      if (succeeded) throw err;
    });
  }
}
