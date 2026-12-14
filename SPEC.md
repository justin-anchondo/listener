# Listener: Private Meeting Scribe (Spec)

Revised 2026-12-14 (section 6.7: client portal link, approved by the owner)

## Mission

Listener is a private, always on scribe for one person's virtual meetings. It listens through an iPhone docked next to the desk speaker (or, when the phone isn't suitable, the computer's own microphone in a browser), transcribes live, suggests talking points during the call, recalls what was said in past meetings with the same client, and, after the call, produces feedback, a summary, and tracked action items.

Every meeting belongs to exactly one client and one project, chosen before or during the call. Each client's data is a fully separate data set.

Confidentiality outranks convenience. When a feature and the security rules in section 6 conflict, the security rule wins.

## 1. Scope

### In scope

- One user (the owner). No teams or sharing.
- Audio comes only from a device microphone. Normally that is the iPhone, docked next to the computer speaker so it hears both sides of a virtual call. The owner can instead record from the computer's microphone in a signed in browser (section 3.6), for example to keep incoming phone calls from interrupting the recording.
- An iPhone web app for capture and live help, and the same app in any browser for review and the dashboard. Nothing is installed on computers the owner does not manage.

### Out of scope

- Meeting bots, calendar bots, or anything that joins a call as a participant.
- Capturing system or tab audio from a computer (screen or tab sharing, loopback devices). Computer capture uses the microphone only.
- Recording cellular calls.
- Storing audio.
- Multi user accounts, or exports to third parties. The owner's own client portal may read linked clients' meetings (section 6.7).

## 2. Concepts

| Concept | Meaning |
| --- | --- |
| Client | An organization or person the owner works for. The top level boundary for data separation and encryption. |
| Project | A body of work under one client. Every meeting belongs to one project. |
| Meeting | One recording session, with a start, an end, a project, and an optional template. |
| Template | A meeting type such as discovery, status update, or sales call. Sets what the live assistant watches for and how the summary is structured. |
| Project brief | Short owner written context for a project: goals, stakeholders, sensitivities, open questions. Fed to the live assistant. |
| Transcript segment | A finalized chunk of transcribed speech with speaker label and timestamps. Short lived (section 5). |
| Summary | Post meeting output: summary, decisions, key quotes, feedback, tags. Long lived. |
| Action item | A commitment from a meeting: what, owner, due date, status, source quote, timestamp. Long lived. |

## 3. Capture and Live Transcription

### 3.1 Starting a meeting

- The owner picks a client and project (the most recent one is preselected) and optionally a template, then taps Start.
- Recording cannot start without a project. If the owner needs to start fast, they may pick an "Unsorted" project under a client and reassign it later. Reassignment between clients re-encrypts the data under the new client's key.

### 3.2 Audio path

- The recording device (the phone, or a computer in microphone mode, section 3.6) captures microphone audio and streams it directly to the transcription vendor over an encrypted WebSocket, using a short lived token issued by the Listener server.
- Audio never passes through or is stored by the Listener server.
- The transcription vendor's model improvement or training program is opted out on every request.

### 3.3 Live transcript

- Interim and final results stream back to the recording device with speaker labels.
- Final segments are sent to the server as text, encrypted, and stored with an expiry (section 5).
- Target latency from speech to a visible final segment: under 1.5 seconds on a normal connection.
- The screen stays awake while recording. The app shows an obvious recording indicator and elapsed time.

### 3.4 Resilience

- If the WebSocket drops, the app reconnects automatically with a new token and marks the gap in the transcript.
- If the microphone stops delivering audio (for example after an iOS interruption such as a phone call), the app detects it at the stream level within `capture.stall_alert_seconds`, shows an on screen alert, and marks the gap in the transcript.
- The app then tries to resume on its own: at once when the page becomes visible again or the audio session comes back, and otherwise on the `capture.auto_resume_backoff_ms` schedule, up to `capture.auto_resume_max_attempts` attempts, each abandoned after `capture.auto_resume_timeout_ms`. Attempts only count while the page is visible. If they are used up, the alert offers one tap to resume. Audio during the interruption is lost and cannot be recovered.
- Transcript segments not yet sent to the server are buffered in memory only and flushed on reconnect. They are not written to local storage.

### 3.5 Speakers

- The vendor's diarization labels speakers as Speaker 0, Speaker 1, and so on.
- After the meeting, the owner can map labels to names. "Me" is a reserved label for the owner, used by the feedback step.
- Speaker labels are per meeting only. Listener never creates, stores, or requests voiceprints or any other biometric identifier, and never recognizes speakers across meetings by voice. Name mapping is manual.

### 3.6 Computer microphone mode

- A signed in computer browser can record a meeting itself, using the computer's microphone, instead of the phone. This avoids phone call interruptions and the need to dock the phone.
- It works only when the call plays through the computer's speakers, so the microphone hears both sides. With headphones it hears only the owner; the capture screen says so before recording starts.
- The audio path, token, transcript handling, encryption, retention, and client scoping are the same as on the phone (sections 3.2 to 3.4, 5, 6). Audio goes only to the transcription vendor and is never stored. Only short lived transcription tokens reach the browser.
- The browser's echo cancellation stays off in this mode, or it may remove the other side of the call. Other mic processing follows `capture` in config.
- Only one device records a meeting at a time. A phone or second browser can follow it through the live view (4.5).
- Microphone only: no screen, tab, or system audio capture (section 1). Nothing is installed on the computer; it is the same web app.
- Some managed computers block microphone access for websites. The app shows the browser's error and suggests the phone instead.

## 4. Assistance

### 4.1 Live talking points

- During the meeting the live assistant reads the rolling transcript, the project brief, the template, open action items for the project, and the client's history: recent summaries for the project (with main points, decisions, and key quotes) and the latest summaries from the same client's other projects. All of it is one client's data (section 6).
- Its main job is memory: connecting what is said now to what the client said, decided, asked for, or was promised before. A card that draws on an earlier meeting ends with that meeting's date. If the history doesn't hold an answer, it shows nothing rather than guessing.
- It checks on a fixed cadence (config) and right away when a trigger fires: a question directed at the owner or about shared history ("what did we agree", "last time"), a mention of a deadline or commitment, a topic in the project brief's open questions, or a lull.
- Question: the assistant looks for the answer in the client's history and, if it finds one, shows a "Remember" card with the fact and its date. A question can start a check `assist.live_question_gap_seconds` after the last one.
- Lull: when no new line has arrived for `assist.live_lull_seconds`, after at least `assist.live_lull_min_lines` lines of talk since the last lull, it suggests one specific question to ask: an open brief question not yet covered, a follow up on an earlier meeting, or a next step. One quiet stretch asks once.
- Fewer, better tips: unprompted cards (regular checks, commitments, brief topics) are capped at `assist.live_unprompted_max` per `assist.live_unprompted_window_minutes`; answers to questions and lull questions are not capped. Each check returns at most `assist.live_max_suggestions` cards, and most return none.
- Suggestions appear as cards that can be dismissed or pinned. Pinned cards are kept with the summary.
- Each check sends the recent transcript window (config `assist.live_transcript_window_minutes`) with the cached client context; triggers and lulls are detected on the recording device from finalized lines, and other triggers can't start a check sooner than `assist.live_min_gap_seconds` after the last one. Only one check runs at a time. Live tips are off by default and turned on per meeting, before or during the call.

### 4.2 Live recall

- The owner can type or tap a question during the meeting ("what did we agree on pricing last time?").
- Recall searches only the current client's data: summaries, action items, project briefs, and transcripts still inside the retention window.
- Answers cite the meeting and date they came from. If the answer is not in the data, the assistant says so rather than guessing.

### 4.5 Second screen (desktop live view)

- When the phone records, a signed in desktop browser can follow the meeting: transcript, live tips, and Ask, side by side. (A computer can also be the recording device itself, section 3.6; then the phone, or another browser, can follow instead.)
- The desktop reads only what the phone already saves (transcript segments and live cards) through the same client scoped routes, polling on `assist.follow_poll_seconds`. Live tips on or off is stored on the meeting, so either screen can switch it; the recording device runs the checks.
- Finding the running meeting uses the recent meetings view (client and project names and times only).
- Desktop alerts for new tips are off by default and opt in per browser; the owner is told they can appear on a shared screen.
- Desktop sign in uses the owner's existing passkey through the browser's "use a phone" option, or, where Bluetooth is blocked, approval from the signed in phone (6.1).

### 4.3 Post meeting outputs

Generated when the owner taps End, in this order:

1. Summary: purpose, main points, decisions.
2. Action items: each with what, owner (me, them, or a named person), due date if stated, source quote, and timestamp.
3. Key quotes: short verbatim excerpts worth keeping after the transcript expires. Commitments, numbers, and dates are prioritized.
4. Feedback for the owner: talk time ratio, questions asked versus answered, commitments made, agenda items or brief questions not covered, and two or three concrete suggestions for next time.
5. Tags: from a controlled list plus up to a few free form tags.

Outputs are saved as soon as they are generated, and the owner can edit them at any time. Each edit or regeneration is saved as a new version; earlier versions are kept. Regenerating keeps action items the owner has completed or edited.

### 4.4 Project brief and amendments

- Each project has a brief written by the owner: goals, stakeholders, sensitivities, open questions. Summaries and the live assistant read it.
- After each meeting the model proposes brief updates: new lasting facts such as decisions, scope or timeline changes, budget, stakeholders, constraints, and risks. They are saved as dated amendments linked to the meeting. Facts already in the brief or its amendments, or previously dismissed, are not added again.
- The original brief is never changed automatically. Only the owner edits it.
- The owner can add notes as amendments, and dismiss or restore any amendment. Amendment text can't be edited, so the history stays intact. Regenerating a meeting's summary replaces that meeting's amendments except ones the owner dismissed.
- Prompts receive the brief plus the most recent active amendments (config `assist.brief_amendments_in_prompt`).

### 4.6 Learning from feedback

- Deleting a task offers one-tap reasons (not mine, not a task, too vague, duplicate); dismissing a live tip offers not useful, already knew, wrong. Reasons are optional and come from a fixed list (`src/lib/policy/feedback.ts`), never free text.
- Completing or editing a task, and pinning a tip, count as keeping it.
- Each feedback row belongs to one client and holds the item text encrypted with that client's key. That client's next summaries and live tips get its recent removed and kept examples (config `learning.examples_in_prompt`) in an `<owner_preferences>` block.
- General habits across clients come only from counts of reasons (a security definer function that returns signal, reason, and count, never text). A reason shows up in prompts once it reaches `learning.min_count_for_habit`.

## 5. Data Retention

| Data | Retention | Notes |
| --- | --- | --- |
| Audio | Never stored | Section 3.2 |
| Transcript segments | 30 days from meeting end (config) | Hard deleted by a scheduled purge job |
| Summaries, key quotes, feedback, tags | Kept until the owner deletes them | Encrypted |
| Action items | Kept until the owner deletes them | Encrypted text, plaintext status and dates |
| Project briefs and amendments | Kept until the owner deletes them | Encrypted; amendment text is write once |
| Live suggestion cards | Deleted with the transcript, except pinned cards | Pinned cards follow the summary |
| Task feedback (section 4.6) | 180 days (config `learning.task_feedback_days`) | Encrypted text, fixed reason |
| Tip feedback (section 4.6) | 30 days (config `learning.tip_feedback_days`) | Encrypted text, fixed reason |
| Audit log | 365 days (config) | Ids and event types only, no content |

Rules:

- Every transcript segment is stored with an `expires_at` computed at write time from config.
- The purge job runs daily and hard deletes every expired row. It writes a count only to the audit log.
- The owner can delete a meeting, a project, or a whole client at any time. Deleting a client deletes its data key (section 6.2) with everything else. Database backups still hold the wrapped key until they expire, so deleted data is fully gone only after the backup retention period.
- Database backups extend the effective life of deleted rows by the backup retention period. The deployed backup retention must be documented in BUILD_PLAN and kept as short as the hosting plan allows.

## 6. Security

### 6.1 Access

- Single owner account. Public sign up is disabled.
- Sign in with a passkey (Face ID or Touch ID). Sessions expire after the configured idle time and after an absolute maximum.
- The access code is only used to enroll the first passkey. Once a passkey exists, more can be added only from a signed in session.
- A computer can also sign in by approval from the signed in phone: the computer shows a short code (and QR) and holds a random secret in an httpOnly cookie scoped to the pairing routes; the phone looks up the code and approves it only after a fresh passkey check; the computer then claims a normal session with its secret. Requests expire after `security.pairing_ttl_seconds`, can be approved once and claimed once, at most `security.pairing_max_pending` can wait at a time, only the secret's hash is stored, and they are readable only in the auth scope and purged daily. The approval screen shows the code and a coarse browser description so the owner can check it is their own computer. The phone can read the computer's QR code with an in-app scanner; camera frames are decoded on the phone and never stored or sent, and the camera is allowed only for this site (Permissions-Policy).
- Once signed in, a computer can add its own platform passkey (Windows Hello, Touch ID) through the signed in enrollment path, and then signs in with it without the phone. Session limits are unchanged.
- The database enforces row level security. Server routes connect as a restricted role that cannot bypass it, and no service key is used, including by the purge job.

### 6.2 Encryption

- Transport: TLS everywhere.
- At rest: the hosting provider's disk encryption, plus application layer encryption for all sensitive text.
- Each client has its own data encryption key. Data keys are stored only in wrapped form, encrypted by a master key held in the server environment, never in the database.
- Sensitive fields: transcript text, summaries, key quotes, feedback, action item text and source quotes, project briefs, pinned cards, client and project names.
- Plaintext metadata is limited to ids, timestamps, durations, statuses, due dates, and tags from the controlled list.
- Algorithm: AES-256-GCM with a unique nonce per field.

### 6.3 Isolation

- Every table holding client data carries `client_id`. Every query filters on it, enforced in the data access layer and by database policy.
- The client and project picker may list all clients and projects (names only). It is the second cross client view, alongside consolidated open items.
- The recent meetings list, including the "running now" lookup for the desktop live view, may show meetings across clients: title, participants, client, project, date, and open item count. It never shows transcript, summary body, or brief text, and is never sent to a model. It is the third cross client view.
- Feedback reason counts (section 4.6) are aggregated across clients: numbers per fixed reason only, with no text, ids, or client names.
- The Claude connector (section 6.6) may list client and project names; every other tool reads exactly one client per call.
- Prompts sent to the model contain data from exactly one client, plus those reason counts. The consolidated open items view is built from action item fields and is never sent to a model with other clients' data in the same request.

### 6.4 Vendors and keys

- Approved data processors: transcription vendor, model provider, database host, web host, Claude through the owner approved connector (section 6.6), and the owner's client portal and its hosts (section 6.7). Nothing else receives client data.
- Vendor keys stay on the server. The recording device (phone or computer browser) gets short lived tokens scoped to transcription only.
- Before production use, the owner confirms each vendor's current data retention and training terms. Opt outs are applied where offered.

### 6.6 Claude connector (read only)

- Claude can read meeting data for coaching and analysis through an MCP server at `/api/mcp`. The owner adds it in Claude as a custom connector.
- Authorization is OAuth 2.1: dynamic client registration for public clients only, authorization code with PKCE (S256 only), redirects only to the hosts in `connector.redirect_hosts` over https (or localhost). Registering grants nothing.
- Every connection needs the owner's approval on `/connect`: a signed in session and a fresh passkey (Face ID) check.
- Access tokens last `connector.access_token_minutes`; refresh tokens rotate on each use and expire after `connector.refresh_token_days`. Codes work once within `connector.code_seconds`. Only SHA-256 hashes of codes and tokens are stored, in a `connector` database scope that can read no client data.
- Tools are read only: list clients (names), list one client's meetings, and for one meeting its summary, full transcript (while retained, including other participants' words), and speaking patterns computed in code. Every tool that reads client data takes one `client_id` and reads through that client's scope.
- Every tool call is written to the audit log with the tool name, client id, and meeting id only. The owner sees connected tools at `/connections` and can disconnect any of them; tokens stop working on the next call.
- Data read by Claude follows Claude's own retention and training settings for the owner's account, which differ from the API terms in section 6.4. Setting `connector.enabled: false` turns every connector endpoint off.

### 6.7 Client portal link

The owner runs a separate client portal (its own app, database, and host) where each client sees the workstreams, updates, and reports the owner chooses to publish, and where the owner keeps consulting hours. The portal reads meeting data from Listener live; nothing is copied or sent on a schedule. Approved by the owner on 2026-12-14.

- Off until the owner links a Listener client to a portal client (the portal's client slug, stored encrypted with that client's key). One portal client links to one Listener client. The portal gets nothing for an unlinked client. Setting `portal.enabled: false`, or leaving `LISTENER_PORTAL_SECRET` unset, turns every read off.
- The portal reads `GET /api/portal/feed?slug&from&to`: a linked client's ended meetings that started in the range (at most `portal.max_range_days` long, `portal.max_meetings` meetings). There is no session; each request is signed server to server with HMAC-SHA256 over its timestamp, method, path, and query using `LISTENER_PORTAL_SECRET`, and refused when older than `portal.request_max_age_seconds`. The endpoint only reads.
- What it returns is fixed in `src/lib/policy/portal.ts`: for each meeting, its id, start and end time, meeting type name, project name, and title; its summary as purpose, summary, main points, and decisions. Transcripts, key quotes, feedback and talk stats, pinned tips, speaker names, briefs, action items, and other people's commitments never leave.
- Every read is written to the audit log with the client id and meeting count only.
- The portal uses the meetings for the owner's hours and weekly report drafts, in its backstage that only the owner can open. Client members see meeting details only in a report the owner publishes.

### 6.5 Logging

- Logs, traces, and error reports never contain transcript, summary, quote, brief, or action item text.
- A redaction function runs on every log call and error report. It has unit tests.

## 7. Dashboard

- Client and project navigation showing meetings, summaries, and action items for that project only.
- Meeting detail: summary, decisions, key quotes, feedback, action items, and the transcript while it is still retained (with a visible "expires in N days" label).
- Consolidated open items: all open action items across every client and project, filterable by client, project, owner, and due date. Items can be marked done, snoozed, or reassigned to a due date.
- Search within one client at a time.

## 8. Later: Workflows

Not built until the spec is revised to include them in detail. Intended direction:

- Reminders for action items with due dates, by web push and email.
- Follow up notices ("you said you'd send the proposal by Friday").
- A daily or weekly digest of open items across all clients.
- Pre meeting briefing: open items, last summary, and brief for the project about to be discussed.
- Any message that leaves the system goes to the owner only, except what the owner's client portal reads for linked clients (section 6.7).

## 9. Success Criteria for the First Usable Version

- A 60 minute docked call records without the audio stopping, or recovers within the configured window with the gap marked.
- Speech appears on screen within 1.5 seconds.
- Summary and action items are ready within 60 seconds of tapping End.
- No client's data ever appears in another client's view, prompt, or recall answer.
- Expired transcripts are gone from the database within 24 hours of expiry.
- No transcript text appears in any log.
