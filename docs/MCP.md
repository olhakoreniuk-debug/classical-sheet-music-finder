# Classical Sheet Music MCP

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI clients such as
Claude Code search this project's score catalogues. It is **read-only**, runs **locally over
stdio**, does **not** need the Groq key, and reuses the application's existing search core.

## 1. What MCP is

MCP is an open protocol between an AI application and the tools it may use. A server publishes
**tools** (actions with typed inputs and outputs), **resources** (readable documents) and
**prompts** (reusable task instructions); a client discovers them and calls them with JSON-RPC
messages over a transport (here: the server's stdin and stdout).

## 2. Host, client and server

| Role | Here | Responsibility |
|---|---|---|
| Host | Claude Code (or another AI application) | Talks to the user and the model; decides when to call a tool; asks the user to approve servers |
| Client | Built into the host, one per server | Starts the server process, negotiates the protocol, sends `tools/list`, `tools/call`, `resources/read`, `prompts/get` |
| Server | `scripts/serve-mcp.js` | Publishes the tools, validates every input, runs the read-only operations, returns validated results |

## 3. Why MCP next to the REST API

The REST API (`npm run api`) serves the website and other programs over HTTP, with sessions and
a public deployment. The MCP server serves AI clients: its tools carry descriptions and schemas a
model can read, its results carry text for the model plus validated structured data, and its
playbooks tell the model how to combine the tools. Both call the **same core** (federated search,
access classification, deduplication); neither duplicates the other. The MCP server is a separate
process: starting it does not start the API, and the website build never starts it.

## 4. Architecture

```
Claude Code / MCP host
        |  MCP (JSON-RPC) over stdio
        v
scripts/serve-mcp.js            composition root: adapters + operations, serveStdio(() => createMcpServer(ops))
        |
src/adapters/mcp/               MCP adapter (official SDK v2: @modelcontextprotocol/server)
  server.js                     McpServer: info, instructions, capabilities
  tools.js                      5 tool declarations -> operations; safe error wrapping
  contracts.js                  Zod request models (inputs) and output schemas
  responses.js                  human-readable text + structuredContent
  errors.js                     standard tool error: { error: { code, message, retryable } }
  resources.js                  scores://sources, scores://help
  prompts.js                    5 prompts from docs/mcp-playbooks/*.md
        |
src/core/scores/scoreOperations.js   application operations (read-only use cases)
        |
src/core/search/searchCatalogues.js  EXISTING federated search: deadlines, normalization, dedup, access
        |
EXISTING adapters: local catalogue (PostgreSQL) · IMSLP · OpenScore Lieder · Europeana · Internet Archive
                   IMSLP work pages / Lieder records (work details)
```

The pattern follows the teacher's MCP design: **MCP tool → validated request contract →
application operation → data/integration layer → standardized result**. The core module imports
only the core (enforced by `test/architecture.test.js`); the MCP adapter depends on the
operations, never on a catalogue directly.

## 5. Files

| File | Purpose |
|---|---|
| `scripts/serve-mcp.js` | Entry point (`npm run mcp`); same adapters as `scripts/serve-api.js` |
| `src/core/scores/scoreOperations.js` | `searchScores`, `getScoreDetails`, `getScoreAccess`, `listSources`, `checkSourceHealth`; result references; limits |
| `src/adapters/mcp/*.js` | The MCP adapter (see the diagram) |
| `docs/mcp-playbooks/*.md` | Playbooks, served as MCP prompts |
| `.mcp.json` | Project-scoped Claude Code configuration (no secrets) |
| `test/mcp.test.js` | Protocol tests: a real MCP client over a real stdio transport |
| `test/mcp-contracts.test.js` | Contracts and operations |
| `test/fixtures/mcp-test-server.mjs` | Deterministic server for the protocol tests (fake sources) |

## 6. Tools

All five are read-only (`readOnlyHint: true`, `destructiveHint: false`).

| Tool | Input | What it does |
|---|---|---|
| `search_scores` | `query` (1-200 chars, required), `sources` (subset of `local`, `imslp`, `openscore-lieder`, `europeana`, `internet-archive`), `limit` (1-20, default 10), `page` (1-50) | The existing federated search. Rows are de-duplicated across sources (`alsoAt`), filtered for relevance, and each carries a `ref`, provenance and an access status. Zero results is a normal answer. |
| `get_score_details` | `ref` | Work details from the IMSLP or OpenScore Lieder work page of one of **our own** results (also for a local work imported from IMSLP, or a result merged with one): titles, composer, catalogue number, instrumentation, parts, score editions (before recordings) with contributors and files, related works, and the list of fields the source does not state. Other sources: `unsupported`. Unknown ref: `not_available`. |
| `get_score_access` | `ref` | `pdf`, `digital-score`, `source-page` or `record`, with the verified URL, formats, PDF origin, rights, attribution, restrictions and the basis of the classification. No network request. |
| `list_sources` | none | The five catalogues: kind (local or external), website, capabilities, limitations, and whether each is usable here: `configured` plus `status` (`available`, `not-configured`, `refused`, `unreachable`) and `statusReason` (never a key or password). The local catalogue is `available` only after its database role passed the read-only check; if the check has not run yet, this call runs it (one read-only query). No other request. |
| `check_source_health` | `sources` (optional) | One light probe search per source, two at a time, with the core's per-source deadline; at most once a minute (the previous answer is returned with `cached: true`). `healthy`, `not-configured`, `rate-limited`, `timeout`, `unavailable` or `unexpected-response`. Never runs at startup. |

`compare_editions` is **not** implemented (Phase 2): only IMSLP and OpenScore Lieder state edition
details in a comparable form today, and the playbook `compare-editions` shows how to compare them
from `get_score_details` without inventing differences.

### Result references

- `local:work:<id>`: a work in the local catalogue; valid while the work exists.
- `<source>:<n>` (e.g. `imslp:3`): an external result seen by **this server process**. The last 500
  are kept; the same result keeps its ref. After a restart or eviction the ref answers
  `not_available`: search again. The server never fetches a URL supplied by a client.

## 7. Contracts

Inputs are Zod v4 request models (`src/adapters/mcp/contracts.js`); the SDK validates them and
publishes them as JSON Schema in `tools/list` (`additionalProperties: false`). Every successful
result has an output schema (also in `tools/list`), which the SDK validates before sending, and a
shared envelope:

```json
{ "result_version": 1, "tool": "search_scores", "status": "ok", "headline": "Found 6 results for \"Le nozze di Figaro Mozart\".", "...": "tool-specific data" }
```

`status` is `ok`, or for details/access `not_available` / `unsupported`. Successful calls return
both `content` (text for the model) and `structuredContent` (the validated data).

## 8. Examples (real output, 05/12/2026)

`tools/list` entry (abridged):

```json
{
  "name": "search_scores",
  "title": "Search classical scores",
  "inputSchema": { "type": "object", "required": ["query"], "additionalProperties": false,
    "properties": { "query": { "type": "string", "minLength": 1, "maxLength": 200 },
      "sources": { "type": "array", "minItems": 1, "maxItems": 5, "items": { "enum": ["local", "imslp", "openscore-lieder", "europeana", "internet-archive"] } },
      "limit": { "type": "integer", "minimum": 1, "maximum": 20 }, "page": { "type": "integer", "minimum": 1, "maximum": 50 } } },
  "outputSchema": { "type": "object", "required": ["result_version", "tool", "status", "headline", "query", "rows", "sources"], "...": "..." },
  "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true }
}
```

`tools/call search_scores {"query": "Le nozze di Figaro Mozart", "sources": ["imslp", "internet-archive"], "limit": 2}`, first row of `structuredContent.rows`:

```json
{
  "ref": "imslp:1", "source": "imslp", "title": "Le nozze di Figaro, K.492", "composer": "Mozart, Wolfgang Amadeus",
  "catalogueNumber": "K.492", "pageUrl": "https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)",
  "licence": "Varies per file; see the IMSLP page", "attribution": "IMSLP / Petrucci Music Library",
  "files": [], "filesListed": false, "alsoAt": [],
  "access": { "status": "source-page", "label": "View at source", "url": "https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)", "basis": "files are listed only on the source page" }
}
```

`tools/call get_score_access {"ref": "internet-archive:4"}` (an 1810-1822 London vocal score of "Porgi amor"), `content` text:

```
Status: pdf (Download PDF) https://archive.org/download/b10293115/b10293115.pdf
PDF: PDF (original upload)
Formats: pdf
Rights: Public Domain Mark (http://creativecommons.org/publicdomain/mark/1.0/)
Attribution: Gaylord Music Library, Washington University in St. Louis · Internet Archive
Note: Basis of the classification: source metadata. This server does not download or open files.
Note: The PDF link comes from the source's metadata and was not opened.
```

## 9. Errors

| Situation | Answer |
|---|---|
| Invalid arguments (empty query, unknown source, limit 99, extra field, malformed ref) | Tool error from the SDK's input validation: `isError: true`, text "Input validation error: …" |
| Too many calls (30 per minute per process) | `isError: true`, `structuredContent: { "error": { "code": "RATE_LIMITED", "message": "…", "retryable": true } }` |
| A work page cannot be read | `SOURCE_TIMEOUT` or `SOURCE_UNAVAILABLE` (retryable) |
| Anything unexpected | `INTERNAL_ERROR`; the details go to stderr only |
| A source times out, is rate-limited or down during a search | **Not** a tool error: the search answers, and `sources[].status` says `timeout`, `busy` or `unavailable` for that source |
| Zero results, unknown ref, unsupported details | **Not** errors: `status: ok` with no rows, `not_available`, `unsupported` |
| Unknown tool name | Protocol error (the SDK's `InvalidParams`), not a tool result |

Error codes: `INVALID_ARGUMENT`, `RATE_LIMITED`, `SOURCE_TIMEOUT`, `SOURCE_UNAVAILABLE`, `INTERNAL_ERROR`.

## 10. Resources

- `scores://sources` (JSON): the `list_sources` data.
- `scores://help` (Markdown): searching, sources, pagination, result references, access classifications, PDF verification, provenance, limitations.

## 11. Prompts and playbooks

Each playbook in `docs/mcp-playbooks/` is an MCP prompt (`prompts/list`, `prompts/get`); the prompt
is the playbook followed by the request built from its arguments. No prompt contains catalogue
results or links.

| Prompt | Arguments |
|---|---|
| `find-classical-score` | `work`, `composer`?, `edition`? |
| `find-vocal-score` | `work`, `composer` |
| `find-opera-score` | `opera`, `composer` |
| `compare-editions` | `work`, `composer`? |
| `verify-pdf-access` | `ref` |

## 12. Installation (Windows, PowerShell)

The project uses Node 24 through mise (`.mise.toml`).

```powershell
cd C:\path\to\classical-sheet-music-finder
mise install
mise exec -- npm install
mise exec -- npm run mcp          # starts the server; it waits for a client on stdin (Ctrl+C to stop)
```

`npm run mcp` is for starting it by hand. **An MCP client must not start it through plain `npm run`**:
npm prints its "> script" banner on stdout, which corrupts the protocol. Use `node scripts/serve-mcp.js`
(as `.mcp.json` does) or `npm run --silent mcp`.

Configuration is optional and read from the project's `.env` (never committed):
`MCP_DATABASE_URL` for the local catalogue (a **dedicated SELECT-only role**, see
[section 15a](#15a-read-only-database-role-manual-setup-not-executed)) and `EUROPEANA_API_KEY` for
Europeana. Without them those sources report `not-configured`; the four external sources work
without any configuration. The application's `DATABASE_URL`, `DATABASE_DIRECT_URL` and `POSTGRES_*`
are never used by the MCP server. The Groq key is not used.

## 13. Claude Code

The repository contains a project-scoped `.mcp.json` (no secrets, no machine-specific paths):

```json
{
  "mcpServers": {
    "classical-sheet-music": {
      "type": "stdio",
      "command": "mise",
      "args": ["-C", "${CLAUDE_PROJECT_DIR:-.}", "exec", "--", "node", "${CLAUDE_PROJECT_DIR:-.}/scripts/serve-mcp.js"]
    }
  }
}
```

`mise -C <project>` selects the project's Node 24 whatever the working directory, and
`CLAUDE_PROJECT_DIR` (set by Claude Code) points to the project root. The server loads the
project's `.env` itself.

```powershell
claude mcp get classical-sheet-music      # Scope: Project config; Status: Pending approval until you approve it
claude                                    # start Claude Code in the project; approve the server when asked
```

Inside Claude Code:

- `/mcp`: the server's status (connected), its tools, resources and prompts; you can also toggle it off here without removing it.
- Ask, for example: *Use search_scores to find the vocal score of Mozart's Le nozze di Figaro.*
- Prompts appear as slash commands, e.g. `/mcp__classical-sheet-music__find-vocal-score`.

To register it yourself instead of using the committed file (writes the same `.mcp.json` entry; the
single quotes keep PowerShell from expanding `$`):

```powershell
claude mcp add --transport stdio --scope project classical-sheet-music -- mise -C '${CLAUDE_PROJECT_DIR:-.}' exec -- node '${CLAUDE_PROJECT_DIR:-.}/scripts/serve-mcp.js'
```

To remove or reset:

```powershell
claude mcp remove classical-sheet-music -s project
claude mcp reset-project-choices           # forget the approval choice for project servers
```

Claude Code asks for approval before it uses a project-scoped server for the first time.

### MCP Inspector (optional)

```powershell
npx @modelcontextprotocol/inspector@2.16.0 mise exec -- node scripts/serve-mcp.js
```

The official Inspector (pinned to a release at least 14 days old, per the project's rule) opens a
browser UI showing the tools with their input and output schemas, the resources, the prompts and
each response. It is an optional manual check and was **not** run for Phase 1; the automated
protocol tests below are the evidence.

## 14. Tests

```powershell
mise exec -- node --test test/mcp.test.js test/mcp-contracts.test.js   # MCP protocol and contracts
mise exec -- npm test                                                   # all backend tests (includes both)
```

`test/mcp.test.js` starts real server processes and talks to them with the official MCP client
(`@modelcontextprotocol/client`, `StdioClientTransport`): initialization and protocol negotiation,
`tools/list` with input and output schemas, every tool, resources, prompts, validation of every
`structuredContent` against the published output schema, tool errors, invalid arguments, unknown
records, source timeouts and rate limits, secrets, and graceful shutdown. They use a deterministic
server with fake sources (no network), except the security and shutdown tests, which start the
real entry point without calling any source.

## 15. Security boundaries

- Read-only tools: no database writes, imports, migrations, user administration, shell, filesystem
  or secret-management tools.
- Read-only database access, enforced by PostgreSQL, not only by the code
  (`src/adapters/postgres/readOnlyAccess.js`):
  1. **Dedicated credentials only.** The server reads only `MCP_DATABASE_URL`. An
     `MCP_DATABASE_URL` identical to the application's `DATABASE_URL`/`DATABASE_DIRECT_URL`, or using
     its role (or `POSTGRES_USER`), is refused before any connection.
  2. **Verified before first use.** One read-only catalogue query checks the role: it must not be
     superuser, have CREATEROLE, CREATEDB or BYPASSRLS, own any object, hold INSERT, UPDATE, DELETE
     or TRUNCATE on any table, use sequences, or create in the database or schema `public`; and it
     must be able to SELECT `works`, `sources` and `composers`. Otherwise the local catalogue is
     disabled (`not-configured`) and the reason is logged on stderr (never the password). The check
     runs on the first local query, not at startup; a connection failure is retried next time.
  3. **Every statement in a READ ONLY transaction.** A `BEGIN` without `READ ONLY` is refused, and
     PostgreSQL itself rejects any write ("cannot execute … in a read-only transaction"). Checked
     against the local PostgreSQL 17: even its superuser could not create a table through it.
- Truthful status: an `MCP_DATABASE_URL` alone never makes the local catalogue "configured".
  `list_sources`, `scores://sources` and `check_source_health` report it from the verification:
  `available` (verified read-only), `refused` (the role failed the check, with the reason),
  `unreachable` (checked again on the next request) or `not-configured` (no acceptable credentials).
  Searches return no local rows unless the role is verified.
- Without a verified read-only role, the server still works with the four external sources.
- No arbitrary URL fetching: details and access are resolved only for the server's own results.
- Every argument is validated (length, enums, ranges, ref format; unknown fields rejected).
- Bounded: per-source deadlines from the core, 30 tool calls per minute, health checks at most once
  a minute and two sources at a time, a bounded reference cache, no work at startup.
- Secrets: keys and credentials are never returned or logged; `list_sources` reports only whether a
  source is configured. Raw error messages go to stderr, never to the client.
- stdout carries protocol messages only; all diagnostics go to stderr.
- Catalogue text (titles, descriptions) is untrusted source data, passed through as data.
- Local only (stdio): no public HTTP endpoint, no Railway changes, no new hosting cost.

## 15a. Read-only database role (manual setup, not executed)

The MCP server never creates roles, changes grants, runs migrations or alters settings. These steps
are for the database owner to run **only if and when you decide to** (for Neon, in the SQL Editor of
your project, connected as the owner). Replace the placeholders; generate a new password; never
reuse the owner's.

```sql
-- 1. A login role that can do nothing but read.
CREATE ROLE mcp_readonly LOGIN PASSWORD '<new strong password>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- 2. Read access to the three catalogue tables only.
GRANT CONNECT ON DATABASE <database> TO mcp_readonly;
GRANT USAGE ON SCHEMA public TO mcp_readonly;
GRANT SELECT ON public.works, public.sources, public.composers TO mcp_readonly;

-- 3. Optional extra layer: every session of this role starts read-only.
ALTER ROLE mcp_readonly SET default_transaction_read_only = on;
```

Then, as `mcp_readonly`, check what the role can do (the same check the server runs). Every column
except `rolname` must be `false` and `unreadable_tables` must be empty:

```sql
SELECT r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls,
       has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_in_database,
       has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_in_public
FROM pg_roles r WHERE r.rolname = current_user;
```

If `can_create_in_public` is `true`, the database still grants CREATE on schema `public` to every
role (PostgreSQL 14 and older): `REVOKE CREATE ON SCHEMA public FROM PUBLIC;` fixes it, but affects
all roles, so decide deliberately. The server's full check also refuses roles that own objects,
can write any table or use sequences.

Finally, put the role's connection string in `.env` (never commit it). For Neon, use the pooled host
and `sslmode=verify-full`:

```
MCP_DATABASE_URL=postgresql://mcp_readonly:<password>@<pooled-host>/<database>?sslmode=verify-full
```

On the next local query the server verifies the role; `check_source_health` then reports `local`
as `healthy` (or `not-configured`, with the reason on stderr, if the role can write). To undo:
`DROP ROLE mcp_readonly;` (as the owner) and remove the line from `.env`.

## 16. Limitations

- Result references of external sources last only as long as the server process.
- External sources are live: answers depend on their availability, rate limits and ranking (the
  Internet Archive's ranking can change between requests).
- Work details exist only for IMSLP and OpenScore Lieder (and local works imported from IMSLP).
- IMSLP PDFs are listed on the work page with a licence per file, so IMSLP results are `source-page`;
  `get_score_details` lists the editions and their file names.
- Europeana needs a server-side key.
- `compare_editions` is Phase 2.
- The model-facing text is English only.

## 17. Future: remote Streamable HTTP

The server is transport-independent (`createMcpServer` returns an `McpServer`). A later phase could
serve it over Streamable HTTP with the SDK's `createMcpHandler` (e.g. behind the Express API), which
would need authentication (OAuth), origin and host validation, per-user rate limits and a
persistent result-reference store. None of that is part of Phase 1.
