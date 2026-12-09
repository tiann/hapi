---
description: "How native HAPI clients decode session messages into chat blocks, mirroring the web chat pipeline."
---

# Message decode tree

**Audience:** Implementers of native HAPI clients (iOS / Android). This page specifies how to decode `DecryptedMessage.content` into renderable chat structure. This is the largest porting surface — the reference pipeline is `web/src/chat/` (~4600 lines); this page is its wire-level contract. Companion pages: [pagination](./pagination.md) (how messages arrive), [sse](./sse.md) (live delivery).

Source of truth: `shared/src/schemas.ts` (`DecryptedMessageSchema`), `shared/src/messages.ts` (envelope helpers), `web/src/chat/normalize.ts`, `web/src/chat/normalizeUser.ts`, `web/src/chat/normalizeAgent.ts`, `web/src/chat/types.ts`, `hub/src/store/contentCodec.ts`.

---

## Wire shape

```ts
type DecryptedMessage = {
  id: string                  // server uuid (optimistic rows: == localId until echoed)
  seq: number | null          // per-session insert counter
  localId: string | null      // client-generated id for optimistic reconciliation
  content: unknown            // the role-wrapped envelope — everything below
  createdAt: number           // hub receive time (epoch ms)
  invokedAt?: number | null   // when the agent consumed it (null = still queued)
  scheduledAt?: number | null // future-scheduled sends
  deliveryState?: 'indeterminate' // steer dispatched, outcome unproven; explicit retry/cancel required
}
```

`content` is deliberately `unknown` on the wire. **Decoding must be total**:
never crash on unfamiliar content. Use stringified fallbacks for unknown
envelopes, and follow the family-specific skip/validation rules below for
known transport records (see [Fallback rules](#fallback-rules)).

---

## Envelope

`content` is a role-wrapped envelope:

```ts
{ role: 'user' | 'agent', content: <payload>, meta?: unknown }
```

Unwrap algorithm (`unwrapRoleWrappedRecordEnvelope`, `shared/src/messages.ts`) — a record qualifies when it has a string `role` and a `content` key; if `content` itself is not one, also probe, in order:

1. `content.message`
2. `content.data.message`
3. `content.payload.message`

No envelope found ⇒ render the **whole** `content` as stringified agent text. `role` other than `user`/`agent` ⇒ stringify `record.content` as agent text.

### `meta`

Opaque record; carry it through. Known keys:

| Key | Values | Meaning |
|---|---|---|
| `sentFrom` | `'webapp'`, `'telegram-bot'`, `'cli'`, … | Origin of a user message. **`'cli'` marks CLI-echo traffic**: user/assistant text containing `<command-name>`, `<command-args>`, `<command-message>`, or `<local-command-stdout>` tags renders as a monospace *cli-output* block instead of a chat bubble, and a `<command-name>` block merges with its `<local-command-stdout>` follow-up (`web/src/chat/reducerCliOutput.ts`). |
| `deliveryMode` | `'queue'` \| `'steer'` | Durable delivery intent of a user send (see [pagination](./pagination.md#send-constraints)). Absent = `queue`. |

---

## Decode tree

```
DecryptedMessage.content
└─ unwrap envelope → { role, content: payload, meta? }
   ├─ role: 'user'
   │   ├─ payload is string                → user text
   │   ├─ payload {type:'text', text, attachments?} → user text (+ attachments)
   │   └─ anything else                    → user text (stringified payload)
   └─ role: 'agent' — dispatch on payload.type
       ├─ 'codex'   → generic agent family        (payload.data.type dispatch)
       ├─ 'output'  → Claude SDK passthrough + agy (payload.data.type dispatch)
       ├─ 'event'   → AgentEvent union             (payload.data)
       └─ unknown   → agent text (stringified payload)
```

---

## `role: 'user'` payloads

Reference: `web/src/chat/normalizeUser.ts`.

| Payload | Result |
|---|---|
| bare `string` | user text |
| `{type:'text', text: string, attachments?: AttachmentMetadata[]}` | user text with attachments. Each attachment is accepted only when `id`, `filename`, `mimeType` (strings), `size` (number), `path` (string) are all present; optional `previewUrl`. Invalid entries are skipped, an empty result means "no attachments". |
| anything else | user text = stringified payload (**never drop**) |

---

## `role: 'agent'` — family `'codex'`

`payload.type === 'codex'` (`AGENT_MESSAGE_PAYLOAD_TYPE`, `shared/src/modes.ts:8`) is the **generic agent envelope** used by the non-Claude-SDK flavors (codex, gemini, cursor, copilot, grok, opencode, pi, kimi; agy uses the `'output'` family below). Dispatch on `payload.data.type` (`web/src/chat/normalizeAgent.ts`):

| `data.type` | Payload fields | Renders as |
|---|---|---|
| `message` | `message: string`, `id?` (stream id), `streamSnapshot?` | Agent text. If the text is a bare JSON object with review markers (`findings` / `overall_correctness` / `overall_explanation`), parse it as a **codex review** block instead — unless it is a Pi stream snapshot (`streamSnapshot: true` or `id` matching `/^pi-.+-turn-\d+-message-\d+-text-\d+$/`), which is always plain text. |
| `reasoning` | `message: string`, `id?` | Reasoning (thinking) block. |
| `error` | `message: string` | Error event row. |
| `tool-call` | `callId`, `name?`, `input?`, `description?`, `nativeTitle?/title?`, `nativeKind?/kind?`, `progress?` | Open a tool card keyed by `callId`. |
| `tool-call-result` | `callId`, `output`, `is_error?` | Complete the tool card with the same `callId`. |
| `generated-image` | `imageId`/`image_id`, `fileName`/`file_name`, `mimeType`/`mime_type`, `id?`, `source?` | Inline generated image (fetch via the images REST endpoint). Missing `imageId` ⇒ drop. |
| `context_compacted` | `trigger?`, `preTokens`/`pre_tokens` | `compact` event row. |
| `compact-summary` | `summary`, `tokensBefore?`, `estimatedTokensAfter?` | `compact-summary` event row. |
| `token_count` | `info: {last \| total \| …}`, `thread_id?`, `scope?` | Usage sample (event). Prefer `info.last*` over `info.total*`; `context_tokens` falls back to `input_tokens`; `modelContextWindow` → `context_window`. Unparseable usage ⇒ drop. |
| `thread_goal_updated` | `goal {threadId, objective, status, tokenBudget?, tokensUsed?, timeUsedSeconds?, createdAt?, updatedAt?}`, `threadId?`, `turnId?` | `thread-goal-updated` event. `status` ∈ `active\|paused\|budgetLimited\|usageLimited\|blocked\|complete`; invalid goal ⇒ drop. |
| `thread_goal_cleared` | `threadId?` | `thread-goal-cleared` event. |
| `plan` | `entries`/`items`/`steps`: list of steps | Synthetic completed `update_plan` tool pair (cursor flavor). Steps accept `step\|content\|text\|title\|description` + `status\|state` (normalized to `pending\|in_progress\|completed`). Empty plan ⇒ drop. |
| `plan_update` | `plan`/`update`/`items`/`steps` | Same, codex flavor. |
| `agent-run-start` / `agent-run-update` / `agent-run-trace` | run payload | Background agent-run event rows (windowed separately, see [pagination](./pagination.md#client-windowing-normative-recommendation)). Child lifecycle updates carry `agentTurnId`, distinct from a parent tool's `turn_id`; see timing rules below. |
| *anything else* | — | **Drop silently** (`normalize.ts`: unknown codex content returns `null`, not a stringified bubble). |

Snake_case/camelCase field pairs above are both accepted — always probe both.

For child lifecycle updates, numeric `startedAt` / `started_at` and `completedAt` / `completed_at` are Unix milliseconds. Both timestamps belong to `agentTurnId`: a different turn cannot inherit either timestamp, while explicit `null` preserves a native timestamp only for the same turn and otherwise leaves it unknown. Track whether timestamps were native or delivery-time fallbacks: explicit unknown timing clears a fallback even if the queued event arrived first.

An unknown start means unknown duration, even if the card's creation time or a native finish time is available. A live Running update with an omitted start may use the row's `createdAt` only when first establishing that turn; once recovered as unknown, the start remains unknown until native timing arrives. An omitted finish may use the terminal row's `createdAt` only when first completing a live turn; it cannot replace an already recovered unknown finish.

A terminal child turn cannot be reopened by its queued Running update, but that update can still supply native timing for the same turn. Initial/reconnect recovery emits Running for the latest active turn and a terminal update for the latest finished turn. Once child timing is known, trace rows, parent-tool timestamps and card merges must not replace it. Parent-tool events without `agentTurnId` are advisory once the child's own lifecycle is known: they may fill in task metadata but cannot replace its status. This applies to historical and queued native parent events, regardless of parent/child replay order.

---

## `role: 'agent'` — family `'output'` (Claude SDK passthrough)

`payload.data` is a Claude Code SDK log entry, forwarded verbatim. Envelope-level fields on `data`: `uuid`, `parentUuid`, `isSidechain?`, `parentToolUseId?`, `timestamp?` (ISO-8601 execution-machine clock — parse to epoch ms, fall back to `createdAt`), and the flags below.

**Skip filters — evaluate first** (`isSkippableAgentContent` / `isClaudeChatVisibleMessage`):

- `data.isMeta` or `data.isCompactSummary` truthy ⇒ hidden.
- `data.type === 'rate_limit_event'` or `'tool_progress'` ⇒ hidden.
- `data.type === 'system'` with `subtype` **not** in `{api_error, turn_duration, microcompact_boundary, compact_boundary, away_summary}` ⇒ hidden.
- Empty `away_summary` / empty `agy_message` ⇒ hidden.

Then dispatch on `data.type`:

### `assistant`

`data.message` = `{model?, content, usage?}`. `content` is a string (⇒ one text block) or an array of blocks:

| Block | Fields | Renders as |
|---|---|---|
| `text` | `text` | agent text |
| `thinking` | `thinking` | reasoning |
| `tool_use` | `id`, `name`, `input` | tool card open (`description` convention: `input.description` when present) |

Other block types are ignored. `message.usage` carries `input_tokens`, `output_tokens`, `cache_creation_input_tokens?`, `cache_read_input_tokens?`, `service_tier?`, `context_window?`.

### `user`

Despite the name, these arrive through the agent path (tool results and system-injected turns). `data.message.content` cases:

| Case | Renders as |
|---|---|
| array with `tool_result` blocks `{tool_use_id, content, is_error?, permissions?}` | tool card completion. Prefer entry-level `data.toolUseResult` over the block's `content` when present. `permissions` = `{date, result:'approved'\|'denied', mode?, allowedTools?, decision?}` — merge into the tool card's permission state. |
| string content (any), or sidechain array-of-text | **sidechain marker** `{prompt}` — subagent prompts and system-injected turns; group under the parent Task tool card via `parentToolUseId` (fallback: exact prompt match). |
| non-sidechain array that is *entirely* `text` blocks | a real user message the CLI wrapped as output ⇒ render in the **user** lane. |
| `text` blocks mixed with tool results | agent text blocks. |

### `system` subtypes → event rows

| `subtype` | Fields | Event |
|---|---|---|
| `api_error` | `retryAttempt`, `maxRetries`, `error` | `api-error` |
| `turn_duration` | `durationMs`, `messageId?` | `turn-duration {durationMs, targetMessageId?}` |
| `microcompact_boundary` | `microcompactMetadata {trigger, preTokens, tokensSaved}` | `microcompact` |
| `compact_boundary` | `compactMetadata {trigger, preTokens}` | `compact` |
| `away_summary` | `content: string` | `recap {text}` |

### `summary`

`data.summary: string` ⇒ conversation-summary content block.

### agy (Antigravity) — also in the `'output'` family

| `data.type` | Renders as |
|---|---|
| `agy_message` | Agent text (`data.content`, per-turn `data.model?`). Empty ⇒ skip. Text starting `Inside the task-NNN log` ⇒ compact `AgyTaskLog` chip (synthetic completed tool pair). Echoed raw task results (`[Message] timestamp=…` trailer) are stripped from the prose. |
| `agy_tool_action` | Synthetic **completed** tool pair (tool-call + tool-result, same id — prefer `data.toolUseId`, falling back to the message id). `name === 'SYSTEM_MESSAGE'` ⇒ `AgyAsyncTask` background-task card; `name === 'ERROR_MESSAGE'` ⇒ `AgyError` card (`is_error: true`); otherwise map agy tool names to canonical ones (`run_command`→Bash, `view_file`→Read, `write_to_file`→Write, `replace_file_content`→Edit, `grep_search`→Grep, `list_dir`→LS) and translate arg keys (`CommandLine`→`command`, `TargetFile`→`file_path`, …), stripping agy's result preambles/trailers. See `normalizeAgent.ts` for the exact strip rules. |

### Unknown `'output'` types

A visible `data.type` not matched above ⇒ stringified agent text fallback (unlike the codex family, which drops).

---

## `role: 'agent'` — family `'event'`

`payload.data` is one `AgentEvent` (`web/src/chat/types.ts` lines 17–36). The union is **open-ended** — the last member is `{type: string} & Record<string, unknown>`; tolerate unknown types (render generically or ignore, never crash).

| `type` | Fields |
|---|---|
| `switch` | `mode: 'local' \| 'remote'` |
| `message` | `message: string` |
| `error` | `message: string` |
| `title-changed` | `title: string` |
| `limit-reached` | `endsAt: number`, `limitType: string` |
| `limit-warning` | `utilization: number` (0–1), `endsAt`, `limitType` |
| `ready` | — |
| `api-error` | `retryAttempt`, `maxRetries`, `error: unknown` |
| `turn-duration` | `durationMs`, `targetMessageId?` |
| `microcompact` | `trigger`, `preTokens`, `tokensSaved` |
| `compact` | `trigger`, `preTokens` |
| `compact-summary` | `summary`, `tokensBefore?`, `estimatedTokensAfter?` |
| `recap` | `text` |
| `thread-goal-updated` | `goal: ThreadGoal`, `threadId?`, `turnId?` |
| `thread-goal-cleared` | `threadId?` |
| `abort-restore` | `text` |
| *(catch-all)* | `{type: string, …}` |

Several event rows are also synthesized by the other two families (system subtypes, `context_compacted`, `token-count`, `agent-run-*`) — the renderer should treat them uniformly. Note: `event`-family `message` rows whose text is a `Goal …` status line are filtered by the **hub** at ingest and from REST pages (`isRedundantGoalStatusEventContent`, `shared/src/messages.ts`); clients need no special handling.

---

## Fallback rules

| Situation | Behavior |
|---|---|
| No unwrappable envelope | stringify whole `content` as agent text |
| `role` not `user`/`agent` | stringify `record.content` as agent text |
| user payload unrecognized | stringify as user text |
| `'codex'` family, unknown `data.type` | **drop** (return nothing) |
| `'output'` family, hidden by skip filters | **drop** |
| `'output'` family, visible but unknown `data.type` | stringify as agent text |
| `'event'` family, `data` lacks a string `type` | stringify as agent text |

"Stringify" = a stable JSON serialization (web: `safeStringify`) rendered as
plain text. Known event types also have the validation/empty-content skip
rules listed above (for example, an image without an ID or unparseable usage).
The golden fixtures and normalizer are authoritative; do not turn those
transport-only records into fallback chat bubbles.

---

## Truncation marker

At ingest the hub head+tail-truncates strings longer than `64 * 1024`
**UTF-16 code units** (`String.length`, not bytes) inside agent-role content
(`hub/src/store/contentCodec.ts`): first `48 * 1024` units +
`\n…[hapi: truncated N chars]…\n` + last `12 * 1024` units. User-role content
is never truncated (it is delivered verbatim to the CLI). The operation is
idempotent and applied deep (arrays/objects).

Clients must render truncated strings as-is (recognizing the `…[hapi: truncated N chars]…` marker is optional polish), must not assume tool results are complete, and must never choke on the marker.

---

## Permission requests are NOT messages

Pending tool approvals never appear in the message stream. They live on the session object (`shared/src/schemas.ts`):

```ts
session.agentState = {
  requests?:          Record<requestId, { tool: string, toolCallId?: string, arguments: unknown, createdAt?: number | null }>
  completedRequests?: Record<requestId, {
    tool, toolCallId?: string, arguments, createdAt?, completedAt?,
    status: 'canceled' | 'denied' | 'approved' | 'resolved',
    reason?, mode?, allowTools?: string[],
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
    answers?: Record<string, string[]>                     // flat    (AskUserQuestion)
            | Record<string, { answers: string[] }>        // nested  (request_user_input)
  }>
}
```

`agentState` updates arrive as a versioned SSE patch — apply it under the version gate described in [sse.md](./sse.md#versioned-patch-algorithm). Render pending `requests` as approval cards interleaved with the chat (the web reducer keys them to the matching `tool_use` when one exists); on resolution the entry moves to `completedRequests`, whose `status`/`answers` back-fill the tool card's permission state. Decide via `POST /api/sessions/:id/permissions/:requestId/approve` (`{mode?, allowTools?, decision?, answers?}`) or `…/deny` (`{decision?}`) — see [rest.md](./rest.md). Session-list badges come precomputed on `SessionSummary.pendingRequestsCount` / `pendingRequests` (≤ 5 entries).

The hub compacts answered entries on write, and rows written before
compaction when serving them, keyed by the session's flavor (stored
metadata). Only the entries that are new to `completedRequests` are
compacted: for an entry the stored row already has, the row keeps only
the stored `arguments` — the incoming entry decides the other fields, a
resumed CLI resends the answers it was served — so a session reopened
under another flavor keeps the inputs already stored for its answers, a
question dismissed and stored `canceled` can still be resolved with
answers, and a client that resends an answered entry with its `arguments`
does not bring them back. The `arguments` of a new entry
survive unless the session's flavor
is one whose writer is verified against the transcript: Claude correlates
every permission request with its transcript tool_use by deep-equal input,
and the Codex projection synthesizes the call row from the same item the
approval came from, which is where clients get what they render for those
cards (the command, the patch diff); the approval-only fields the copy held
(message, cwd, grantRoot) are not rendered from it. Flavor `claude` clears the
Claude tools (`AskUserQuestion`, `ExitPlanMode`/`exit_plan_mode`, `Bash`,
`Edit`, `Write`, `Read`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, `TodoWrite`,
`MultiEdit`, `NotebookEdit`, `Task`, `Skill`, `SlashCommand`,
`ListMcpResources`, `ReadMcpResource`) and `mcp__`-prefixed tools; flavor
`codex` clears `CodexBash`, `CodexPatch` and `mcp__`-prefixed tools. Every
other flavor, and a session whose flavor is missing or unknown, keeps every
`arguments`: ACP-family agents (Cursor, agy, dsh, kimi, OpenCode, Grok,
Copilot) can omit the input from the tool call and its terminal update while
the permission or extension request carried it, so a completed Cursor plan
card still renders its plan text even when the call row carries null input,
and agy extension-form questions without a toolCallId have no transcript row
at all. Codex async questions (`request_user_input`) keep their `arguments`
in every flavor: they can stay open across turns, so their call message can
sit beyond every page and lookback. Pending `requests` always keep their
`arguments`.

`resolved` means native completion is known, but the winning answer/decision
is not. Render it neutrally; never infer approval or fill answers from an
unconfirmed local draft.

Correlate a permission with the transcript using **`entry.toolCallId ?? requestId`**,
but always submit approval/denial using **`requestId`**. Claude local-mode requests
use independent, one-shot reply IDs so stale responses cannot answer a later
request. The same identity rule applies to synthesized cards and completed
requests. A new pending reply takes precedence over an old completion for that
tool; a completion for the same reply ID takes precedence over its pending entry.

In local mode, submitting a web answer removes the actionable pending entry;
it need not immediately create a completion. Only Claude's native result confirms
which answer won the terminal/web race. Remote-wait expiration also removes the
pending entry without approving or denying the native prompt.

---

## Golden fixtures

The golden fixtures in `shared/fixtures/chat/` are the executable form of this section: input `DecryptedMessage` samples paired with the canonical decoded projection, generated from the web pipeline. A native decode implementation is correct when it reproduces them exactly — when the fixtures and this page disagree, the fixtures win.
