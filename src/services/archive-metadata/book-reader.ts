/**
 * @fileoverview BookReader volume selection, storage routing and page citations.
 * @module services/archive-metadata/book-reader
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { invalidParams, notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { normalizeQuotes } from '../normalize-quotes.js';
import { incompleteManifest } from './manifest.js';
import type { ArchiveFile } from './types.js';

/** A query for a single volume. Offsets count returned index matches, including repeated leaves. */
export interface InsideQuery {
  file?: string | undefined;
  identifier: string;
  limit: number;
  offset: number;
  query: string;
}

const STORAGE_HOST = /^ia[0-9]+(?:\.[a-z]{2})?\.archive\.org$/i;
const ENDPOINT = '/fulltext/inside.php';
const SUFFIX = '_djvu.txt';

function unavailable(ctx: Context, message: string) {
  return serviceUnavailable(message, {
    reason: 'archive_unavailable',
    ...ctx.recoveryFor('archive_unavailable'),
  });
}

/** Recheck the destination before each hop, including cross-node redirects. */
export function storageRedirect(current: URL, location: unknown, ctx: Context) {
  const url = typeof location === 'string' ? URL.parse(location, current) : null;
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !STORAGE_HOST.test(url.hostname) ||
    url.pathname !== ENDPOINT
  ) {
    throw serviceUnavailable('BookReader did not supply a valid Archive storage destination.', {
      reason: 'archive_unavailable',
      retryable: false,
      ...ctx.recoveryFor('archive_unavailable'),
    });
  }
  return url;
}

const Page = z.object({ leafNum: z.int().nonnegative(), pageNumber: z.string() });
const PageNumbers = z.object({ identifier: z.string().optional(), pages: z.array(z.unknown()) });

/** An item-wide page list cannot identify which of several volumes a leaf belongs to. */
function printedPages(value: unknown, doc: string, single: boolean, identifier: string) {
  const labels = new Map<number, string | undefined>();
  const parsed = PageNumbers.safeParse(value);
  if (!parsed.success) return labels;
  const scope = parsed.data.identifier;
  if (scope !== doc && !(single && (scope === undefined || scope === identifier))) return labels;
  for (const page of parsed.data.pages) {
    const entry = Page.safeParse(page);
    if (!entry.success || !entry.data.pageNumber.trim()) continue;
    const { leafNum, pageNumber } = entry.data;
    // Conflicting labels for the same leaf leave its printed page uncertain.
    labels.set(
      leafNum,
      labels.has(leafNum) && labels.get(leafNum) !== pageNumber ? undefined : pageNumber,
    );
  }
  return labels;
}

function missingOcr(ctx: Context) {
  return notFound(
    'The Archive lists no DjVuTXT file for this item or lacks the OCR needed to search this volume.',
    {
      reason: 'no_text_file',
      ...ctx.recoveryFor('no_text_file'),
    },
  );
}

/** Resolve a manifest entry before using any routing or page data from the item record. */
export function bookVolume(
  input: InsideQuery,
  raw: Record<string, unknown>,
  { files, incomplete }: { files: ArchiveFile[]; incomplete: boolean },
  ctx: Context,
) {
  const { identifier, query, file } = input;
  const volumes = files.filter((f) => f.format?.toLowerCase() === 'djvutxt');
  const selected = file === undefined ? volumes[0] : files.find((f) => f.name === file);
  if (!selected && incomplete) throw incompleteManifest(ctx);
  if (!selected && file === undefined) throw missingOcr(ctx);
  if (selected?.format?.toLowerCase() !== 'djvutxt') {
    throw invalidParams('The requested file is not a listed DjVuTXT volume.', {
      reason: 'invalid_file',
      ...ctx.recoveryFor('invalid_file'),
    });
  }
  const doc = selected.name.slice(0, -SUFFIX.length);
  if (!selected.name.endsWith(SUFFIX) || !doc || doc === '.' || doc === '..') {
    throw unavailable(ctx, 'The selected DjVuTXT filename does not identify a BookReader volume.');
  }
  const { server, dir } = raw;
  if (
    typeof server !== 'string' ||
    !STORAGE_HOST.test(server) ||
    typeof dir !== 'string' ||
    !/^\/[0-9]+\/items\/[^/]+$/.test(dir) ||
    !dir.endsWith(`/items/${identifier}`)
  ) {
    throw unavailable(ctx, 'The Archive record lacks a valid storage host or item directory.');
  }
  const normalizedQuery = normalizeQuotes(query);
  const url = new URL(`https://${server}${ENDPOINT}`);
  url.search = new URLSearchParams({
    item_id: identifier,
    doc,
    path: dir,
    q: normalizedQuery,
  }).toString();
  const volume = doc === identifier ? '' : `/${encodeURIComponent(doc)}`;
  return {
    url,
    query: normalizedQuery,
    file: selected.name,
    reader: `https://archive.org/details/${encodeURIComponent(identifier)}${volume}/page/leaf`,
    labels: printedPages(raw.page_numbers, doc, volumes.length === 1 && !incomplete, identifier),
    // Internal count for the multi-volume notice; omitted when a file was named or only one exists.
    ...(file === undefined && volumes.length > 1 && { volumeCount: volumes.length }),
  };
}

/** Remove paired BookReader markers only. OCR can itself contain unpaired tags and markup. */
function snippet(text: string) {
  const parts = text.split(/(<\/?IA_FTS_MATCH>)/);
  const open: number[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i] === '<IA_FTS_MATCH>') open.push(i);
    else {
      const start = open.pop();
      if (start !== undefined) {
        parts[start] = '';
        parts[i] = '';
      }
    }
  }
  return parts.join('');
}

const Matches = z.array(
  z.object({
    text: z.string().min(1),
    par: z.tuple([z.object({ page: z.int().nonnegative() })], z.unknown()),
  }),
);

/** Validate the whole response before counting matches, then render only the requested page. */
export function insidePage(
  raw: Record<string, unknown>,
  volume: ReturnType<typeof bookVolume>,
  { offset, limit, identifier }: InsideQuery,
  ctx: Context,
) {
  if (raw.error === 'No hOCR or Abbyy file present') throw missingOcr(ctx);
  if (
    raw.error !== undefined ||
    raw.indexed !== true ||
    (raw.ia !== undefined && raw.ia !== identifier)
  ) {
    throw unavailable(
      ctx,
      'BookReader reported an error or could not confirm an index for this item.',
    );
  }
  const matches = Matches.safeParse(raw.matches);
  if (!matches.success) throw unavailable(ctx, 'BookReader returned malformed search matches.');
  return {
    identifier,
    source_file: volume.file,
    total_matches: matches.data.length,
    matches: matches.data.slice(offset, offset + limit).map(({ text, par }) => {
      const leaf = par[0].page;
      const printed = volume.labels.get(leaf);
      return {
        text: snippet(text),
        leaf,
        ...(printed && { printed_page: printed }),
        reader_url: `${volume.reader}${leaf}/mode/1up`,
      };
    }),
    // Internal fields read by the tool handler for notices and stripped before returning output.
    query: volume.query,
    ...(volume.volumeCount !== undefined && { volumeCount: volume.volumeCount }),
  };
}
