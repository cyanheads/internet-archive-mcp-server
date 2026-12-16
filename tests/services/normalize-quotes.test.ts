/**
 * @fileoverview Unit and linear-time tests for typographic double-quote normalization.
 * @module tests/services/normalize-quotes.test
 */

import { describe, expect, it } from 'vitest';
import { normalizeQuotes } from '@/services/normalize-quotes.js';
import { expectLinearDoubling } from '../helpers/cpu-time.js';

const LDQ = '\u{201C}'; // “
const RDQ = '\u{201D}'; // ”
const LOW = '\u{201E}'; // „
const REV = '\u{201F}'; // ‟
const LGU = '\u{00AB}'; // «
const RGU = '\u{00BB}'; // »
const FWD = '\u{FF02}'; // ＂

describe('normalizeQuotes', () => {
  it.each([
    ['empty string', '', ''],
    ['plain text without quotes', 'war and peace', 'war and peace'],
    ['already straight quotes', 'title:"war and peace"', 'title:"war and peace"'],
    ['curly left-right', `title:${LDQ}war and peace${RDQ}`, 'title:"war and peace"'],
    ['German low-high', `title:${LOW}war and peace${LDQ}`, 'title:"war and peace"'],
    ['Polish low-right', `title:${LOW}war and peace${RDQ}`, 'title:"war and peace"'],
    ['high-reversed to right', `title:${REV}war and peace${RDQ}`, 'title:"war and peace"'],
    ['high-reversed to left', `title:${REV}war and peace${LDQ}`, 'title:"war and peace"'],
    ['outward guillemets', `title:${LGU}war and peace${RGU}`, 'title:"war and peace"'],
    ['inward guillemets', `title:${RGU}war and peace${LGU}`, 'title:"war and peace"'],
    ['fullwidth double quotes', `title:${FWD}war and peace${FWD}`, 'title:"war and peace"'],
    ['empty curly pair', `${LDQ}${RDQ}`, '""'],
    ['adjacent separated pairs', `${LDQ}a${RDQ} ${LDQ}b${RDQ}`, '"a" "b"'],
    ['adjacent touching pairs', `${LDQ}a${RDQ}${LGU}b${RGU}`, '"a""b"'],
    ['adjacent fullwidth pairs', `${FWD}a${FWD} ${FWD}b${FWD}`, '"a" "b"'],
    [
      'curly inside straight phrase',
      `title:"the ${LDQ}great${RDQ} war"`,
      `title:"the ${LDQ}great${RDQ} war"`,
    ],
    ['unmatched right curly (inch mark)', `title:5${RDQ} disk`, `title:5${RDQ} disk`],
    ['two right curly quotes', `${RDQ}a${RDQ}`, `${RDQ}a${RDQ}`],
    ['same-direction right guillemets', `title:${RGU}a${RGU}`, `title:${RGU}a${RGU}`],
    ['unclosed left guillemet', `title:${LGU}unclosed`, `title:${LGU}unclosed`],
    ['unclosed fullwidth quote', `title:${FWD}unclosed`, `title:${FWD}unclosed`],
    ['unclosed curly quote', `title:${LDQ}unclosed`, `title:${LDQ}unclosed`],
    [
      'outer curly crossing straight phrase',
      `${LDQ}the "great" war${RDQ}`,
      `${LDQ}the "great" war${RDQ}`,
    ],
    [
      'escaped straight quote keeps phrase open',
      `"foo\\" ${LDQ}bar${RDQ}"`,
      `"foo\\" ${LDQ}bar${RDQ}"`,
    ],
    ['escaped backslash closes straight phrase', `"foo\\\\" ${LDQ}bar${RDQ}`, '"foo\\\\" "bar"'],
    ['escaped opening curly quote', `\\${LDQ}a${RDQ}`, `\\${LDQ}a${RDQ}`],
    ['escaped closing curly quote inside pair', `${LDQ}a\\${RDQ}b${RDQ}`, `"a\\${RDQ}b"`],
    ['escaped closing curly quote leaves pair unclosed', `${LDQ}a\\${RDQ}`, `${LDQ}a\\${RDQ}`],
    ['escaped backslash before closing curly quote', `${LDQ}a\\\\${RDQ}`, '"a\\\\"'],
    ['trailing single backslash', `${LDQ}a\\`, `${LDQ}a\\`],
    ['single curly quotes untouched', '\u{2018}single\u{2019}', '\u{2018}single\u{2019}'],
    [
      'single low quote and guillemets untouched',
      '\u{201A}a\u{2018} \u{2039}b\u{203A}',
      '\u{201A}a\u{2018} \u{2039}b\u{203A}',
    ],
    [
      'nested curly quotes keep inner literal',
      `${LDQ}a ${LDQ}b${RDQ} c${RDQ}`,
      `"a ${LDQ}b${RDQ} c"`,
    ],
    ['nested curly inside guillemets', `${LGU}a ${LDQ}b${RDQ} c${RGU}`, `"a ${LDQ}b${RDQ} c"`],
    [
      'deeply nested pairs keep only outermost',
      `${LDQ}${LGU}${LDQ}x${RDQ}${RGU}${RDQ}`,
      `"${LGU}${LDQ}x${RDQ}${RGU}"`,
    ],
    [
      'unmatched outer opener leaves inner pair converted',
      `${LDQ}unclosed ${LDQ}real${RDQ}`,
      `${LDQ}unclosed "real"`,
    ],
    [
      'inner pair converted before outer crosses straight quote',
      `${LDQ}a ${LDQ}b${RDQ} "c" d${RDQ}`,
      `${LDQ}a "b" "c" d${RDQ}`,
    ],
    [
      'interleaved mismatched quotes untouched',
      `${LGU}a ${LDQ}b${RGU} c${RDQ}`,
      `${LGU}a ${LDQ}b${RGU} c${RDQ}`,
    ],
    [
      'low quote checks closer before pushing left curly',
      `${LOW}a ${LDQ}b${RDQ} c${LDQ}`,
      `"a "b${RDQ} c${LDQ}`,
    ],
    [
      'mixed straight and typographic phrases',
      `"first" ${LDQ}second${RDQ} "third"`,
      '"first" "second" "third"',
    ],
    [
      'unclosed straight quote leaves trailing curly untouched',
      `"open ${LDQ}tail${RDQ}`,
      `"open ${LDQ}tail${RDQ}`,
    ],
    [
      'lone surrogate beside curly pair stays intact',
      `${String.fromCharCode(0xd800)}${LDQ}ok${RDQ}`,
      `${String.fromCharCode(0xd800)}"ok"`,
    ],
  ])('%s: %j -> %j', (_label, input, expected) => {
    expect(normalizeQuotes(input)).toBe(expected);
  });

  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  /** CPU ceiling per call: 1 us per character (320 ms at 320k). */
  const MAX_CPU_MS_PER_CHAR = 0.001;

  const WORST_CASES: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ['repeated unmatched curly openers', (n) => LDQ.repeat(n)],
    ['repeated unmatched guillemet openers', (n) => RGU.repeat(n)],
    ['alternating openers and closers', (n) => fill(`${LDQ}${RDQ}`, n)],
    [
      'deeply nested matched openers and closers',
      (n) => `${LDQ.repeat(Math.floor(n / 2))}${RDQ.repeat(Math.ceil(n / 2))}`,
    ],
    ['one long line ending in a break', (n) => `${fill(`${LDQ}a`, n - 2)}\ny`],
    ['line breaks throughout', (n) => fill(`${LDQ}  \r\n`, n)],
  ];

  it.each(WORST_CASES)(
    'runs in linear time on %s',
    async (_label, build) => {
      await expectLinearDoubling((n) => {
        const input = build(n);
        return () => normalizeQuotes(input);
      }, MAX_CPU_MS_PER_CHAR);
    },
    0,
  );
});
