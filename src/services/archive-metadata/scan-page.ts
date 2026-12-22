/**
 * @fileoverview Verify the identity of one BookReader DjVu XML page before returning its OCR.
 * @module services/archive-metadata/scan-page
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { parser } from 'sax';
import type { selectVolume } from './book-reader.js';

function unavailable(ctx: Context) {
  return notFound('BookReader could not verify the requested scan in this volume.', {
    reason: 'leaf_unavailable',
    ...ctx.recoveryFor('leaf_unavailable'),
  });
}

/** A single OBJECT must identify its own PAGE. XML entities and CDATA can split one word. */
function parseScan(xml: string, doc: string, ctx: Context) {
  const sax = parser(true, { strictEntities: true, maxTagDepth: 64 });
  const reject = (): never => {
    throw unavailable(ctx);
  };
  sax.onerror = reject;
  sax.ondoctype = reject;
  let depth = 0;
  let number: number | undefined;
  const lines: string[] = [];
  let words: string[] | undefined;
  let word: string[] | undefined;
  sax.onopentag = ({ name, attributes }) => {
    depth++;
    if ((depth === 1) !== (name === 'OBJECT')) reject();
    if (name === 'PARAM' && attributes.name === 'PAGE') {
      const value = attributes.value;
      if (
        depth !== 2 ||
        number !== undefined ||
        !value?.startsWith(`${doc}_`) ||
        !value.endsWith('.djvu')
      )
        return reject();
      const digits = value.slice(doc.length + 1, -5);
      if (!/^[0-9]+$/.test(digits) || !Number.isSafeInteger(Number(digits))) reject();
      number = Number(digits);
    } else if (name === 'LINE') {
      if (words) reject();
      words = [];
    } else if (name === 'WORD') {
      if (!words || word) reject();
      word = [];
    }
  };
  sax.ontext = sax.oncdata = (fragment) => {
    word?.push(fragment);
  };
  sax.onclosetag = (name) => {
    depth--;
    if (name === 'WORD' && words && word) {
      const value = word.join('').trim();
      if (value) words.push(value);
      word = undefined;
    } else if (name === 'LINE' && words) {
      lines.push(words.join(' '));
      words = undefined;
    }
  };
  sax.write(xml).close();
  if (number === undefined) return reject();
  return { number, text: lines.join('\n') };
}

/** A measured displacement can justify one more lookup. Only PAGE can confirm the result. */
export async function readScan(
  volume: ReturnType<typeof selectVolume>,
  leaf: number,
  fetchPage: (url: URL) => Promise<string>,
  ctx: Context,
) {
  const { server, dir, doc, indices, complete } = volume;
  if (complete && !indices.length) throw unavailable(ctx);
  let index = indices[0] ?? leaf;
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = new URL(`https://${server}/BookReader/BookReaderGetTextWrapper.php`);
    url.search = new URLSearchParams({
      path: `${dir}/${doc}_djvu.xml`,
      mode: 'djvu_xml',
      page: String(index),
    }).toString();
    const body = await fetchPage(url);
    const scan = body.trim() ? parseScan(body, doc, ctx) : undefined;
    if (scan?.number === leaf) return scan.text;
    const next = indices[1] ?? (scan ? index + (leaf - scan.number) : undefined);
    if (
      next === undefined ||
      next < 0 ||
      !Number.isSafeInteger(next) ||
      (volume.pageCount !== undefined && next >= volume.pageCount)
    )
      break;
    index = next;
  }
  throw unavailable(ctx);
}
