/** @fileoverview tests/helpers/first-text-block.ts — Check the leading formatter block. */
import type { getContentBlocks } from '@cyanheads/mcp-ts-core/testing';

/** Fail on a missing or non-text first block, even if later blocks contain text. */
export function firstTextBlock([block]: ReturnType<typeof getContentBlocks>) {
  if (block?.type !== 'text') throw new Error('Expected text in the first content block');
  return block;
}
