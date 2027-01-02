# Developer Protocol

**Server:** internet-archive-mcp-server
**Version:** 0.9.1
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7
**Visibility:** public
**GitHub Issues:** yes — run `gh issue list` before starting; file what you don't fix
**Releases:** yes — version bump, dated changelog, annotated tag, GitHub Release
**Gate:** `bun run devcheck`
**Ships to:** npm, the MCP Registry, and GHCR, on release

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface hasn't been mapped yet, work through domain design
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';

export const iaSearchItems = tool('ia_search_items', {
  description: 'Search the Internet Archive library (125M+ items) by keyword and metadata filters.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    query: z.string().describe('Solr search query (e.g. "tesla coil" or "subject:astronomy").'),
    mediatype: z.enum(['texts', 'audio', 'video', 'software', 'image', 'collection'])
      .optional().describe('Filter by media type.'),
    rows: z.number().default(20).describe('Number of results per page (max 100).'),
    page: z.number().default(1).describe('Page number (1-based).'),
  }),
  output: z.object({
    total_found: z.number().describe('Total items matching the query.'),
    page: z.number().describe('Current page.'),
    rows: z.number().describe('Results per page.'),
    items: z.array(z.object({
      identifier: z.string().describe('Archive item identifier.'),
      title: z.string().optional().describe('Item title.'),
      mediatype: z.string().optional().describe('Media type.'),
    })).describe('Matching items.'),
  }),

  async handler(input, ctx) {
    const service = getArchiveSearchService();
    const result = await service.search(input);
    ctx.log.info('IA search completed', { query: input.query, total: result.total_found });
    return result;
  },

  // format() populates content[] — the markdown twin of structuredContent.
  // Different clients read different surfaces (Claude Code → structuredContent,
  // Claude Desktop → content[]); both must carry the same data.
  // Enforced at lint time: every field in `output` must appear in the rendered text.
  format: (result) => [{
    type: 'text',
    text: `Found ${result.total_found} items (page ${result.page}):\n` +
      result.items.map(i => `- **${i.identifier}**: ${i.title ?? '(no title)'} [${i.mediatype ?? '?'}]`).join('\n'),
  }],
});
```

### Resource

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';

export const iaItemResource = resource('ia://item/{identifier}', {
  description: 'Metadata snapshot for an Internet Archive item — title, creator, mediatype, description, subjects, collections, date, license, and file count.',
  params: z.object({ identifier: z.string().describe('Archive item identifier (e.g. "gatsby_0809").') }),
  async handler(params, ctx) {
    const service = getArchiveMetadataService();
    const item = await service.getItem(params.identifier);
    if (!item) throw notFound(`Item ${params.identifier} not found`, { identifier: params.identifier });
    return item;
  },
});
```

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  clampLimits: z.stringbool().default(true).describe('Serve larger page sizes at the per-call cap.'),
  allowOmittedTimestamp: z.stringbool().default(true).describe('Read an omitted ia_get_snapshot timestamp as blank.'),
  userAgent: z.string().optional().describe('Custom User-Agent string for IA API requests.'),
  requestTimeoutMs: z.coerce.number().int().positive().default(30_000).describe('The per-request timeout in milliseconds covers headers and body. CDX history, full-text and broadcast searches, and PDF bodies after the replay headers use the remaining call budget of max(55 s, IA_REQUEST_TIMEOUT_MS).'),
  maxSnapshotChars: z.coerce.number().int().min(1).default(50_000).describe('Default and maximum characters per ia_get_text and ia_get_snapshot page (a larger max_chars is served at it).'),
});

let _config: ServerConfig | undefined;
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    clampLimits: 'IA_CLAMP_LIMITS',
    allowOmittedTimestamp: 'IA_ALLOW_OMITTED_TIMESTAMP',
    userAgent: 'IA_USER_AGENT',
    requestTimeoutMs: 'IA_REQUEST_TIMEOUT_MS',
    maxSnapshotChars: 'IA_MAX_SNAPSHOT_CHARS',
  });
  return _config;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`IA_USER_AGENT`) not the path (`userAgent`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when the call runs in `setup()`; a call at import, such as a module-scope `disabledTool()` gate, exits on the raw stack instead.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

### Server identity and instructions

`createApp()` accepts optional identity fields forwarded to the SDK's `initialize` response and the server manifest (`/.well-known/mcp.json`):

```ts
await createApp({
  name: 'internet-archive-mcp-server',   // unscoped package name — lint:packaging enforces
  title: 'internet-archive-mcp-server',  // human-readable display name — same as name
  instructions: 'Use shortcut alpha for the most common case.', // session-level context
});
```

`instructions` is optional server-level orientation, sent on every `initialize` as session-level context. Use it for deployment guidance (connection aliases, regional notes, scope hints) instead of repeating the same context across tool descriptions. Client adoption is uneven, but there's no downside when set.

### Session posture and shutdown

Two more `createApp()` options shape how the server runs rather than how it presents itself:

```ts
await createApp({
  sessionMode: 'stateless',          // or { default: 'stateful', require: 'stateful' }
  setup(core) { startMyWatcher(core.config); },
  async teardown() { await stopMyWatcher(); },
});
```

`sessionMode` declares the HTTP session posture in `src/` instead of leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option; the schema default is `auto`, which resolves to `stateful`). This server declares `stateless` — no handler calls `ctx.requestInput`. Add `require: 'stateful'` when a tool asks the caller for input mid-handler via `ctx.requestInput`: startup then fails with a `ConfigurationError` rather than serving a mode in which a 2025-era client can never answer the prompt. Stdio is never refused.

`teardown(core)` is the `setup()` counterpart — release a watcher, socket, or non-`unref()`'d timer there. It runs after the transport stops and before the logger closes, on every shutdown path, and a signal-triggered shutdown then exits the process explicitly (0, or 1 if a step never settles within the framework's 10 s ceiling). The three IA services hold no such handles, so this server declares no `teardown`.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
    when: 'No item matched the query',
    recovery: 'Broaden the query or check the spelling and try again.' },
],
async handler(input, ctx) {
  const item = await db.find(input.id);
  if (!item) throw ctx.fail('no_match', `No item ${input.id}`);
  return item;
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

**Surface:** 8 tools, 3 services (`WaybackService`, `ArchiveSearchService`, `ArchiveMetadataService`), 1 resource (`ia://item/{identifier}`), and 1 published skill (`skills/internet-archive-guide/SKILL.md`).

```text
src/
  index.ts                              # createApp() entry point (wires lookupIdentifiers into initArchiveMetadataService)
  config/
    input-handling.ts                   # blankAsUnset: false for createApp and tool contract tests, so a blank scan or year filter is rejected
    server-config.ts                    # IA_USER_AGENT, IA_REQUEST_TIMEOUT_MS, IA_MAX_SNAPSHOT_CHARS, IA_CLAMP_LIMITS, IA_ALLOW_OMITTED_TIMESTAMP, pageSizeInput()
  services/
    upstream-errors.ts                  # Shared transport/429 classification + retry predicate
    call-deadline.ts                    # One deadline per tool/resource call: 55 s, or IA_REQUEST_TIMEOUT_MS when longer
    html-text.ts                        # HTML → plain text (markup scan + line builder + decodePageReferences/decodeReferences) and anchors/base/meta refresh
    html-entities.ts                    # NAMED_CHARACTER_REFERENCES and 106-entry LEGACY_NAMED_CHARACTER_REFERENCES
    normalize-quotes.ts                 # Linear-time normalization of matched typographic double quotes (ia_search_items, ia_search_full_text, ia_search_broadcasts, ia_search_inside)
    string-or-list.ts                   # The string-or-list rule for Archive record fields (item metadata, search rows, full-text hit fields)
    phrase-matcher.ts                   # Streaming literal find for ia_get_text and ia_get_snapshot (simple case folding + foldPunctuation 16 quote/dash variants)
    scan-storage.ts                     # Private temporary SQLite storage for large scans
    wayback/
      wayback-service.ts                # WaybackService — replay (incl. direct fetchReplay), Availability API, CDX API (with %2A encoding)
      wayback-pacing.ts                 # Shared replay and CDX scheduling, optional-work priority, queue deadlines and cooldown
      cdx-page.ts                       # CDX header, capture identity and continuation parsing
      cdx-path-filter.ts                # Keep directory wildcards within the canonical CDX path
      cdx-revisits.ts                   # Revisit detection, CDX filter construction, capped digest settlement, time group recovery and closest-window selection
      pdf-snapshot.ts                   # Bounded PDF snapshot download (25 MiB cap), single-flight abortable parse mutex, and page-by-page unpdf extraction
      read-replay.ts                    # Replay stream decoding, cancellation and deadline
      replay-page.ts                    # Page selection, phrase search and link collection
      wayback-timestamp.ts              # Timestamp forms (1–14 digits, ISO 8601) → Wayback digits
      wayback-capture-url.ts            # Wayback capture URL → original URL + timestamp; an href on a replayed page → target; WAYBACK_HOSTS
      html-charset.ts                   # Archived-page charset detection + decoding
      types.ts                          # Wayback domain types
    archive-search/
      archive-search-service.ts         # ArchiveSearchService — Solr Advanced Search, Full-Text Search, Broadcast Search, lookupIdentifiers
      broadcasts.ts                     # TV caption and radio transcript search, validated player links
      search-query.ts                   # Query preparation, escaping and inclusive dates
      full-text.ts                      # ia-pub-fts-api parsing, error extraction, derived DjVuTXT filename, paired {{{/}}} stripping, per-instance FullTextCooldown
      ignored-search-term.ts            # Iterative linear-time detector for punctuation- or symbol-only terms dropped upstream
      without-favorites.ts              # Filter personal collection lists in both search indexes
      language-spellings.ts             # Every spelling the Archive records a language under (ISO 639, MARC)
      types.ts                          # Search, full-text, and IdentifierLookup domain types
    archive-metadata/
      archive-metadata-service.ts       # ArchiveMetadataService — Metadata API, other_fields/otherMetadata, reviews, downloads, BookReader search
      book-reader.ts                    # OCR volume selection (incl. multi-volume count), storage routing, leaf-to-page mapping
      scan-page.ts                      # Verify the DjVu XML document and scan leaf before returning page text
      manifest.ts                       # File entries, completeness checks and exact or unique NFC selection
      item-reference.ts                 # Identifier or archive.org item URL → item identifier + file
      read-text-page.ts                 # UTF-16 pages with UTF-8 byte checkpoints, at an offset or at a phrase's first match
      types.ts                          # Metadata, review, and text-content domain types
  mcp-server/
    tools/labelled-field.ts             # Labelled string-or-list fields (optional per-value renderer) and item heading (ia_get_item, ia_search_items, ia_search_full_text, ia_search_broadcasts)
    tools/page-size.ts                  # Page size clamping and notices
    tools/search-filters.ts             # Shared MEDIATYPES, MEDIATYPE_BY_SPELLING, and collectionIdentifier (ia_search_items, ia_search_full_text)
    tools/definitions/
      ia-find-snapshots.tool.ts         # ia_find_snapshots
      ia-get-snapshot.tool.ts           # ia_get_snapshot
      ia-search-items.tool.ts           # ia_search_items
      ia-search-broadcasts.tool.ts      # ia_search_broadcasts
      ia-search-full-text.tool.ts       # ia_search_full_text
      ia-get-item.tool.ts               # ia_get_item
      ia-get-text.tool.ts               # ia_get_text
      ia-search-inside.tool.ts          # ia_search_inside
    resources/definitions/
      ia-item.resource.ts               # ia://item/{identifier}
    prompts/definitions/
      index.ts                          # No prompts — empty barrel
```

### Server Conventions

- **No circular service imports (`lookupIdentifiers`):** `src/index.ts` `setup()` wires `getArchiveSearchService().lookupIdentifiers` into the optional 3rd parameter of `initArchiveMetadataService` (`IdentifierLookupFn`). `ArchiveMetadataService` imports only types from `archive-search/types.ts`.
- **Direct `fetchReplay` for non-2xx replay responses:** `WaybackService.fetchReplay` uses `fetch` directly (with `AbortController`, `unref?.()` timer composed via `AbortSignal.any`, and `withBodyDeadline` `ReadableStream` wrapper skipping 204/205/304) for closest-mode probes and `as_archived` 400–599 responses carrying `Memento-Datetime`, because `fetchWithTimeout` throws on non-2xx. Keep `readRawText` for `as_archived: false` non-HTML text captures.
- **Bounded single-flight PDF extraction (`pdf-snapshot.ts`):** `ia_get_snapshot` reads `application/pdf` and `application/x-pdf` captures directly from the served response in one Wayback request (for both `as_archived: false` and `true`) with a 25 MiB cap (`Content-Length` pre-read and streamed bytes), parsing page by page via `unpdf` behind a single-flight abortable mutex outside the retry loop (isolated from HTML/text calls). Over-cap, 0-byte, encrypted, or damaged PDFs fail non-retried as `non_text_capture`; deadline expiry fails as `content_fetch_failed`. Predefined CJK character maps load locally. After PDF headers arrive, the call deadline governs the body.
- **Scoped HTML reference decoding:** `decodePageReferences` (106 WHATWG legacy names + numeric references valid without `;`, linear `indexOf('&')` scan) applies only to `PageLines.text`. Attribute values and `descriptionToText` remain strictly `;`-terminated via `decodeReferences`.
- **`find` punctuation folding vs query quote normalization:** `foldPunctuation` in `phrase-matcher.ts` folds 16 BMP quote/dash variants 1:1 to `'`, `"`, or `-` after the `< 0x80` fast path and before lazy `buildFoldTable()` (leaving guillemets, primes, backtick, fullwidth quotes, accents, `…`, and `--` exact). `normalizeQuotes` in `normalize-quotes.ts` normalizes outermost matched typographic double quotes (including guillemets and fullwidth `＂`) in `ia_search_items`, `ia_search_full_text`, `ia_search_broadcasts`, and `ia_search_inside` queries.
- **Limits and timeouts:** `IA_CLAMP_LIMITS` (via `pageSizeInput`) governs `ia_search_items.rows` (2,500), `ia_search_full_text.limit` and `ia_search_broadcasts.limit` (100 each), `ia_get_item.max_files` (3,000), `ia_find_snapshots.limit` (10,000), and `ia_search_inside.limit` (2,000); `ia_get_item.max_reviews` is uncapped and unaffected. `IA_REQUEST_TIMEOUT_MS` sets the per-request timeout. `ia_search_broadcasts` uses the remaining call budget once. `ia_search_full_text` shares that budget with one retry for a transient 500, 502, 503 or 504 within five seconds and a per-instance monotonic `Retry-After` cooldown (from positive 429/503 headers, capped at one hour, independent of sibling Archive search methods). Each `ia_find_snapshots` history request uses the remaining budget, including on retries and cursor recovery. Both Wayback tools charge queue time to the same deadline, with optional history lookups yielding to required calls and using at most two of the four shared slots. A refused replay or CDX connection pauses both routes, while `ia_find_snapshots` closest mode still falls back to the independent Availability API if time remains. The budget is `max(55 s, IA_REQUEST_TIMEOUT_MS)`.

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-docs.tool.ts` |
| Tool/resource/prompt names | snake_case | `search_docs` |
| Directories | kebab-case | `src/services/doc-search/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search items by query and filter.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |

**CI is one file.** `.github/workflows/codeql.yml` (scaffolded) is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`npm run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (`config.gypi`, Makefiles, `obj.target/`, `.deps/`, object files and debug symbols), which records the packing machine's paths — compiled `*.node` addons stay; build-only package files — the framework's `changelog/`, `scripts/`, `templates/`, and config bases (`biome.json`, `vitest.config.base.mjs`, `config/tsconfig.base.json`), and `better-sqlite3`'s `deps/` and `src/` C sources; and dependency test suites — a `test/`, `tests/`, or `__tests__/` directory at a package's root, and `*.test.*` and `*.spec.*` scripts anywhere (a `tests/` deeper in a package can be runtime code and stays). A server using DataCanvas therefore ships a portable bundle without the DuckDB native — `@duckdb/node-api` is an optional peer loaded lazily, so canvas tools report an actionable install hint and every other tool works normally. MCPB is stdio-only — HTTP and Cloudflare Workers deployments are unaffected. Consumers who don't need it can delete `manifest.json` and `.mcpbignore`; `lint:packaging` skips cleanly.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `npm run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `npm run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a release PR, straight-through** — `git-wrapup`'s "Release PR mode", mode `straight-through`. One run: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-and-publish` then fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. A caller's brief may run a given release as `gated` instead — a `release-pr-review` pass on the open PR before `release-and-publish`. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getMyService } from '@/services/my-domain/my-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] This server disables `blankAsUnset` so a blank `leaf` or year bound cannot silently widen a read. Accept blanks explicitly where they mean omitted. Use `runToolContract` from `tests/helpers/run-tool-contract.ts` to exercise the same argument repairs as the server.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y <full package name>`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): keys reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server publishes a skill in root `skills/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `npm run devcheck` passes
