/**
 * @fileoverview UTF-16 page selection, streaming phrase matching and exact link indexing.
 * @module services/wayback/replay-page
 */

import { Buffer } from 'node:buffer';
import type { StatementSync } from 'node:sqlite';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { HtmlPage } from '../html-text.js';
import { type Phrase, PhraseMatcher } from '../phrase-matcher.js';
import type { ScanStorage } from '../scan-storage.js';
import type { PageLink, SnapshotContent } from './types.js';
import { captureOf, hrefTarget } from './wayback-capture-url.js';

/** Where to begin reading or searching and how much to return. */
export interface ReplayQuery {
  maxChars: number;
  offset: number;
  phrase?: Phrase | undefined;
}

/** Text and link counts refer to the scanned portion, including the page lookahead. */
export type ReplayResult = Pick<
  SnapshotContent,
  'text' | 'links' | 'redirectTarget' | 'page' | 'truncatedAtBytes' | 'partial'
>;

interface Span {
  end: number;
  href: string;
  start: number;
}

const BLOCK = 65536;
const MEMORY_CHARS = 4 * 1024 * 1024;

/**
 * A base element can follow the anchors it governs. Defer resolution until the scan
 * settles and store spans rather than labels. Beyond the in-memory window SQLite holds
 * both the unresolved spans and the exact set of URLs already counted.
 */
class Anchors {
  private readonly storage: ScanStorage;
  private readonly spans: Span[] = [];
  private insert?: StatementSync;
  private chars = 0;

  constructor(storage: ScanStorage) {
    this.storage = storage;
  }

  add(href: string, start: number, end: number): void {
    this.chars += href.length;
    if (!this.insert && (this.spans.length >= 32768 || this.chars > MEMORY_CHARS)) {
      const db = this.storage.db;
      db.exec('CREATE TABLE spans(href BLOB, start INTEGER, end INTEGER)');
      this.insert = db.prepare('INSERT INTO spans VALUES(?,?,?)');
      for (const span of this.spans)
        this.insert.run(Buffer.from(span.href, 'utf16le'), span.start, span.end);
      this.spans.length = 0;
    }
    if (this.insert) this.insert.run(Buffer.from(href, 'utf16le'), start, end);
    else this.spans.push({ href, start, end });
  }

  private *all(): Generator<Span> {
    if (!this.insert) {
      yield* this.spans;
      return;
    }
    for (const { href, start, end } of this.storage.db
      .prepare('SELECT * FROM spans ORDER BY rowid')
      .iterate()) {
      if (!(href instanceof Uint8Array) || typeof start !== 'number' || typeof end !== 'number')
        throw new Error('Invalid stored anchor');
      yield { href: Buffer.from(href).toString('utf16le'), start, end };
    }
  }

  read(
    resolve: (value: string) => string | undefined,
    slice: (from: number, to: number) => string,
    includes: (offset: number) => boolean,
  ): { links: PageLink[]; totalLinks: number } {
    const selected = new Map<string, PageLink>();
    const seen = new Set<string>();
    const createIndex = () => {
      const db = this.storage.db;
      db.exec('CREATE TABLE seen(url TEXT PRIMARY KEY) WITHOUT ROWID');
      return db.prepare('INSERT OR IGNORE INTO seen VALUES(?)');
    };
    let add = this.insert && createIndex();
    let urlChars = 0;
    let totalLinks = 0;
    for (const { href, start, end } of this.all()) {
      const url = resolve(href);
      if (!url) continue;
      const existing = selected.get(url);
      if (existing?.text) continue;
      if (!existing) {
        urlChars += url.length;
        if (!add && urlChars > MEMORY_CHARS) {
          add = createIndex();
          for (const earlier of seen) add.run(earlier);
          seen.clear();
        }
        if (add ? !add.run(url).changes : seen.has(url)) continue;
        if (!add) seen.add(url);
        totalLinks++;
      }
      // The span begins before any pending whitespace at the opening tag.
      let offset = start;
      while (offset < end) {
        const chunk = slice(offset, Math.min(offset + BLOCK, end));
        const first = chunk.search(/\S/);
        offset += first < 0 ? chunk.length : first;
        if (first >= 0) break;
      }
      if (!existing && !includes(offset)) continue;
      const text = slice(offset, end).replace(/\s+/g, ' ').trim();
      if (existing) existing.text = text;
      else selected.set(url, { offset, url, text });
    }
    return { links: [...selected.values()], totalLinks };
  }
}

/**
 * A rolling block of emitted text. Only links and a pending phrase need random access
 * to earlier blocks. Store those blocks in UTF-16 so even a split surrogate round-trips.
 */
export class ReplayPage {
  private readonly storage: ScanStorage;
  private readonly query: ReplayQuery;
  private readonly matcher: PhraseMatcher | undefined;
  private readonly anchors: Anchors | undefined;
  private readonly html: HtmlPage | undefined;
  private readonly source: { replayUrl: string; asArchived: boolean; links: boolean };
  private readonly blocks = new Map<number, string>();
  private firstBlock = 0;
  private insert?: StatementSync;
  private getBlock?: StatementSync;
  private block = '';
  private saved = 0;
  private match: number | undefined;
  private selected = '';
  private cached?: { index: number; text: string };

  constructor(
    storage: ScanStorage,
    query: ReplayQuery,
    source: { replayUrl: string; asArchived: boolean; links: boolean; html: boolean },
  ) {
    this.storage = storage;
    this.source = source;
    this.query = query;
    if (query.phrase) this.matcher = new PhraseMatcher(query.phrase);
    if (source.html) {
      const anchors = source.links ? new Anchors(storage) : undefined;
      this.anchors = anchors;
      this.html = new HtmlPage((run) => this.emit(run), {
        storage,
        refresh: source.asArchived,
        ...(anchors && { anchor: (href, start, end) => anchors.add(href, start, end) }),
      });
    }
  }

  get length(): number {
    return this.saved + this.block.length;
  }

  get ready(): boolean {
    return (
      (!this.matcher || this.match !== undefined) &&
      this.length > (this.match ?? this.query.offset) + this.query.maxChars
    );
  }

  push(text: string): void {
    if (this.html) this.html.push(text);
    else this.emit(text);
  }

  private emit(run: string): void {
    const { offset, maxChars } = this.query;
    const at = this.length;
    if (this.matcher && this.match === undefined) {
      for (let i = Math.max(0, offset - at); i < run.length; ) {
        const cp = run.codePointAt(i) as number;
        if (this.matcher.push(cp, at + i, 0)) {
          this.match = this.matcher.offsetOf(0);
          break;
        }
        i += cp > 0xffff ? 2 : 1;
      }
    }
    if (!this.matcher && !this.anchors) {
      if (at < offset + maxChars && at + run.length > offset) {
        this.selected += run.slice(Math.max(0, offset - at), offset + maxChars - at);
      }
      this.saved += run.length;
      return;
    }
    for (let i = 0; i < run.length; ) {
      const take = Math.min(BLOCK - this.block.length, run.length - i);
      this.block += run.slice(i, i + take);
      i += take;
      if (this.block.length === BLOCK) {
        // A future match can start only at a live prefix or after the last token.
        // Old text needs no storage unless a link label can still refer to it.
        const index = this.saved / BLOCK;
        if (!this.anchors && this.matcher) {
          const earliest = this.matcher.length ? this.matcher.offsetOf(0) : at + run.length;
          const before = Math.min(index + 1, Math.floor(earliest / BLOCK));
          if (this.firstBlock < before && this.insert) {
            this.storage.db.prepare('DELETE FROM blocks WHERE id<?').run(before);
            this.firstBlock = before;
          } else {
            while (this.firstBlock < before) this.blocks.delete(this.firstBlock++);
          }
        }
        if (!this.insert && this.blocks.size * BLOCK === MEMORY_CHARS) {
          const db = this.storage.db;
          db.exec('CREATE TABLE blocks(id INTEGER PRIMARY KEY, data BLOB)');
          this.insert = db.prepare('INSERT INTO blocks VALUES(?,?)');
          this.getBlock = db.prepare('SELECT data FROM blocks WHERE id=?');
          for (const [index, text] of this.blocks.entries())
            this.insert.run(index, Buffer.from(text, 'utf16le'));
          this.blocks.clear();
        }
        if (index >= this.firstBlock) {
          if (this.insert) this.insert.run(index, Buffer.from(this.block, 'utf16le'));
          else this.blocks.set(index, this.block);
        }
        this.saved += BLOCK;
        this.block = '';
      }
    }
  }

  private slice(from: number, to: number): string {
    let text = '';
    for (let at = from; at < to; ) {
      const index = Math.floor(at / BLOCK);
      const start = at % BLOCK;
      const count = Math.min(to - at, BLOCK - start);
      let part = at >= this.saved ? this.block : this.blocks.get(index);
      if (part === undefined) {
        if (index !== this.cached?.index) {
          const data = this.getBlock?.get(index)?.data;
          if (!(data instanceof Uint8Array)) throw new Error('Missing text block');
          this.cached = { index, text: Buffer.from(data).toString('utf16le') };
        }
        part = this.cached.text;
      }
      text += part.slice(start, start + count);
      at += count;
    }
    return text;
  }

  finish(truncatedAtBytes: number | undefined, partial: boolean, paged: boolean): ReplayResult {
    const metadata = this.html?.finish(truncatedAtBytes === undefined);
    const totalChars = this.length;
    const missed = this.matcher && this.match === undefined;
    const from = this.match ?? this.query.offset;
    const to = Math.min(from + this.query.maxChars, totalChars);
    if (partial && (missed || from >= totalChars)) {
      throw serviceUnavailable(
        missed
          ? 'The capture read timed out before the search finished.'
          : 'The capture read timed out before reaching this page.',
        {
          retryable: false,
          recovery: {
            hint: 'Retry with the same char_offset to avoid skipping unread text, or open the capture in a browser.',
          },
        },
      );
    }
    const text = missed ? '' : this.matcher || this.anchors ? this.slice(from, to) : this.selected;
    const { replayUrl, asArchived, links } = this.source;
    const original = captureOf(replayUrl)?.original;
    const page = original === undefined ? undefined : (URL.parse(original) ?? undefined);
    const resolve = (href: string, base: URL | undefined) =>
      asArchived ? URL.parse(href, base) : hrefTarget(href, base);
    const base =
      metadata?.baseHref !== undefined ? (resolve(metadata.baseHref, page) ?? page) : page;
    if (page) page.hash = '';
    let provisionalBase = false;
    const target = (href: string) => {
      const url = resolve(href, base);
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
      if (
        !provisionalBase &&
        truncatedAtBytes !== undefined &&
        metadata?.baseHref === undefined &&
        !resolve(href, undefined)
      ) {
        provisionalBase = true;
      }
      url.hash = '';
      return url.href === page?.href ? undefined : url.href;
    };
    const redirectTarget =
      asArchived && metadata?.refresh !== undefined ? target(metadata.refresh) : undefined;
    const result = this.anchors?.read(
      target,
      (start, end) => this.slice(start, end),
      (offset) =>
        !missed &&
        (from === 0 || from < totalChars) &&
        offset >= from &&
        (offset < to || (offset === to && to === totalChars && truncatedAtBytes === undefined)),
    );
    return {
      text,
      ...(paged && {
        page: {
          totalChars,
          ...(provisionalBase ? { provisionalBase } : {}),
          ...(this.match !== undefined && { matchOffset: this.match }),
          ...(links && { totalLinks: result?.totalLinks ?? 0 }),
        },
      }),
      ...(truncatedAtBytes !== undefined && { truncatedAtBytes }),
      ...(partial && { partial }),
      ...(links && { links: result?.links ?? [] }),
      ...(redirectTarget && { redirectTarget }),
    };
  }
}
