# ADR-0008: User roles, Google authentication and authorization (RBAC)

- **Status:** **Accepted** (2026-11-28). **Not yet implemented:** the API,
  database, frontend and `openapi.yaml` are unchanged. Implementation follows
  in later stages; the contract is updated first, as ADR rules require.
- **Date:** 2026-11-28
- **Builds on:** ADR-0002 (manual works), ADR-0003 (local development security
  model), ADR-0004 (Express HTTP adapter), architecture v2 §11 (copyright and
  licensing: Gate 1 and Gate 2) and §16 (future website).
- **Changes:** ADR-0002's `POST /works` becomes **Admin-only** (D-5);
  Registered Users add content through the submissions API.
- **Will change:** `openapi.yaml` (security scheme and new endpoints; the
  existing `Work` and `Source` responses keep their fields), the database (new
  migrations), `src/core/` (access policy, identity port, submission and
  moderation use cases), `src/adapters/` (Google OIDC adapter, malware
  scanner adapter), `src/web/` (session middleware), the React frontend.
- **Relation to ADR-0003:** ADR-0003 requires an ADR for authentication,
  authorisation, rate limiting, CSRF protection and audit logging before the
  API is reachable from another machine. This ADR covers those. TLS, hosting
  and the pre-launch requirements in [Pre-launch requirements](#pre-launch-requirements)
  must be completed before public launch.

## Context

Today (verified 2026-11-28) every API `GET` is anonymous. A `Work` contains
its title, composer, catalogue number, source (`code`, `name`), `pageUrl`,
`sourceRecordId` and `attribution`; `GET /sources` returns each source's name,
kind, homepage, attribution and metadata licence. `POST /works` is guarded only
by a global switch and a same-origin check (ADR-0003). There are no users,
sessions, roles or files yet; private file storage, Gate 1 and Gate 2 are
planned (architecture §8, §11, §16).

Classical Sheet Music Finder is a **shared, moderated public catalogue**.
Reading it stays open to everyone. The project needs to know **who** proposes
content, and Admins need to control what is published and who may act.

## Decision

### Product scope and roles

- **R-1 Shared, moderated public catalogue.** Not a personal sheet-music
  storage service: **no personal file library, no private file storage for
  users, no uploads for personal or private use.**
- **R-2 Three roles:**
  - **Guest** (unauthenticated): browse, search and filter the catalogue; see
    all public catalogue data, including **source names** (IMSLP and other
    providers), **attribution and licensing information**, **external source
    links and page URLs**, and **metadata of published files** (format, size,
    licence).
  - **Registered User** (authenticated): everything a Guest can do, plus
    download published files, submit works, files and change requests for the
    shared catalogue, use the submissions dashboard, and manage their own
    account.
  - **Admin** (authenticated, privileged): full administrative access,
    including moderation, user and role management, catalogue records and the
    audit history.
- **R-3 Public data stays public.** Source names and external links are not
  hidden or redacted for anyone. The existing public `GET` responses keep their
  fields for every role and list **published** works only.
- **R-4 Server-side enforcement.** Guests cannot download files stored on our
  server, submit anything, or access accounts or administration. All
  restrictions are enforced in the Express API and the core, not by hiding
  buttons in React.

### Submissions and moderation

- **R-5** Only authenticated users can submit. Submissions exist **only for
  inclusion in the shared catalogue**.
- **R-6** Every submission requires **explicit Admin approval** before
  publication. There is no bypass for trusted users.
- **R-7** Submitted files are held in temporary private **quarantine**
  storage **exclusively for moderation**. Submitters **cannot preview or
  download** their quarantined files (pending, rejected or withdrawn). Admins
  may inspect them securely.
- **R-8** Submitters see a **submissions dashboard** with status and
  administrative feedback only (no file access, no file links).
- **R-9** Existing IMSLP records remain **published and unchanged**; imports
  are not moderated.

### Authentication

- **R-10** Google sign-in (OpenID Connect) is the only authentication method
  for the MVP: one "Continue with Google" flow for registration and login. No
  local passwords. Authorization Code Flow with **PKCE**, **state** and
  **nonce**; ID tokens verified **server-side**; users identified by Google's
  stable **`sub`**; identity, role and status stored in PostgreSQL; Google
  passwords never seen or stored; Google tokens never exposed to React.
- **R-11** The application creates its **own server-side session** in a
  `Secure`, `HttpOnly`, `SameSite` cookie. New accounts get the role `user`;
  nobody can assign themselves `admin`; the first admin is provisioned through
  a controlled command-line procedure. The identity provider sits behind an
  adapter so others can be added later.

### Decision log (owner's decisions, 2026-11-28)

| # | Decision |
|---|---|
| D-1 | **Pending submissions** may be **withdrawn**, **corrected** and **resubmitted** for Admin review. Every correction returns the submission to `pending`. |
| D-2 | **Changes to published works** require a new moderated **change request** (a submission of kind `change`); published records are never edited directly by Registered Users. |
| D-3 | **Guests may see published file metadata** (format, size, licence) but cannot download files stored on our server. Registered Users and Admins may download published files. |
| D-4 | Google Sign-In uses the maintained OIDC library **`openid-client`** (new runtime dependency, approved; pinned and verified before installation like every package). |
| D-5 | **`POST /works` is Admin-only.** Registered Users submit through the submissions API. |
| D-6 | **Rejected** (and withdrawn) quarantine files are **deleted after 30 days**. |
| D-7 | **MVP uploads: PDF only, maximum 20 MB.** |
| D-8 | **Malware scanning is required before file approval. If scanning is unavailable or fails, the system fails closed:** the file cannot be approved (and no inspection link is issued). |
| D-9 | **Public registration** through Google is allowed (any Google account with `email_verified = true`). |
| D-10 | **Server-side sessions expire after 7 days** and support **immediate revocation**. |
| D-11 | An appropriate **Admin MFA solution is required before public launch** (pre-launch requirement P-1). |
| D-12 | **Published catalogue records are preserved when accounts are deleted**, subject to privacy, attribution and copyright obligations. Account deletion and personal-data handling are defined before launch (pre-launch requirement P-2). |

Still binding from earlier decisions: architecture §11 (licence evidence per
file; a recorded human rights review before a file is published); ADR-0002
(imports write only their own source's rows; imported works cannot be changed
through the API); ADR-0003 (generic `500`, no CORS, JSON only for JSON
endpoints, secrets only in `.env`); source attribution kept in PostgreSQL for
provenance and compliance.

## Design

### 1. Google OIDC sign-in

**Configuration** (`.env`, the secret never committed): `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `OIDC_REDIRECT_URI` (registered exactly in Google Cloud
Console, e.g. `http://localhost:5173/api/v1/auth/google/callback` through the
Vite proxy in development), `APP_BASE_URL`. `openid-client` (D-4) loads
Google's discovery document and JWKS and performs the checks below.

**Flow (backend-driven; the browser never handles Google tokens):**

1. `GET /auth/google/start?returnTo=/works` creates a **login transaction**:
   random `state` (stored hashed), random `nonce`, PKCE `code_verifier` (S256),
   validated `returnTo`, 10-minute expiry, stored in `oidc_login_transactions`
   and referenced by a short-lived `__Host-csmf_oidc` cookie (`HttpOnly`,
   `Secure`, `SameSite=Lax`); answers `302` to Google with
   `scope=openid email profile`, `response_type=code`, `prompt=select_account`.
2. `GET /auth/google/callback?code=…&state=…`:
   - finds the transaction via the cookie, checks `state`, expiry and single
     use, and marks it consumed;
   - exchanges `code` + `code_verifier` + client secret (server to server);
   - verifies the ID token: signature, `iss`, `aud`, `azp`, `exp`/`iat` (at most
     60 s skew), **`nonce`**; refuses `email_verified = false` (D-9);
   - uses **`sub`** as the identity; `email` and `name` are profile data only;
   - discards Google's access token; requests no refresh token;
   - finds or creates the user (role `user`), refuses disabled accounts with
     the same generic message as any other failure, creates the session,
     records the sign-in in `audit_log`, and redirects to `returnTo`.
3. Failures redirect to `/login?error=sign-in-failed` without details; details
   are logged server-side without codes or tokens.

`returnTo` must be a relative path starting with a single `/` (no `//`, no
scheme, no backslash); otherwise `/`.

**Adapter boundary:** core port `IdentityProvider`
(`beginLogin({ returnTo })`, `completeLogin({ callbackParams, transaction })`
returning `{ provider, subject, email, emailVerified, displayName }`); Google
adapter in `src/adapters/google/`; users linked through
`user_identities (provider, subject)`. Accounts are never merged automatically
by email.

### 2. Sessions (D-10)

- Random 32-byte token; only its SHA-256 hash is stored in `sessions`. Cookie:
  `__Host-csmf_session=<token>; HttpOnly; Secure; SameSite=Lax; Path=/` (no
  `Domain`; browsers accept `Secure` on `localhost`/`127.0.0.1`).
- **Lifetime: 7 days** from sign-in (`expires_at`); afterwards the user signs
  in again with Google.
- **Immediate revocation:** every request loads the session and the user row
  (role, status), so revocation, disabling and role changes apply on the next
  request. Logout revokes the session; disabling revokes all the user's
  sessions; role changes rotate them; `POST /auth/logout-all` revokes all of a
  user's sessions; Admins can revoke any user's sessions.
- A new session id at every sign-in (no session fixation).
- `GET /auth/session` returns `{ user: { id, displayName, role } }` or
  `{ user: null }` for the UI only; never used for enforcement.

### 3. CSRF, replay and abuse

- **CSRF:** every state-changing request keeps the ADR-0003 checks (allowed
  `Origin`, `application/json`, or `application/pdf` for the file body; no
  CORS); session cookie `SameSite=Lax`; logout is `POST`; the OIDC callback is
  protected by the one-time `state`.
- **Replay:** single-use, 10-minute login transactions; `nonce` bound to the
  transaction; ID tokens older than 5 minutes refused.
- **Enumeration:** no email/password form; all sign-in failures look the same.
- **Abuse:** rate limits on sign-in endpoints and submissions, kept in
  PostgreSQL (exact numbers: implementation detail I-1).

### 4. Permission checks

- `users.role` is `user` or `admin`; a Guest has no row.
- **One pure core function** decides every protected action:
  `can(actor, action, resource)` in `src/core/access/policy.js` (no I/O,
  default deny). Use cases call it before acting; the web layer only resolves
  the actor from the session.
- Being a **submitter** grants only: seeing that submission's status and
  feedback, and withdrawing, correcting or resubmitting it while it is
  `pending` (D-1). It never grants access to the submitted file (R-7).
- **Admin provisioning:** `npm run user:grant-admin -- --user-id <id>` (or
  `--google-sub <sub>`), run by the operator with database access, for an
  account that has signed in once; recorded in `audit_log`. No admin through
  configuration or the API. The last active admin cannot be demoted or
  disabled.

### 5. Permission matrix

✅ allowed · ❌ denied (`401` for guests; `403`, or `404` where existence must
not be revealed, for others)

| Area | Action | Guest | Registered User | Admin | Basis |
|---|---|---|---|---|---|
| Catalogue | Browse, search, filter published works | ✅ | ✅ | ✅ | R-2 |
| Catalogue | See public work data: metadata, source name, attribution, licensing, `pageUrl`, `sourceRecordId` | ✅ | ✅ | ✅ | R-2, R-3 |
| Catalogue | `GET /sources` (name, kind, homepage, attribution, licence) | ✅ | ✅ | ✅ | R-3 |
| Catalogue | Follow external source links | ✅ | ✅ | ✅ | R-2 |
| Files | See published file metadata (format, size, licence) | ✅ | ✅ | ✅ | D-3 |
| Files | Download a published file from our server | ❌ | ✅ | ✅ | D-3, R-4 |
| Files | Preview / download any quarantined file (own or others') | ❌ | ❌ | inspect only (clean scan required) | R-7, D-8 |
| Submissions | Submit a new work, a file, or a change request for a published work | ❌ | ✅ (always `pending`) | ✅ (same moderation flow) | R-5, R-6, D-2 |
| Submissions | Withdraw / correct / resubmit an own `pending` submission | ❌ | ✅ own | ✅ | D-1 |
| Submissions | Submissions dashboard: status and admin feedback | ❌ | ✅ own | ✅ all | R-8 |
| Catalogue | Create a work directly (`POST /works`, published immediately) | ❌ | ❌ | ✅ | D-5 |
| Catalogue | Edit / hide / restore / delete a published manual work | ❌ | ❌ (change request: D-2) | ✅ | D-2, R-2 |
| Catalogue | Edit / delete an imported work | ❌ | ❌ (change request possible for catalogue corrections, I-6) | ❌ (may `hide` / `restore`) | ADR-0002, R-9 |
| Moderation | View the queue; inspect; approve; reject with feedback | ❌ | ❌ | ✅ | R-6, R-7 |
| Moderation | Record the rights review for a file (§11) | ❌ | ❌ | ✅ | §11 |
| Files | Withdraw a published file (takedown) | ❌ | report only | ✅ | §11 |
| Accounts | Sign in / register with Google | ✅ | — | — | D-9 |
| Accounts | Sign out; view own account; change display name; delete own account | ❌ | ✅ | ✅ (not the last admin) | D-12 |
| Users | List users; disable / enable; change role; revoke sessions | ❌ | ❌ | ✅ (not the last active admin) | R-2, D-10 |
| Users | Grant admin | ❌ | ❌ | command line only | R-11 |
| Operations | Run imports and migrations | ❌ | ❌ | command line only (operator) | architecture v2 |
| Operations | Read the audit log | ❌ | ❌ | ✅ | R-2 |

There is no "my files", "my library" or private-download action for any role
(R-1).

### 6. Data model (migrations, to be written at implementation)

| Table / column | Purpose |
|---|---|
| `users` | `id`, `display_name`, `email` (contact data, not an identifier), `role` (`user`/`admin`), `status` (`active`/`disabled`/`deleted`), `created_at`, `last_login_at` |
| `user_identities` | `provider`, `subject`, `user_id`, `created_at`; unique `(provider, subject)` |
| `sessions` | `id`, `token_hash` (unique), `user_id`, `created_at`, `expires_at` (+7 days), `last_seen_at`, `revoked_at` |
| `oidc_login_transactions` | `id`, `state_hash`, `nonce`, `code_verifier`, `return_to`, `created_at`, `expires_at`, `consumed_at` |
| `auth_rate_limits` | counters per IP and endpoint with time windows |
| `submissions` | `id`, `submitted_by_user_id`, `kind` (`work`/`file`/`change`), `work_id`, `proposed_changes` (for `change`), `status` (`pending`/`approved`/`rejected`/`withdrawn`), `revision` (incremented by each correction), `rights_declaration`, `submitted_at`, `decided_at`, `decided_by_user_id`, `feedback` |
| `submission_files` | `submission_id`, `quarantine_key`, `sha256`, `size_bytes`, `scan_status` (`pending`/`clean`/`infected`/`error`), `scanned_at`, `scanner`, `delete_after` (rejected/withdrawn + 30 days) |
| `works.publication_status` | `published` / `pending` / `hidden`; existing rows and imports: `published` |
| `score_files` (planned in v2) | receives approved files (`origin = 'submission'`, `submission_id`) and imported files |
| `moderation_events` | target, action (`approve`/`reject`/`hide`/`restore`/`withdraw`/`inspect`), admin, reason, time |
| `audit_log` | sign-in, sign-out, session revocations, role and status changes, submissions, scans, inspections, downloads, moderation, account deletion; append-only for the application role |

No Google tokens are stored. Source attribution and licence data stay in
`sources` and the per-file licence evidence.

### 7. Submission lifecycle

```text
 Registered User                                Admin
 ---------------                                -----
 submit (work | file | change)
        |
        v
     pending  <---------------------------------------------.
   |   |    \                                                |
   |   |     correct (new revision; back to pending, D-1)    |
   |   |                                                     |
   |   withdraw --> withdrawn --(resubmit, D-1)--------------'
   |                    | file deleted after 30 days (D-6)
   |
   |  file: malware scan (required; fail closed, D-8)
   |  admin: inspect (clean scan only), rights review (§11)
   v
 approve ------------------> published (work created/updated; file moved to
   |                          scores/ and downloadable by Registered Users)
   |                              |
 reject (feedback required)       | hide / withdraw (takedown)
   v                              v
 rejected                     hidden / withdrawn
   | file deleted after 30 days (D-6)
   | a new submission may be made
```

- **Every** user submission needs explicit Admin approval (R-6).
- A **change request** (D-2) is applied to the published work only when an
  Admin approves it; until then the published record is unchanged.
- The submitter sees each state change and the feedback in the dashboard
  (R-8), nothing else.
- Imported works are always `published` and are not moderated (R-9).

### 8. Files: submission, scanning, inspection and download

External **source** links are public (R-3). **Files stored on our server** are
reachable only through authorized downloads, and only once published.

- **Submitting:** `POST /submissions` (JSON: kind, work data or work id, for
  files the declared licence and the rights declaration), then
  `PUT /submissions/{submissionId}/file` with `Content-Type: application/pdf`
  and the raw body (no multipart parser). **PDF only, at most 20 MB** (D-7):
  the content must start with `%PDF-`; the size is enforced while streaming
  (`413`); SHA-256 is computed while streaming; encrypted PDFs and PDFs with
  JavaScript or embedded files are rejected; the original file name is
  sanitised and used only as the later download name. The file is stored at
  `quarantine/<uuid>.pdf` in the private bucket.
- **Malware scanning (D-8):** every file is scanned by a scanner adapter (port
  `MalwareScanner`; product: implementation detail I-2). `scan_status` must be
  `clean` before an inspection link is issued or the file can be approved.
  `infected` files are rejected automatically with feedback and deleted;
  `error` or an unavailable scanner keeps the file blocked (**fail closed**)
  and is shown to Admins.
- **Admin inspection (R-7):** `GET /admin/submissions/{id}/file` returns `303`
  to a signed URL valid for 60 s, always `Content-Disposition: attachment`
  (never rendered inline on the application's origin), with
  `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; each
  inspection is recorded.
- **No submitter access (R-7):** no endpoint returns a quarantined file, its
  key or a link to the submitter; the dashboard (`GET /account/submissions`)
  contains status, dates and feedback only.
- **Approval** requires a clean scan and, for files, the recorded rights review
  (§11); it moves the file to `scores/<uuid>.pdf` and publishes it.
- **Deletion (D-6):** rejected and withdrawn quarantine files are deleted 30
  days after the decision by a scheduled cleanup; the submission record and
  feedback remain.
- **Published files:** guests see their metadata (format, size, licence; D-3).
  `GET /files/{fileId}/download` (Registered Users and Admins) checks
  `can()` and answers `303` to a 60-second signed URL with
  `Content-Disposition: attachment`; guests get `401`. Storage keys never
  appear in JSON. Takedown sets a file to `withdrawn`; no new links are issued.
- **Logs** never contain cookies, ID tokens, authorization codes or signed URLs.

### 9. Licensing and attribution

- Source names, attribution, licence information and source links are public
  and shown with every work, as today.
- Before public launch each source's terms (IMSLP, OpenScore Lieder) are
  checked again; `attribution` and `metadataLicence` carry what they require.
- Submitted files follow architecture §11: the submitter's rights declaration
  is evidence but does not replace the Admin's rights review, which is required
  for approval. Notice-and-action duties for user-submitted content (e.g. the
  EU Digital Services Act) and country rules are confirmed with a qualified
  adviser before launch (P-3). This ADR is not legal advice.

### 10. API contract changes (to be made in `openapi.yaml` before implementation)

| Change | Kind |
|---|---|
| `securitySchemes.sessionCookie` (cookie `__Host-csmf_session`); per-operation `security` | additive |
| `401` (`authentication-required`) and `403` (`insufficient-role`) Problem responses | additive |
| `GET /auth/google/start`, `GET /auth/google/callback` (`302`), `GET /auth/session`, `POST /auth/logout`, `POST /auth/logout-all` | new |
| `GET /account`, `PATCH /account` (display name), `DELETE /account` | new |
| `POST /submissions`; `PATCH /submissions/{id}` (correct, D-1); `POST /submissions/{id}/withdraw`; `POST /submissions/{id}/resubmit`; `PUT /submissions/{id}/file`; `GET /account/submissions` (status and feedback only) | new |
| `POST /works` | **behaviour change: Admin-only** (D-5) |
| `GET /admin/submissions`, `GET /admin/submissions/{id}`, `GET /admin/submissions/{id}/file` (`303`, clean scan only), `POST /admin/submissions/{id}/approve`, `POST /admin/submissions/{id}/reject` | new |
| `PATCH` works, `POST …/hide`, `POST …/restore` (Admin) | new |
| `GET /works/{workId}/files` (public metadata of published files, D-3), `GET /files/{fileId}/download` (`303`, Registered Users and Admins) | new |
| `/admin/users` (list, status, role, revoke sessions), `GET /admin/audit-log` | new |

**Unchanged:** `GET /works`, `GET /works/{workId}` and `GET /sources` stay
anonymous, list published works only and return the same fields for every role
(`source`, `pageUrl`, `sourceRecordId`, `attribution`, `homepageUrl`).
Responses that differ by user carry `Cache-Control: private, no-store`.
`API_WRITES_ENABLED` stays as a global kill switch.

### 11. Backward compatibility

- The 10 IMSLP works and 2 import runs keep their ids and data; they become
  `publication_status = 'published'` (R-9). The IMSLP import runs from the
  command line, is not subject to API roles and writes only `published` IMSLP
  rows.
- Anonymous read clients, including today's frontend, keep working unchanged.
- `POST /works` without an Admin session returns `401`/`403` (D-5).
- The frontend adds "Continue with Google", an account page, the submission
  form, the submissions dashboard and an Admin moderation area; enforcement
  stays server-side.
- Demo mode and ADR-0003's local defaults are unaffected.

## Acceptance criteria

| # | Criterion |
|---|---|
| A1 | Guests get `401` on every submission, download, account and admin endpoint; Registered Users get `403` on admin endpoints and on `POST /works`. |
| A2 | Public `GET` responses are identical for guests and signed-in users, keep the current contract fields (source names, attribution and links included) and contain **published** works only. |
| A3 | Guests see published file metadata (format, size, licence) but cannot download any file (`401`). |
| A4 | `can()` table test: role × action × submitter; unknown actions denied. |
| A5 | A submitter cannot preview or download their own pending, rejected or withdrawn file through any endpoint; the dashboard contains no file URL, storage key or download link. |
| A6 | Nothing submitted is visible in `GET /works`, downloadable or counted in public totals before an Admin approves it; a change request leaves the published record unchanged until approved. |
| A7 | Withdraw, correct and resubmit work only while `pending` (resubmit after withdrawal); each correction increments the revision and keeps the status `pending`. |
| A8 | Files that are not PDF, larger than 20 MB, encrypted, or contain JavaScript or embedded files are rejected. |
| A9 | Malware scanning fails closed: with the scanner unavailable or returning an error, neither inspection nor approval is possible; an infected file is rejected and deleted. |
| A10 | Approval without a clean scan or without a recorded rights review is refused; rejection without feedback is refused. |
| A11 | Rejected and withdrawn quarantine files are deleted 30 days after the decision; submission records and feedback remain. |
| A12 | Admin inspection returns a 60 s signed URL with `Content-Disposition: attachment`; each inspection is in `audit_log`. |
| A13 | OIDC (`openid-client`): wrong, missing or reused `state`; wrong `nonce`; wrong `aud`/`iss`; expired or unsigned ID token; `email_verified = false`; replayed callback: all rejected. `returnTo` cannot redirect off-site. |
| A14 | Identity by `sub`: a changed Google email signs into the same account; a different `sub` with the same email does not. |
| A15 | Sessions expire 7 days after sign-in; logout, revocation, disabling and role changes take effect on the next request. |
| A16 | Session cookie flags as specified; only the token hash is stored; no Google tokens are stored or sent to the browser. |
| A17 | State-changing requests without an allowed `Origin` or with the wrong media type are refused; no CORS headers. |
| A18 | Logs contain no cookies, tokens, authorization codes or signed URLs. |
| A19 | The last active admin cannot be demoted or disabled; no API path grants `admin`. |
| A20 | Deleting an account keeps its published catalogue records (without personal data, per P-2), removes its sessions and pending submissions, and deletes their quarantine files. |
| A21 | Existing import, migration and API tests still pass; the 10 imported works are unchanged apart from the new columns and remain published. |
| A22 | Architecture test: `src/core/` imports nothing outside `src/core/`; only the Google adapter knows Google; only the scanner adapter knows the scanner. |

## Pre-launch requirements

These must be completed before the application is reachable by the public
(in addition to the TLS and hosting ADR required by ADR-0003):

- **P-1 Admin MFA (D-11):** an appropriate MFA solution for Admin accounts
  (for example enforced Google 2-Step Verification for admin accounts in a
  managed Google Workspace, or an application-level second factor for admin
  actions), documented and tested.
- **P-2 Account deletion and personal data (D-12):** what is deleted, what is
  anonymised in published records (e.g. submitter name), how attribution and
  copyright obligations are met, retention periods for `audit_log`, sessions
  and submission records, and how users can request their data. Documented in
  a privacy notice.
- **P-3 Legal review:** source terms (attribution, reuse), copyright rules for
  user-submitted files in the target countries, and notice-and-action duties
  for hosted content.
- **P-4 Malware scanning in production (D-8):** the chosen scanner deployed
  and monitored; fail-closed behaviour verified.

## Remaining implementation details

Not policy decisions; settled during implementation and recorded in the code
and tests:

| ID | Detail |
|---|---|
| I-1 | Exact rate limits for sign-in and submissions, and a daily submission limit per user. |
| I-2 | Malware scanner product and deployment (e.g. ClamAV locally or a hosted scanner) behind the `MalwareScanner` port. |
| I-3 | Signed-URL redirect (planned above) vs streaming through Express, if the storage provider makes signed URLs impractical. |
| I-4 | Admin session lifetime shorter than 7 days, if P-1's MFA solution calls for it. |
| I-5 | Format and validation of `proposed_changes` for change requests (D-2). |
| I-6 | Whether change requests may target imported works (as corrections an Admin applies outside the import) or only manual works; imported data itself is never edited by the API (ADR-0002). |

## Consequences

- Reading the catalogue stays fully public and unchanged; accounts are needed
  only to propose content, to download published files, and to administer.
- Nothing becomes public without an Admin's explicit decision; there is no
  personal storage to secure, quota or back up.
- Admins carry the moderation, scanning follow-up and rights-review workload.
- Protected actions are decided in one place (`can()`) and declared in the
  contract; React only reflects them.
- No passwords to store or reset; Google becomes a runtime dependency for
  sign-in (during an outage existing sessions keep working).
- New runtime dependency `openid-client`; a malware scanner as infrastructure;
  new tables, migrations, endpoints and an admin CLI.

## Alternatives considered

- **Personal file library / private uploads:** rejected; the product is a
  shared catalogue (R-1).
- **Immediate publication for registered or trusted users:** rejected (R-6).
- **Submitters can preview their quarantined files:** rejected (R-7); it would
  turn quarantine into private storage.
- **Approval without malware scanning, or fail-open scanning:** rejected (D-8).
- **Local passwords:** not part of the MVP.
- **Hand-written OIDC verification:** rejected in favour of `openid-client`
  (D-4).
- **JWT in `localStorage` or Google tokens in React:** exposed to XSS, hard to
  revoke; rejected.
- **Hiding source names or links from guests:** considered in earlier drafts;
  the owner decided the whole public catalogue, including source names and
  links, is visible to guests.
- **Hiding actions only in React:** insufficient; enforcement is server-side
  (R-4).
