/** @fileoverview src/services/archive-search/ignored-search-term.ts — Detect terms Advanced Search silently drops. */

/** Verified against a second clause. Exact fields such as identifier and collection keep punctuation. */
const ANALYZED_FIELDS = new Set([
  'backup_location',
  'contributor',
  'coverage',
  'creator',
  'description',
  'format',
  'genre',
  'language',
  'publisher',
  'rights',
  'scanningcentre',
  'source',
  'stripped_tags',
  'subject',
  'text',
  'title',
  'type',
  'volume',
]);

/** Escapes, grouped expressions and unquoted wildcards belong to the query parser. */
function punctuation(value: string): boolean {
  const quoted = value.startsWith('"') && value.endsWith('"');
  const text = quoted ? value.slice(1, -1) : value;
  if (!quoted && /[*?()[\]{}:/]/.test(text)) return false;
  return /^[\p{P}\s]+$/u.test(text) && !/["\\\p{Extended_Pictographic}]/u.test(text);
}

/** Return the first simple ignored clause, leaving nested and unfamiliar syntax to Advanced Search. */
export function ignoredSearchTerm(query: string, filtered: boolean): string | undefined {
  if (filtered && punctuation(query)) return query;
  if (!query.includes(':')) return undefined;
  let quoted = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= query.length; i++) {
    const char = query[i] ?? ' ';
    if (char === '\\') {
      i++;
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if ('([{'.includes(char)) depth++;
    if (')]}'.includes(char)) depth--;
    if (depth !== 0 || !/\s/.test(char)) continue;
    const token = query.slice(start, i);
    start = i + 1;
    const colon = token.indexOf(':');
    if (
      colon > 0 &&
      ANALYZED_FIELDS.has(token.slice(0, colon).toLowerCase()) &&
      punctuation(token.slice(colon + 1))
    ) {
      return token;
    }
  }
  return undefined;
}
