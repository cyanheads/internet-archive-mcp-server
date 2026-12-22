/**
 * @fileoverview Slash-star path boundaries and CDX byte normalization.
 * @module tests/services/cdx-path-filter.test
 */
import { expect, it } from 'vitest';
import { cdxPathFilter, isCdxPathSibling } from '@/services/wayback/cdx-path-filter.js';
import { expectLinearDoubling } from '../helpers/cpu-time.js';

it.each([
  ['https://example.org/a//B/.././Café/*', 'a/caf%c3%a9'],
  ['example.org/A/Caf%C3%A9/*', 'a/caf%c3%a9'],
  ['//example.org/%2527%28%20%23%25/*', "'\\(%20%23%25"],
  ['host/a+b.c%29%2A/%25%32%37/*', "a\\+b\\.c\\)\\*/'"],
  ['host/foo%2fbar//baz/*', 'foo/bar/baz'],
  ['host/a%ff%G%0a/*', 'a%ff%25g%0a'],
])('matches the canonical CDX path for %s', (input, path) => {
  expect(cdxPathFilter(input)).toBe(`urlkey:[^)]*\\)/${path}(?:$|[/?]).*`);
});

it('matches path, queries and descendants only', () => {
  const pattern = cdxPathFilter('host/Docs/*')!;
  const matches = new RegExp(`^${pattern.slice(7)}$`);
  for (const suffix of ['', '?lang=en', '/topic'])
    expect(matches.test(`host)/docs${suffix}`)).toBe(true);
  for (const suffix of ['-old', '(old)', '.on'])
    expect(matches.test(`host)/docs${suffix}`)).toBe(false);
  expect(cdxPathFilter('host/x/../*')).toBeUndefined();
});

it.each([
  ['nested escapes', (n: number) => `%${'25'.repeat(n / 2)}27`],
  ['metacharacters', (n: number) => `${'('.repeat(n)}\ny`],
  ['line breaks', (n: number) => '  \r\n'.repeat(n / 4)],
  ['path segments', (n: number) => '/x/..'.repeat(n / 5)],
] as const)(
  'normalizes %s in linear time',
  async (_name, shape) => {
    await expectLinearDoubling((n) => {
      const value = `host/docs/${shape(n)}/*`;
      return () => cdxPathFilter(value);
    }, 0.002);
    await expectLinearDoubling(
      (n) => {
        const original = `https://host/docs-old/${shape(n)}?a=1`;
        return () => isCdxPathSibling('host/docs/*', original);
      },
      0.002,
      (check) => expect(check()).toBe(true),
    );
  },
  0,
);
