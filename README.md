# Classical Sheet Music Finder

Imports metadata about classical music works from the
[IMSLP](https://imslp.org) (International Music Score Library Project) API into
a PostgreSQL database. The long-term goal is a searchable catalogue of all IMSLP
works. This repository currently contains the **import pipeline**: the part that
fetches, cleans and safely stores the data.

> **Project status (Week 1).** The importer works end to end and has been tested
> on a sample of **10 real IMSLP works**. Search, a user interface, voice-category
> classification and a full-catalogue import are **not implemented yet**. See
> [Limitations and future work](#limitations-and-future-work).

## Contents

- [Why IMSLP](#why-imslp)
- [What surprised us in the data](#what-surprised-us-in-the-data)
- [What it does today](#what-it-does-today)
- [Architecture](#architecture)
- [Technologies](#technologies)
- [Prerequisites (Windows)](#prerequisites-windows)
- [First-time setup](#first-time-setup)
- [Starting and stopping PostgreSQL](#starting-and-stopping-postgresql)
- [Running the importer](#running-the-importer)
- [Verifying an import](#verifying-an-import)
- [Running the tests](#running-the-tests)
- [Inspecting the data with SQL](#inspecting-the-data-with-sql)
- [How the importer stays safe](#how-the-importer-stays-safe)
- [Where the data lives](#where-the-data-lives)
- [Classical Sheet Music MCP (AI clients)](#classical-sheet-music-mcp-ai-clients)
- [Europeana (third external source)](#europeana-third-external-source)
- [Internet Archive (fourth external source)](#internet-archive-fourth-external-source)
- [007 Georgio's language model (GroqCloud)](#007-georgios-language-model-groqcloud)
- [Limitations and future work](#limitations-and-future-work)
- [Data source](#data-source)

A step-by-step live demonstration script is in [docs/DEMO.md](docs/DEMO.md).
The proposed next architecture (v2, not yet implemented) and its T1–T8
implementation roadmap are in [docs/architecture/](docs/architecture/ARCHITECTURE.md).

## Why IMSLP

- **It is about classical music.** Every record describes a classical work:
  title, composer, catalogue number and a link to its IMSLP page. That is
  exactly the metadata a sheet music finder needs.
- **It has a public API.** The worklist API returns JSON over HTTPS and needs
  no API key (requests must include `disclaimer=accepted`). Documentation:
  <https://imslp.org/wiki/IMSLP:API>.
- **It is large enough to be worth browsing.** IMSLP lists about 269,000 works.
- **It supports pagination.** Works are requested in pages (`start`, `limit`)
  in a fixed sort order (`sort=id`), and each response says whether more results
  are available. That makes a resumable, page-by-page import possible.
- **It fits a structured catalogue.** Each work has a unique link to its page
  (`permlink`) and a composer name, which map naturally to `works` and
  `composers` tables with a unique key for idempotent imports.

This project stores metadata only, not scores, and respects IMSLP's
`robots.txt` crawl delay. Check IMSLP's own terms before reusing its content.

## What surprised us in the data

All of these were seen in real API responses while building the importer:

- **Parameters are separated by `/`, not `&`:**
  `API.ISCR.php?account=worklist/disclaimer=accepted/sort=id/type=2/start=0/limit=10/retformat=json`.
  `limit` is not documented; the largest value IMSLP accepts is 1000.
- **Errors can arrive as HTTP 200.** Some application errors return status 200
  with a JSON *string* as the whole body (and `Content-Type: text/plain`), so
  the client cannot trust the status code alone.
- **Works are not a JSON array.** They come as an object keyed `"0"`, `"1"`,
  ... plus a `metadata` key. The keys must be sorted numerically (`"10"` comes
  after `"9"`, not after `"1"`).
- **Catalogue numbers are often absent.** `intvals.icatno` may be missing or an
  empty string `""`; 6 of our first 10 works have none.
- **Permlinks contain literal quotation marks**, for example
  `https://imslp.org/wiki/"A"_(Ferrari,_Carlotta)`. All 10 works at the start
  of the list have titles that begin with `"`.
- **Types are mixed.** Work fields (including `id`, `type` and `pageid`) are
  strings, while `metadata.start`, `metadata.limit` and `metadata.timestamp`
  are numbers and `metadata.moreresultsavailable` is a boolean.

## What it does today

- Fetches works from the IMSLP "worklist" API, one page at a time (up to 1,000
  records per request), with timeouts, retries and a 2-second gap between requests.
- Validates and cleans each record. Invalid records are skipped and reported;
  the rest of the page is still imported.
- Stores composers and works in PostgreSQL. Each page is saved in a single
  transaction together with the import's progress.
- Records every import as a row in `import_runs`, so an interrupted or failed
  import can be resumed from where it stopped.
- Can be re-run safely: importing the same works again does not create
  duplicates and does not rewrite unchanged rows.
- Includes a read-only verification script and automated tests.

## Architecture

Ports and Adapters (see [docs/architecture](docs/architecture/ARCHITECTURE.md)): `src/core/` holds the
import use case, its ports and errors and imports nothing outside itself; `src/adapters/` hold the
IMSLP and PostgreSQL code; `src/cli/` parses options and formats output; `scripts/` wire them
together. `test/architecture.test.js` enforces these boundaries.

```
  IMSLP API (HTTPS, JSON)
          |
          v
  src/adapters/imslp/imslpClient.js   fetch one page: timeout, retries, crawl delay, error detection
          |
          v
  src/adapters/imslp/parser.js        validate and clean records (pure functions, no I/O)
          |
          v
  src/core/importCatalog.js      the loop: choose/resume a run, fetch -> parse -> save, summary
          |
          v
  src/adapters/postgres/repository.js    SQL: upsert composers and works + save progress, one transaction per page
          |
          v
  src/adapters/postgres/db.js            connection pool and transaction helper (reads credentials from .env)
          |
          v
  PostgreSQL 17 (Docker)
```

| Path | Purpose |
|---|---|
| `scripts/import.js` | Command-line entry point for the importer (`npm run import`) |
| `scripts/verify-import.js` + `scripts/verify-import.sql` | Read-only checks after an import (`npm run verify:import`) |
| `scripts/fetch-sample.js` | Fetches 10 works and prints them; writes nothing (`npm run fetch:sample`) |
| `db/migrations/` + `src/adapters/postgres/migrations.js` + `scripts/migrate.js` | Versioned schema migrations (`npm run migrate`, ADR-0006) |
| `docker-compose.yml` | The PostgreSQL container |
| `test/*.test.js` | Offline tests (no network, no database) |
| `test/db/*.test.js` | Integration tests against the real PostgreSQL container |

### Database tables

| Table | One row per | Key columns |
|---|---|---|
| `composers` | composer name, exactly as IMSLP writes it (e.g. `Ferrari, Carlotta`) | `name` (unique) |
| `works` | IMSLP work | `permlink` (unique), `imslp_id`, `title`, `composer_id`, `catalogue_number`, `imslp_page_id`, `parent`, `last_import_run_id` |
| `import_runs` | import run | `status` (`running` / `succeeded` / `failed`), `start_offset`, `next_offset`, `works_fetched`, `works_upserted`, `error_message` |

`works.permlink` and `composers.name` are unique. That is what makes repeated
imports safe: a work or composer that already exists is updated or left alone,
never duplicated.

## Technologies

- **Node.js 24.17.0** (plain JavaScript, ES modules; no framework, no ORM),
  managed with **mise** (`.mise.toml`)
- **[pg](https://www.npmjs.com/package/pg)**: the only runtime dependency
- **PostgreSQL 17** in **Docker** (`docker-compose.yml`)
- **node:test**: Node's built-in test runner (no extra test libraries)

## Prerequisites (Windows)

All commands in this README are for **Windows PowerShell** and are run from the
project folder.

1. **Git**: <https://git-scm.com/download/win>
2. **Docker Desktop**: <https://www.docker.com/products/docker-desktop/>.
   Start it and wait until it reports that the engine is running.
3. **mise** (installs and runs the correct Node.js version): see
   <https://mise.jdx.dev/getting-started.html>. On Windows, for example:

   ```powershell
   winget install jdx.mise
   ```

   Open a new PowerShell window afterwards so `mise` is on the `PATH`.

**Always run Node and npm through mise** (`mise exec -- ...`). A plain `node`
command may find a different Node.js installation on your computer. You do not
need to install Node.js separately; mise installs version 24.17.0 for you.

Check the tools:

```powershell
git --version
docker --version
docker compose version
mise --version
```

## First-time setup

Follow this section on a **new computer with an empty database**. If the
project is already set up (Docker volume with data, `.env` present), skip to
[Running the importer](#running-the-importer) or [docs/DEMO.md](docs/DEMO.md).

```powershell
# 1. Get the code
git clone https://github.com/olhakoreniuk-debug/classical-sheet-music-finder.git
cd classical-sheet-music-finder

# 2. Install Node.js 24.17.0 (mise may first ask you to trust .mise.toml)
mise trust
mise install
mise exec -- node --version      # expected: v24.17.0

# 3. Install the dependency (pg), exactly as locked in package-lock.json
mise exec -- npm ci

# 4. Create your local settings file from the template
Copy-Item .env.example .env
notepad .env                     # set POSTGRES_PASSWORD to a password of your own
```

### Environment variables (`.env`)

`.env` holds your local settings, including the database password. It is listed
in `.gitignore` and **must never be committed**. Only `.env.example`, which
contains placeholder values, is part of the repository.

| Variable | Used by | Meaning |
|---|---|---|
| `POSTGRES_USER` | Docker + Node | Database user created on first start |
| `POSTGRES_PASSWORD` | Docker + Node | That user's password. **Choose your own; do not keep `change_me`.** |
| `POSTGRES_DB` | Docker + Node | Database name |
| `POSTGRES_HOST` | Node | Default `localhost` |
| `POSTGRES_PORT` | Docker + Node | Default `5432`. Docker publishes it on `127.0.0.1` only, so it is not reachable from your network |
| `IMSLP_BASE_URL` | Node | IMSLP API address |
| `IMPORT_PAGE_SIZE` | Node | Records per API request (1-1000) |
| `IMPORT_DELAY_MS` | Node | Minimum gap between API requests (default 2000 ms) |
| `IMPORT_TIMEOUT_MS` | Node | Timeout per API request (default 30000 ms) |
| `IMPORT_RETRIES` | Node | Retries after a failed request (default 3) |

Docker Compose reads `.env` automatically. The npm scripts load it with
`node --env-file-if-exists=.env`. Error messages name a missing variable but
never print its value.

> Docker uses `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` **only the
> first time** the database volume is created. Changing them later in `.env`
> does not change the existing database (see [Where the data lives](#where-the-data-lives)).

## Starting and stopping PostgreSQL

```powershell
docker compose up -d     # start (creates an empty database on the very first start)
docker compose ps        # wait until STATUS shows "(healthy)"
```

Then create or update the tables with the migration runner (safe to run any
time; it only applies migrations that have not run yet):

```powershell
mise exec -- npm run migrate
```

On a new database this creates `composers`, `works` and `import_runs` from
`db/migrations/0001_baseline.sql`. A database created before migrations existed
is *baselined*: its tables are checked and `0001` is recorded as applied without
running it, so no data is touched. Applied migrations are listed in the table
`schema_migrations`.

Open an interactive SQL prompt (`psql`) inside the container. The single quotes
matter: the user and database names are read from the container's own
environment, so you never type the password:

```powershell
docker compose exec db sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB'
```

Type `\dt` to list the tables, `\x` to switch wide results to one-field-per-line
display, and `\q` to quit.

Stop the database:

```powershell
docker compose stop      # stop; data is kept
docker compose down      # remove the container; data is kept (the volume remains)
```

> **Warning:** `docker compose down -v` also **deletes the data volume**, which
> means every imported work. Do not use `-v` unless you want to start from an
> empty database.

## Running the importer

```powershell
mise exec -- npm run import                      # import 10 records from offset 0 (the default)
mise exec -- npm run import -- --help            # show all options
```

Options (put them after `--`):

| Option | Meaning |
|---|---|
| `--limit N` | Number of raw IMSLP records to fetch in this run (default 10, maximum 5000) |
| `--page-size N` | Records per API request (default `IMPORT_PAGE_SIZE` or 1000, maximum 1000) |
| `--start N` | Offset to start a **new** run from (default 0) |
| `--resume` | Continue the latest failed or interrupted run from its saved offset |
| `--fresh` | Start a new run even though the latest run is unfinished (marks it as failed/abandoned) |

There is deliberately **no option to import the whole catalogue**. The importer
always stops after `--limit` records.

If the latest run did not finish, a plain `npm run import` refuses to start and
asks you to choose `--resume` or `--fresh`. That prevents accidentally
skipping or repeating work.

Example output of a first import into an empty database:

```
Importing up to 10 records, page size 10.
Started import run 1 at offset 0.
Page at offset 0: fetched 10, valid 10 (inserted 10, updated 0, unchanged 0), skipped 0

Import run 1: succeeded (limit reached)
  offsets:  0 -> 10
  fetched:  10 raw records in 1 page(s)
  works:    10 inserted, 0 updated, 0 unchanged
  skipped:  0
```

Running the same command again finds the same 10 works already stored. It
reports `0 inserted, 0 updated, 10 unchanged` and only adds a new row to
`import_runs`. (If IMSLP has changed one of those works in the meantime, it is
reported as `updated`.)

**Exit codes** (in PowerShell, check them with `$LASTEXITCODE`): `0` succeeded,
`1` import failed (the run is marked `failed` and can be resumed), `2` wrong
usage or another import is already running.

**Ctrl+C:** the first press finishes the current page and then stops; the run
can be resumed with `--resume`. A second press exits immediately; the page in
progress is rolled back and nothing half-written remains.

To look at raw IMSLP data **without touching the database**:

```powershell
mise exec -- npm run fetch:sample               # fetches 10 works and prints them
```

## Verifying an import

```powershell
mise exec -- npm run verify:import
```

This runs the checks in `scripts/verify-import.sql` inside a **read-only
transaction**, so it cannot change any data. It prints:

| Check | Healthy result |
|---|---|
| import runs | every finished run is `succeeded`, `error_message` is empty |
| works total and distinct permlinks | the two numbers are equal (no duplicates) |
| composers and orphan composers | `orphans` = 0 (every composer has at least one work) |
| works without composer / without import run | normally 0 and 0 (a work may legitimately have no composer if IMSLP gives none) |
| works per import run | which run last inserted or changed the works |
| imported works | the works with their composers |
| fingerprint of all work rows | an MD5 hash of all work rows; it stays **identical** after a repeat import if nothing changed |

## Running the tests

```powershell
# Offline tests: no network, no database (API client, parser, importer logic, repository input checks)
mise exec -- npm test

# Integration tests against PostgreSQL (Docker must be running and .env must exist)
mise exec -- npm run test:db
```

The integration tests **do not touch your imported data**. Each test file
creates its own temporary schema (`test_<random hex>`), runs there, drops it
afterwards and checks that the row counts of the real tables did not change.
Neither test suite makes requests to IMSLP; HTTP is replaced by fakes.

## Inspecting the data with SQL

Open `psql` as shown in [Starting and stopping PostgreSQL](#starting-and-stopping-postgresql),
then paste any of these queries. They only read data. More queries are in
[docs/DEMO.md](docs/DEMO.md#a3-look-at-the-data-with-sql-about-3-minutes).

**Works with their composer:**

```sql
SELECT c.name AS composer, w.title, w.catalogue_number, w.permlink
FROM works w
LEFT JOIN composers c ON c.id = w.composer_id
ORDER BY w.imslp_id;
```

**Import history:**

```sql
SELECT id, status, start_offset, next_offset, works_fetched, works_upserted,
       started_at, finished_at, error_message
FROM import_runs
ORDER BY id;
```

**Ad-hoc title lookup** (plain SQL pattern matching; this is *not* the planned
search feature):

```sql
SELECT c.name AS composer, w.title
FROM works w
LEFT JOIN composers c ON c.id = w.composer_id
WHERE w.title ILIKE '%waltz%';
```

## How the importer stays safe

### Error handling

- **Timeouts:** each request is aborted after `IMPORT_TIMEOUT_MS` (30 s).
- **Retries:** network errors, timeouts, HTTP 429 and HTTP 5xx are retried up to
  `IMPORT_RETRIES` (3) times with exponential backoff (2 s, 4 s, 8 s, capped at
  60 s). A longer `Retry-After` header from the server is respected. Other HTTP
  errors (for example 404) are not retried.
- **IMSLP application errors:** IMSLP reports errors as HTTP 200 with a JSON
  string body. The client detects this and treats it as an error, not as data.
- **Unexpected responses:** a response without valid `metadata`, a page for the
  wrong offset, more records than requested, or an empty page while IMSLP still
  reports more results all stop the import before that page is saved (pages
  saved earlier stay saved, and the run can be resumed).
- **Bad records:** handled by the parser, see below. One bad record never stops
  the import.
- **Failures are recorded:** a failed run is marked `failed` in `import_runs`
  with its `error_message`, and the importer exits with code 1.

### Parser decisions: missing fields, dates and time zones

The parser (`src/adapters/imslp/parser.js`) checks every record on its own:

- **Required fields missing or invalid → the record is skipped with a reason.**
  Required are `permlink` (must be an `http(s)` URL on `imslp.org`), `id`, the
  title (`intvals.worktitle`) and an `intvals` object; `type`, if present, must
  be `"2"`. A second record with the same permlink in one page is also skipped.
  The import summary shows up to 5 examples; the rest of the page is still saved.
- **Optional fields missing or invalid → stored as `NULL`** and the record is
  kept: composer, catalogue number, page id and parent.
- **Page ids are validated before conversion:** only a string of digits that
  gives a positive safe integer is converted to a number; anything else
  becomes `NULL`.
- **Text is only trimmed**, never otherwise changed, so accents and non-Latin
  names are stored exactly as IMSLP sends them.
- **Dates and time zones:** the only date IMSLP sends is
  `metadata.timestamp`, in Unix seconds. The parser converts it to a UTC
  JavaScript `Date`. The work records themselves have **no date field** (no
  composition or publication date), so there is no work date to store. The
  database's own timestamps (`created_at`, `updated_at`, `started_at`,
  `finished_at`) are `TIMESTAMPTZ`, set by PostgreSQL, so they are unambiguous
  in any time zone.

### Rate limiting

IMSLP's `robots.txt` asks for `Crawl-delay: 2`. The client waits at least
`IMPORT_DELAY_MS` (2,000 ms) between the starts of any two requests, including
retries. The importer also waits that long before its first request, so two
imports started one after another are spaced out too.

### Transaction safety

- **One page = one transaction.** The composers, the works *and* the run's
  progress (`next_offset`, counters) are written in the same transaction. Either
  the whole page is stored together with its checkpoint, or nothing is.
- **No page twice, no page skipped.** Before saving, the run row is locked and
  the page's offset must equal the run's stored `next_offset`; otherwise the
  save is rejected.
- **Atomic finish.** The last page also marks the run `succeeded` in the same
  transaction, so a crash can never leave a finished import that looks unfinished.
- **One importer at a time.** A PostgreSQL advisory lock ensures that a second
  importer process exits with code 2 without changing anything. If a process
  dies, PostgreSQL releases the lock automatically.
- **Idempotent upserts.** `INSERT ... ON CONFLICT` on `works.permlink` and
  `composers.name`. A work is only rewritten if one of its values actually
  changed; unchanged rows keep their `updated_at` and `last_import_run_id`.

### Resuming an import

`next_offset` counts **raw** records fetched, including skipped ones, so a
resumed run neither re-fetches nor misses anything. After a failure or Ctrl+C:

```powershell
mise exec -- npm run import -- --resume
```

> **Known limitation: `--resume` uses the current command's `--limit`.** A run
> does not remember the limit it was started with. `--limit` always means "raw
> records to fetch *in this command*", and its default is 10. If an import
> started with `--limit 3000` is interrupted after 1,000 records and resumed with
> plain `--resume`, it fetches only **10 more** records, then marks the run
> `succeeded` ("limit reached"). Nothing is duplicated or lost, but the original
> target is not reached. Always pass the remainder explicitly:
>
> ```powershell
> mise exec -- npm run import -- --resume --limit 2000   # 3000 target - 1000 already fetched
> ```
>
> `works_fetched` in `import_runs` shows how many records the run has fetched so
> far. If a run already ended early this way, continue with a new run from its
> `next_offset`: `npm run import -- --start <next_offset> --limit <remaining>`.

## Where the data lives

- **Git stores the code; Docker stores the data.** The imported composers,
  works and import runs live in the Docker volume `pgdata` (shown by Docker as
  `classical-sheet-music-finder_pgdata`). They are **not** part of the Git
  repository, are not affected by commits, checkouts or pushes, and someone who
  clones the repository starts with an empty database.
- The volume survives `docker compose stop`, `docker compose down`, restarting
  Docker Desktop and rebooting. Only `docker compose down -v` (or deleting the
  volume in Docker Desktop) removes it.
- Schema changes are made only with new files in `db/migrations/` and
  `npm run migrate`. Never edit an applied migration: the runner checks
  checksums and stops if one changed.

## Google sign-in configuration (ADR-0008)

Sign-in uses Google OpenID Connect (Authorization Code Flow with PKCE, `state`
and `nonce`) through the `openid-client` library. Google tokens are validated
on the server, including their signature, and are never stored, logged or sent
to the browser. The HTTP routes and the sign-in button are added in later steps.

1. Open <https://console.cloud.google.com/>, create or choose a project
   (e.g. "Classical Sheet Music Finder").
2. **Google Auth Platform → Branding** (older consoles: *OAuth consent
   screen*): app name, support email, developer contact. User type
   **External**; while the app is in *Testing*, add your Google account under
   **Audience → Test users**. Scopes: `openid`, `email`, `profile` only (no
   sensitive scopes, so no Google verification is needed).
3. **Clients → Create client** (older: *Credentials → Create credentials →
   OAuth client ID*): type **Web application**, name e.g. "Local development".
   - **Authorized JavaScript origins:** none needed (the browser never talks
     to Google from JavaScript).
   - **Authorized redirect URIs:** exactly
     `http://localhost:5173/api/v1/auth/google/callback`
4. Copy the client ID and secret straight into `.env` with
   `mise exec -- npm run auth:setup` (the secret is typed hidden and never
   printed), then run `mise exec -- npm run auth:check`. Or set the values by
   hand (see `.env.example`; never commit them):

| Variable | Meaning |
|---|---|
| `GOOGLE_CLIENT_ID` | the OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | the OAuth client secret (server only) |
| `OIDC_REDIRECT_URI` | the redirect URI registered in step 2 (`https` required except for `localhost`) |

With all three empty, Google sign-in stays switched off (the sign-in routes
answer `404`). Tests never contact Google; they use a local fake OpenID provider
(`test/support/fakeOidcProvider.js`).

**Sessions and local development.** After sign-in the API sets its own session
cookie `__Host-csmf_session` (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`,
7 days); during sign-in a 10-minute `__Host-csmf_oidc` cookie binds the flow to
the browser. Only hashes of these values are stored. The cookies are **always**
`Secure`; there is no setting to weaken them. Browsers accept `Secure` cookies
on `http://localhost`, so local development works without HTTPS, provided that:

- you open the app at **`http://localhost:5173`** (the same host as the
  registered redirect URI; cookies set for `localhost` are not sent to
  `127.0.0.1`);
- `.env` lists that origin in `API_ALLOWED_ORIGINS`
  (`http://localhost:5173`), because sign-out and other state-changing
  requests are accepted only from allowed origins (CSRF protection).

**Manual test in Chrome** (until the sign-in button exists in the frontend):

1. Start `mise exec -- npm run api` and, in `frontend/`, `mise exec -- npm run dev`.
2. Open `http://localhost:5173/api/v1/auth/google/start?returnTo=/` and sign in
   with a test user. You land on the home page.
3. Open `http://localhost:5173/api/v1/auth/session`: it shows
   `{"user":{"id":…,"displayName":…,"role":"user"}}`. Reload: still signed in.
   DevTools → Application → Cookies shows `__Host-csmf_session` (HttpOnly,
   Secure) and no Google token anywhere.
4. Sign out from the DevTools console on a page of the app:
   `await fetch('/api/v1/auth/logout', { method: 'POST' })` (status 204); the
   session URL then shows `{"user":null}`.

A failed sign-in redirects to `/login?error=sign-in-failed`; until the login
page exists, the frontend shows its "page not found" view there.

Grant the first admin after that person has signed in once:

```powershell
mise exec -- npm run user:grant-admin -- --google-sub <subject>   # or --user-id <id>
mise exec -- npm run user:grant-admin -- --user-id <id> --revoke  # remove admin (never the last one)
```

## Classical Sheet Music MCP (AI clients)

A local, read-only [Model Context Protocol](https://modelcontextprotocol.io) server lets AI clients such as
Claude Code use the score search. It reuses the same federated search as the website (all five sources,
de-duplication, access classification) and does not need the Groq key.

- Tools: `search_scores`, `get_score_details`, `get_score_access`, `list_sources`, `check_source_health`
  (validated inputs, output schemas, text plus structured results).
- Resources `scores://sources` and `scores://help`; five research playbooks as MCP prompts.
- Start it by hand with `mise exec -- npm run mcp` (stdio). Claude Code picks it up from the committed
  `.mcp.json` after you approve it.
- Database access is read-only at the PostgreSQL level: the local catalogue is used only through a
  dedicated SELECT-only role in `MCP_DATABASE_URL`, verified before first use, with every statement in a
  READ ONLY transaction. The application's database credentials are never used; without such a role the
  server works with the four external sources. The role is set up manually (instructions in the docs).

Full documentation, setup on Windows and the test commands: [docs/MCP.md](docs/MCP.md).

## Europeana (third external source)

[Europeana](https://www.europeana.eu) aggregates the collections of European libraries, archives and museums. Through the official [Search API](https://europeana.atlassian.net/wiki/spaces/EF/pages/2385739812/Search) (`GET https://api.europeana.eu/record/v2/search.json`, docs: <https://api.europeana.eu/en>) the Discover search and 007 Georgio find **digitised and catalogued music scores and manuscripts**, for example nineteenth-century complete-works editions and eighteenth-century opera manuscripts. Nothing is imported: results are searched live, like IMSLP and OpenScore Lieder (`src/adapters/europeana/europeanaSearch.js`).

**Configuration (server side only).** Set `EUROPEANA_API_KEY` in the server environment (Railway variables, or `.env` locally). It is sent only in the documented `X-Api-Key` header, never in a URL, log, error or result, and never reaches the browser. Request a free personal key at <https://www.europeana.eu/account/api-keys>. Without a key the source reports **not configured** and the other sources keep working.

**Search strategy.** Europeana holds every kind of heritage object, so the adapter (verified against live responses, 05/12/2026):

1. asks only for notation: `qf=what:("notated music" OR "musical score" OR "sheet music" OR score OR partitur OR partitura OR noten …)` with `profile=rich`;
2. keeps an item only if its own document type (`dcTypeLangAware`) is notation and its `type` is `TEXT` or `IMAGE`, so recordings, costumes, programmes and articles are dropped, even when they have a PDF;
3. removes Solr syntax from user text, limits the rows (at most 50) and caches results for 10 minutes.

It does not retry without the composer: "Vivaldi Bajazet" may otherwise return another composer's *Bajazet*.

**Records versus downloadable scores.** Each result says honestly what can be opened:

| Label | Meaning |
|---|---|
| Download PDF | Europeana reports the item's media type as `application/pdf` (confirmed with a second, `MIME_TYPE:application/pdf`-filtered request). A `.pdf` ending alone is never trusted, and URLs are never constructed. |
| View digital score | A digitised copy exists (`edmIsShownBy`); it is viewed at the holding institution (`edmIsShownAt`). |
| View at source | Only the institution's own catalogue page; digital notation is not confirmed. |
| View archival record | Only the Europeana record; no digital notation is available online. |

The institution (`dataProvider`), aggregator, rights statement (`rights`, labelled, e.g. "CC BY-NC-SA" or "No Copyright, non-commercial use only") and date are shown with each result. Record pages are built from the stable Europeana `id` (`https://www.europeana.eu/item/{id}`), because the API's `link` and `guid` fields contain the API key.

**Metadata limitations.** Europeana lists creators **without roles** (composer, librettist, arranger and editor are mixed), so results show "Creators (roles not stated)" and never name a composer. Some institution links are dead or block automated requests; links are not checked at search time. Coverage of individual arias is thin (for example "Sposa son disprezzata" has no notation record). Europeana also aggregates IMSLP: such copies are merged into the IMSLP result (shown as "also at Europeana").

**Errors and limits.** HTTP 401/403 (invalid key) → source "unavailable" (authentication); HTTP 429 → "busy" (rate limit; Europeana's fair-use policy, no published numbers); 5xx, timeouts (10 s) and malformed JSON → "unavailable". A Europeana failure never affects the other sources.

**Testing and verification.**

```powershell
mise exec -- npm test                                          # includes test/europeana.test.js (no key, no network)
mise exec -- npm run agent:dev -- --task integrations          # live: checks all sources; reports "not configured" without a key
```

After deployment, open Discover, search for "Purcell Dido and Aeneas" and check that Europeana results appear with an institution, rights and an access label. On the server, `npm run agent:dev -- --task integrations` diagnoses authentication (401/403), rate limiting (429) and outages specifically for Europeana.

## Internet Archive (fourth external source)

The [Internet Archive](https://archive.org) holds digitised university-library scores, IMSLP mirrors and user uploads, alongside a far larger number of recordings, videos and books. Discover and 007 Georgio search it live (`src/adapters/internetArchive/internetArchiveSearch.js`); nothing is imported or stored.

**No API key is needed.** Both APIs are public and read-only: [Advanced Search](https://archive.org/advancedsearch.php) (`GET https://archive.org/advancedsearch.php`) and the [Metadata API](https://archive.org/developers/md-read.html) (`GET https://archive.org/metadata/{identifier}`). There is no credential to create, no environment variable to set and no "not configured" state.

**Search strategy (two stages, verified against live responses on 05/12/2026).**

1. *Search.* A plain query returns mostly recordings and videos (for "Purcell Dido and Aeneas", 131 items of every media type). The adapter therefore asks for `mediatype:texts AND subject:(score OR scores OR "vocal scores" OR "sheet music" OR partitur …)`, removes Lucene syntax and punctuation from the user's words (an em dash makes the archive answer with an error), requests at most 20 rows per page and caches results for 10 minutes. `mediatype:texts` alone is not proof: it also covers books about music. A query with no word of three or more letters (for example just "di") is not sent at all.
2. *Metadata verification.* Only search documents that already show notation evidence **and** relevance are verified: their Metadata API record is read (at most 4 requests at a time, 8 s timeout, cached for an hour). An item is kept only if its own record passes both checks below. Items whose own title says libretto, programme, discography or biography are dropped. A "Libretto" *subject* alone does not reject a vocal score: Novello's St Matthew Passion is catalogued under both.

**Notation evidence** (`classifyNotation`). The word "score" on its own proves nothing: ERIC education reports carry the subject "Scores" (test scores), and one of them, ED494242 on school vouchers, reached production on 05/12/2026 as a "Download PDF". An item counts as notation only with:

- *strong evidence*, any one of: an explicit heading ("Operas -- Vocal scores with piano", "Sheet music", "Scores featuring the voice", "-- Scores", "Partitions de poche"); a physical description of a score ("1 vocal score (viii, 87 p.)"); the IMSLP mirror; a sheet-music collection (the Library of Congress "american-sheet-music-1820-1860" records, which never say "score");
- or *contextual evidence*: a bare "Score(s)" heading **together with** a heading that describes the music itself ("Galops", "Piano music", "Operas"), never with headings about teaching, testing, history or criticism.

Subjects are read heading by heading (the Metadata API joins them into one "a; b; c" string). A title, `mediatype:texts` or a PDF is never evidence.

**Relevance is enforced, not only used for ranking** (`relevanceOf`). The record (title, creators, subjects, description including an anthology's contents list, and IMSLP's work title for a mirror) must name at least 1 of 1-2 query words, or at least half of 3 or more ("Le nozze di Figaro Mozart": 2 of nozze, figaro, mozart). Alternative titles and languages count ("Figaro's Hochzeit" with creator Mozart; "Matthäus-Passion" with creator Bach). Results are ranked by words named in the title, then in the whole record, then open access before restricted.

**PDF verification and access.** Download links are built only from file names listed in the item's metadata, in the documented form `https://archive.org/download/{identifier}/{file}`, with every path segment URL-encoded. No PDF is opened or downloaded at search time.

| Label | Meaning |
|---|---|
| Download PDF | The item is open and its metadata lists a non-private PDF ("Image Container PDF" original upload preferred, otherwise the archive's derived "Text PDF"). The result shows whether it is the original upload or a derivative. In an upload of many separate PDFs, only a file named after the search is offered (for "Schubert Winterreise", `#024 Schubert - Winterreise, op. 89.pdf` in "Lea Pocket Scores"); otherwise the item page is shown. |
| View digital score | Open page images (archive viewer) but no open PDF. |
| View at source | The item page only: the metadata could not be read, or a multi-file upload has no file named after the search. |
| View archival record | A lending-library or restricted item (`access-restricted-item`, collections `inlibrary`/`printdisabled`; its files are private or LCP/ACS encrypted). These are **never** offered as downloads: borrowing is not bypassed. A HEAD request on such a file answers 401. |

Rights are shown only when the record states them (`licenseurl`, e.g. "Public Domain Mark", or `possible-copyright-status`); otherwise Discover says "Rights: not stated in the record". Creators are listed without roles, and one is called the composer only when the record says so (role "composer", or IMSLP's composer field on a mirror). Each result shows the contributing library, date, publisher and physical description, format and access.

**Deduplication.** IMSLP mirrors (`imslp-*` items) carry the IMSLP page they copy; federated search merges them into the IMSLP result ("also at Internet Archive", with the mirror's PDF added). Within the archive, a lending copy of a score that is also open (same title, first creator and year) is dropped. Open copies are never merged with each other, because volumes 1-4 of one edition share a title. Collections whose title does not name the searched work ("Opera arias", "The Oratorio anthology") are labelled "Score collection or anthology (contents not verified)".

**Errors and limits.** HTTP 429 → "busy"; 5xx, timeouts (10 s search, 8 s per record), invalid JSON (errors may come back as HTTP 200 with a text body) and an unexpected response shape → "unavailable". A failed metadata request shows that item as "View at source" without a download; a 429 during verification stops the search as "busy". An Internet Archive failure never affects the other sources.

**How Georgio turns the request into a search.** "Composer — Title" (em dash, en dash, " - " or ": ") is read as a composer and a title: "Mozart — Le nozze di Figaro" searches for "Le nozze di Figaro" by Mozart. Catalogue numbers need digits ("RV 703", "D.328", "K. 492"); only Hoboken numbers use Roman numerals, in capitals ("Hob. XVI:52"). Before 05/12/2026 the Italian "di" was read as Deutsch number "D. I", so Mozart and the title were dropped and every source was searched for "di".

**Live validation after the relevance fix (05/12/2026).** Each query typed as the user types it ("Mozart — Le nozze di Figaro"), interpreted exactly as Georgio does, first page (up to 20 results). Download links were checked with HEAD requests only (open PDFs: HTTP 200 `application/pdf`; a lending copy's PDF: HTTP 401). The archive's ranking is not stable between requests, so a query with more than 20 matches can show a different page later.

| Query | Sent to the archive | Examined | Retained | Removed (not relevant) | Download PDF | Archival record | IMSLP mirrors (merged with IMSLP) | ERIC documents |
|---|---|---|---|---|---|---|---|---|
| Mozart — Le nozze di Figaro | Le nozze di Figaro Mozart | 20 of 28 | 18 | 2 | 13 | 5 | 0 | 0 |
| Purcell — Dido and Aeneas | Dido and Aeneas Purcell | 9 | 7 | 2 | 2 | 5 | 1 | 0 |
| Handel — Giulio Cesare | Giulio Cesare Handel | 2 | 2 | 0 | 0 | 2 | 0 | 0 |
| Vivaldi — Bajazet | Bajazet Vivaldi | 1 | 1 | 0 | 1 | 0 | 1 | 0 |
| Monteverdi — L'Orfeo | L'Orfeo Monteverdi | 3 | 3 | 0 | 2 | 1 | 1 | 0 |
| Bach — St Matthew Passion | St Matthew Passion Bach | 10 | 10 | 0 | 1 | 9 | 0 | 0 |
| Schubert — Winterreise | Winterreise Schubert | 3 | 2 | 1 | 1 | 1 | 0 | 0 |

No result was "View digital score" or "View at source" on these pages. The five removed items are anthologies whose records do not name the requested work ("Operatic anthology", "Rock Pop Folk Songs", "Arias for mezzo-soprano", "The second book of tenor solos"). Every retained item names the work or the composer in its own record. Handel's *Giulio Cesare* appears only inside two restricted anthologies, so no score of the opera is on offer from the archive. The four Figaro items with the same title are volumes 1-4 of one edition. For Winterreise, the only download is the matching file inside a user upload ("Lea Pocket Scores", whose contents list names it). Collections are labelled "contents not verified" because only their records were read, not their pages.

Through Georgio (rules path, real IMSLP, OpenScore Lieder and Internet Archive), "Mozart — Le nozze di Figaro" now returns the two IMSLP pages of *Le nozze di Figaro, K.492* followed by Internet Archive vocal scores of the opera, and no ERIC document.

**Testing and verification.**

```powershell
mise exec -- npm test                                          # includes test/internetArchive.test.js and test/internetArchiveRelevance.test.js (real, trimmed records; no network)
mise exec -- npm run agent:dev -- --task integrations          # live: the Internet Archive search, a non-music probe, a raw probe and one HEAD check of a PDF link
```

The Development Assistant diagnoses Internet Archive endpoint failures, 429, timeouts, invalid JSON, unexpected response shapes, incomplete records, unexpected file formats and broken "Download PDF" links (one HEAD request, nothing downloaded), each reported as specific to the Internet Archive when the other sources work. Because an HTTP 200 is not proof of correct results, it also searches a non-music probe ("academic achievement test scores", which matches about 2,000 education documents in the archive) and warns if any result comes back.

## 007 Georgio's language model (GroqCloud)

Georgio uses a language model for two things only: turning a message into search constraints ("intent") and explaining the verified results ("explanation"). It never supplies works, scores or links. Without a working model it falls back to built-in rules and a template explanation, and search keeps working.

**Configuration (server side only).** `GEORGIO_LLM_API_KEY` (Railway variable, or `.env` locally; never committed or sent to the browser). Optional: `GEORGIO_LLM_MODEL` (default `openai/gpt-oss-20b`), `GEORGIO_LLM_BASE_URL` (default `https://api.groq.com/openai/v1`), `GEORGIO_LLM_DAILY_LIMIT` / `GEORGIO_LLM_MINUTE_LIMIT` (local caps). Requests use Groq's strict structured outputs (`response_format` `json_schema`, `strict: true`), `reasoning_effort: low`, `temperature: 0.2` and `max_completion_tokens` of 1,600 (intent) and 1,200 (explanation). Reasoning tokens count towards that budget.

**When the model cannot be used**, the chat response's `languageModel.status` and one log line say why. The log line holds safe facts only (no key, header, prompt, conversation or response body), for example:

```
Georgio language model failed: stage=intent provider=api.groq.com model=openai/gpt-oss-20b category=schema-mismatch status=400 code=json_validate_failed fallback=built-in rules
```

| Category | Meaning |
|---|---|
| `bad-request` | HTTP 400/413/422: invalid or unsupported request |
| `schema-mismatch` | the answer did not match the JSON schema (Groq `json_validate_failed`, or our own check) |
| `auth` / `forbidden` | HTTP 401 (key missing or invalid) / 403 |
| `model-not-found` | HTTP 404: model or endpoint |
| `rate-limited` / `quota` | HTTP 429 / the local daily or minute cap |
| `timeout` / `network` | no answer in time / connection or DNS failure |
| `provider-error` | HTTP 5xx |
| `bad-response` / `truncated` | no usable JSON (including Groq `output_parse_failed`) / cut off at `max_completion_tokens` |

**Incident 05/12/2026.** Production always fell back to the rules. The adapter reported every failure as "unavailable"; the classified error then showed HTTP 400 `json_validate_failed`: the model wrote `null` for `clarificationOptions`, which the schema requires to be an array. The prompt said "otherwise null" for the question just before the options, and never mentioned `highlights` in the explanation. Both prompts now state that every array field is always an array (`[]` when empty) and never null. The schemas stay strict.

Because the model still occasionally wrote `null` after that change, Groq's `failed_generation` (the model's own attempt, returned with the 400) goes through a deliberately narrow, deterministic normalization with exactly two rules, both meaning-preserving for Georgio:

1. a top-level, required, non-nullable list or flag that is exactly `null` becomes `[]` or `false` (the meaning Georgio's own validation already gives them);
2. inside `set`, a key the model left out (allowed to be `null` by the schema) is added as `null`. Georgio's `applyIntent` treats a missing key and `null` identically ("unchanged"), so the search constraints are the same; a test proves it. This was seen in production after PR #11: the model wrote only the keys it changed.

A value the model wrote is never changed, inside `set` or anywhere else; no missing top-level field or non-nullable key is invented; no wrong type, enum value or extra property is corrected. The result must then pass the unchanged strict schema; anything else still fails and falls back. The intent prompt also now lists all `set` keys (generated from the schema) and says to include every one, with `null` for the unchanged ones. No second request is sent. Repairs are logged with field paths only (`Georgio language model output repaired: … schema=georgio_intent origin=failed_generation fields=/clarificationOptions`), and a failure log line names the failing field (`field="/clarificationOptions: expected array, got null"`).

The built-in rules (the fallback) also dropped the title whenever a composer was recognised: "Find the vocal score of Mozart's Le nozze di Figaro" searched for every work by Mozart. The words left after the composer and known vocabulary are now kept as the title, and "vocal score" is passed on as the requested edition type (it is checked against editions, never used to exclude a result).

**Diagnosis.** `npm run agent:dev -- --task integrations` reports whether the model is configured without calling it. Add `--allow-llm-call` to send one tiny request per schema with Georgio's real prompts (this uses API quota). It reports authentication, unsupported model, rate limit, invalid structured-output request, schema mismatch, timeout, network failure or success.

## Limitations and future work

**Current limitations (what is implemented today):**

- Only a **10-work sample** has been imported. IMSLP lists about 269,000 works.
- One run imports at most 5,000 records (`--limit`). There is intentionally no
  `--all` option; a full import requires the project owner's explicit approval.
- Only work records (`type=2`) and only the fields listed in the schema are
  stored. Composer names are stored exactly as IMSLP writes them; there is no
  name normalization or composer metadata (dates, nationality).
- `--resume` does not remember the original `--limit` (see
  [Resuming an import](#resuming-an-import)).
- No database migration tool; schema changes need manual handling.
- Usable through the command line and SQL only.

**Planned / future work (not implemented):**

- **Larger and full-catalogue imports:** many runs of up to 5,000 records, or a
  reviewed change to the limit, at 1,000 records per request with a 2-second
  crawl delay.
- **Search functionality:** for example by composer, title and catalogue number,
  probably using PostgreSQL full-text search with suitable indexes.
- **Voice-category classification:** tagging works by voice type or ensemble
  (e.g. soprano, SATB choir). This needs data that the current import does not
  fetch.
- **A user interface** (web) on top of the search.
- **Schema migrations** and scheduled incremental updates.

## Data source

Data comes from the IMSLP API (<https://imslp.org/wiki/IMSLP:API>). This
project stores only metadata (titles, composer names, catalogue numbers and
links), not scores. It respects IMSLP's `Crawl-delay: 2` and fetches only as
many records as explicitly requested.
