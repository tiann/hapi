---
description: "HAPI hub REST endpoints for native clients, grouped by feature."
---

# REST endpoints

Endpoint tables for native clients, grouped by feature. Request/response shapes reference the Zod schemas in `shared/src/schemas.ts` and `shared/src/apiTypes.ts` (package `@hapi/protocol`) — those schemas, not the prose here, are the field-level source of truth. Route behavior is grounded in `hub/src/web/routes/*.ts`; `web/src/api/client.ts` is the reference consumer.

These tables describe the hub interface. The [native app guide](../../guide/native-apps.md#sessions-and-everyday-use)
records current iOS/Android UI support; an API wrapper or wire field alone
does not mean the app offers that feature.

## Conventions

- All paths below are relative to the hub base URL. `/api` routes require `Authorization: Bearer <JWT>` except the `/api/auth` exchange, Telegram `/api/bind`, and the native passkey sign-in (`/api/passkey/login/*`) and browser sign-in/completion/exchange (`/api/passkey/browser/login/start`, `/api/passkey/browser/complete`, `/api/passkey/browser/exchange`) ([Auth](./auth.md)).
- Path params (`:id`, `:messageId`, …) must be URL-encoded (the web client uses `encodeURIComponent` throughout).
- Request bodies are JSON (`content-type: application/json`) with **one exception**: `POST /api/voice/transcription` is `multipart/form-data`. Responses are JSON unless noted (generated images and scratchlist attachments return raw bytes).
- Bodies are validated with Zod; failures return `400` (see [Errors](./errors.md)).
- **gzip:** the hub gzips `/api/*` JSON responses when `Accept-Encoding` accepts gzip. Negotiation is q-value aware (`acceptsGzip` in `hub/src/web/sseCompression.ts`): `gzip;q=0` is honored as a refusal, `*` counts unless a `gzip` entry overrides it. Send a normal `Accept-Encoding: gzip` and decompress transparently. The SSE stream is gzip-compressed separately with per-event flush — see [SSE](./sse.md). Source: `hub/src/web/server.ts`.
- Several endpoints are **RPC-wrapped**: the hub forwards to the session's CLI process over Socket.IO and relays the result. These can fail with HTTP 200 + `{success: false, error}` or with 503 — see [Errors](./errors.md#rpc-wrapped-endpoints).

## Interactive client API

### Passkeys

Source: `hub/src/web/routes/passkey.ts`. Sign-in and registration ceremonies are specified in [Auth → Passkeys](./auth.md#passkeys-web).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/passkeys` | — | `{passkeys: [{id, name, rpId, createdAt, lastUsedAt, valid}]}` for the caller's namespace |
| `DELETE /api/passkeys/:id` | — | `{ok: true}`; `404` when not found in the namespace |

### Health

Source: `hub/src/web/server.ts`.

| Method & path | Request | Response |
|---|---|---|
| `GET /health` (no auth) | — | `{status: 'ok', protocolVersion: number, capabilities: {workGraph?, titleSuggestion?}}` — additive capabilities, ignore unknown keys |

### Sessions — list & detail

Source: `hub/src/web/routes/sessions.ts`; shapes `SessionSchema` (`shared/src/schemas.ts`), `SessionSummary` (`shared/src/sessionSummary.ts`).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/sessions` | Query: `limit?` (1–500), `order?=updatedAt` | `{sessions: (SessionSummary & {futureScheduledMessageCount, nextScheduledAt, activeTaskCount, nextTaskRunAt})[], serverTime: number}` — Hub epoch milliseconds at response time; use this clock to age job heartbeats. The two task fields are described under [Session tasks](#session-tasks). |
| `GET /api/sessions/content-search` | Query: `query`, `limit?` (1–100, default 50), repeated `sessionId?` to scope | `SessionContentSearchResponse` `{results: [{session: SessionSummary, match}], hasPotentiallyIncompleteResults}` — message-text search across sessions; each `session` carries the same `futureScheduledMessageCount` / `nextScheduledAt` / `activeTaskCount` / `nextTaskRunAt` as the list rows |
| `POST /api/sessions/content-search` | `{query, limit?, sessionIds?: string[]}` | Same as `GET`; use for long `sessionIds` scopes (`413` above the body limit) |
| `GET /api/sessions/:id/content-search` | Query: `query`, `limit?` (1–1000) | `SessionContentMatchesResponse` `{matches, total, hasPotentiallyIncompleteResults}` — matches inside one session; empty `query` returns no matches |
| `PUT /api/sessions/:id/read-state` | `{type: "read", readRevision, expectedVersion}` or `{type: "unread", expectedVersion}` | `{status, contentRevision, readState}`; see [Read state](./read-state.md) |
| `GET /api/sessions/:id` | — | `{session: Session}` (full record incl. `metadata`, `agentState`, `todos`, versions) |
| `GET /api/sessions/scratchlist-status` | — | `{sessionIds: string[]}` — session IDs in the caller's namespace with at least one scratchlist entry |

Default list order is `globalPinned` → `pinned` →
`lastUserMessageAt ?? createdAt` descending, then `createdAt` descending and
`id` ascending. `lastUserMessageAt` is optional (absent before any user input),
is persisted on Session and SessionSummary, and advances monotonically only
when genuine user messages are inserted, using their original timestamps.
Agent output, prompt echoes, delivery acknowledgements, liveness and pending
request counts do not change the default order. User-message deletion does
not rewind the timestamp.
`order=updatedAt` explicitly requests pure activity recency (e.g. peer discovery).
`updatedAt` retains its activity/date-filter semantics; `activeAt`
remains transport keep-alive state. The Web session list may
apply client-side grouping and search ranking after receiving this response;
`GET /api/sessions` itself has no text-search parameter; message-text search uses
the `content-search` routes above. List badges come from
`SessionSummary.pendingRequestsCount` (authoritative total) and
`pendingRequests` (capped at 5, oldest-first) — do not derive counts from
`pendingRequests.length`.

### Sessions — lifecycle

Source: `hub/src/web/routes/sessions.ts`; request schemas in `shared/src/apiTypes.ts`.

| Method & path | Request | Response |
|---|---|---|
| `POST /api/sessions/:id/resume` | `{permissionMode?}` (`ResumeSessionRequestSchema`) | `{type: 'success', sessionId}` |
| `POST /api/sessions/:id/reopen` | `{}` | `{ok: true, sessionId, resumed: boolean, cursorSessionProtocol?}` (`ReopenSessionResponseSchema`); `422 {error, missing[]}` if metadata is incomplete |
| `POST /api/sessions/:id/abort` | `{}` | `{ok: true}` (active sessions only) |
| `POST /api/sessions/:id/archive` | `{}` | `{ok: true}` or `{ok: true, alreadyArchived: true}`; 409 for a plain inactive session; unconfirmed Runner cleanup returns 409 `archive-cleanup-unconfirmed` or 503 `archive-cleanup-unavailable` / `archive-cleanup-timeout` |
| `DELETE /api/sessions/:id` | — | `{ok: true}`; 409 while active (archive first) |
| `PATCH /api/sessions/:id` | `{name?, titleLocked?}` (at least one; name: 1–255 chars; lock: boolean) | `{ok: true}` (rename) |
| `PATCH /api/sessions/:id/summary` | `{text, titleLocked?}` (text: 1–255 chars; lock: boolean) | `{ok: true}` |
| `PUT /api/sessions/:id/pin` | `{mode: 'none'\|'project'\|'global'}` | `{ok: true}` |
| `POST /api/sessions/:id/switch` | `{}` | `{ok: true}` — hands terminal-controlled session over to remote control |
| `POST /api/sessions/:id/clear` | `{}` | `{sessionId}` — shared sessions only; resume inactive sessions through the Runner first, then create a new root; navigate only the initiating view |
| `POST /api/sessions/:id/title-suggestion` | — | `{title}`; errors pass through 422/429/500/503 |
| `GET /api/sessions/:id/slash-commands` | — | `SlashCommandsResponse` `{success, commands?, error?}` |
| `GET /api/sessions/:id/skills` | — | `SkillsResponse`-shaped `{success, ...}` |

::: warning resume / reopen may return a different sessionId
Both endpoints return the id of the session that now carries the conversation — which **may differ from the id you called them on** (fresh spawn under a new id; the old row is superseded). Clients must migrate composer drafts and replace navigation to the returned id. Reference: `web/src/routes/sessions/followSupersedingSession.ts`; the durable link also appears as `metadata.supersededBySessionId` on the old session.
:::

Conversation history APIs (iOS has UI for them; Android does not): `POST /api/sessions/:id/fork` `{messageLocalId?} | {latestCompleted?: true}` → `{sessionId}`, `POST /api/sessions/:id/rewind` `{messageLocalId}` → `{success: true}`, `GET /api/sessions/:id/export` (413 when too large). Availability also depends on session history capabilities.

### Sessions — receipts

Source: `hub/src/web/routes/sessionReceipts.ts`; schemas `RegisterSessionReceiptRequestSchema`, `SessionReceiptSchema` (`@hapi/protocol`). What `ping_peer` / `spawn_peer` with `replyVia: 'hub'` call.

| Method & path | Request | Response |
|---|---|---|
| `POST /api/sessions/:id/receipts` | `{parentSessionId, taskLocalId, kind: 'turn_end'}` — `:id` is the session that was messaged, `parentSessionId` the one its reply is posted into, `taskLocalId` the message the receipt answers | `201 {receipt}` (`{id, childSessionId, parentSessionId, taskLocalId, kind, state, createdAt, deliveredAt}`); 404 `task_not_found` when the message is not in the session's transcript; 404 `parent_not_found` when the parent is not a session of the caller's namespace; 429 `too_many_pending_receipts` |

Idempotent per (session, parent, message): a second registration returns the first receipt. Both sessions have to belong to the caller's namespace. When the session's turn ends, the hub posts its latest reply into the parent as a message whose `localId` is `hapi-receipt:<receipt id>`.

### Bots

Source: `hub/src/web/routes/bots.ts`; schemas in `shared/src/bots.ts` (`@hapi/protocol`). Every route is scoped to the caller's namespace.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/bots` | — | `{bots: BotSummary[]}` (non-archived bots with counts, machine online state, home-chat active state) |
| `POST /api/bots` | `{name, purpose?, machineId, homeDir?, agent?, model?, permissionMode?}` (`CreateBotRequestSchema`) | `201 {bot: BotSummary}`; prepares the home folder via `prepare-bot-home` RPC, opens the home chat, queues the kickoff message |
| `GET /api/bots/:botId` | — | `{bot: BotSummary}` |
| `PATCH /api/bots/:botId` | `{purpose?, paused?}` (`UpdateBotRequestSchema`) | `{bot: BotSummary}`; pausing holds worker receipts and stops worker request notices, resuming releases held receipts |
| `DELETE /api/bots/:botId` | — | `{ok: true}` (archives the bot; keeps its conversations, releases held receipts) |
| `GET /api/bots/:botId/needs-you` | — | `{entries: NeedsYouEntry[]}` (unanswered permission/tool requests on the home chat and active workers first, then unsnoozed bot questions) |
| `GET /api/bots/:botId/workers` | — | `{workers: BotWorker[]}` (sessions attached to open items or awaited by pending receipts) |
| `GET /api/bots/:botId/items` | — | `{items: BotItem[]}` |
| `POST /api/bots/:botId/items` | `{title, detail?, status?, workerSessionId?, fromSessionId?}` (`CreateBotItemRequestSchema`) | `{item: BotItem, event: BotItemEvent}` |
| `PATCH /api/bots/:botId/items/:itemId` | `{title?, detail?, status?, snoozedUntil?, workerSessionId?, fromSessionId?}` (`UpdateBotItemRequestSchema`; `:itemId` is item UUID or `#N`/`N`) | `{item: BotItem}` |
| `POST /api/bots/:botId/items/:itemId/ask` | `{question, options?, recommended?, fromSessionId}` (`BotItemAskRequestSchema`; bot home chat only) | `{item: BotItem}` (moves item to `needs_you`) |
| `POST /api/bots/:botId/items/:itemId/comments` | `{text, fromSessionId?}` (`BotItemCommentRequestSchema`) | `{item: BotItem, event: BotItemEvent}`; an owner's comment moves `needs_you`/`waiting` back to `working` and delivers the message to the home chat |
| `GET /api/bots/:botId/items/:itemId/events` | — | `{events: BotItemEvent[]}` (append-only item event log) |

`fromSessionId` says which session a write is made for, and the hub records it as the bot's only when that is the bot's home chat. It is an attribution, not a proof of who called: every caller of a namespace holds the same CLI token, and with it can already post into any session of that namespace as the user. The field keeps the ledger's record straight; it does not fence one session off from another.

### Portable conversation branches

Source: `hub/src/web/routes/sessions.ts`; schema `BranchConversationRequestSchema` (`shared/src/apiTypes.ts`).

`POST /api/sessions/:id/branch` accepts `{requestId, messageLocalId? | messageId?, boundary?: 'before'|'after', agent: 'claude'|'codex', model?, workspace?: 'current'|'worktree', worktreeName?, instruction}`. Invalid options return `400`; a rejected launch returns `409 {error}`.

- `requestId` is a UUID. Reusing it with identical options returns the same child, including after a hub restart; different options are rejected. Keep it when retrying a lost response.
- The source may be active or inactive, but must be idle, have no queued input, and belong to the authenticated namespace. Its machine must be online for a new launch. Initial sources and targets are Claude Code and Codex.
- `messageLocalId` (client local id) or `messageId` (hub message id; specify at most one) identifies an invoked user message. `before` excludes it; `after` includes it and subsequent output up to the next invoked user message. Omitting the id selects the idle tail.
- A fresh target receives one queued user prompt containing allowlisted visible prose/tool observations and the required new `instruction`. Native session ids, reasoning, private system events and pending input are not copied. Attachments and references larger than 256 KiB are rejected rather than silently omitted/truncated.
- Files are not rewound. `current` shares the source directory; `worktree` uses the existing runner worktree behavior at current Git HEAD and does not copy uncommitted changes.
- Response: `{sessionId, warning?}`. Navigate to that child even when `warning` reports an uncertain launch; inspect it before creating another branch. Ambiguous launches retain the child and its instruction. A confirmed pre-exec rejection returns 409 and removes the unused stub.
- `metadata.forkedFrom` and `metadata.conversationBranch` record provenance, cutoff, import mode and launch state. Existing native `/fork` semantics are unchanged; this endpoint deliberately uses portable reference context even when targeting the same harness.

### Messages

Source: `hub/src/web/routes/messages.ts`; schemas `MessagesQuerySchema`, `SendMessageRequestSchema`, `QueuedStateRequestSchema` (`shared/src/apiTypes.ts`), responses `CancelMessageResponseSchema`, `SteerQueuedMessageResponseSchema` (`shared/src/schemas.ts`). Unknown steer delivery is durable and user-resolvable; native clients must implement the same transitions.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/sessions/:id/messages` | Query: `limit?` (1–200, default 50), cursor pairs `beforeSeq+beforeAt` \| `afterSeq+afterAt` (+ optional `untilSeq+untilAt`, `epoch` with `after`) | `MessagesResponse` `{messages: DecryptedMessage[], page: {direction, limit, epoch, reset, nextBefore*/nextAfter*, snapshotHead*, hasMore}}` — full cursor semantics in [Pagination](./pagination.md) |
| `POST /api/sessions/:id/messages` | `{text, localId?, attachments?, scheduledAt?, deliveryMode?: 'queue'\|'steer'\|'default'}` — text or attachments required; `scheduledAt` requires `localId`, must be ≤ 7 days out, excludes attachments and steer. `default` follows the hub's `followUpDefault`; omitted means `queue`. Hubs without `followUpDefault` in `GET /api/hub-settings` reject `default`, so send it only when that field is present | `{ok: true}` — the message itself arrives via SSE (`message-received`), reconciled by `localId` |
| `GET /api/sessions/:id/messages/:messageId/context` | — | `MessageContextResponse` `{messages, targetMessageId, page: {epoch, nextBefore*, snapshotHead*, hasMore}}` or `null` when the message is not found — a window around one message (used to jump to a search result) |
| `DELETE /api/sessions/:id/messages/:messageId` | — | `{status: 'cancelled', localId}` \| `{status: 'invoked', message}` \| `{status: 'busy', localId}` (cancel; `busy` = native delivery/removal is unresolved). The hub asks the CLI whether it dropped the prompt and waits 500 ms for the answer; with no CLI connected for the session it removes its row at once and answers `{status: 'cancelled', localId, unconfirmed: true}` — a CLI process that is alive with its socket down may still hold the prompt in memory |
| `POST /api/sessions/:id/messages/:messageId/steer` | — | `{status: 'steered', localId}` \| `{status: 'invoked', message}` \| `{status: 'failed', error, localId}` |
| `POST /api/sessions/:id/messages/:messageId/retry` | — | `{status: 'retried', localId}` \| `{status: 'already-queued', localId}` \| `{status: 'retry-unavailable', localId}` \| `{status: 'invoked', message}` \| `{status: 'not-found'}` — explicit retry only; never automatic replay |
| `POST /api/sessions/:id/messages/queued-state` | `{localIds: string[]}` (≤ 1000, deduped) | `{queuedLocalIds: string[], indeterminateLocalIds: string[], invokedLocalMessages: [{localId, invokedAt}]}` — resync after reconnect; preserve indeterminate rows without auto-replaying them |

The hub stamps `sentFrom: 'webapp'` on REST-sent messages server-side; the request body has no such field.

A scheduled message (`scheduledAt`) that comes due while its session is inactive makes the hub resume the session, so the agent takes the message at the scheduled time; a refused resume is retried with backoff for as long as the message waits. When the session cannot be resumed at all — the resume fails with `resume_unavailable`, `resume_failed`, `session_not_found` or `access_denied`; a machine that is offline clears by itself and says nothing — the hub tells the user through a `toast` SSE frame titled `Scheduled message not sent` (see [SSE](./sse.md#syncevent-union-17-types)): once per scheduled message and hub process, offered again on the next refused attempt while no visible connection has received it. An archived session is neither released into nor resumed, and is not reported either.

### Session tasks

Source: `hub/src/web/routes/sessionTasks.ts`; schemas `CreateSessionTaskRequestSchema`, `UpdateSessionTaskRequestSchema`, `SessionTaskSchema`, `SessionTaskRunSchema`, `SessionTaskRunListQuerySchema`, `SessionTaskDeleteResponseSchema` (`shared/src/sessionTasks.ts`). A task is a schedule the hub owns: each run sends one ordinary user message into the session, so its prompts reach clients through the message stream like any other.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/sessions/:id/tasks` | — | `{tasks: SessionTask[]}`, oldest first |
| `POST /api/sessions/:id/tasks` | `repeat`: `{kind: 'repeat', text, intervalMs, startAt?, maxRuns?}` · `queue`: `{kind: 'queue', items: [{text}], intervalMs, startAt?}` — `intervalMs` 1 minute to 30 days, 1–50 prompts of up to 20 000 characters, `maxRuns` 1–10 000, `startAt` at most 60 s in the past and 366 days ahead. Body ≤ 1 MB (413) | `{task: SessionTask}` |
| `GET /api/sessions/:id/tasks/history` | Query: `limit?` (1–200, default 50) | `{runs: SessionTaskRun[]}`, newest first — what the session's tasks did: prompts sent (with `takenAt` once the agent took them), slots skipped, runs that could not go out, prompts cancelled. A finished task's runs stay; at most 500 rows per session are kept, rows older than 30 days are dropped. `detail` is the reason of a `skipped` or `failed` row, and `cancel_unconfirmed` on a row whose prompt was cancelled without the CLI confirming it holds no copy (see Delete below) until a CLI did |
| `PATCH /api/sessions/:id/tasks/:taskId` | Any subset of `{paused: boolean, text, items: [{text}], intervalMs, maxRuns: number \| null}`, at least one field — body ≤ 1 MB (413) | `{task: SessionTask}` — the task as it is after the change; a pause that takes a waiting prompt back waits for the CLI's answer (up to about 3 s); 404 when the task is not in this session; 400 `too_many_tasks` when resuming the task would give the session more than 20 active tasks (not when the same request ends the task at once) |
| `POST /api/sessions/:id/tasks/:taskId/run` | — | `{task: SessionTask}` — the task's next prompt goes out now (the scheduler is kicked before the answer; the prompt itself arrives through the message stream); 409 `prompt_pending` while a prompt of the task is waiting, 409 `too_many_tasks` for a paused task when the session already holds 20 active ones |
| `DELETE /api/sessions/:id/tasks/:taskId` | — | `{ok: true, prompt: 'none' \| 'cancelled' \| 'taken' \| 'unconfirmed'}`; the task is gone whatever `prompt` says. With a prompt waiting the hub asks the CLI to drop it and waits up to about 3 s for the answer, so the request may take that long; 404 when the task is not in this session |

- `repeat` sends the same prompt on a fixed grid from `startAt` (default: now) and stops after `maxRuns` sends when set. A slot that comes due while the previous prompt is still waiting to be taken is skipped, so a busy agent never has two of the task's prompts queued. The first slot skipped while a prompt waits is one `skipped` line in the history; for as long as that prompt keeps waiting, at most one further line an hour is written (the grid moves on meanwhile); every skipped slot emits `session-tasks-changed`, line or not — whatever keeps the prompt waiting (a busy agent, an offline machine, an archived session).
- `queue` sends its prompts in order, each `intervalMs` after the agent took the previous one.
- A task has at most one prompt outstanding (`pending: true`). `nextRunAt` is `null` while paused, and from the moment a `queue` prompt is sent until the agent takes it (the next prompt is then scheduled `intervalMs` after that acknowledgement).
- `startAt` is kept on the task. Resuming a task that has not sent anything yet keeps its first run (`nextRunAt` = `startAt`, or now if that is past); one that has already run resumes to now, except that a `queue` task keeps its spacing from when its last prompt was taken.
- A finished task (every prompt sent, or `maxRuns` reached, and taken) deletes itself. Pausing a task that has a prompt waiting takes that prompt back when the CLI confirms it will not go out: the hub asks the CLI (the request waits for the answer, up to about 3 s), the run row becomes `cancelled`, and the task is as before the send — the answer shows `pending: false` and `runCount` one lower, `lastRunAt` is the send that still counts — so a resumed queue sends that same prompt again and a repeat task does not count a prompt that never reached the agent. When the CLI cannot confirm (no answer, or the prompt is inside a live dispatch) the prompt stays pending exactly as before the request, and the task reports `prompt_indeterminate` if the row became indeterminate; with no CLI connected the hub removes its own row and the prompt is taken back as well; since no CLI confirmed it, one that comes into the session's room is asked to drop its copy (see Delete), and the task does not send that prompt again until one has — if the CLI then reports that the agent took it, the prompt counts as sent again and the task goes on after it. A prompt that was still being inserted when the pause or a delete landed is taken back the same way.
- **Edit.** Which fields apply depends on the task's kind: `text` and `maxRuns` are for `repeat`, `items` are the prompts a `queue` has not sent yet (the sent prefix is kept, so `items(new) = old[0..runCount) + items`, up to 50 prompts); a field of the other kind is 400 `wrong_task_kind`. `maxRuns` below `runCount` is 400 `invalid_max_runs`; equal to it ends the task once the pending prompt is taken, or at once when nothing is pending (also when the same request resumes the task); `null` removes the limit. `intervalMs` re-anchors a task that may run after the request — it is active and the request does not pause it, or the same request resumes it — and has already run, with nothing pending, to `now + intervalMs`; a task that has not run yet keeps its `startAt`, and a paused task stays paused (an interval edit alone never resumes it; a pause in the same request is kept and wins over the re-anchor). The answer is the task as edited.
- **Run now** is refused with 409 `prompt_pending` while a prompt of the task is waiting; otherwise the task becomes active, its error clears and `nextRunAt` is now.
- **Delete** cancels a prompt the agent has not taken yet, asking the CLI to drop its copy (one attempt, up to about 3 s). `prompt` says what became of it: `none` (there was no such prompt); `cancelled` — the CLI confirmed it dropped the prompt, or no CLI was connected and the hub removed its own row; `taken` — the agent got it first; `unconfirmed` — the CLI did not answer, the row stays indeterminate in the queued-message bar, where the user retries or discards it. A cancel no CLI confirmed (`cancelled` with no CLI connected, or `unconfirmed`) is followed up by the hub: the run row carries `detail: 'cancel_unconfirmed'`, and on every scheduler tick (5 s) a CLI that is in the session's room is asked again (2 s per ask) for up to two minutes counted from the first tick on which a CLI is in the room — one that is away is asked when it comes back, however late. When the CLI confirms it holds no copy the row reads `cancelled` and the detail goes; when it reports that the agent took the prompt after all the row becomes `sent` with `takenAt`, and the user is told through a toast (`Deleted task prompt was taken`; `Paused task prompt was taken` when a pause had taken that prompt back, in which case the task counts it again). Each such change emits `session-tasks-changed`; a client that shows the history refetches it then. After two minutes the row keeps its detail and nothing more is asked (a hub start resumes asking).
- A create or PATCH body over 1 MB is 413 `{error: 'Task request too large'}`. The hub reads the body before it answers (as far as 8 MB, then it stops and the connection is reset), so a client that sends the whole body before it reads gets the answer rather than a reset; a client that would send more should still check the size itself.
- The hub resumes an inactive session before sending (at most 3 resumes at once across the hub; the rest are retried on later ticks). An archived session is never resumed and its scheduled messages are not released: a task on it stays due with `lastError: 'session_archived'` and runs by itself once the session is reopened. No error pauses a task — `machine_offline` and `session_unavailable` (the session could not be resumed, or did not come up in time) keep it due, paced by the wake backoff; `prompt_indeterminate` and `prompt_not_taken` describe a prompt that went out but is not progressing (the agent taking it, or Retry/Discard in the queued-message bar, moves the task on — a Retry clears `prompt_indeterminate` at once, while the prompt goes on waiting; pausing and resuming the task makes the hub wake the session for it again).
- A session may hold at most 20 active tasks (paused ones do not count); creating another, resuming one or running a paused one now answers `too_many_tasks`. The cap is checked against the task after the change: a resume that ends the task at once (`maxRuns` brought down to what already ran, nothing pending) fits into a full session, an edit that keeps a task paused is never refused, and a resumed task that ends only once its pending prompt is taken counts while it waits.
- `GET /api/sessions` and the content-search results carry, next to `futureScheduledMessageCount` / `nextScheduledAt`, `activeTaskCount` (the session's active tasks, one waiting for its prompt included) and `nextTaskRunAt` (the earliest `nextRunAt` among them, or `null`; never in the past — a task that is due but blocked reads as due now).
- Every change — including a task that moved into the session through a merge or an OpenCode `/clear` — emits [`session-tasks-changed`](./sse.md). An older hub answers 404 on these routes.

### Permissions

Source: `hub/src/web/routes/permissions.ts`. Pending requests are **not messages**: they live in `session.agentState.requests` (keyed by request id) and move to `agentState.completedRequests` when resolved — schemas `AgentStateRequestSchema` / `AgentStateCompletedRequestSchema` in `shared/src/schemas.ts`.

Shared Codex completed requests may have `status: 'resolved'`: native completion
is known, but the winner/answer is not. Render a neutral status, not Approved or
an inferred selection. A successful approve HTTP response only submitted a
candidate. `canceled` can instead mean withdrawal after a transport disconnect.

| Method & path | Request | Response |
|---|---|---|
| `POST /api/sessions/:id/permissions/:requestId/approve` | `{mode?, allowTools?: string[], decision?, answers?}` | `{ok: true}` |
| `POST /api/sessions/:id/permissions/:requestId/deny` | `{decision?}` | `{ok: true}` |

- `decision`: `'approved' | 'approved_for_session' | 'denied' | 'abort'`.
- `mode`: optionally switch permission mode while approving; validated against the session flavor.
- `answers` has **two formats**, matching the requesting tool: flat `Record<string, string[]>` (AskUserQuestion) or nested `Record<string, {answers: string[]}>` (request_user_input). Both routes 404 with `Request not found` if the id is not currently pending, and 409 `session_inactive` when the session is inactive.

### Session config — mode / model / effort (per flavor)

Source: `hub/src/web/routes/sessions.ts`; flavor gates in `shared/src/modes.ts` (`getPermissionModesForFlavor`) and `shared/src/flavors.ts` (`supportsModelChange`, `supportsEffort`). Wrong-flavor calls return 400; several are additionally rejected with 409 when the session is terminal-controlled (`agentState.controlledByUser === true`).

| Method & path | Request | Applies to |
|---|---|---|
| `POST /api/sessions/:id/permission-mode` | `{mode: PermissionMode}` | All flavors except `pi` and `dsh` (per-flavor allowed sets in `modes.ts`) |
| `POST /api/sessions/:id/model` | `{model: string \| {provider, modelId} \| null, effort?: string \| null}` | Flavors with `supportsModelChange` (not `dsh`); remote-only for codex/cursor/grok. Only claude and agy accept `effort` with a model change. |
| `POST /api/sessions/:id/effort` | `{effort: string \| null}` | agy, claude, copilot, grok, kimi, pi (`supportsEffort`) |
| `POST /api/sessions/:id/model-reasoning-effort` | `{modelReasoningEffort: string \| null}` | codex, opencode (remote-only) |
| `POST /api/sessions/:id/service-tier` | `{serviceTier: 'fast' \| 'standard'}` | codex (remote-only) |
| `POST /api/sessions/:id/collaboration-mode` | `{mode: 'default' \| 'plan'}` | codex (remote-only) |
| `POST /api/sessions/:id/copilot-agent-mode` | `{mode}` | copilot (remote-only) |
| `POST /api/sessions/:id/model-error/acknowledge` | `{eventId}` | Any flavor; dismisses a model-error notice (`409` on a concurrent change) |
| `POST /api/sessions/:id/model-error/bridge` | `{eventId}` | cursor, active session; retries a transient model error inline (`409 {ok: false, reason}` when not bridgeable) |
| `POST /api/sessions/:id/model-error/auto-bridge-setting` | `{enabled: boolean}` | cursor, active session; owner-only (`403` for other namespaces) |

`metadata.capabilities.concurrentClients === true`: ignore the legacy
`agentState.controlledByUser` input/settings gate. Shared keepalives have no
ownership mode. `/switch` returns HTTP 409 with
`code: 'control_mode_not_applicable'`; do not offer takeover. The remote-only
Codex configuration restrictions above do not apply to these sessions.

Shared `/clear` has no global `supersededBySessionId` change; clients other than
the caller stay on the original thread. Fork may return an already-bound shared
child; the hub must not spawn a second engine. Use advertised history
capabilities: shared Codex currently supports fork, not in-place rewind.

Shared Codex plan execution: `POST /api/sessions/:id/codex/plan/implement`
with `{planId}` returns `{ok: true}` after native queue acceptance. Use the
current `agentState.codexPlanProposalId` to match the transcript proposal's
tool-call id; `null` withdraws actions without removing content. The CLI
validates the latest completed Plan-mode turn, switches to Default, and queues
`Implement the plan.` with a stable submission id. Repeating an accepted
action does not enqueue it again. This is separate from tool permissions.
Errors include HTTP 409 (`stale_plan` / `unavailable`), 500 (`failed`) and 503
(`indeterminate`); error bodies have `{ok: false, code, error}`. Do not
automatically resend after an unconfirmed result. "Continue planning" is a
local composer-focus action and does not submit a native approval or message.

The configuration routes in the table above respond `{ok: true}`; apply-failures return 409 with a message. Model/effort **catalogs** (RPC-wrapped; all return `{success, ...} \| {success: false, error}`):

| Method & path | Notes |
|---|---|
| `GET /api/sessions/:id/codex-models`, `/opencode-models`, `/cursor-models`, `/grok-models`, `/copilot-models`, `/kimi-models`, `/pi-models`, `/dsh-models` | Active session of the matching flavor; 400 otherwise |
| `GET /api/sessions/:id/opencode-reasoning-effort-options`, `/grok-reasoning-effort-options`, `/copilot-reasoning-effort-options`, `/kimi-reasoning-effort-options` | Same pattern |
| `GET /api/machines/:id/agy-models`, `/pi-models`, `/codex-models`, `/cursor-models`, `/claude-models`, `/dsh-models` | Machine-level (pre-spawn pickers). `agy-models` takes `?refresh=true` to skip the machine's cached catalog, and may answer `success: true` with an advisory `error` (see [Errors](./errors.md#rpc-wrapped-endpoints)) |
| `GET /api/machines/:id/opencode-models?cwd=`, `/grok-models?cwd=`, `/copilot-models?cwd=`, `/kimi-models?cwd=` | `cwd` query required (400 without) |
| `GET /api/machines/:id/opencode-model-variants?cwd=` | Effort variants per OpenCode model; `cwd` optional |

### Machines & spawning

Source: `hub/src/web/routes/machines.ts`; schemas `SpawnSessionRequestSchema`, `MachineListDirectoryRequestSchema`, `MachinePathsExistsRequestSchema`, `RenameMachineRequestSchema` (`shared/src/apiTypes.ts`), `MachineSchema` (`shared/src/schemas.ts`).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/machines` | — | `{machines: Machine[]}` (online machines in the caller's namespace) |
| `PATCH /api/machines/:id` | `{displayName}` (trimmed; ≤ 64 chars; empty clears back to hostname) | `{ok: true}` |
| `GET /api/machines/:id/agent-availability` | — | `{agents: {agent, available, reason?: 'not_found'\|'invalid_configuration'}[]}`; 409 `runner_upgrade_required` on old runners |
| `POST /api/machines/:id/spawn` | `{directory, agent?, model?, effort?, modelReasoningEffort?, yolo?, permissionMode?, sessionType?: 'simple'\|'worktree', worktreeName?, serviceTier?, collaborationMode?, copilotAgentMode?, startingMode?: 'remote'\|'pty', parentSessionId?}` | `{type: 'success', sessionId}` \| `{type: 'error', message, code?, agent?}` (agy accepts only `remote`). `parentSessionId` is the session that asked for the spawn; the new session's `metadata.groupLeaderId` becomes that session's own leader, or that session if it has none. An id the namespace cannot see is ignored. |
| `POST /api/machines/:id/list-directory` | `{path, includeHidden?}` | `{success, entries?: (DirectoryEntry & {isGitRepo?})[], error?}` |
| `POST /api/machines/:id/paths/exists` | `{paths: string[]}` (≤ 1000) | `{exists: Record<string, boolean>, outsideWorkspaceRoots?: string[]}` |
| `POST /api/machines/:id/restart-runner` | `{}` | `{message}`; errors carry `code`: 404 `machine_not_found`, 503 `machine_offline`, other Runner failures 500 |

Agent quota queries are optional machine-scoped RPCs. The Runner resolves the
selected Claude Code/Codex/Kimi credentials locally; these endpoints never
return credential values. They return `409 runner_upgrade_required` when the
connected Runner predates the usage-query capability.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/machines/:id/usage-query/settings?agent=claude\|codex\|kimi` | — | `{agent, enabled, templateId, template, credentials: {baseUrl, apiKey}}`; credential entries contain only `configured` and `source` |
| `PUT /api/machines/:id/usage-query/settings` | `{agent, enabled, templateId, template}` | Same sanitized settings response |
| `POST /api/machines/:id/usage-query/test` | `{agent, template}` | Sanitized `UsageQueryResult`; provider/test failures use `{status: 'error', error}` |
| `POST /api/machines/:id/usage-query/query` | `{agent, force?}` | Sanitized `UsageQueryResult`; Runner cache TTL is five minutes and `force=true` bypasses it |

`GET /api/machines/:id/agent-quotas?refresh=1` returns the Runner's built-in
quota inspection for the agent accounts on that machine (`409
runner_upgrade_required` without the `agent-quotas` machine capability). The
owner-only `GET /api/usage/quotas` below aggregates it across online machines.

An error result keeps the last successful windows when one exists and marks the
result `stale: true`; a failed attempt is still recorded in `queriedAt`. The
Runner suppresses automatic retries for 30 seconds after a failed refresh.

Note the spawn response is discriminated on `type`, not HTTP status — a failed
spawn is still HTTP 200. Stable spawn failure codes are
`agent_unavailable`, `runner_upgrade_required`, and
`outside_workspace_roots`. Clients should fetch Agent availability when the
machine is selected and use that result to drive the form. The runner performs
the authoritative availability check as part of spawning, covering changes
after the form-level query without requiring a duplicate client RPC.
Availability checks executables and static runner configuration only; it does
not execute the Agent or verify account/login state.

Directory listing and spawning use the same workspace-root policy. With no
`metadata.workspaceRoots`, paths are unrestricted beyond the runner account's
filesystem permissions; `metadata.homeDir` is only a suggested starting location.
Explicit roots restrict both operations, after canonical symlink resolution.
Listings classify allowed directory symlinks as directories and omit links
whose targets escape the configured roots. Dot-prefixed entries require
`includeHidden: true`. Autocomplete clients can suggest known workspace roots
from metadata while a user types their prefix, without listing a root's
out-of-bounds parent.

### Git & files (RPC-wrapped)

Source: `hub/src/web/routes/git.ts`. Git endpoints return the **raw command output** — `GitCommandResponse` `{success, stdout?, stderr?, exitCode?, error?}` — and the client parses `stdout` itself (reference parsers: `web/src/lib/gitParsers.ts`).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/sessions/:id/git-status` | — | `GitCommandResponse` (raw `git status` stdout) |
| `GET /api/sessions/:id/git-diff-numstat` | Query: `staged=true\|false` | `GitCommandResponse` (raw `git diff --numstat` stdout) |
| `GET /api/sessions/:id/git-diff-file` | Query: `path` (required), `staged?` | `GitCommandResponse` (raw unified diff) |
| `GET /api/sessions/:id/file` | Query: `path` (required) | `{success, content?, size?, modified?, error?}` — `content` is **base64** (decode before display; web ref: `web/src/routes/sessions/file.tsx`) |
| `GET /api/sessions/:id/files` | Query: `query?`, `limit?` (1–500, default 200) | `{success, files: [{fileName, filePath, fullPath, fileType: 'file', size?, modified?}], pathSearch?: boolean}`; filename queries use ripgrep-backed fuzzy search, non-wildcard queries containing a path separator use an exact workspace-relative/absolute path lookup, and a trailing `/` or Windows `\\` searches recursively under that directory |
| `GET /api/sessions/:id/directory` | Query: `path?` (empty = session root) | `{success, entries?: [{name, type: 'file'\|'directory'\|'other', size?, modified?}], error?}` |

When the session has no `metadata.path` yet, these return HTTP 200 `{success: false, error: 'Session path not available'}`.

### Generated images

Source: `hub/src/web/routes/git.ts` (same file).

| Method & path | Response |
|---|---|
| `GET /api/sessions/:id/generated-images/:imageId` | **Raw bytes** with `Content-Type`, `Content-Disposition`, `ETag: "<imageId>"`, `Cache-Control: private, max-age=31536000, immutable`; `404` JSON when missing |

The image id is an immutable content fingerprint, so it doubles as the ETag: send `If-None-Match` and the hub answers `304` *without* the CLI round-trip. Cache aggressively (iOS: URLCache honors this automatically; Android: OkHttp cache).

### Uploads (message attachments)

Source: `hub/src/web/routes/sessions.ts` (`UploadFileRequestSchema`, `InitChunkedUploadRequestSchema`).

| Method & path | Request | Response |
|---|---|---|
| `POST /api/sessions/:id/upload` | JSON `{filename, content, mimeType}` — `content` is **base64**; decoded size limit 50 MB → `413` | `{success, path?, error?}` — pass the resulting metadata in `attachments` of send-message |
| `POST /api/sessions/:id/uploads` | JSON `{filename, size, mimeType}` (`size ≥ 0`) — starts a chunked upload session; oversized `size` → `413` (`upload_too_large`), older CLI runner → `503` (`rpc_target_missing`) | `{success, uploadId?, chunkSize?, maxUploadBytes?, error?, code?}` |
| `POST /api/sessions/:id/uploads/:uploadId/chunk?index=<n>` | Raw binary body (`Content-Type: application/octet-stream`, `1 B – 8 MB`) for zero-based sequential chunk index `n` | `{success, receivedBytes?, error?, code?}` (`413` `upload_chunk_too_large`, `400` `upload_invalid_chunk`, `409` `upload_size_mismatch`/`upload_conflict`, `404` `upload_not_found`) |
| `POST /api/sessions/:id/uploads/:uploadId/finalize` | — | `{success, path?, error?, code?}` (`409` `upload_incomplete`) |
| `POST /api/sessions/:id/uploads/:uploadId/abort` | — | `{success, error?, code?}` (idempotent when already aborted/missing) |
| `POST /api/sessions/:id/upload/delete` | `{path}` | `{success, error?}` |

All upload endpoints require an active session. Small files (`≤ 8 MB` in the web client) use single-request `POST /api/sessions/:id/upload`, while larger files stream sequentially via `/uploads` to avoid whole-file base64 memory amplification and Socket.IO's 48 MB RPC frame limit. Set `HAPI_MAX_UPLOAD_BYTES` on both Hub and CLI runner to configure the chunked upload ceiling (default `536870912` = 512 MiB, clamped to 10 GiB).

### Scratchlist

Source: `hub/src/web/routes/sessions.ts` (scratchlist section); schemas `ScratchlistEntryCreateRequestSchema`, `ScratchlistEntryUpdateRequestSchema`, caps `SCRATCHLIST_MAX_ENTRIES = 200`, `SCRATCHLIST_MAX_TEXT_LENGTH = 10000` (`shared/src/apiTypes.ts`).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/sessions/:id/scratchlist` | — | `{entries: ScratchlistEntry[]}` (`{entryId, text, createdAt, updatedAt, attachments[]}`) |
| `POST /api/sessions/:id/scratchlist` | `{text, entryId?, createdAt?, attachments?}` (text ≤ 10 000; text or attachments required) | `201 {entry}`; `200 {entry}` when `entryId` already exists (idempotent retry); `409 code: 'scratchlist_at_cap'` at 200 entries |
| `PUT /api/sessions/:id/scratchlist/:entryId` | `{text?, attachments?}` (at least one) | `{entry}` |
| `DELETE /api/sessions/:id/scratchlist/:entryId` | — | `{ok: true}` |
| `GET /api/sessions/:id/scratchlist/limits` | — | `{limits}` (attachment size/count/byte budgets) |
| `POST /api/sessions/:id/scratchlist/upload` | JSON `{filename, content (base64), mimeType}` | `{success, attachment}`; `413 code: 'scratchlist_attachment_too_large'` |
| `GET /api/sessions/:id/scratchlist/attachments/:attachmentId` | — | **Raw bytes** (`Content-Type` from stored metadata) |
| `DELETE /api/sessions/:id/scratchlist/attachments/:attachmentId` | — | `{ok: true}`; `409 code: 'scratchlist_attachment_in_use'` while referenced by an entry |

Mutations bump `scratchlistUpdatedAt` in the session's SSE patch — use it as a refetch trigger, not as data.

### Voice dictation (the one multipart endpoint)

Source: `hub/src/web/routes/voice.ts`.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/voice/transcription/providers` | — | `{providers: [{id, label, modes}]}` — only providers whose keys are configured on the hub |
| `POST /api/voice/transcription` | `multipart/form-data`: `file` (audio, ≤ 25 MB, `audio/*` or webm/mp4), `provider` (`openai`\|`elevenlabs`\|`deepgram`\|`groq`\|`openai-compatible`), `mode` = `standard`, `language?` (BCP-47-ish, ≤ 35 chars) | `{text, language?}`; `413` body too large, `400` bad field |

Native apps currently use standard transcription only. Realtime dictation,
voice-assistant tokens and WebSocket proxies are used by the web voice UI;
see [Other hub surfaces](#other-hub-surfaces).

### Usage & storage (owner-only)

Source: `hub/src/web/routes/usage.ts`, `hub/src/web/routes/storage.ts`. Both `403` unless namespace is `default` ([Auth → Namespaces](./auth.md#namespaces)).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/usage/summary` | Query: `range=7d\|30d\|all` (default 7d), `timeZone` (IANA, validated) | `UsageSummaryResponse` `{range, totals, daily[], byAgent[], byModel[], updatedAt}` |
| `GET /api/usage/quotas` | Query: `refresh=1\|true` (bypass Runner caches) | `UsageQuotasResponse` `{machines: [{machineId, machineName, supported, accounts[], fetchedAt, error?}], updatedAt}`; `Cache-Control: no-store` |
| `GET /api/storage/sqlite` | — | `{path, databaseBytes, walBytes, shmBytes, totalBytes}` |

### Agent activity

Source: `hub/src/web/routes/activity.ts`. Scoped to the caller's namespace (not owner-only).

| Method & path | Request | Response |
|---|---|---|
| `GET /api/activity` | Query: `since`, `until` (epoch ms; default the 24 h before `until`, which defaults to now; at most 31 days; else `400`) | `AgentActivityResponse` `{since, until, generatedAt, sessions[]}`. Each session: `{id, flavor, agentSessionId, machineId, host, machineName, path, title, turns[], waits[]}`. A turn is `{start, end, endReason, startedBy}` with `end: null` while the agent is still working; turns are persisted when `thinking` flips, so they survive hub restarts. Waits are permission prompts and questions raised during the turns, `{start, end, kind: 'permission'\|'input', tool}`, with `end: null` while still pending. |

### Devices (Android / iOS push)

Source: `hub/src/web/routes/devices.ts`; full push contract in [`native-companion-contract.md`](../native-companion-contract.md).

| Method & path | Request | Response |
|---|---|---|
| `POST /api/devices/register` | `{token, platform: 'phone'\|'wear'\|'ios', deviceId, pushKey?}` (deviceId: any stable 1–128-char install id) | `{ok: true}` (upsert) |
| `DELETE /api/devices/register` | `{token}` | `{ok: true}` |

`pushKey` is base64 of exactly 32 bytes. It is required for iOS; phone
registrations may omit it for direct FCM, but Android relay delivery requires
it and the current Android app supplies it. Supplied phone keys are validated;
Wear ignores the field. Invalid registration bodies return 400. Upserts are
keyed by `(namespace, deviceId, platform)`. The `wear` protocol value does not
imply a Wear OS app is included in this repository.

### Visibility

Source: `hub/src/web/routes/events.ts` (`POST /visibility`).

| Method & path | Request | Response |
|---|---|---|
| `POST /api/visibility` | `{subscriptionId, visibility: 'visible'\|'hidden'}` | `{ok: true}`; `404` when the SSE subscription is gone |

`subscriptionId` comes from the SSE `connection-changed` event ([SSE](./sse.md)). Report foreground/background transitions so the hub can suppress redundant push notifications while the app is visibly connected.

### Hub settings (read)

Source: `hub/src/web/routes/hubSettings.ts`.

| Method & path | Response |
|---|---|
| `GET /api/hub-settings` | `{sessionSummaryContract: boolean, sessionSummaryInChat: boolean, followUpDefault?: 'queue'\|'steer'}` — readable by any namespace; a hub without `followUpDefault` queues |

### SSE

`GET /api/events` is the realtime channel — subscription params, resume handshake, and reconnect policy are specified in [SSE](./sse.md). Its gzip behavior differs from the JSON endpoints (streaming compression with per-event flush), also covered there.

## Other hub surfaces

These surfaces exist on the hub but are not exposed by the current native
apps. This is a feature inventory, not a protocol-version ban. Client-type
restrictions and owner authorization still apply; the CLI plane below is
internal and must never be used by clients.

| Area | Paths | Current use or restriction |
|------|-------|------------------|
| Codex Desktop import | `/api/codex/*` (`hub/src/web/routes/codexDesktop.ts`) | Desktop-import tooling |
| Local session import | `GET /api/{pi,opencode,claude}/sessions?machineId=&cwd=`, `POST /api/{pi,opencode,claude}/import-sessions` `{sessionIds, machineId?, cwd?}` (`hub/src/web/routes/localSessions/`) | Import registry for local agent histories; Codex uses `/api/codex/*` |
| Work graph | `/api/work-graph/*` (`hub/src/web/routes/workGraph.ts`) | Web-only feature |
| Web Push | `/api/push/*` (`hub/src/web/routes/push.ts`) | Browser Push API; natives use `/api/devices/register` (Android/iOS push contract) |
| Hub settings write | `PUT /api/hub-settings` | Owner-only hub administration |
| Session jobs | `GET /api/sessions/:id/jobs`, `PUT`/`PATCH`/`DELETE /api/sessions/:id/jobs/:jobKey`, `POST /api/sessions/:id/jobs/:jobKey/clear-stale` (requires the observed `startedAt`, `heartbeatAt` and, when present, `runId`; returns 409 if changed or still fresh) | Web job meters and controls; see [Session jobs](../../guide/session-jobs.md) |
| Telegram | `POST /api/bind` | Telegram Mini App binding only |
| Web voice | `/api/voice/token`, `/voices`, `/backend`, `/gemini-token`, `/qwen-token`, `/qwen-ws`, `/gemini-ws`, `/transcription/realtime-token`, `/telemetry`, credentials endpoints | Realtime assistant/dictation and provider administration; native apps use standard dictation |
| Cursor maintenance | `/api/sessions/:id/migrate-to-acp`, `/cursor-chat-store` | Desktop store migration |
| Session export | `GET /api/sessions/:id/export` | Whole-session export (web and iOS); separate from Android's full-text reader file export |
| **CLI plane** | `/cli/*` (`hub/src/web/routes/cli.ts`), including the resume/handoff helpers (`/cli/sessions/resumable`, `/resume-target`, `/prepare-local-resume`, `/prepare-stop`, `/handoff-local`, `/opencode-rewind`, `/clear-opencode*`) | **Forbidden for clients** — internal CLI↔hub surface; authenticates with the raw access token instead of a JWT and bypasses the client middleware. Never call it from a client, and never send the access token as a bearer anywhere except `POST /api/auth`'s JSON body |

### Session title protection

`metadata.titleLocked` is an optional, Hub-owned boolean exposed in session detail,
list summaries and metadata events. Missing means unlocked. The two user title
PATCH routes above accept `titleLocked` and save it atomically with the title;
omitting it preserves the existing lock. A lock-only PATCH omits `name` and
preserves the existing name/summary fields. A manual rename alone does not lock a
session. Agent metadata writes cannot set or clear this flag. While locked, the
Hub preserves both `name` and `summary` across agent writes; user title saves
remain allowed. Unlocking preserves the current title until a future update.

`metadata.promptTitle` is an optional, Hub-owned provisional title: the first
non-command user prompt, with whitespace collapsed and capped at 80 characters.
The Hub sets it once, only while the session has neither `name` nor `summary`;
agent metadata writes cannot set or clear it. Clients display titles in the
order `name`, `summary`, `promptTitle`, then the path fallback. Because
`promptTitle` is separate from `summary`, it never blocks generated or native titles.

`metadata.groupLeaderId` is an optional, Hub-owned session id carried on both
the session and its list summary. It is set once, when the session is created
through `POST /api/machines/:id/spawn` with a `parentSessionId`, and agent
metadata writes cannot set or clear it. The session it names is the leader of
a two-level group and never has a `groupLeaderId` of its own. Clients may nest
members under the leader; a client that ignores the field lists them as
ordinary sessions. The leader can be deleted, so the id may not resolve.
