/**
 * @fileoverview Collection filtering shared by both search indexes.
 * @module services/archive-search/without-favorites
 */

const FAVORITES_PREFIX = 'fav-';

/** Real collections can follow personal favorites. Preserve list shape for Advanced Search. */
export function withoutFavorites(collection: string | string[]): string | string[] | undefined {
  if (!Array.isArray(collection))
    return collection.startsWith(FAVORITES_PREFIX) ? undefined : collection;
  const kept = collection.filter((c) => !c.startsWith(FAVORITES_PREFIX));
  return kept.length > 0 ? kept : undefined;
}
