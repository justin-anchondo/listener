# Build Plan

Companion to SPEC.md. Revised 2026-12-14.

## 1. Architecture

One TypeScript codebase: a Next.js app that serves both the iPhone capture screen and the dashboard. Audio goes straight from the phone to the transcription vendor. Only text reaches the Listener server.

```mermaid
flowchart TD
    P[iPhone web app<br/>mic capture, live view] -- audio over WSS<br/>short lived token --> DG[Deepgram streaming STT]
    DG -- interim and final text --> P
    P -- final segments, text only --> API[Next.js server routes<br/>Vercel]
    API -- token request --> DG
    API --> POL[src/lib/policy<br/>scoping, retention, redaction]
    API --> CRY[src/lib/crypto<br/>per client keys]
    API --> CL[Claude API<br/>live assist and post meeting]
    CRY --> DB[(Supabase Postgres<br/>RLS, encrypted fields)]
    CRON[Daily purge job] --> DB
    DB --> UI[Dashboard<br/>any browser]
```

| Component | Choice | Why |
| --- | --- | --- |
| Language | TypeScript everywhere | One language for phone UI, server, and tests |
| App | Next.js (App Router), installable as a web app | No App Store, no Mac, no install on managed computers |
| Native fallback | Capacitor wrapping the same app | Only if Phase 1 shows the web app cannot hold the mic (section 4) |
| Transcription | Deepgram Nova-3 streaming, diarization on, `mip_opt_out=true` | Low latency, browser WebSocket, temporary tokens |
| Live assistant | Claude, fast model (config `models.live`) | Speed matters more than depth during a call |
| Post meeting | Claude, stronger model (config `models.post`) | Quality of summary, action items, feedback |
| Database | Supabase Postgres, private `listener` schema, row level security | Managed Postgres. Supabase's REST API only publishes `public`, so nothing here is exposed through it |
| Auth | Passkeys via SimpleWebAuthn, signed session cookie, sign up disabled | Face ID login, single owner. Supabase Auth passkeys were still experimental (May 2026) |
| Encryption | Node `crypto`, AES-256-GCM, envelope keys | No extra vendor; per client keys allow crypto shredding |
| Scheduled jobs | Vercel Cron calling a protected route | Daily purge |
| Hosting | Vercel (app), Supabase (database) | Managed, low maintenance |
| Tests | Vitest (unit), Playwright (browser flows) | Policy functions get unit tests (CLAUDE.md rule 4) |
| UI | Tailwind CSS v4 with shadcn style tokens (21st.dev "Modern Minimal"), 21st.dev components: Segmented Control (affectUI), Drawer (wensity, on Base UI), Sliding Icon Theme Switch (bundui); recording pill styled after Tweenly AI Recorder; lucide icons; motion | Clean phone first UI (design A), light and dark mode remembered per device in a cookie |

### Recall without a vector database

The first version does not use embeddings. One owner's data for a single client is small enough to fit in the model's context: the project brief, open action items, recent summaries, and key quotes. With prompt caching, this is fast and cheap. It also avoids storing embeddings, which are not encrypted and can leak the text they came from. Embeddings are reconsidered only when a client's data exceeds the `recall.max_context_tokens` budget in config.

## 2. Repository Layout

```
src/
  app/                 Next.js routes (capture screen, dashboard, API routes)
  lib/
    policy/            Pure functions: scoping, retention, redaction. Unit tested.
    crypto/            Envelope encryption, per client data keys. Unit tested.
    db/                Data access layer. Every function takes client_id.
    stt/               Deepgram token issue (server), stream client (browser)
    assist/            Prompts and calls for live assist, recall, post meeting
    config.ts          Loads and validates config.yaml (zod)
supabase/
  migrations/          SQL schema and RLS policies (Supabase only hosts it)
db/migrations/         Plain SQL migrations, applied with `npm run db:migrate` or the SQL editor
tests/
  unit/                Vitest
  db/                  Vitest against a real Postgres (TEST_DATABASE_URL)
config.yaml            All parameters (CLAUDE.md rule 6)
```

## 3. Data Model

Encrypted columns end in `_enc` and hold `nonce || ciphertext || tag`, base64.

| Table | Key columns | Retention |
| --- | --- | --- |
| clients | id, name_enc, wrapped_dek, created_at | Until deleted |
| projects | id, client_id, name_enc, brief_enc, status | Until deleted |
| meetings | id, client_id, project_id, template, started_at, ended_at, speaker_map_enc | Until deleted |
| transcript_segments | id, client_id, meeting_id, seq, speaker, start_ms, end_ms, text_enc, expires_at | 30 days (config) |
| suggestion_cards | id, client_id, meeting_id, kind, body_enc, pinned, expires_at | With transcript unless pinned |
| summaries | id, client_id, meeting_id, version, source, model, content_enc (summary, decisions, quotes, feedback, talk stats as one encrypted JSON), tags, created_at. Append only: the app role can't update or delete | Until deleted |
| action_items | id, client_id, project_id, meeting_id, title_enc, owner_enc, due_date, status, snoozed_until, source_quote_enc, source_ms, edited, created_at, closed_at | Until deleted |
| brief_amendments | id, client_id, project_id, meeting_id, source (meeting or owner), text_enc, created_at, dismissed_at. The app role can insert and change only dismissed_at | Until deleted |
| passkeys | id, public_key, counter, transports, created_at, last_used_at | Until removed |
| audit_log | id, at, event, client_id, object_id, count | 365 days (config) |

Client portal (SPEC 6.7, migration `0010_portal`): `clients.portal_slug_enc` (encrypted).

Indexes on `(client_id, ...)` for every table and on `transcript_segments.expires_at`.

Wrapped data keys are stored in `clients.wrapped_dek`. The master key that unwraps them is the `LISTENER_MASTER_KEY` environment variable on Vercel and never in the database, so a database dump alone is unreadable. Each ciphertext is bound to its client, column, and row, so it can't be copied into another row or client.

Isolation is enforced three ways:

1. The app connects as `listener_app`, which cannot bypass row level security or change the schema.
2. Every transaction sets `app.client_id` (or the `directory` or `auth` scope), and policies only show rows for that scope.
3. Composite foreign keys (`project_id, client_id`) make it impossible for a meeting or segment to reference another client's project or meeting.

The daily purge is a `security definer` function that can only delete expired segments and old audit rows.

## 4. Known Risk: iOS Microphone in a Web App

WebKit bug reports show that microphone capture in iOS web apps can stop when the app is backgrounded, when Control Center opens, after a phone call interrupts audio, or in some versions only when launched from the Home Screen rather than from Safari. Because the phone is docked and the app stays in the foreground with the screen awake, most of these are avoidable, but this must be proven before anything else is built.

Phase 1 tests both launch modes (Safari tab and Home Screen). If neither holds a 60 minute call, the app is wrapped with Capacitor and a native audio plugin before Phase 2. That is a decision gate, not a silent switch: stop and report.

## 5. Phases

Each phase ends with its Done criteria met, a summary, and a stop (CLAUDE.md rule 10).

### Phase 1: Capture spike

Goal: prove the phone can hold a live transcription stream for a full call.

- Next.js and TypeScript scaffold, Vitest, Playwright, config loader with schema validation.
- Server route that issues a Deepgram temporary token. The phone never sees the API key.
- Interim access gate: one long passphrase (`LISTENER_ACCESS_CODE`) unlocks a signed, expiring cookie, so nobody else can spend Deepgram credit through the token route. Replaced by passkeys in Phase 2.
- Capture screen: start and stop, mic stream to Deepgram, live transcript with speaker labels, wake lock, recording indicator, elapsed time.
- Reconnect on socket drop with a new token. Silence and stall detection with an on screen alert.
- Nothing is stored. Transcript lives in page memory only.
- Diagnostics panel showing latency, reconnect count, and audio level (no content logged).

Done when:

- Unit tests pass for the config loader and the token route (key never in the response).
- A 60 minute docked call in Safari tab mode holds without manual intervention, or recovers within `capture.stall_alert_seconds`.
- The same test is run in Home Screen mode and the result recorded in `docs/phase1-results.md`.
- Measured speech to final text latency is under `capture.target_latency_ms` on Wi-Fi.

### Phase 2: Secure data foundation

Status: built 2026-11-03. Awaiting deployment.

- Postgres schema in `db/migrations`, RLS policies, restricted app role.
- Passkey sign in, sign up disabled, idle session timeout. The access code only enrolls the first passkey.
- `src/lib/crypto`: data key generation, wrap and unwrap, field encrypt and decrypt. Tests include tamper detection and wrong key rejection.
- `src/lib/policy`: `assertClientScope`, `computeExpiresAt`, `redact`, `isPurgeable`. Tests for each.
- Clients and projects CRUD.
- Start meeting with client and project selection. Final segments saved encrypted with `expires_at`.
- Daily purge job and its audit count.
- Logger that runs `redact` on everything.

Done when: every policy and crypto function has tests, a test proves a query without `client_id` fails, a test proves expired segments are purged, and a grep based test proves no logger call receives raw transcript fields.

### Phase 3: Post meeting outputs and dashboard

Status: built 2026-11-04. Awaiting deployment (migration `0002_summaries`, `ANTHROPIC_API_KEY`).


- End meeting pipeline: summary, decisions, action items, key quotes, feedback, tags, using structured output validated with zod.
- Review and edit screen. Edits create a new summary version.
- Speaker mapping, with "Me" used for talk time ratio.
- Dashboard: client and project views, meeting detail with transcript expiry label, consolidated open items.

Done when: outputs are ready within `assist.post_meeting_timeout_seconds` on a 60 minute transcript, action item schema validation has tests, and a test proves the open items view never calls the model.

### Phase 4: Live assistant and recall

Status: built 2026-11-04. Awaiting deployment (migration `0005_live_suggestions`) and the manual latency check on a real call.

- Project brief editor and templates (starting types from `config.yaml`, editable in the app; done early).
- Live loop on `assist.live_interval_seconds` plus triggers (question to owner, commitment or date mentioned, brief open question mentioned).
- Suggestion cards with dismiss and pin.
- Recall box: answers from the current client's data only, with citations, and "not found" when absent.
- Prompt caching for the client context block.
- Refined 2026-12-14 at the owner's request: client history (other projects, key quotes) in the live context, dated "Remember" answers to questions, a question to ask during lulls, and a cap on unprompted tips (SPEC 4.1).

Done when: a test proves a recall prompt for client A contains no data from client B, trigger detection has unit tests, and live suggestions appear within `assist.live_max_latency_ms` of a trigger in a manual test.

### Phase 4b: Client portal link (SPEC 6.7)

Status: built 2026-12-14, at the owner's request. Needs migration `0010_portal` and `LISTENER_PORTAL_SECRET` on Vercel (the same secret as the portal's).

- `src/lib/policy/portal.ts`: what the portal may read, request signature check, slug and range checks. Unit tested.
- `GET /api/portal/feed`: signed, read only, one linked client's ended meetings in a date range.
- Client details: link to a portal client, or unlink.

Done when: tests prove transcript, quotes, feedback, stats, and action items never appear in a response, unsigned or stale requests are refused, unlinked clients return nothing, and reads are audited with counts only.

### Phase 4c: Computer microphone mode (SPEC 3.6)

Status: specified 2026-12-14, at the owner's request. Not built.

- A "Record from this computer" path on desktop browsers, reusing the phone's capture session, token route, uploader, and live assist. Desktop no longer always redirects to the follow view.
- Echo cancellation forced off in this mode; a pre start note that headphones mean only the owner is heard.
- Clear handling of blocked microphone permission on managed computers.

Done when: a desktop browser records a meeting end to end with the same storage and scoping tests passing, a test proves the computer path requests microphone only (no screen or tab capture), and a manual test on a speaker call shows both sides transcribed.

### Phase 5: Reminders and workflows

Not started until SPEC section 8 is expanded into a full section.

## 6. Hosting Notes

- Vercel project with environment variables: `DEEPGRAM_API_KEY`, `LISTENER_ACCESS_CODE`, `LISTENER_MASTER_KEY`, `DATABASE_URL` (as `listener_app`), `CRON_SECRET`, and optionally `LISTENER_ORIGIN` and `LISTENER_PORTAL_SECRET` (SPEC 6.7). No database service key is used anywhere.
- Supabase backups: record the plan's backup retention here once the project is created. Effective transcript life is the transcript retention plus this period. Backups hold wrapped data keys, so a deleted client's data stays recoverable from a backup (with the master key) until that backup expires.
- Database and functions in the same region: Supabase runs in us-west-2 (Oregon), and vercel.json pins functions to pdx1 (Portland) so each query is a short hop. Connect through the transaction pooler as `listener_app`. Apply `db/migrations` with the SQL editor or `npm run db:migrate`.
- Confirm before production: Deepgram retention terms with `mip_opt_out=true` (opting out removes Deepgram's model improvement discount), Anthropic API data retention terms, and Supabase and Vercel data processing terms.

## 7. Cost Notes

Rough drivers, to be measured in Phase 1 and 3 rather than assumed: Deepgram streaming minutes, Claude tokens for live assist (the largest variable, controlled by `assist.live_interval_seconds`), Claude tokens for post meeting, and Supabase and Vercel plans.
