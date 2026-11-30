---
description: "Send, queue, steer and schedule messages to your agent; pick model and effort; attach files; use slash commands, mentions and keyboard shortcuts."
---

# Composer

The composer is the input box at the bottom of a chat. Besides sending text, it lets you queue or steer messages while the agent is busy, schedule a message for later, switch model and effort, attach files, and reference other sessions.

This page covers the web app and PWA, plus the iOS and Android apps where they differ. Voice input and dictation are covered in [Voice input and assistant](./voice-assistant.md).

## Sending while the agent is working

### Queue (default)

A message you send while the agent is mid-turn is **queued**. It is not lost or dropped — in the web app it waits in the [Pending panel](#the-pending-panel), saying where it stands in the line, and it is delivered when the current turn ends.

In the web app, a message sent while the agent is free is part of the conversation from the moment it leaves the composer: it is the last bubble in the thread, and the line under its text says **Sending…** until the agent takes it. A message sent while the agent is working waits in the Pending panel instead — it cannot go anywhere until the turn ends, and a long one standing in the conversation would cover the answer being written — and is in the conversation when the agent takes it. One message is on its way at a time: a message typed behind another waits in the same panel, with the messages scheduled for later, each saying where it stands (**Queued · 2 in line to send**). The next one waits until the hub has answered for the one before it; it is posted as soon as the agent takes that one, and two seconds after the answer at the latest, so that each message is a turn of its own. If the agent is still busy then, the message is posted anyway and delivered when the turn ends — where, as before, one turn can take the messages queued for it together.

A page keeps note of the messages it has sent that the hub has not answered, failed ones included, so that a reload finds them again; at most 50 at a time. Beyond that a message is not sent — it stays in the composer, and a notice says why — rather than an older one being dropped.

Each waiting row has:

- **Edit** — cancels the queued message and puts its text (and schedule, if any) back in the composer. For a message whose request is still on its way the hub is asked first, and the text goes back once it has cancelled it. Until then the message is kept; if the composer holds a draft by then, or the hub could not be reached, it stays in the conversation as not sent, with its text, to be edited from there — and when the hub could not be reached, only once it has confirmed the cancel can that message be sent again. When the hub says the agent had already taken the message, it is a sent message; when it could not cancel it, the message stays and asks for the outcome to be resolved.
- **Cancel** — removes it. A message whose request is still on its way is stopped on the device, and the hub is asked about it until it has answered; how the cancel went is then said. A message HAPI cannot make out — the CLI could not say whether it had passed it on — is not confirmed by the page on its own: it stays in the queue, with Retry and Cancel, for the user to decide.
- **Steer** — shown only when the agent supports it (see below).

A send that fails keeps its bubble, says why, and offers **Retry**.

Sending in the web app always queues. To push a queued message into the running turn, press its **Steer** button.

A message just sent rises out of the composer; so does the first one waiting in the panel, once the agent is free to take it.

### The Pending panel

What would otherwise stand in the way of the conversation is kept out of it, so that the conversation keeps the whole height of the screen:

- **Messages waiting for the agent** — sent while the agent was working. They go out, in order, once the agent is free, each with **Edit**, **Cancel** and, where the agent allows it, **Steer**.
- **Scheduled sends** — messages set to go out at a time still ahead.

Both are in one panel behind a tab on the right edge of the conversation, halfway down. The tab says how many messages wait there and shows the clock time of the next one that goes out. It is not shown while there is nothing to show.

Press the tab to open the panel over the conversation. It closes on a press outside it, on its **✕**, on Escape, and when the last row is gone; on a phone it takes the composer's place while it is open, as the outline does. Taking a scheduled message back with **Edit** closes it, since the text is in the composer now.

### Steer

**Steer** delivers a queued message into the turn that is already running, instead of waiting for it to finish. The agent picks it up at its next safe point. A delivered message is marked **↳ Steered** in the conversation.

| Agent | Steer support |
|-------|---------------|
| Claude | Yes, remote mode only. Claude folds the message in at the next tool boundary. Steering denies any permission request that is still waiting. |
| Codex | Yes |
| OpenCode | Yes |
| Cursor | Yes for ACP sessions. Older stream-json Cursor sessions cannot steer. |
| Antigravity | Yes when running over `agy acp`. The steer is folded in after any running tool call finishes. |
| Pi | Yes |
| Gemini, Kimi, Copilot, Grok Build, DeepSeek Harness | No — messages always queue |

Steer appears only while the session is active, a turn is running, and the session is controlled remotely (not from the local terminal). Scheduled messages cannot be steered.

If HAPI cannot confirm whether a steer reached the agent, the row says so and offers **Retry** or **Cancel**. A failed steer leaves the message in the queue.

### On iOS and Android

The native apps list the queued messages in a bar above the composer, which works the same way, with **Steer**, **Edit**, and **Cancel** per row. The native apps also let you steer at send time: while a steerable turn is running, **long-press Send** and choose **Send & steer into current turn**. A normal tap queues.

## Scheduled send

Use the **clock** button in the composer toolbar to send a message later.

- **Relative** presets: +5m, +30m, +1h, +4h. The delay is counted from when you press Send, not from when you pick the preset.
- **Specific** time: any time up to 7 days ahead.

In the web app, scheduled messages wait in the [Pending panel](#the-pending-panel), each as **Scheduled for …**, soonest first, with **Edit** and **Cancel** until it fires. When its time comes, the message is one waiting for the agent like any other: in the conversation if the agent is free to take it, in the panel until then. The iOS and Android apps list them in the queued-message bar.

Limits:

- Maximum 7 days ahead; the time must be in the future.
- Scheduled messages cannot carry attachments. The attach button is disabled while a schedule is set.
- The hub must be running at the scheduled time. If the CLI is offline then, it catches up the next time it connects.

Scheduled send is available on web, iOS (clock menu with the same presets plus **Pick a Time…**), and Android (clock button with Relative and Specific tabs).

## Model and effort

Open the composer **Settings** button (or the model/effort buttons in the toolbar) to change the model, effort, and permission mode for the running session. Changes apply to the next turn.

| Agent | Model | Effort |
|-------|-------|--------|
| Claude | Yes | Yes — switched in place, without restarting Claude |
| Codex | Yes | Yes (reasoning effort, per model) |
| OpenCode | Yes | Yes, for models that advertise effort options |
| DeepSeek Harness | Yes | Yes |
| Cursor | Yes | Via model variants |
| Antigravity | Yes | Yes, when the model offers effort options |
| Copilot | Yes | Yes |
| Kimi | Yes | Yes (thinking level) |
| Grok Build | Yes | Yes, when the model offers effort options |
| Pi | Yes (provider-grouped picker) | Yes, hidden for models without reasoning |
| Gemini | Yes | No |

Most of these controls need an active session in remote mode; they are hidden or disabled while you are driving the session from the local terminal. The unset choice is shown as **Default** everywhere.

### Codex fast mode

When the current Codex model advertises a Fast service tier for your account, the composer shows a **Fast mode** toggle (Standard / Fast). It is hidden for models or accounts without a Fast tier, such as API-key sessions. The new-session form remembers your last Fast choice for Codex.

### On iOS and Android

Model and effort live in the session settings sheet (the gear in the chat). Codex Fast mode is available when creating a new session.

The hub owner can enable one automatic retry after a transient Cursor model error in iOS Settings or Android Settings → General. This is the same hub-wide preference as Web Settings → Chat; older hubs without the preference hide the switch.

## Keyboard shortcuts (web)

| Shortcut | Action |
|----------|--------|
| Enter | Send (or insert a newline, if **Settings → Chat → Enter Key** is set to *Insert newline*) |
| Ctrl/Cmd+Enter | Send, when Enter is set to insert a newline |
| Shift+Enter | New line |
| Alt+S | Send, regardless of the Enter Key setting |
| Esc | Close the settings panel or suggestions; otherwise stop the running turn; otherwise collapse the expanded editor |
| Shift+Tab | Cycle permission mode |
| Ctrl/Cmd+M | Cycle model (not available for Pi) |
| Ctrl/Cmd+Shift+D | Start or stop dictation / voice assistant |
| Ctrl/Cmd+Shift+S | Toggle the Scratchlist |
| ↑ / ↓, Tab | Move through and pick suggestions |

## Suggestions: `/`, `@`, and `$`

Typing a trigger character opens a suggestion list.

- **`/` slash commands** — the agent's built-in commands plus user, project, and plugin commands the CLI discovers. Codex built-ins that HAPI cannot run remotely (for example `/review`, `/undo`, `/diff`) show a notice instead; use natural language or run them in the local Codex TUI.
- **`@` session mentions** — mention another HAPI session. In the web app it becomes a chip; on send, the message includes that session's full ID so the agent can `inspect_peer` or `ping_peer` it (see [Peer sessions](./peer-sessions.md)). Inactive sessions are grouped in a collapsible section.
- **`@` file mentions** — Codex and Copilot sessions also list files from the session's working directory.
- **`$` skills** — skills available to the session.

The iOS and Android apps support slash-command suggestions and `@` session and file mentions (files for Codex and Copilot).

## Attachments

Attach files with the paperclip button, drag and drop, or paste (images and other files). Multiple attachments can be reordered before sending; a failed upload can be retried.

On narrow screens the web app shows a source picker with **Photos**, **Camera**, and **Files**. The iOS app offers **Photo library**, **Camera**, and **Files**.

### Size limits

- **Web:** files larger than 8 MB are uploaded in chunks, so large files do not have to fit in browser memory. The default limit is **512 MiB per file**. Change it with `HAPI_MAX_UPLOAD_BYTES` (bytes, capped at 10 GiB). The hub and the CLI each enforce this variable, so set it on both. If the CLI is too old for chunked uploads, the web app falls back to a single upload limited to 50 MB.
- **iOS and Android:** up to 50 MB per file. Images larger than 4 MB are downscaled to 2048 px on the longest edge and re-encoded as JPEG before upload.

Attachments cannot be combined with scheduled send.

## Context meter and plan quota

The status line above the composer shows how full the agent's context window is (for example `36% · 72k / 200k`, or `ctx 200k (64% left)` on narrow screens). It turns amber at 70% used and red at 90%. Click it for details: used, remaining, and cache tokens.

When the session's machine reports plan quotas for the agent, a compact readout appears next to it, such as `5h 42% (2h13m) · 7d 18%` — percent used and time until reset for the 5-hour and weekly windows. It turns amber at 20% remaining and red at 5%, and refreshes every two minutes. Click it for a per-window breakdown. Quotas are currently reported for Claude, Codex, and Antigravity; see [Usage and quotas](./usage-and-quotas.md).

On Android, context remaining is shown in the session settings sheet under **Context**.

## Generation rate (tok/s)

For Claude, Codex, OpenCode, and Antigravity, a reply's **Message details** (the info icon) include the round's duration, turn count, and generation rate in tokens per second. The rate is measured over generation time, excluding time spent running tools.

## Concise view (web)

Long tasks can bury the conversation under tool calls. **Concise view** shows only your messages and each round's final reply. Tool calls, reasoning, and progress updates are hidden; permission requests, questions, plan proposals, and errors stay visible.

Toggle it from the session header or **Settings → Chat → Concise view**. It is off by default and saved per device.

## Other composer features

- **Drafts** are saved per session and restored when you come back.
- **Scratchlist** parks notes and drafts without sending them. Send adds to the Scratchlist while it is open; from there you can copy an entry into the composer or send it to the queue. Entries sync across devices.
- **Toolbar layout** — reorder or hide toolbar buttons under **Settings → Chat → Customize composer toolbar layout**.
