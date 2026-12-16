/**
 * @fileoverview Shared mediatype vocabulary and collection identifier parsing for Archive search tools.
 * @module mcp-server/tools/search-filters
 */

import { parseItemReference } from '@/services/archive-metadata/item-reference.js';

/** The complete Advanced Search mediatype vocabulary. Solr matches it exactly and case-sensitively. */
export const MEDIATYPES = [
  'texts',
  'movies',
  'audio',
  'software',
  'image',
  'data',
  'web',
  'collection',
  'etree',
  'account',
];

/** Every accepted lowercase spelling, mapped to the canonical mediatype it searches. */
export const MEDIATYPE_BY_SPELLING = new Map<string, string>([
  ...MEDIATYPES.map((m): [string, string] => [m, m]),
  ['text', 'texts'],
  ['book', 'texts'],
  ['books', 'texts'],
  ['movie', 'movies'],
  ['video', 'movies'],
  ['videos', 'movies'],
  ['images', 'image'],
  ['collections', 'collection'],
]);

/** A collection given as its archive.org details URL, as the identifier it names; any other value as given. */
export const collectionIdentifier = (value: string): string => {
  const ref = parseItemReference(value);
  return ref.kind === 'item' && ref.route === 'details' ? ref.identifier : value;
};
