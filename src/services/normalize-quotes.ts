/**
 * @fileoverview Single-pass normalization of matched typographic double quotes to straight `"`.
 * Advanced Search and the BookReader index ignore curly quotes, guillemets, and fullwidth double
 * quotes, splitting phrases into separate words. Only outermost matched pairs outside straight
 * quotes are converted; unmatched marks, nested pairs, single quotes, and escaped quotes stay put.
 * @module services/normalize-quotes
 */

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LEFT_GUILLEMET = 0x00ab;
const RIGHT_GUILLEMET = 0x00bb;
const LEFT_DOUBLE = 0x201c;
const RIGHT_DOUBLE = 0x201d;
const LOW_DOUBLE = 0x201e;
const HIGH_REVERSED_DOUBLE = 0x201f;
const FULLWIDTH_DOUBLE = 0xff02;

interface OpenFrame {
  closeA: number;
  closeB: number;
  index: number;
}

interface QuoteSpan {
  end: number;
  start: number;
}

/**
 * Replace outermost matched typographic double-quote pairs outside straight `"..."` phrases with
 * `"`. Runs in strict O(n) time and space using an explicit stack with no regular expressions.
 *
 * Pairings: `“` → `”`; `„` / `‟` → `”` or `“`; `«` → `»`; `»` → `«`; `＂` → `＂`.
 * Backslash escapes (`\"`, `\\"`, `\“`) skip the following code unit. Opening a straight `"`
 * clears any unclosed typographic openers so no pair crosses a straight-quoted phrase. Because the
 * top frame's closer is checked before pushing a new opener, `„a “b” c“` closes `„` at `“`.
 */
export function normalizeQuotes(text: string): string {
  const open: OpenFrame[] = [];
  const spans: QuoteSpan[] = [];
  let inStraight = false;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === BACKSLASH) {
      i++;
      continue;
    }
    if (code === QUOTE) {
      inStraight = !inStraight;
      if (inStraight) open.length = 0;
      continue;
    }
    if (inStraight) continue;

    const top = open.at(-1);
    if (top !== undefined && (code === top.closeA || code === top.closeB)) {
      open.pop();
      let last = spans.at(-1);
      while (last !== undefined && last.start > top.index) {
        spans.pop();
        last = spans.at(-1);
      }
      spans.push({ end: i, start: top.index });
      continue;
    }

    switch (code) {
      case LEFT_DOUBLE:
        open.push({ closeA: RIGHT_DOUBLE, closeB: RIGHT_DOUBLE, index: i });
        break;
      case LOW_DOUBLE:
      case HIGH_REVERSED_DOUBLE:
        open.push({ closeA: RIGHT_DOUBLE, closeB: LEFT_DOUBLE, index: i });
        break;
      case LEFT_GUILLEMET:
        open.push({ closeA: RIGHT_GUILLEMET, closeB: RIGHT_GUILLEMET, index: i });
        break;
      case RIGHT_GUILLEMET:
        open.push({ closeA: LEFT_GUILLEMET, closeB: LEFT_GUILLEMET, index: i });
        break;
      case FULLWIDTH_DOUBLE:
        open.push({ closeA: FULLWIDTH_DOUBLE, closeB: FULLWIDTH_DOUBLE, index: i });
        break;
    }
  }

  if (spans.length === 0) return text;

  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    parts.push(text.slice(cursor, start), '"', text.slice(start + 1, end), '"');
    cursor = end + 1;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}
