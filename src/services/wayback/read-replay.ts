/**
 * @fileoverview A request-scoped Wayback replay scan, including charset selection and cancellation.
 * @module services/wayback/read-replay
 */
import { getServerConfig } from '@/config/server-config.js';
import type { CallDeadline } from '../call-deadline.js';
import { ScanStorage, storageError } from '../scan-storage.js';
import { bodyReadError, transportFailure } from '../upstream-errors.js';
import { replayDecoder } from './html-charset.js';
import { ReplayPage, type ReplayQuery, type ReplayResult } from './replay-page.js';

/** The original replay window determines the encoding and ordinary-page totals. */
const PREFIX_BYTES = 4 * 1024 * 1024;
const STEP_BYTES = 65536;
/** Leave time to assemble a partial result before the retry loop stops the call. */
const FINISH_MS = 250;

/** Request a text page, optionally including anchors or using the unmodified replay. */
export interface ReplayOptions {
  asArchived?: boolean;
  links?: boolean;
  page?: ReplayQuery;
}

/** Keep one decoder and one scan through EOF, or until the page has text after it. */
export async function readReplay(
  response: Response,
  html: boolean,
  replayUrl: string,
  guessedCharset: string | null,
  options: ReplayOptions,
  deadline: CallDeadline,
  signal: AbortSignal,
): Promise<ReplayResult> {
  const storage = new ScanStorage();
  const reader = response.body?.getReader();
  let eof = !reader;
  let size = 0;
  let partial = false;
  let stop: ReturnType<typeof setTimeout> | undefined;
  let cancelled: Promise<void> | undefined;
  const next = async () => {
    try {
      if (size >= PREFIX_BYTES && reader && !stop) {
        stop = setTimeout(
          () => {
            partial = true;
            cancelled = reader.cancel();
          },
          Math.max(0, deadline.remainingMs() - FINISH_MS),
        );
      }
      const chunk = await reader?.read();
      eof = !partial && (!chunk || chunk.done);
      return chunk?.value;
    } catch (error) {
      if (!signal.aborted && size >= PREFIX_BYTES && transportFailure(error) === 'timeout') {
        partial = true;
        return;
      }
      throw bodyReadError(error, 'Wayback Machine');
    }
  };

  try {
    let pending = await next();
    let prefix = pending ?? new Uint8Array();
    if (pending && pending.length < PREFIX_BYTES) {
      let buffer = new Uint8Array(Math.max(4096, pending.length));
      while (pending) {
        const take = Math.min(PREFIX_BYTES - size, pending.length);
        if (size + take > buffer.length) {
          const capacity = Math.min(PREFIX_BYTES, Math.max(buffer.length * 2, size + take));
          const larger = new Uint8Array(capacity);
          larger.set(buffer);
          buffer = larger;
        }
        buffer.set(pending.subarray(0, take), size);
        size += take;
        if (size === PREFIX_BYTES) {
          pending = pending.subarray(take);
          break;
        }
        pending = await next();
      }
      prefix = buffer.subarray(0, size);
    } else {
      prefix = prefix.subarray(0, PREFIX_BYTES);
      size = prefix.length;
      pending = pending?.subarray(size);
    }
    if (pending?.length === 0) pending = await next();
    signal.throwIfAborted();
    const query = eof ? undefined : options.page;
    const scan = new ReplayPage(storage, query ?? { offset: 0, maxChars: PREFIX_BYTES }, {
      html,
      replayUrl,
      links: !!options.links,
      asArchived: !!options.asArchived,
    });
    const decoder = replayDecoder(
      prefix,
      {
        contentType: response.headers.get('content-type'),
        guessedCharset,
        truncated: !eof,
      },
      html,
    );
    scan.push(decoder.decode(prefix, { stream: !eof }));
    while (
      pending &&
      !(query
        ? scan.ready
        : scan.length >= PREFIX_BYTES || scan.length > getServerConfig().maxSnapshotChars)
    ) {
      signal.throwIfAborted();
      if (deadline.remainingMs() <= FINISH_MS) {
        partial = true;
        break;
      }
      const step = pending.subarray(0, STEP_BYTES);
      size += step.length;
      scan.push(decoder.decode(step, { stream: true }));
      pending = pending.subarray(step.length);
      if (!pending.length && !scan.ready) pending = await next();
    }
    signal.throwIfAborted();
    if (eof && size > PREFIX_BYTES) scan.push(decoder.decode());
    return scan.finish(eof ? undefined : size, partial, !!query);
  } catch (error) {
    throw storageError(error);
  } finally {
    clearTimeout(stop);
    storage.close();
    if (reader && !eof)
      await (cancelled ?? reader.cancel()).catch((error: unknown) => {
        if (!partial && !signal.aborted) throw bodyReadError(error, 'Wayback Machine');
      });
  }
}
