/**
 * @fileoverview Decode a Wayback CDX listing before a lookup selects or stores any row.
 * @module services/wayback/cdx-page
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { CdxHistoryResult } from './types.js';
import { waybackTimestamp } from './wayback-timestamp.js';

/** Identity is required even for a revisit. The same record can travel in a wildcard cursor. */
export const CdxRecord = z.object({
  timestamp: z.string().regex(/^\d{14}$/),
  original: z.string().regex(/\S/),
  statuscode: z.string().optional(),
  mimetype: z.string().optional(),
  digest: z.string().optional(),
  /** Compressed record size in bytes including headers, absent on some older records. */
  length: z.string().optional(),
  first_timestamp: z.string().optional(),
  last_timestamp: z.string().optional(),
  capture_count: z.number().int().positive().optional(),
  distinct_content_count: z.number().int().positive().optional(),
});
export type CdxRecord = z.infer<typeof CdxRecord>;

/** Parse by the returned field order. Undefined means an unreadable listing, distinct from no hits. */
export function readCdxPage(
  rows: string[][],
  params: URLSearchParams,
): CdxHistoryResult | undefined {
  const [header, ...body] = rows;
  if (!header) return { records: [] };
  const timestamp = header.indexOf('timestamp');
  const original = header.indexOf('original');
  if (timestamp < 0 || original < 0) return;
  const status = header.indexOf('statuscode');
  const mime = header.indexOf('mimetype');
  const digest = header.indexOf('digest');
  const length = header.indexOf('length');
  const grouped = params.get('collapse') === 'urlkey';
  const reverse = params.get('sort') === 'reverse';
  const end = header.indexOf('endtimestamp');
  const countColumns = [
    [header.indexOf('groupcount'), 'capture_count'],
    [header.indexOf('uniqcount'), 'distinct_content_count'],
  ] as const;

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
    if (grouped) {
      const data = record.data;
      const opposite = row[end];
      if (
        opposite?.length === 14 &&
        waybackTimestamp(opposite) === opposite &&
        (reverse ? opposite <= data.timestamp : opposite >= data.timestamp)
      ) {
        data[reverse ? 'first_timestamp' : 'last_timestamp'] = opposite;
      }
      // A raw key may land inside the first group. Apply this before carrying any lookahead.
      if (records.length || !params.has('resumeKey')) {
        data[reverse ? 'last_timestamp' : 'first_timestamp'] = data.timestamp;
        for (const [column, field] of countColumns) {
          const value = row[column];
          if (!value || !/^[1-9]\d{0,15}$/.test(value)) continue;
          const count = Number(value);
          if (Number.isSafeInteger(count)) data[field] = count;
        }
      }
    }
    records.push(record.data);
  }
  return { records, ...(resumeKey && { resumeKey }) };
}
