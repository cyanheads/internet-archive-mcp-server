/**
 * @fileoverview Page size enforcement and disclosure for Archive listings.
 * @module mcp-server/tools/page-size
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';

const clamps = createCounter(
  'ia.page.clamped',
  'Page requests served at the per-call cap',
  '{calls}',
);

/** A clamp is worth disclosing even on a last or empty page. Only the caller knows if more remain. */
export function pageSize(
  ctx: Context,
  field: 'rows' | 'max_files' | 'limit',
  requested: number,
  cap: number,
) {
  if (requested <= cap) return { size: requested };
  ctx.log.info('Serving the requested page at the per-call cap', { field, requested, cap });
  clamps.add(1, { field, cap });
  return {
    size: cap,
    notice: `${field} ${requested} is above the cap of ${cap.toLocaleString('en-US')} per call.`,
  };
}
