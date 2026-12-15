/**
 * @fileoverview Decode a Wayback CDX listing before a lookup selects or stores any row.
 * @module services/wayback/cdx-page
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { CdxHistoryResult } from './types.js';

/** Identity is required even for a revisit. The same record can travel in a wildcard cursor. */
export const CdxRecord = z.object({
  timestamp: z.string().regex(/^\d{14}$/),
  original: z.string().regex(/\S/),
  statuscode: z.string().optional(),
  mimetype: z.string().optional(),
  digest: z.string().optional(),
  /** Compressed record size in bytes including headers, absent on some older records. */
  length: z.string().optional(),
});
export type CdxRecord = z.infer<typeof CdxRecord>;

/** Parse by the returned field order. Undefined means an unreadable listing, distinct from no hits. */
export function readCdxPage(rows: string[][]): CdxHistoryResult | undefined {
  const [header, ...body] = rows;
  if (!header) return { records: [] };
  const timestamp = header.indexOf('timestamp');
  const original = header.indexOf('original');
  if (timestamp < 0 || original < 0) return;
  const status = header.indexOf('statuscode');
  const mime = header.indexOf('mimetype');
  const digest = header.indexOf('digest');
  const length = header.indexOf('length');

  // CDX puts a blank separator before its one-cell key. A final separator can also stand alone.
  let resumeKey: string | undefined;
  const last = body.at(-1);
  if (last?.every((cell) => cell === '')) {
    body.pop();
  } else if (last?.length === 1 && last[0]?.trim() && body.at(-2)?.every((cell) => cell === '')) {
    resumeKey = last[0];
    body.splice(-2);
  }

  const records: CdxRecord[] = [];
  for (const row of body) {
    const record = CdxRecord.safeParse({
      timestamp: row[timestamp],
      original: row[original],
      ...(row[status] && { statuscode: row[status] }),
      ...(row[mime] && { mimetype: row[mime] }),
      ...(row[digest] && { digest: row[digest] }),
      ...(row[length] && { length: row[length] }),
    });
    if (!record.success) return;
    records.push(record.data);
  }
  return { records, ...(resumeKey && { resumeKey }) };
}
