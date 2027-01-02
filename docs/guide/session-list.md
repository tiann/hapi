---
description: "Find and organize HAPI sessions: presence badges, project grouping, search by details or message text, sort and filter, unread handling and row actions."
---

# Session list

HAPI's Web session list combines live session state, project grouping, search,
and local display filters. The list is designed to keep sessions that need
attention easy to find while still allowing older sessions to be searched.

## Ordering and grouping

The default order follows **your most recent input**, not the agent's most
recent output. Sending a new message moves a session forward once. Streaming,
tool/Todo updates, waiting for approval, completion, and reconnects do not
reorder ordinary rows. Status and unread indicators still update live.

1. Globally pinned sessions.
2. Project-pinned sessions.
3. `lastUserMessageAt` descending (or `createdAt` before any user input).
4. Creation time descending, then session ID for deterministic ties.

The Web app groups sessions by machine and project directory. Within a project,
pins come first, followed by the same user-input order. Project and machine
groups use their pinned state and newest member's ordering key, not live
activity. There is no fixed-order preference to configure.

The Hub persists the original user-message timestamp, including local CLI
input. Historical imports and duplicate/echoed messages do not acquire a fresh
ordering timestamp. Deletion or rewind does not rewind this monotonic clock.
An unattended session's new output is indicated as unread rather than moving
it ahead of conversations you have interacted with more recently.

The detailed API contract is documented in [REST — sessions](../api/client-contract/rest.md#sessions--list--detail)
and [SSE — keep-alive noise](../api/client-contract/sse.md#keep-alive-noise).

`updatedAt` remains the session activity clock used by timestamps, not the
ordering key. It is different from `activeAt`: `activeAt` is the CLI connection keep-alive
clock and does not, by itself, move a session in the list. A connected session
can therefore be idle; see [active is transport liveness, not agent health](../api/client-contract/sse.md#active-is-transport-liveness-not-agent-health).

**Settings → Display → Pin in-progress sessions** controls an **In progress**
section shown above the project folders (global pins stay above it):

- **Off** keeps every session in its project folder.
- **Long-running jobs** (the default) lifts unarchived sessions with a running
  [session job](./session-jobs.md) meter.
- **Working & pending** also lifts sessions whose agent is working or waiting
  on you.

Connected-but-idle sessions stay in their project folders in every mode. Rows
move into and out of the section as their status changes, but are ordered by
user input rather than ongoing output. Choose **Active** under **Sort and
filter → Show** in the sidebar to hide inactive sessions, except the open
session and sessions with a running job that have not been archived. A
disconnected, archived conversation stays in **Archived** even if its job is
still reporting. Its row
retains the job meter. After 15 minutes without a heartbeat the job no longer floats
into **In progress** by itself. A job meter never spins the agent indicator. An independent process can keep reporting after archive;
work in the stopped session process tree can be terminated.

A session counts as working while it has open tool calls, even between agent
rounds. Autonomous loops that keep running tools therefore show as working
rather than as waiting for input.

## Session groups

A session that spawns other sessions with [`spawn_peer`](./peer-sessions.md#session-groups) leads a group, and the Web list keeps the group together:

- Members are not listed as rows of their own. The leader's row has a second line with the member count; select it to open or fold the member list. Lists start folded, and the ones you open are remembered in this browser for the current hub and namespace.
- That line also counts the members that are waiting on you (an approval or a question), working, and unread, so a folded group still shows what needs attention.
- A member in another directory or on another machine still appears under its leader, with its own project and machine on the row.
- The group is placed by its leader: the leader's project folder, pin, and position in the order. Member activity does not move it.
- With **Pin in-progress sessions**, a group moves to **In progress** when its leader or any member qualifies. Members do not move there on their own.
- Search and filters apply to members too. A matching member is shown under its leader even when the leader itself does not match, and member lists are open while a search or **Unread only** is active. The member count is the number of members listed under the leader, so members the current view hides are not counted. When none are listed there, the line is plain text and counts the globally pinned members that pass the current filters. A leader whose members are all hidden, such as archived members under **Show → Active only**, has no member line.
- Opening a member opens its list. A member you pinned globally stays in the pinned section.
- If the leader is deleted, or hidden by the **Show** setting, its members appear as ordinary rows.

### Dissolving a group

When a group's work is done, open the leader's action menu (right-click, or long-press on touch screens) and choose **Dissolve group**. The action stays available even when every member is pinned or filtered out. This archives every running member and then the leader. If a member cannot be archived, the leader is left running so it can still collect that member's reply; dissolve again once the member has stopped. The same applies when the leader spawned another member, or a member was reopened, while the group was being dissolved. A session that was moved out of the group, or a leader that was moved into another group, in the meantime is not archived. A session whose archive was not confirmed keeps **Dissolve group** available, even after it shows as archived and after a reload, until a retry succeeds. Nothing is deleted: the archived sessions stay grouped and searchable, and they appear under **Sort and filter → Show → Archived**.

The confirmation lists what dissolving interrupts:

- members that are still working;
- members waiting for your approval or answer;
- sessions in a git worktree. HAPI does not inspect those worktrees, so check them for unmerged or unpushed changes first.

Known limitation: a member the leader spawned more than two minutes earlier whose agent has still not connected is not counted as running, and neither is a member that another client is reopening and that has not reconnected yet. If such a member starts after the group was dissolved, archive it yourself.

Before dissolving, ask the leader for a closing summary. A leader's context is not carried into a later group, and its last message is what you will find when you search for this work again.

The iOS app also groups members under their leader with waiting/working/unread counts, search/filter expansion, and **Dissolve group** (from the leader's context menu). The Android app lists members as ordinary rows.

### Moving and ungrouping

A session row's action menu also offers:

- **Move to group…** on a session without members, whether it stands alone or already belongs to another group. A leader with members, archived ones included, must be ungrouped before it can move.
- **Leave group** on a member of a group.
- **Ungroup** on a leader with members. Ungrouping releases every member without archiving or stopping anything, while **Dissolve group** archives the running members and then the leader. A released archived session becomes an ordinary archived row.

These actions are hidden while this browser still has an unconfirmed archive retry for the session; **Ungroup** is also hidden while the leader or any member has one.

On a phone, use the Web app for these actions; the iOS app shows the result.

## Text search

On the Web, press `Ctrl+K` (`⌘+K` on macOS) to open and focus session search in
a dialog over the current chat. Press the same shortcut again to switch
between session details and message text while keeping the query. Use the up
and down arrow keys to choose a result, then press Enter to open it. Enter
opens the first result when none is highlighted, and Escape closes the dialog.
The dialog keeps its query separate
from the sidebar and opens results through the same navigation as the sidebar.
Change the search shortcut under **Settings → Shortcuts**.

Press `Ctrl+G` (`⌘+G` on macOS) to go to a session with unanswered agent
questions, then to the next unread session when no questions remain, then to
the next of the 10 sessions with the most recent user messages (using creation
time for sessions with no user messages). The shortcut
checks for new questions and unread activity on each press, across projects
and runners. While the current session has pending questions, the shortcut
cycles through its answer fields or available options and wraps to the first
question after the last. Change it under **Settings → Shortcuts**.

The search field has two scopes. The icon at its left edge switches between
them.

**Session details** (the default) searches session metadata, including:

- the displayed title (name, summary, path, or ID fallback);
- worktree labels and paths;
- summary text;
- agent flavor and machine label; and
- the session ID.

A **Default / Exclude** menu beside the field applies to this scope:
**Exclude** inverts the match and shows only sessions that do *not* match the
query.

**Message text** searches the messages inside every session (at least 2
characters). Matching sessions are listed with a snippet of the matching
message; opening a result jumps to that message. Very long messages are
truncated for indexing, so the list notes when results may be incomplete. The
status and **Unread only** filters still apply. Inside a chat, the same
message-text search is available for the current session.

In the session-details scope, plain-text matching is case-insensitive and supports partial substrings. A
multi-word query uses AND semantics: every term must match at least one
searchable field. Queries containing `*` or `?` use wildcard matching, where
`*` matches any sequence and `?` matches one character.

Search results are ranked by relevance rather than by date alone. Title and
worktree matches are more prominent than summary, machine, path, or ID-only
matches; token-boundary matches and exact/contiguous title phrases receive
additional preference. When relevance is tied, the stable user-input order is used
as the tie-breaker. This means an older session with a distinctive title can
appear above a newer session that only matches a common path segment.

Search preserves the session-list structure: pinned rows remain contiguous and
project groups remain visible. Matching project groups open automatically, but
the preview limit still applies within an open group. Search does not apply a
relevance cutoff; use the group's batch reveal controls to show additional
matching rows.

## Filters and display settings

- **Sort and filter** in the list toolbar lets you sort by last message
  (the default) or date created, toggle **Active first** (on by default),
  and filter by session status or **Unread only**. These filters keep the
  open session visible. Choices are remembered locally, and a dot on the
  button marks a non-default view.
- **Online machines only** is an independent checkbox under **Show**. It
  works with **All sessions**, **Active only**, and **Archived only**.
  For example, choose **All sessions** and check **Online machines only**
  to hide offline machines while keeping archived sessions on online machines.
  If a machine goes offline, its sessions disappear from the list, but
  the current conversation stays open.
- **Machine** filters can be applied when more than one machine is present:
  chips under the toolbar on wide screens, a filter button in the toolbar on
  narrow ones. The selection is remembered locally in the browser and falls
  back to All when that machine is no longer available.
- **Keep unread sessions visible** (Settings → Display, on by default) keeps unread rows
  beyond the preview limit in **expanded** folders. A closed folder hides every row,
  including on first load. Explicit folds are remembered in this browser for the current hub and namespace.
  The toolbar still shows the unread count.
- **Session preview limit** controls how many rows are initially visible within
  each project group. Unread sessions, sessions with pending requests, and the
  selected session can remain visible; a project can reveal more rows in
  batches.
- **Session list status hints** chooses Basic (runtime state) or Extended
  (also permission, input, background-task, new-activity and scheduled-message
  hints).

## Row and group actions

- **Session rows.** Hover a row (desktop) to archive it or unpin it directly.
  The row menu also offers rename, global or project pin, and **Open in
  separate window**.
- **Deleting a session with a job.** Wait for a reporting job to finish. If its heartbeat
  is stale and you have confirmed the process has ended, the delete dialog lets you
  remove just that record. Confirm deletion separately afterward.
- **Status indicators.** The agent icon carries the presence badge. A spinner
  beside the title combines running activity with unread state; an unread
  session at rest shows a dot.
- **Titles.** Agents name sessions automatically and may update the title as
  work progresses. In the **Rename** dialog, the padlock locks a title so
  agent activity cannot change it; tap it again to unlock.
- **Project groups.** Right-click (or long-press) a project header to copy its
  path, start a new session in that directory, or archive all of its sessions.

Empty, inactive session stubs without conversation, an agent identity, or an
explicit title signal are not shown in the normal sidebar. Duplicate rows
representing the same underlying agent session are collapsed, with the live,
selected, pinned, or most recent row preferred as appropriate.

## Other Web session pickers

The other Web surfaces intentionally use related but different policies:

### Share-target picker

The `/share` picker snapshots the session list when it opens so live SSE
updates do not reshuffle the rows under the user's finger.

- With no query, it shows recent active sessions, sorted by `updatedAt` and
  capped by the session preview limit.
- With a text query, it searches all matching sessions,
  including inactive sessions, and keeps `updatedAt` descending order.
- It reuses the session metadata matching fields, but it does not apply the
  main sidebar's relevance ranking.

### `@` session suggestions

Composer `@` suggestions only include sessions with conversation content.
Active sessions appear first, followed by an inactive section that can be
collapsed or expanded. The browser remembers that choice. Each group shows up
to 20 matches, ordered by relevance and recency; names, directories, and
machine labels affect matching. Empty stubs are never mention targets, and
collapsing inactive sessions does not hide file suggestions.
