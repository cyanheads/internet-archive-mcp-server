<div align="center">
  <h1>@cyanheads/internet-archive-mcp-server</h1>
  <p><b>Search the Wayback Machine and IA library (125M+ items), fetch archived snapshots, retrieve item metadata and full text via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools • 1 Item Resource • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.9.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/internet-archive-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/internet-archive-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/internet-archive-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/internet-archive-mcp-server/releases/latest/download/internet-archive-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22internet-archive-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Finternet-archive-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://internet-archive.caseyjhand.com/mcp](https://internet-archive.caseyjhand.com/mcp)

</div>

---

## Overview

Find and compare archived web pages in the Wayback Machine. Search the Internet Archive library by keyword and metadata or inside full text across items, inspect an item’s files, read OCR text or open a scanned page to check a citation. Search TV captions or radio transcripts for a phrase and open the matching segment in the Archive player.

### Tools

| Tool | Description |
|:---|:---|
| `ia_find_snapshots` | Find Wayback Machine snapshots of a URL, by closest timestamp or full capture history |
| `ia_get_snapshot` | Fetch archived page or PDF content at a specific Wayback timestamp, with paging, or starting at a phrase's first match (`find`), and, with `include_links`, the page's links; with `as_archived`, read one capture as archived (including archived 4xx/5xx error pages), without following its redirect to another capture |
| `ia_search_items` | Search the IA library (125M+ items) by keyword and metadata filters |
| `ia_search_full_text` | Search inside the full text of OCR-indexed items across the IA library using Lucene syntax and metadata filters |
| `ia_search_broadcasts` | Search TV captions and radio transcripts by phrase, air date and TV channel, with timed links when available |
| `ia_get_item` | Retrieve item metadata (plus unmapped keys and optional user reviews), update time, file provenance and a paged file manifest |
| `ia_get_text` | Read one scan by `leaf` or page through a text or caption file, optionally starting at a phrase’s first match (`find`) |
| `ia_search_inside` | Find OCR matches in one volume and link each passage to its scan |

### Resources

| Resource | Description |
|:---|:---|
| `ia://item/{identifier}` | Metadata snapshot for an Archive item — title, creator, mediatype, description, subjects, collections, date, upload dates (`publicdate`, `addeddate`), license, rights, `possible_copyright_status`, publisher and catalog numbers, running time of an audio or video item, `other_fields`, and file count |

Item resource data is also reachable via `ia_get_item`.

### Agent skill

The [`internet-archive-guide`](./skills/internet-archive-guide/SKILL.md) covers historical comparisons, cross-item full-text search, broadcast clips, item identity, scan citations, and coverage checks. Plugin installs include it, and MCP clients can read it at `skill://internet-archive-guide/SKILL.md`.

## Capability reference

### `ia_find_snapshots` <sub>tool</sub>

- Timestamps (`timestamp`, `from`, `to`) take 1–14 digits (`YYYYMMDDHHMMSS` or a prefix of it) or an ISO 8601 date or UTC date-time such as `2020-06-15` or `2020-06-15T12:34:56Z`. A prefix names a period: as `from` it starts the period (`2015` is January 1, 2015), as `to` it ends it (`2015` reaches December 31, 2015), and as `timestamp` it resolves to the capture nearest the period's end regardless of HTTP status (`2015` can resolve to one from early January 2016)
- `url` may be a Wayback capture URL (`web.archive.org/web/<timestamp>/<url>`, such as a `replay_url`), read as the URL it archives before any request. `history` lists that URL's captures and ignores its timestamp; `closest` takes it as the `timestamp` when none is given, and a `timestamp` naming a different one fails as `ambiguous_timestamp`
- `closest` mode: returns the nearest capture of one exact URL to a given `timestamp`, or the latest capture when `timestamp` is omitted or blank, regardless of HTTP status (including redirects and archived error pages). It probes Wayback replay first with `HEAD` to `web/<digits>/<url>` (or `web/2/<url>` when omitted or blank) — one attempt, no retries — following Wayback's own redirects without `Memento-Datetime` (up to 10 hops, `web.archive.org` / `wayback.archive.org` only) to the first answer carrying `Memento-Datetime`; if `HEAD` returns `405` or `501` without `Memento-Datetime`, it falls back to `GET` (body cancelled unread) for that hop and later ones. Only when the replay answers `408`/`425`/`429`/`5xx` without `Memento-Datetime`, a `2xx` (or transient-status) response without `Memento-Datetime` (or without a parseable 14-digit timestamp on a short URL), times out, or fails with a network error does it fall back (within the remaining call deadline) to the Availability API and then one CDX closest-capture query (preferring a `200` capture — including a revisit row whose digest matches a `200` row and no non-`200` non-revisit row in the 10-row window — capped at the lesser of 25 s, the request timeout, and remaining deadline), emitting a `notice` that a nearer non-2xx capture may exist. On `404`, `403`/`410`/`451` (URL not served), other `4xx` without `Memento-Datetime`, or a redirect dead end without `Memento-Datetime`, it fails as `no_snapshot_available` without falling back
- A `notice` names nonblank history filters, `order`, `collapse` or `resume_key` ignored in `closest` mode. In `history` mode it flags an explicit nonblank `timestamp` and directs you to `from` and `to`
- Both modes share a 55 s call budget (longer if `IA_REQUEST_TIMEOUT_MS` is higher). Each history request can use the remaining budget. Retries and backoff count toward that deadline
- `history` mode: list captures via the CDX API. Filter by date range (`from`/`to`), HTTP status (`status_filter`), and media type (`mimetype_filter`). A query no capture matches returns `snapshots: []` with a `notice` saying why: the Wayback Machine lists no captures of the URL (or none under its prefix or domain), none match the `from`, `to`, `status_filter`, and `mimetype_filter` sent (saying so when `from` is after `to`, which matches nothing until they are swapped or corrected), or none remain past the `resume_key`; the `resume_key` is kept when CDX sent one
- Compare content by `digest`. A row’s `length` measures the compressed archive record in bytes, including headers, and can differ across captures of identical content. `statuscode` is omitted when unknown, is `-` for an unfiltered revisit, and reports the resolved status code for a revisit matched by a history filter or closest fallback
- History defaults to `order: "oldest"`. For the last HTTP 200 capture by a given date, pass an exact URL, `order: "newest"`, `to`, `status_filter: "200"` and `limit: 1`; on exact-URL non-`urlkey` filtered queries, unchanged `warc/revisit` recaptures are included when their digest resolves unambiguously to the filter, so this recipe includes unchanged recaptures. Each collapsed run shows its first capture in the chosen order. For a wildcard, `newest` fails as `wildcard_url`
- A redirect revisit can take the first slot in a time group. The server repeats the listing without confirmed mismatches up to twice. If `notice` warns of a gap, narrow the date range and check `collapse: "timestamp:14"` before citing a last capture
- Pass the same `url` and the returned `resume_key` to continue. Server cursors retain order and filters for one hour and accept a different `limit`. An invalid cursor returns `invalid_resume_key` and a changed URL, order or filter returns `resume_key_conflict`. Exact URL cursors preserve the page boundary on a stable index
- A raw CDX key carries no filters. Repeat `url`, `order`, `collapse`, `from`, `to`, `status_filter` and `mimetype_filter` as originally applied. The notice names the active fields if cursor storage fails. If CDX cannot supply a matching key, the notice says another capture was seen and how to restart. Raw paging can omit a boundary capture
- In `history`, a trailing `*` lists a prefix (`example.com/docs/*` includes `/docs` and its descendants, while `example.com/docs*` also finds paths like `/docs-old`) and a leading `*.` lists a domain and its subdomains (`*.example.com`). Other stars are literal. Narrow a wide prefix or date range if it times out as `cdx_unavailable`
- Wildcard results sort by URL then time. The server carries the next row when available and stores CDX’s continuation key when present. CDX can skip a boundary row or return a later capture of that URL, so heed the notice even on the final page. `closest` rejects either wildcard as `wildcard_url` before lookup. List URLs with `collapse: "urlkey"` and pass a row’s `original_url`
- `collapse` is `timestamp:8` (one capture per day) when omitted or blank; adjustable to `timestamp:N` (N above 14 reads as 14; `timestamp:14` lists one row per distinct capture second and `timestamp:0` only the first capture in range), `digest` (the first capture in range and each capture whose content differs from the one before, so a change back to earlier content counts), or `urlkey` (one row per URL, its first capture in range). `status_filter` applies before the collapse, so `digest` with `status_filter: "200"` leaves out redirect captures
- With `collapse: "urlkey"`, `first_timestamp` and `last_timestamp` bound the matching captures, `capture_count` counts them and `distinct_content_count` counts distinct digests. Missing values are unknown. The first group after a CDX key may be partial, so it can lack counts and a starting timestamp. When filtered by `status_filter` or a non-revisit `mimetype_filter`, `urlkey` listings match original captures only (excluding `warc/revisit` recaptures) and note in `notice` that dates and counts may omit later recaptures
- `mimetype_filter` lists only captures of one media type: `type/subtype` as CDX lists it (`application/pdf`), matched in any case and whether or not CDX lists parameters after it, or `unk` for captures with no usable type. It applies beside `status_filter`, before the collapse, so with `collapse: "urlkey"` and a `url` ending in `*` it lists each URL under the prefix that has an original capture of that type. On exact-URL non-`urlkey` queries filtered by `status_filter` and/or `mimetype_filter`, `warc/revisit` rows are admitted and resolved by digest against on-page non-revisit rows first, then at most one bounded follow-up CDX lookup (up to 30 unique unknown digests, `limit=1000`, sharing the call deadline; transient follow-up errors degrade unknown revisits to unresolved with a notice). Matching revisits keep `mimetype: "warc/revisit"` and report their resolved `statuscode`; non-matching or unresolved revisits (including multi-status or multi-type digests such as shared empty bodies) drop, with unresolved counts disclosed in `notice`. Passing `mimetype_filter: "warc/revisit"` matches revisit rows directly without resolving their media type away. Filtered `collapse: "urlkey"` and wildcard listings keep original-capture-only filtering and report that in `notice`
- `limit` defaults to 100. Larger requests than 10,000 return up to 10,000 records with a notice by default. `truncated` marks a full page with a continuation. Follow `resume_key` even on a short or empty page
- Replay URLs use `https://web.archive.org/web/…`. CDX must supply the capture’s original URL and 14-digit timestamp. An unreadable row fails the listing
- Typed errors: `invalid_timestamp` (a `timestamp`, `from`, or `to` that is not 1–14 digits or an ISO 8601 date or UTC date-time, or names a date or time that does not exist; or a capture URL in `url` whose timestamp does the same, naming `field: "url"`; answered before any request), `ambiguous_timestamp` (closest mode, a capture URL in `url` and a `timestamp` naming a different one; answered before any request), `wildcard_url` (closest mode, a `url`, or a capture URL's original, ending in `*` or starting with `*.`; answered before any request, its recovery naming history mode with `collapse: "urlkey"`, then a row's `original_url`), `no_snapshot_available` (closest mode, the replay answered `404`, `403`/`410`/`451`, another `4xx` without `Memento-Datetime`, or a redirect dead end without `Memento-Datetime` — none of which falls back — or the Availability/CDX fallback found no capture near `timestamp` or at all when omitted; or, in either mode, the Wayback Machine does not serve the URL — a `403`, `410`, or `451`, as for a site excluded from it), `cdx_unavailable` (CDX 5xx, 429, another 4xx, timeout, network error, or unreadable response, a body that is not a list of capture rows included, or the call's 55 s deadline (`IA_REQUEST_TIMEOUT_MS` when longer) ran out; or in closest mode after falling back from replay, the CDX check did not complete after the Availability API found no capture), `availability_unavailable` (closest mode, after falling back from replay: the Availability API failed — an error status, an unreadable response, or an `error` in place of a capture — and the CDX check it fell back to failed too or ran out of time, or the Availability API answered another 4xx, timed out, did not finish within the call's 55 s deadline (`IA_REQUEST_TIMEOUT_MS` when longer), or could not be reached, none of which falls back); a 429, another 4xx, or a request timeout is answered after one request, a 429 with a hint to wait and a 4xx with a hint that repeating the request will not help

---

### `ia_get_snapshot` <sub>tool</sub>

- `timestamp` takes the same forms as `ia_find_snapshots`. Any 1–14 digit timestamp (including an ISO 8601 date or date-time) goes straight to replay (`web/<digits>/<url>`, or `web/<digits>id_/<url>` with `as_archived: true`) with no Availability/CDX fallback: shorter values resolve near the period's end regardless of HTTP status (an archived error page fails as `no_snapshot_available` unless `as_archived: true`). Omit it or pass a blank string to use a replay URL’s timestamp, otherwise the latest 2xx-preferring capture via the Availability API (then CDX) with no notice. With `IA_ALLOW_OMITTED_TIMESTAMP=false`, omission fails as `invalid_timestamp` and blank still works
- `url` may be a Wayback capture URL (`web.archive.org/web/<timestamp>/<url>`, such as a `replay_url`), read as the URL it archives at its timestamp before any request; a `timestamp` naming a different one fails as `ambiguous_timestamp`. Its modifier is not carried: an `as_archived` `replay_url` (an `id_` URL) reads as archived again only with `as_archived` set
- A `url` ending in `*` or starting with `*.` is wildcard syntax only `ia_find_snapshots` history mode reads. With a full 14-digit `timestamp` it is sent to the replay literally, so a URL that itself ends in `*` stays readable; with a blank or shorter (1–13 digit) `timestamp` (a capture URL's own included) it still fails as `wildcard_url` before any request
- A call ends within 55 s, or within `IA_REQUEST_TIMEOUT_MS` when that is longer; the latest-capture lookup (when `timestamp` is omitted or blank), the page fetch, and every retry share it
- Reports the capture Wayback served — `replay_url`, `resolved_timestamp` (from `replay_url`, or a valid 14-digit `Memento-Datetime` if served directly on a shorter timestamp), and `resolved_status` follow the replay's redirects, up to 10 on the Wayback Machine: Wayback's own redirect when the requested timestamp is not itself a capture, and an archived redirect (a capture of the site's own 3xx), which a `notice` names with its capture timestamp, status, and target, whether it is the capture requested or the nearest capture Wayback redirected the requested timestamp to
- HTML becomes plain text. Block elements and `<br>` start lines, `<pre>` preserves spacing, and tabs separate table cells including empty cells. Nested table rows and block breaks within a cell keep their own lines. Inline tags add no space except at word boundaries beside links outside CJK text
- Scripts, styles, comments, tags, ordinary `<template>` content and inline elements with their own `hidden` or `display:none` are removed. Declarative shadow roots and content hidden by stylesheets can remain. Other text types (plain text, JSON, XML, JavaScript) use the archived `id_` body with markup and line breaks intact. Archived PDFs (`application/pdf`, `application/x-pdf`, up to 25 MiB enforced on `Content-Length` and streamed bytes) are downloaded and extracted page by page directly from the served response in one Wayback request (for both `as_archived: false` and `true`) behind a single-flight abortable parse lock (isolated from HTML/text calls). Extracted PDF text carries `--- Page N ---` page-break markers on both surfaces, returns `page_count` (omitted on non-PDF captures; rendered as `**Pages:** N` in `content[]`), supports paging, `find`, and `include_links` (`links: []`, `total_links: 0`), and returns empty `text` with a no-text-layer `notice` naming `replay_url` for image-only PDFs; each continuation page re-downloads and re-parses the PDF. Images, archives, other binary types, and PDFs that exceed 25 MiB, are empty (0 bytes), password-protected (encrypted), or damaged fail without retry as `non_text_capture` naming the cause (and size when known) and `replay_url`
- The PDF reader includes predefined CJK character maps. Response headers still have the request timeout. A PDF body uses the remaining call budget and can time out below 25 MiB. If it does, download the PDF from the replay URL in the error
- The opening 4 MiB determine decoding. A byte-order mark, `Content-Type` or HTML `<meta>` takes precedence, then valid UTF-8, Wayback’s guess or windows-1252
- `char_offset` starts a page in UTF-16 code units. `max_chars` defaults to `IA_MAX_SNAPSHOT_CHARS` (50,000) and is capped there. Large captures stream until the requested page or search is complete. `total_chars` and `total_links` cover the portion scanned. A later `<base href>` can change relative links, their distinct count and a relative `redirect_target`
- While `has_more` is true, use the next `char_offset`, `url`, `timestamp` and options from the notice. A timeout after progress can yield a partial page. The offset advances by the text actually returned. An offset at or past a confirmed end returns empty text
- `find` starts the page at the first literal match from `char_offset`, returning its position as both `match_offset` and `char_offset`. The phrase takes up to 500 characters, trimmed, with blank treated as omitted. Case folds one character at a time (`ß` differs from `ss`), any whitespace run matches any other, and 16 quote and dash variants fold one-to-one (offsets and returned text unchanged): `'` (`‘`, `’`, `‚`, `‛`, `ʼ`), `"` (`“`, `”`, `„`, `‟`), and `-` (`‐`, `‑`, `‒`, `–`, `—`, `―`, `−`). Primes (`′`/`″`), backtick (`` ` ``), guillemets (`«`/`»`/`‹`/`›`), fullwidth quotes (`＂`/`＇`), accents, `…` vs `...`, and `—` vs `--` are not folded and must match exactly. A search adds no request
- A miss covers this capture from the starting offset through the end. It returns empty `text`, `has_more: false`, no `match_offset`, a notice and, if requested, `links: []`. Searching again from the next page skips any match beginning inside the page just returned
- `include_links` (default `false`) adds `links` with `text` and `url` for each HTTP(S) target whose first occurrence starts on this page. The last page includes links at the end of the text. Labels use the first nonempty link text seen in the scan. Fragments, the page’s own URL and links in excluded content are left out. Non-HTML captures return `[]` and `total_links: 0` without another request
- Normal replay unwraps links rewritten by Wayback. With `as_archived`, links, the first `<base href>` and meta refreshes retain Wayback URLs written by the author. Relative URLs resolve against the base or the original page. Follow a link with `resolved_timestamp`, or pass a blank timestamp for a link to a dated replay
- `as_archived` (default `false`) reads the capture as archived, from its `id_` form (`web.archive.org/web/<timestamp>id_/<url>`, which `replay_url` then names), instead of following the replay's redirects to another capture, so a timeline of the captures `ia_find_snapshots` lists can read each one's own content. Wayback's own redirect to the nearest capture is still followed. An archived redirect (a capture of the site's own 3xx) is returned as the capture itself — `resolved_status` its status, empty `text`, no archived-redirect `notice` — with no further request. An archived `400–599` error page carrying `Memento-Datetime` (including `408`, `425`, `429`, and `5xx`) is returned immediately without retry, with `resolved_status` set to that status, normal HTML/text/PDF extraction (missing `Content-Type` defaults to HTML; non-PDF binary bodies and over-limit, empty, encrypted, or damaged PDFs still fail as `non_text_capture`; paging, `find`, `include_links`, and meta-refresh `redirect_target` work as usual), and the notice `The site served an HTTP <status> error page when this capture was taken; the text is that error page, not the page itself.` (never emitted on 3xx). Wayback's own errors without `Memento-Datetime` (such as an excluded-site `403`) still fail. `redirect_target` (only with `as_archived`) is where the capture points: that redirect's `Location` target, or else the URL an HTML capture's `<meta http-equiv="refresh">` names (the first one a browser running scripts applies, at any delay; one inside `<noscript>` is not read), as an absolute http(s) URL without its fragment; a refresh to the page's own URL, another scheme, and a script redirect give none. Another text type is read from that one response, and a body declaring no charset is decoded as UTF-8 when valid, else windows-1252, since the `id_` form carries no guessed charset. A capture of a redirect to another form of the same URL, such as `http://` to `https://`, is still answered with Wayback's redirect to a capture of the target, which `resolved_timestamp` names. The find-miss `notice` says when the capture was read with `as_archived true`
- Typed errors: `invalid_timestamp` (a `timestamp` that is not blank, 1–14 digits, or an ISO 8601 date or UTC date-time, or names a date or time that does not exist; or a capture URL in `url` whose timestamp does the same, naming `field: "url"`; answered before any request), `ambiguous_timestamp` (a capture URL in `url` and a `timestamp` naming a different one; answered before any request), `wildcard_url` (a `url`, or a capture URL's original, ending in `*` or starting with `*.`, with a blank or shorter-than-14-digit timestamp; answered before any request, its recovery naming history mode with `collapse: "urlkey"`, then a row's `original_url`, and the literal 14-digit read), `no_snapshot_available` (no capture near the timestamp; without `as_archived`, the capture is an archived error page, the message naming its timestamp and archived status, and the recovery hint prepending `To read the error page itself, call ia_get_snapshot with url "<targetUrl>", timestamp <ts>, and as_archived true.` ahead of the `status_filter "200"` alternative whenever a 14-digit timestamp can be established; the replay's redirects reach no readable capture — the target of an archived redirect was never archived, is an archived error page, or was refused, or the redirects loop, run past 10, or carry no `Location` or one that is not a Wayback Machine URL — the message naming any archived redirect and its target, and how the redirects ended; or Wayback refused the replay with a 4xx without `Memento-Datetime`, or the latest-capture lookup with a 403, 410, or 451, as it does for a site excluded from the Wayback Machine), `non_text_capture` (the capture Wayback served is an image, archive, or other non-text media type, or a PDF that exceeds 25 MiB, is empty (0 bytes), encrypted, or damaged; the message names the cause/size and `replay_url`, and any archived redirect that led to it), `content_fetch_failed` (a required HTML attribute exceeds 4,194,304 UTF-16 units, working storage is unavailable, a scan times out before reaching the requested page or establishing a match or miss, a PDF download or text extraction — including waiting on the single-flight parse lock — runs out of the call deadline, Wayback unreachable, rate-limiting, or timed out during the page fetch, or refusing the unmodified form of a text capture it replayed, or that form's redirects reaching no readable capture; when `timestamp` is omitted or blank, the Availability API refused the latest-capture lookup, timed out, or could not be reached, or its CDX fallback did not complete; or the lookup and the fetch together did not finish within the call's 55 s deadline (`IA_REQUEST_TIMEOUT_MS` when longer))

---

### `ia_search_items` <sub>tool</sub>

- Solr query syntax plus structured filters: `mediatype`, `collection`, `creator`, `language`, and publication date range (`date_from`/`date_to`). With a filter, `query` is parenthesized so the filter binds to all of it. To search inside the full text of items across the library, use `ia_search_full_text`
- Outermost matched typographic double quotes (`“…”`, `„…“`, `„…”`, `‟…”`, `‟…“`, `«…»`, `»…«`, and `＂…＂`) outside straight `"..."` in `query` are normalized to `"` before the ignored-term check and echoed in `effective_query`. Backslash escapes (`\"`, `\\"`, `\“`) are skipped and opening a straight `"` clears unclosed typographic openers; unmatched marks, single quotes (`‘`, `’`), and structured `creator`/`collection`/`language` filters stay unchanged (empty `“”` becomes `""` and is rejected upstream as `invalid_query`)
- `creator` matches a creator holding every word of the name close together, in any order and case-insensitively, so `Charles Dickens` also finds `Dickens, Charles, 1812-1870`; for an exact phrase put `creator:"Charles Dickens"` in `query`. `language` takes an ISO 639-1, ISO 639-2, or discontinued MARC code or an English name and matches a known language under any of its codes and names (`fr` also finds `fre`, `fra`, and `French`); a two-letter code that is also an English word (`am`, `an`, `as`, `be`, `he`, `hi`, `is`, `it`, `my`, `no`, `or`, `so`, `to`) is searched only when it is the value given, and an unknown value is matched as given. `collection` takes an identifier or its archive.org details URL; a `/` in a quoted filter value is escaped, so a `collection` holding one matches nothing instead of failing the search. Collection identifiers are case-sensitive: when `collection` is set, `total_found` is `0`, and the date range is not inverted, the server runs one unretried lookup for a collection differing only by letter case, reruns once when a single untruncated different-case match exists (updating `effective_query` and prepending `No collection is named "<input>"; identifiers are case-sensitive, so this page searched "<stored>".`), or notes when no public collection matches (`. No public collection named "<input>" is in the search index.`) or when several match (`. No collection is named "<input>"; identifiers are case-sensitive. Matching collections: "<c1>", "<c2>".`). Lookup/rerun failures, an exact-case hit in the index, and truncated lookups with 0 or 1 match preserve the original answer. `collection:` clauses inside `query` are unchanged
- Date bounds accept `YYYY`, `YYYY-MM`, or `YYYY-MM-DD`: `date_from` uses the period's first day and `date_to` its last day, including leap years. The bounds match the item's publication `date` only, so an item with no `date` never matches. Blank bounds leave that side open; invalid dates return `invalid_date_range` before a search request. For a range on when an item was uploaded, put `publicdate` in `query`, such as `publicdate:[2026-11-01 TO 2026-11-21]`; a bare upper date covers its whole day
- `mediatype` takes the ten Internet Archive media types — `texts`, `movies`, `audio`, `software`, `image`, `data`, `web`, `collection`, `etree`, `account` — case-insensitively, and resolves common near-misses (`text`, `book`, `books` → `texts`; `movie`, `video`, `videos` → `movies`; `images` → `image`; `collections` → `collection`)
- `sort` defaults to `downloads desc` (views). Pass `relevance` or `_score` (any case, bare, `desc`/`descending`, or `-` prefix) to sort by search relevance, normalized to `_score desc` with no undirected-field notice; ascending relevance forms (`relevance asc`, `_score asc`, `ascending`) are rejected locally as `invalid_query`. Use `relevance` for keyword queries and `downloads desc` for most viewed (relevance is meaningless with `*:*`). Also accepts comma-separated keys such as `date asc,titleSorter desc`, a colon (`downloads:DESC`), a minus prefix (`-downloads`) or `random`. Directions accept `asc`, `desc`, `ascending` and `descending`, case-insensitively. Any other bare field sorts ascending with a notice. Except under leading `random`, `identifier asc` breaks ties
- Optional `metadata_fields` projects additional exact-case indexed fields via `fl[]` into per-row `other_metadata` (a null-prototype object, omitted on rows where no requested field is present). Entries are trimmed, blanks dropped, and deduplicated preserving first-seen order. Relays non-empty strings, finite numbers (e.g. `item_size`, `year`, `imagecount`, `files_count`), booleans, and non-empty primitive arrays; `description` converts from HTML to plain text via `descriptionToText` while other fields stay verbatim. Regular row fields (the 13 default fields plus `access_restricted` and `creator_count`) and disallowed names (`*`, `,`, whitespace, or `__proto__`) are omitted with a `notice`; requested fields absent from every row on a non-empty page (`items.length > 0`) are reported in `notice`. Preserved across automatic collection case-variant reruns. Use smaller `rows` when requesting long fields such as `description` or `notes`
- `query` is at most 2,047 characters, the longest Advanced Search accepts; the filters count toward it, and a URL in the query must be quoted
- `rows` defaults to 50. `limit` is an alias. Send only one of the two. Page 1 serves requests above 2,500 at 2,500 by default, with a notice even for a short page. `truncated` signals more results after a clamp. Continue with `rows: 2500, page: 2` and keep the same page size
- Advanced Search serves only the first 10,000 results, so `page × rows ≤ 10,000`
- Responses report `total_found`, `page`, applied `rows`, the exact `effective_query` sent with filters, and the ordered `effective_sort` keys. Reuse `effective_query` without reapplying the filters. The notice distinguishes zero matches, reversed dates and a page past the end, alongside any sort, cap, or `metadata_fields` guidance
- Each row carries `publicdate` (when the item became public, as Advanced Search returns it, e.g. `2014-10-24T16:15:43Z`, omitted when absent; `content[]` renders `**Public Date:**` after `**Date:**`), `volume` (`**Volume:**` after `**Public Date:**`), `language` (`**Language:**` after `**Volume:**`), and `access_restricted` (`true` only when `access-restricted-item` is `"true"`; `**Access Restricted:** true` after `**Collection:**`, item-level such as a lending library — download refusal is per file, see `private` in `ia_get_item`)
- `downloads` counts all-time views, including playback and file downloads, once per user per item per day. `num_reviews` includes unrated reviews; use `ia_get_item` with `max_reviews` to read review text. `avg_rating` averages rated reviews only, from 0 to 5. Zero with reviews means none were rated. Missing values stay absent
- `title`, `date`, `publicdate`, `volume`, `language`, `creator`, and `collection` may be a string or a list; `collection` leaves out per-account `fav-` favorites lists, and `creator` lists the first 10 names, with `creator_count` when a record has more. In `content[]` a list of two or more values renders one item per value, so a value holding a comma keeps its boundaries
- Typed errors answered before any search request: `invalid_date_range` (an invalid date bound), `invalid_mediatype` (any other `mediatype`, listing the accepted values), `invalid_filter` (a `creator` or `language` with no letter or digit, which Advanced Search would ignore and match every item), `invalid_query` (an unpaired trailing backslash; an ignored punctuation- or symbol-only term — whitespace, punctuation, currency/modifier symbols, math symbols except `<`, and `¦`, `°`, `℃`, `℉`, keeping `"`, `\`, `<`, pictographic emoji, and unquoted `[*?()[\]{}:/]` — including signed `+`/`-` or parenthesized clauses on the 18 analyzed fields, all-ignored analyzed-field groups such as `title:("-")` or `title:("-" OR "...")`, a required ignored term in a mixed analyzed-field group (both `title:("oliver" AND "÷")` and `title:("oliver" "÷")` lose a constraint), an entire ignored query when filtered, and unfielded quoted ignored terms when filtered or alongside another clause, while lone unfiltered terms like `...`, `÷`, `"÷"`, `("÷")`, mixed alternatives such as `title:("oliver" OR "÷")`, empty `""`, ranges, and quoted-term `~`/`^` suffixes pass through; a misspelled sort direction such as `downloads dsec`; or an ascending relevance sort such as `relevance asc` or `_score asc`), `rows_over_cap` (`rows` above 2,500 past page 1), and `page_limit_exceeded` (`page × rows` past 10,000, naming the last reachable page)
- Typed errors from Advanced Search: `invalid_query` (it rejected the query syntax, an unquoted URL, a query its filters take past 2,047 characters, or the sort field; its message is relayed) and `search_unavailable` (it failed, rate-limited the request, sent an unreadable response such as a missing count or blank identifier, timed out, did not finish within the call's 55 s deadline (`IA_REQUEST_TIMEOUT_MS` when longer), or could not be reached); a 5xx or network error is retried while the deadline allows, while a 429, another 4xx, a timeout, or an error body is answered after one request, a 4xx with a hint that repeating the request will not help. A `/` in an `identifier:` or `collection:` value of `query` fails as `search_unavailable` even quoted; no identifier holds one, so the recovery says to remove that clause

---

### `ia_search_full_text` <sub>tool</sub>

- Read-only, open-world tool (`Search Internet Archive Full Text`) that searches inside the full text of OCR-indexed items across the library via keyless `POST https://be-api.us.archive.org/ia-pub-fts-api` using `!L ` Lucene query syntax (`{ q, size, from, scroll: false }`). Redirects are refused. An HTTP 500, 502, 503 or 504 within five seconds gets one retry after a second or the longer `Retry-After` delay if time permits. Both attempts share `max(55 s, IA_REQUEST_TIMEOUT_MS)`
- Inputs: `query` (required, trimmed, nonblank; no 2,047-character cap; normalizes matched typographic double quotes and rejects unpaired trailing backslashes and ignored punctuation- or symbol-only terms using the same rules as `ia_search_items`), `mediatype` (optional; same ten canonical values and aliases as `ia_search_items`, blank unset), `collection` (optional; identifier or archive.org `/details/` URL; matched case-insensitively upstream), `year_from`/`year_to` (optional inclusive integers; items without an indexed year never match; an inverted range is sent and flagged when zero match), `limit` (alias `rows`, send only one, default 10, cap 100; governed by `IA_CLAMP_LIMITS`, clamped with a notice by default), and `offset` (default 0; `offset + min(limit, 100) ≤ 10,000`, checked before clamping)
- Outputs: each hit is one indexed file, so a multi-volume item can appear in multiple rows. Returns `total_matches` (may exceed 10,000), optional `next_offset` (within the first 10,000 hits), and `hits[]` carrying `identifier`, optional `title`, `creator`, `date`, `collection`, `mediatype`, `language` and `publisher` (string or list, unwrapped to a string when single-valued), optional `file` derived as `<file_basename>_djvu.txt` only when the indexed filename ends in `_hocr_searchtext.txt.gz` or `_abbyy.gz` (unverified against the item manifest), and `snippets[]` with paired `{{{` / `}}}` highlight markers removed (empty when absent). Collections exclude `fav-` entries. A hit does not establish download access. A `notice` reports clamping, empty results (applied filters or an inverted year range), past-end offsets, reaching the 10,000-hit window while more matches exist, or `next_offset`
- Set `include_counts: true` for the most frequent values across all matching files. `counts` can include `year`, `creator`, `subject`, `collection`, `language` and `mediatype`. Each group lists `values` in index order. `max_error` bounds the error of a listed count when known. `other_count` sums omitted buckets before `fav-` collections are filtered out. A file can count under several subjects or collections. Years reflect the selected range and exclude undated files. Missing groups or bounds are unknown
- The index usually returns at most five snippets per file. A page notice flags hits with five. Narrow the phrase or search a readable volume with `ia_search_inside` or `ia_get_text` and `find` to locate more passages
- Typed errors: `invalid_mediatype`, `page_limit_exceeded`, `invalid_query` (unpaired trailing backslash, ignored punctuation- or symbol-only term without the `*:*` filter-only hint, or HTTP 400 carrying JSON `user_message.text`, collapsed to one line up to 500 characters), and `search_unavailable` (HTTP 429, 5xx, refused 3xx redirect, 4xx/400 without `user_message.text`, timeout/call deadline, network error, HTML or malformed JSON, `timed_out: true`, or a hit without a valid identifier)
- Restricted volumes can surface snippets even when `ia_search_inside` or `ia_get_text` returns `download_forbidden`. For one item try `identifier:"polksseattleking0000vari" AND "Fremont Seattle Public Library"~5` with the item’s bare identifier and your own terms. A snippet cannot establish the scan number. An unverified `file` missing from the manifest, or a file of the wrong format for the requested read, fails as `invalid_file`

---

### `ia_search_broadcasts` <sub>tool</sub>

Search TV captions for a phrase on a channel in a particular year.

```json
{"query":"\"endangerment finding\"","channel":"CSPAN","date_from":"2017","date_to":"2017","sort":"date:asc"}
```

- `medium` defaults to `tv`. For radio transcripts, set `medium: "radio"` and omit `channel`. The inclusive dates accept `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. Sort by `relevance` (default), `date:asc` or `date:desc`
- Each hit includes an item `identifier` and `snippets`. When available, `title`, `channel`, `date`, `start_seconds` and `clip_url` locate the recording. Radio offsets can be fractional. Check the recording before attributing a quote
- Start at `page: 1` with `limit` (alias `rows`, default 10, maximum 100). Use one spelling. Follow `next_page` with the same effective size even after a short or empty page. The index can report more matches in `total_found` than it returns across all pages. Check `notice` for gaps. Pages must fit within the first 10,000 matches
- A query consisting only of an ignored symbol such as `÷` fails as `invalid_query` even without filters. Correct rejected filters or paging with the hints for `invalid_channel`, `invalid_date_range`, `invalid_query`, `limit_over_cap` and `page_limit_exceeded`. An unavailable index or unreadable reply returns `search_unavailable`

---

### `ia_get_item` <sub>tool</sub>

- `identifier` is an item identifier or an archive.org item URL (`/details/`, `/download/`, `/metadata/`, `/stream/`, or `/embed/` form, or a storage-node `/<n>/items/<identifier>/…` form) read as the identifier it names. Identifiers are case-sensitive: on Metadata API `item_not_found` (skipping `is_dark: true` items and pre-HTTP rejections), the server runs one unretried lookup and reruns once when a single untruncated different-case match exists (returning the stored `identifier` and prepending `No item is named "<input>"; identifiers are case-sensitive, so this returned "<stored>".`), or lists candidates in the `item_not_found` recovery hint when several match (`Identifiers are case-sensitive; try one of the matching identifiers: "<c1>", "<c2>".`)
- Returns `title`, `creator`, `description`, `mediatype`, `date`, `publicdate`, `addeddate`, `subject`, `collection`, `licenseurl`, `rights`, `possible_copyright_status` (from `possible-copyright-status`, rendered as `**Possible Copyright Status:**` beside `License` and `Rights`), `language`, `publisher`, `contributor`, `volume`, `isbn`, `oclc_id`, `lccn`, `identifier_ark`, `openlibrary_edition`, `openlibrary_work`, `runtime`, `venue`, `coverage`, `source`, `lineage`, `taper`, `transferer`, and `notes` when present in upstream metadata; each of them may be a string or a list, and a value of any other shape is left out. `date` is the publication date; `publicdate` (when the item was made public) and `addeddate` (when it was added to the Archive) are stored as `YYYY-MM-DD HH:MM:SS` in UTC, `addeddate` on some records as a bare date, and an item can have both with no `date`. `runtime` is an audio or video item's total running time as catalogued (`13:06:44`, or free text such as `27 min 13 sec`). `contributor` names who supplied the item, such as the library holding a scanned book, and `identifier_ark` is its persistent ARK (`ark:/13960/t7mp4z90b`). `venue`, `lineage`, `taper`, and `transferer` describe a recording; `coverage` is a place or period, `source` where the item came from (a recording chain, an original medium, or an origin URL), and `notes` free text. `source` and `notes` are relayed exactly as stored, `<`, entity references, runs of spaces, and line breaks included, and `notes` renders in `content[]` as its own block after `description`. In `content[]` a list of two or more values renders one item per value (a `licenseurl` list as one link per URL; a license that is not a web URL reads as text), and a multi-value `title` is listed under `**Title:**` with the heading falling back to the identifier. `description` is plain text, converted from the HTML the Archive stores (paragraphs and `<br>` become line breaks, a link reads as its label followed by its URL in parentheses)
- `other_fields` (also on `ia://item/{identifier}`) is always returned (`[]` when none or when `metadata` is not an object), sorted ascending by UTF-16 code unit; it lists own unmapped metadata keys holding a non-empty string or non-empty list of strings, excluding the 33 mapped raw keys (including `identifier`, `imagecount` on non-`texts`, and `access-restricted-item: "false"`) and `__proto__`, and is omitted from Markdown when `[]`. Pass exact key names in tool-only `metadata_fields` (trimmed, blanks dropped, deduplicated preserving first-seen order) to retrieve their values in optional `other_metadata` (omitted when empty or unmatched; values relayed as stored with any HTML and line breaks, like `notes`, rendered with inline-escaped labels); regular fields and absent names are reported in `notice`
- `item_last_updated` gives the latest item update in ISO 8601 UTC when available. Compare a file’s `md5` across reads to check whether that file changed
- `image_count` (texts items only: the scanned page images, covers and calibration cards included, not a printed page count) and `access_restricted` (`true` when the item is in an access-restricted collection such as a lending library) are present when they apply
- `files[]` follows manifest order. Entries include `name`, `download_url` and, when known, `format`, `size`, `md5`, `private`, `title`, `track` and `length`. The Archive refuses downloads marked `private`. Track and duration keep their original formatting, such as `1/37`, `06:21` or `381.1`
- A file’s `source` gives its role, such as `original` or `derivative`. Its `original` names the immediate parent file, even if that parent is another derivative or outside this page. The item’s own `source` describes its provenance
- `file_count` counts readable named entries before filtering, or the Archive’s declared total when larger. In that case a notice gives both counts. Filtering and paging cover only readable entries
- `max_files` (default 50) and `file_offset` (default 0) page through the list. Requests above 3,000 return up to 3,000 files with a notice by default. When readable matches remain, `truncated` and the next `file_offset` tell you how to continue
- `format` keeps one file type (exact match, case-insensitive — e.g. `DjVuTXT`, `Text PDF`, `VBR MP3`) before paging and reports the match count as `totalCount`; a format with no matches returns an empty page and a notice listing the formats in the readable entries
- Tool-only `max_reviews` (safe integer `≥ 0`, default `0`, uncapped and unaffected by `IA_CLAMP_LIMITS`) and `review_offset` (safe integer `≥ 0`, default `0`) page user reviews in upstream order (`ia://item/{identifier}` does not expose reviews). `num_reviews` is returned whenever at least one readable review exists (even when `max_reviews` is `0`) and omitted when `0`. `reviews` is returned when `max_reviews > 0`, with five optional fields per entry: `reviewer`, `title`, `stars` (integer `1–5` from strict `"1"`–`"5"`, omitting `"0"` or other values), `date` (from `reviewdate`), and `body` (complete and verbatim as stored). Non-object entries are skipped with a count notice. `max_reviews: 0` omits `reviews` (with an ignored-offset notice if `review_offset > 0`); `max_reviews > 0` returns `reviews: []` with a notice when none exist or when `review_offset ≥ num_reviews` (naming `num_reviews - 1`), and names the next `review_offset` on a partial slice. `truncated`, `shown`, `cap`, and `totalCount` remain scoped strictly to `files`
- Typed errors: `invalid_identifier` (an `identifier` holding `/` or `:` that is not an archive.org item URL, answered before any request), `item_not_found` (unknown or dark identifiers), `archive_unavailable` (the Metadata API failed, rate-limited or refused the request, timed out, could not be reached, or sent an unreadable response, or the call's 55 s deadline ran out); a first timeout is retried once while time remains, and a call ends within 55 s, or `IA_REQUEST_TIMEOUT_MS` when that is longer

---

### `ia_get_text` <sub>tool</sub>

- For a single scan, pass `leaf` from `ia_search_inside` and its `source_file` as `file`. For example, `{"identifier":"prideprejudice00aust","leaf":136}` reads the scan labeled 104. The result includes the verified `leaf`, `reader_url` and, when known, `printed_page`. Offsets start at zero within that scan. While `has_more`, increase `char_offset` by the returned `max_chars` and keep the same leaf and file
- A scan read requires a DjVuTXT volume with DjVu XML. Omit `find` and `continuation` (`incompatible_leaf`). If the server cannot verify the requested scan (`leaf_unavailable`), check the volume or omit `leaf` to read the continuous text
- `max_chars` and `char_offset` page through long documents; `has_more` signals additional text remains. `max_chars` defaults to and is capped at `IA_MAX_SNAPSHOT_CHARS` — a larger value is served at that maximum, with a `notice`, and the output `max_chars` reports the value applied. Without `find`, a `char_offset` above 0 at or past the end of the file or scan returns empty `text` and a `notice` giving the file's length in characters (UTF-16 code units); the output has no `total_chars`, since only a page that reaches the end knows the length
- For sequential file pages, pass `next_continuation` back as `continuation` with the same `identifier`, omitting `char_offset`. The cursor expires after one hour, binds the page to the selected text file, and resumes from its byte checkpoint. If a stable file validator or cursor storage is unavailable, the response gives an offset continuation notice
- Continuation errors: `ambiguous_pagination` when both token and offset are supplied, `invalid_continuation` for an invalid or changed-file cursor, and `range_unavailable` when the download cannot resume at the saved range. Recovery names the `char_offset` to use
- `find` (a literal phrase of at most 500 characters, trimmed; blank is read as omitted) starts the page at the phrase's first match at or after `char_offset` or the continuation's position, so a passage can be read without paging to it. `match_offset` reports where the match begins and equals the output `char_offset`. Letters match regardless of case, one character to one (`ß` never matches `ss`); a whitespace run in the phrase matches any whitespace run in the text, line breaks included; 16 quote and dash variants fold one-to-one (offsets and returned text unchanged): `'` (`‘`, `’`, `‚`, `‛`, `ʼ`), `"` (`“`, `”`, `„`, `‟`), and `-` (`‐`, `‑`, `‒`, `–`, `—`, `―`, `−`). Every other character — including primes (`′`/`″`), backtick (`` ` ``), guillemets (`«`/`»`/`‹`/`›`), fullwidth quotes (`＂`/`＇`), accents, `…` vs `...`, and `—` vs `--` — matches itself, so OCR misreads, words hyphenated across line ends, and cue numbers or timestamps between caption cues break a phrase. `find` with `continuation` is accepted, and `continuation` with `char_offset` still fails as `ambiguous_pagination`. The page's `next_continuation`, passed back with the same `find`, searches on from the page's end; a match that begins inside the returned page and runs past its end is not reported by that search
- A `find` that matches nothing returns empty `text`, `has_more: false`, no `match_offset` or `next_continuation`, and a `notice` naming the file and the offset the search started from; it rules out that one file from that offset to its end only (the file-count notice stays when the file was a default pick)
- `find_incomplete` (`Timeout`) means the search stopped about a second before the download's request timeout or the call deadline would have cut it off, or the first match came after a whitespace run longer than the text one call holds. `data.char_offset` is where to resume (the match itself in the second case) and `data.next_continuation` is present when a cursor could be stored; call again with the same `find` and that token, or with that offset when there is none, which reads the file from its first byte and so searches further only on a faster download. A search that stopped without getting past its start, with no cursor that skips the text before it, fails as `archive_unavailable` instead, as a read without `find` does when its download cannot reach `char_offset`. Neither is retried
- For continuous text, the upstream read stops at the page's end (with `find`, at the end of the page that starts at the first match, or at the end of the file when nothing matches), so memory per call is bounded by the page size
- `identifier` is an item identifier or an archive.org item URL (`/details/`, `/download/`, `/stream/`, `/metadata/`, or `/embed/` form, or a storage-node `/<n>/items/<identifier>/…` form); a `/download/`, `/stream/`, or storage-node URL that names a file reads that file when `file` is omitted, and a continuation must read the file it names. A Wayback Machine URL is rejected: use `ia_get_snapshot`. On `item_not_found` from the file list or scan metadata, runs one unretried lookup for a different-case identifier and reruns once on a single untruncated match (listing candidates in the recovery hint when several match). Because `ia_get_text` has no `identifier` output field, the stored spelling appears in `notice` only (`No item is named "<input>"; identifiers are case-sensitive, so this read "<stored>".`). Continuations — including `find_incomplete` and expired-cursor `char_offset` recovery — accept either the stored or originally requested spelling without an extra lookup, reject any third spelling as `invalid_continuation` (`char_offset: 0`), and repeat the correction notice only when the originally requested spelling is passed
- Without `leaf`, each call reads one text or caption file, the one `file` names, or by default in 6-tier manifest order: `DjVuTXT` → `Text` → `Plain Text` → other non-`Metadata` `.txt` (e.g. `Closed Caption Text` or unformatted `.txt`) → `SubRip` then non-`Metadata` `.srt` → `Web Video Text Tracks` then non-`Metadata` `.vtt` (`Metadata` sidecars and Whisper/Intermediate ASR JSON are excluded; `leaf` remains `DjVuTXT`-only). Caption files (`.srt`, `.vtt`) are returned verbatim with cue numbers and timestamps. `file` takes a name as `ia_get_item` lists it. When an item holds several readable files, such as one per volume or caption track, a `notice` gives the count, lists the manifest formats (including `"SubRip"` and `"Web Video Text Tracks"` when present) for `ia_get_item`, and says to pass `file` for another
- `source_file` names the downloaded file or, with `leaf`, the selected volume’s DjVuTXT file. `source_file_bytes` is the manifest size when known for a file read. A scan read omits it
- Typed errors: `invalid_identifier` (an `identifier` holding `/` or `:` that is not an archive.org item URL), `invalid_file` (`file`, or the file a URL names, is not in the manifest or is not readable text or captions for the chosen mode — `DjVuTXT`, `Text`, `Plain Text`, `SubRip`, or `Web Video Text Tracks`, or a `.txt`, `.srt`, or `.vtt` file whose format is not `Metadata`; `leaf` requires `DjVuTXT`), `item_not_found`, `no_text_file` (no readable text or caption file in a complete manifest, or no `DjVuTXT`/DjVu XML for a `leaf` read), `find_incomplete` (a `find` search that stopped early, above), `download_forbidden` (restricted collections), `archive_unavailable` (an incomplete file list prevents ruling out a file, metadata, BookReader or the text download failed, rate-limited or refused the request, timed out, could not be reached, or the call's 55 s deadline ran out, or a `find` search could not get past its start before the download ran out of time); the metadata request and the download each retry a first timeout once while time remains and stop at a second, and a call ends within 55 s, or `IA_REQUEST_TIMEOUT_MS` when that is longer

---

### `ia_search_inside` <sub>tool</sub>

- Supply an item `identifier` or item URL and a nonblank `query` to search one volume’s BookReader OCR index (one call covers one volume). Set `file` to the exact `DjVuTXT` filename from `ia_get_item`. Otherwise a file-bearing download, stream, or storage URL selects the volume, then the first `DjVuTXT` file is the default; when no file is named and the item lists multiple readable `DjVuTXT` files, a `notice` gives the count, the searched filename, and how to list the rest with `ia_get_item` (`format: "DjVuTXT"`) on hits, misses, and past-end pages
- Multi-word queries require every word or quoted phrase somewhere in the volume (volume-level AND), then return each passage holding any one of them (passage-level OR). `AND` is searched literally as the word `"and"`; use double quotes for a phrase, e.g. `"Pemberley House"`. Outermost matched typographic double quotes (`“…”`, `„…“`, `„…”`, `‟…”`, `‟…“`, `«…»`, `»…«`, `＂…＂`) outside straight `"..."` are normalized to `"` in `q` (there is no `effective_query` field). When an unquoted multi-word query returns matches, `notice` notes that each match can hold just one word and recommends double quotes
- On Metadata API `item_not_found` (skipping `is_dark: true` items and pre-HTTP rejections), runs one unretried lookup for a different-case identifier and reruns once on a single untruncated match, returning the stored `identifier` and prepending `No item is named "<input>"; identifiers are case-sensitive, so this searched "<stored>".` ahead of other notices (or listing candidates in the `item_not_found` recovery hint when several match)
- `source_file` identifies the volume. Each entry in `matches` gives snippet `text`, scan `leaf`, `reader_url` and `printed_page` when known. Several hits can share a leaf. Check the linked scan before citing a page
- `total_matches` counts matches returned by BookReader. `limit` defaults to 20, with requests above 2,000 served at 2,000 by default. `offset` starts at 0. Pass `next_offset` as `offset` with the same volume and query to continue
- `invalid_identifier`, `item_not_found`, `invalid_file` and `no_text_file` identify item or OCR selection problems. `download_forbidden` means the Archive denied access. Try `ia_search_full_text` with `identifier:"<item identifier>" AND "your phrase"` for possible snippets. `archive_unavailable` covers an unindexed volume, an unusable response or a failed request. Use `ia_get_text` with `find` to search downloadable text by literal phrase

---

### `ia://item/{identifier}` <sub>resource</sub>

- Returns `application/json` — `title`, `creator`, `mediatype`, `description` (plain text, as in `ia_get_item`), `subject`, `collection`, `date`, `publicdate`, `addeddate`, `item_last_updated`, `licenseurl`, `rights`, `possible_copyright_status`, `language`, `publisher`, `contributor`, `volume`, `isbn`, `oclc_id`, `lccn`, `identifier_ark`, `openlibrary_edition`, `openlibrary_work`, `runtime`, `venue`, `coverage`, `source`, `lineage`, `taper`, `transferer`, `notes`, `image_count`, `access_restricted`, `other_fields` (always returned, `[]` when none), and `file_count`. The resource uses the same field shapes and file count as `ia_get_item`; `metadata_fields`/`other_metadata` and user reviews are `ia_get_item`-only
- `identifier` comes from `ia_search_items` or `ia_search_full_text` results. Uses the same on-miss case-insensitive lookup as `ia_get_item` (skipping `is_dark: true`, returning the stored `identifier` with no `notice`, and listing candidates in the `item_not_found` recovery hint when several match)
- Typed errors: `item_not_found` for unknown or dark identifiers, `archive_unavailable` when the Metadata API fails or the read's 55 s deadline (`IA_REQUEST_TIMEOUT_MS` when longer) runs out

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Internet Archive-specific:

- No credentials required. The Archive can restrict individual items and files
- `WaybackService` handles capture lookup and replay, `ArchiveSearchService` handles Advanced Search, Full-Text Search, and case-insensitive identifier lookups, and `ArchiveMetadataService` reads metadata, downloads and the BookReader index
- CDX collapse-by-day default and configurable `limit` keep responses tractable for high-capture URLs
- Identifies via a custom User-Agent on every request as required by IA's terms of use; configurable via `IA_USER_AGENT`

Agent-friendly output:

- Search pages report their applied size and total. Follow `resume_key` for history, `next_page` for broadcasts, `next_offset` for full-text search and BookReader OCR matches, the next `file_offset` for manifests, and `review_offset` for reviews
- Typed error reasons with recovery hints so callers can retry, correct a filter, or recover an expired continuation without parsing error messages
- Structured file manifests — `ia_get_item` returns file-level metadata (format, size, URL, and for audio and video the track title, number, and duration) and a `format` filter, so agents can pick the right file without paging through thumbnails

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http internet-archive-mcp-server https://internet-archive.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add internet-archive-mcp-server -- npx -y @cyanheads/internet-archive-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "internet-archive-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/internet-archive-mcp-server"]
    }
  }
}
```

No API key is required. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http` | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port | `3010` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth` | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`) | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend | `in-memory` |
| `OTEL_ENABLED` | Enable OpenTelemetry instrumentation | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `IA_USER_AGENT` | Custom User-Agent for IA API requests | `internet-archive-mcp-server/{version} (github.com/cyanheads/internet-archive-mcp-server)` |
| `IA_REQUEST_TIMEOUT_MS` | Positive integer in milliseconds for request headers and body. CDX history, full-text and broadcast searches, and PDF bodies after the replay headers use the remaining call budget of `max(55 s, IA_REQUEST_TIMEOUT_MS)`. Invalid values fail startup | `30000` |
| `IA_MAX_SNAPSHOT_CHARS` | Default and maximum characters per `ia_get_text` and `ia_get_snapshot` page (a larger `max_chars` is served at it). A positive integer — anything else fails startup | `50000` |
| `IA_CLAMP_LIMITS` | Set `false` to advertise and enforce maxima of 2,500 search rows, 100 full-text or broadcast search hits (default 10), 3,000 files, 10,000 history rows and 2,000 OCR matches. The default discloses clamping in a notice. Later `ia_search_items` and `ia_search_broadcasts` pages reject oversized page sizes. `ia_get_item.max_reviews` is uncapped and unaffected | `true` |
| `IA_ALLOW_OMITTED_TIMESTAMP` | Set `false` to require `timestamp` in `ia_get_snapshot`. A blank string still selects the replay URL’s timestamp or latest 2xx-preferring capture | `true` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+). Large replay scans can use a private, temporary SQLite database. Provide writable temporary space for the server process. The database closes at the end of the read.

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/internet-archive-mcp-server.git
  cd internet-archive-mcp-server && bun install
  cp .env.example .env   # optional User-Agent and timeout overrides
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/internet-archive-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/internet-archive-mcp-server`. For stdio, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/internet-archive-mcp-server:latest"]` in the MCP config. To build locally, `docker build -t internet-archive-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools, resource, and inits services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`, including `ia-search-full-text.tool.ts`) and shared helpers (`search-filters.ts`, `labelled-field.ts`, `page-size.ts`). Eight tools across Wayback, library items and broadcasts. |
| `src/mcp-server/resources` | Resource definitions. `ia://item/{identifier}` item metadata resource. |
| `src/services/wayback` | `WaybackService` — replay, Availability API, and CDX API client (with revisit digest resolution and `%2A` query encoding), bounded archived PDF text extraction (`pdf-snapshot.ts`), archived-page charset decoding, timestamp parsing, and Wayback capture URL reading (including the targets of a page's links). |
| `src/services` | Shared modules: HTML-to-text extraction (archived pages and item descriptions), the `find` phrase matcher (`ia_get_text` and `ia_get_snapshot`), typographic double-quote normalization (`normalize-quotes.ts`), upstream error classification, the per-call deadline. |
| `src/services/archive-search` | `ArchiveSearchService` — Solr Advanced Search, Full-Text Search (`full-text.ts`), TV and radio search (`broadcasts.ts`), shared query checks, and case-insensitive identifier lookup. |
| `src/services/archive-metadata` | `ArchiveMetadataService` reads metadata, file manifests, BookReader matches, verified scan text and paged text downloads. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
