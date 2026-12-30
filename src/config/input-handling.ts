/**
 * @fileoverview Tool argument repairs shared by the server and its contract tests.
 * @module config/input-handling
 */

/** Dropping a rejected blank would turn a scan leaf into a file read or remove a search year bound. */
export const inputHandling = { blankAsUnset: false } as const;
