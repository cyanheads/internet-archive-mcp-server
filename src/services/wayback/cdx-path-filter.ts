/**
 * @fileoverview Restrict CDX slash-star prefixes to a path and its descendants.
 * @module services/wayback/cdx-path-filter
 */

const hex = '0123456789abcdef';
const nibble = (byte: number) => hex.indexOf(String.fromCharCode(byte).toLowerCase());

/** CDX recursively unescapes bytes before escaping non-printable and reserved bytes. */
function decodedBytes(path: string) {
  const bytes = new TextEncoder().encode(path);
  const view = new DataView(bytes.buffer);
  let size = 0;
  for (const byte of bytes) {
    bytes[size++] = byte;
    // A decoded byte can itself complete an escape. Each reduction consumes two bytes.
    while (size >= 3 && bytes[size - 3] === 37) {
      const high = nibble(view.getUint8(size - 2));
      const low = nibble(view.getUint8(size - 1));
      if (high < 0 || low < 0) break;
      size -= 2;
      bytes[size - 1] = (high << 4) | low;
    }
  }
  return bytes.subarray(0, size);
}

/** CDX folds the path independently of the authority, query and fragment. */
function canonicalPath(url: string): string {
  const authority = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\//.exec(url)?.[0].length ?? 0;
  const start = url.indexOf('/', authority);
  if (start < 0) return '';
  const encoded: string[] = [];
  for (const byte of decodedBytes(url.slice(start))) {
    encoded.push(
      byte <= 32 || byte >= 127 || byte === 35 || byte === 37
        ? `%${byte.toString(16).padStart(2, '0')}`
        : String.fromCharCode(byte),
    );
  }
  const segments: string[] = [];
  for (const part of encoded.join('').toLowerCase().split('/')) {
    if (part === '..') segments.pop();
    else if (part && part !== '.') segments.push(part);
  }
  return segments.join('/');
}

function directoryPath(url: string): string | undefined {
  if (!url.endsWith('/*') || url.startsWith('*.') || url.includes('?') || url.includes('#')) return;
  return canonicalPath(url.slice(0, -1)) || undefined;
}

/** A cursor written before CDX filtering can carry a sibling as its unreturned row. */
export function isCdxPathSibling(url: string, original: string): boolean {
  const prefix = directoryPath(url);
  if (!prefix) return false;
  const end = original.search(/[?#]/);
  const path = canonicalPath(end < 0 ? original : original.slice(0, end));
  if (!path.startsWith(prefix)) return false;
  const next = path[prefix.length];
  return next !== undefined && next !== '/' && next !== '?';
}

/** CDX strips the trailing slash, so its own prefix comparison also matches sibling paths. */
export function cdxPathFilter(url: string): string | undefined {
  const prefix = directoryPath(url);
  if (!prefix) return;
  const path = prefix.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
  return `urlkey:[^)]*\\)/${path}(?:$|[/?]).*`;
}
