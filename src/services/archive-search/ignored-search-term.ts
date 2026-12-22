/**
 * @fileoverview Detect punctuation- or symbol-only terms Advanced Search silently drops.
 * @module services/archive-search/ignored-search-term
 */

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

/** Lucene boolean operators; skipped when deciding whether a clause or group carries a term. */
const OPERATORS = new Set(['AND', 'OR', 'NOT']);

/**
 * Characters Advanced Search drops from analyzed values: whitespace, punctuation, currency and
 * modifier symbols, math symbols (minus `<`, excluded by `KEPT_CHARS` because Advanced Search
 * HTML-escapes it to `&lt;`), plus the four verified dropped `So` symbols `¦`, `°`, `℃`, and `℉`.
 */
const IGNORED_CHARS = /^[\p{P}\p{Sc}\p{Sk}\p{Sm}\s\u{00A6}\u{00B0}\u{2103}\u{2109}]+$/u;
const KEPT_CHARS = /["\\<\p{Extended_Pictographic}]/u;
const UNQUOTED_SYNTAX = /[*?()[\]{}:/]/;
const SPACE = /\s/;

const QUOTE = 0x22;
const LPAREN = 0x28;
const RPAREN = 0x29;
const PLUS = 0x2b;
const MINUS = 0x2d;
const COLON = 0x3a;
const LBRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RBRACKET = 0x5d;
const CARET = 0x5e;
const LBRACE = 0x7b;
const RBRACE = 0x7d;
const TILDE = 0x7e;

type Frame =
  | { kind: 'group' }
  | { kind: 'skip' }
  | {
      allIgnored: boolean;
      hasMember: boolean;
      kind: 'field';
      start: number | undefined;
      first?: Finding;
      previous?: Finding | undefined;
      required?: Finding | undefined;
      operator?: 'AND' | 'OR' | undefined;
      malformed?: boolean;
    };

interface Finding {
  start: number;
  term: string;
}

/** Escapes, grouped expressions and unquoted wildcards belong to the query parser. */
function isIgnoredValue(text: string, quoted: boolean): boolean {
  if (!quoted && UNQUOTED_SYNTAX.test(text)) return false;
  return IGNORED_CHARS.test(text) && !KEPT_CHARS.test(text);
}

function isSpace(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  return code >= 0xa0 && SPACE.test(text.charAt(index));
}

function isDelimiter(code: number): boolean {
  return (
    code === QUOTE ||
    code === LPAREN ||
    code === RPAREN ||
    code === LBRACKET ||
    code === RBRACKET ||
    code === LBRACE ||
    code === RBRACE
  );
}

function isClosingDelimiter(code: number): boolean {
  return code === RPAREN || code === RBRACKET || code === RBRACE;
}

/**
 * Return the first punctuation- or symbol-only clause Advanced Search drops, using a strictly
 * linear-time iterative scanner with an explicit stack (no recursion).
 *
 * Rejects:
 * - an entire punctuation- or symbol-only query when `filtered` is true;
 * - a signed (`+`/`-`) or unsigned clause on `ANALYZED_FIELDS` at top level or inside parens;
 * - a grouped value on `ANALYZED_FIELDS` when every non-operator (`AND`/`OR`/`NOT`) member is ignored;
 * - in Advanced Search, an ignored operand of explicit or implicit AND within such a group;
 * - an unfielded quoted ignored term when `filtered` is true or another clause is present.
 *
 * Leaves empty quotes (`""`), non-analyzed field groups, `[...]`/`{...}` ranges, quoted-term
 * proximity/boost suffixes (`~`/`^`), unclosed quotes/ranges, and unbalanced parentheses to upstream.
 */
export function ignoredSearchTerm(
  query: string,
  filtered: boolean,
  index: 'advanced' | 'full-text' = 'advanced',
): string | undefined {
  const len = query.length;
  if (filtered && len > 0) {
    const quoted = len >= 2 && query.charCodeAt(0) === QUOTE && query.charCodeAt(len - 1) === QUOTE;
    if (isIgnoredValue(quoted ? query.slice(1, -1) : query, quoted)) return query;
  }

  const stack: Frame[] = [];
  let firstIgnored: Finding | undefined;
  let firstUnfielded: Finding | undefined;
  let clauseCount = 0;
  let i = 0;

  const consumeSuffix = (): boolean => {
    if (i >= len) return false;
    const code = query.charCodeAt(i);
    if (code !== TILDE && code !== CARET) return false;
    i++;
    while (i < len && !isSpace(query, i) && !isDelimiter(query.charCodeAt(i))) i++;
    return true;
  };

  const readQuoted = (): string | undefined => {
    const contentStart = i + 1;
    i = contentStart;
    while (i < len) {
      const code = query.charCodeAt(i);
      if (code === BACKSLASH) {
        i += 2;
        continue;
      }
      if (code === QUOTE) {
        const inner = query.slice(contentStart, i);
        i++;
        return inner;
      }
      i++;
    }
    return undefined;
  };

  const readRange = (): boolean => {
    i++;
    while (i < len) {
      const code = query.charCodeAt(i);
      if (code === BACKSLASH) {
        i += 2;
        continue;
      }
      if (code === QUOTE) {
        if (readQuoted() === undefined) return false;
        continue;
      }
      if (code === RBRACKET || code === RBRACE) {
        i++;
        consumeSuffix();
        return true;
      }
      i++;
    }
    return false;
  };

  const readUnquoted = (stopAtColon: boolean): void => {
    while (i < len && !isSpace(query, i)) {
      const code = query.charCodeAt(i);
      if (code === BACKSLASH) {
        i = Math.min(i + 2, len);
        continue;
      }
      if (isDelimiter(code) || (stopAtColon && code === COLON)) break;
      i++;
    }
  };

  const recordFieldIgnored = (start: number, end: number): void => {
    if (firstIgnored === undefined) firstIgnored = { start, term: query.slice(start, end) };
  };

  const pushGroup = (top: Frame | undefined): void => {
    if (top?.kind === 'field') {
      stack.push({ allIgnored: true, hasMember: false, kind: 'field', start: undefined });
    } else {
      stack.push({ kind: 'group' });
    }
  };

  const noteTerm = (top: Frame | undefined, ignored?: Finding): void => {
    if (top?.kind === 'field') {
      // An AND binds its two neighbors. OR alone never makes an ignored alternative required.
      if (top.hasMember && top.operator !== 'OR') top.required ??= top.previous ?? ignored;
      top.operator = undefined;
      top.previous = ignored;
      top.hasMember = true;
      if (ignored) top.first ??= ignored;
      else top.allIgnored = false;
    } else {
      clauseCount++;
    }
  };

  while (i < len) {
    if (isSpace(query, i)) {
      i++;
      continue;
    }

    const code = query.charCodeAt(i);
    const top = stack.at(-1);

    if (top?.kind === 'skip') {
      if (code === BACKSLASH) {
        i = Math.min(i + 2, len);
      } else if (code === QUOTE) {
        if (readQuoted() === undefined) return undefined;
      } else if (code === LBRACKET || code === LBRACE) {
        if (!readRange()) return undefined;
      } else if (code === LPAREN) {
        i++;
        stack.push({ kind: 'skip' });
      } else if (code === RPAREN) {
        i++;
        stack.pop();
        consumeSuffix();
      } else {
        i++;
      }
      continue;
    }

    if (code === RPAREN) {
      i++;
      const frame = stack.pop();
      if (frame === undefined) return undefined;
      consumeSuffix();
      const end = i;
      if (frame.kind === 'field') {
        const ignored = frame.hasMember && frame.allIgnored;
        const malformed = frame.malformed || frame.operator !== undefined || !frame.hasMember;
        if (frame.start !== undefined) {
          if (ignored) recordFieldIgnored(frame.start, end);
          else if (index === 'advanced' && !malformed) firstIgnored ??= frame.required;
        } else {
          const parent = stack.at(-1);
          if (parent?.kind === 'field') {
            if (malformed) parent.malformed = true;
            noteTerm(parent, ignored ? frame.first : undefined);
            if (!ignored) parent.required ??= frame.required;
          }
        }
      }
      continue;
    }

    if (code === RBRACKET || code === RBRACE) {
      i++;
      if (top?.kind === 'field') top.malformed = true;
      noteTerm(top);
      continue;
    }

    const clauseStart = i;
    let signed = false;
    if (
      (code === PLUS || code === MINUS) &&
      i + 1 < len &&
      !isSpace(query, i + 1) &&
      !isClosingDelimiter(query.charCodeAt(i + 1))
    ) {
      signed = true;
      i++;
    }

    const next = query.charCodeAt(i);
    if (next === LPAREN) {
      i++;
      pushGroup(top);
      continue;
    }

    if (next === LBRACKET || next === LBRACE) {
      if (!readRange()) return undefined;
      noteTerm(top);
      continue;
    }

    if (next === QUOTE) {
      const inner = readQuoted();
      if (inner === undefined) return undefined;
      const suffixed = consumeSuffix();
      const ignored =
        !suffixed &&
        (top?.kind === 'field' || firstUnfielded === undefined) &&
        isIgnoredValue(inner, true);
      if (inner === '' && top?.kind === 'field') top.malformed = true;
      const finding = ignored
        ? { start: clauseStart, term: query.slice(clauseStart, i) }
        : undefined;
      noteTerm(top, finding);
      if (top?.kind !== 'field') firstUnfielded ??= finding;
      continue;
    }

    const wordStart = i;
    const inField = top?.kind === 'field';
    readUnquoted(!inField || index === 'advanced');

    if (i > wordStart && i < len && query.charCodeAt(i) === COLON) {
      const analyzed = ANALYZED_FIELDS.has(query.slice(wordStart, i).toLowerCase());
      i++;
      // Preserve the enclosing Boolean context of a field override. Exact values are opaque.
      if (inField && analyzed) {
        if (i >= len || isSpace(query, i) || isClosingDelimiter(query.charCodeAt(i)))
          top.malformed = true;
        continue;
      }
      noteTerm(top);
      if (i >= len || isSpace(query, i) || isClosingDelimiter(query.charCodeAt(i))) continue;
      const valCode = query.charCodeAt(i);
      if (valCode === LPAREN) {
        i++;
        stack.push(
          analyzed
            ? { allIgnored: true, hasMember: false, kind: 'field', start: clauseStart }
            : { kind: 'skip' },
        );
      } else if (valCode === LBRACKET || valCode === LBRACE) {
        if (!readRange()) return undefined;
      } else if (valCode === QUOTE) {
        const inner = readQuoted();
        if (inner === undefined) return undefined;
        const suffixed = consumeSuffix();
        if (analyzed && !suffixed && isIgnoredValue(inner, true)) {
          recordFieldIgnored(clauseStart, i);
        }
      } else {
        const valStart = i;
        readUnquoted(false);
        if (analyzed && isIgnoredValue(query.slice(valStart, i), false)) {
          recordFieldIgnored(clauseStart, i);
        }
      }
      continue;
    }

    if (i === wordStart) readUnquoted(false);
    let word = query.slice(wordStart, i);
    if (index === 'advanced' && top?.kind === 'field' && !signed) {
      if (word === '&&') word = 'AND';
      else if (word === '||') word = 'OR';
      // Advanced Search diagnoses a NOT prefix inside a field group itself.
      else if (word === '!' && (query.charCodeAt(i) === QUOTE || query.charCodeAt(i) === LPAREN))
        top.malformed = true;
    }
    if (!signed && OPERATORS.has(word)) {
      if (top?.kind === 'field' && (word === 'AND' || word === 'OR')) {
        if (!top.hasMember || top.operator) top.malformed = true;
        top.operator = word;
      }
      continue;
    }

    noteTerm(
      top,
      inField && isIgnoredValue(word, false)
        ? { start: clauseStart, term: query.slice(clauseStart, i) }
        : undefined,
    );
  }

  if (stack.length > 0) return undefined;
  const unfielded = filtered || clauseCount > 1 ? firstUnfielded : undefined;
  if (firstIgnored === undefined) return unfielded?.term;
  if (unfielded === undefined) return firstIgnored.term;
  return firstIgnored.start <= unfielded.start ? firstIgnored.term : unfielded.term;
}
