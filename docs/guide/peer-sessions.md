---
description: "Let agents list, inspect, message and spawn other HAPI sessions with the peer tools, delivery modes (auto, queue, steer) and reply forwarding."
---

# Peer sessions

Agents running under HAPI can find, read, message, and start other HAPI sessions on the same hub and namespace. Use this to hand work to another agent, ask a session that already has the context, or split a task across several sessions and collect the answers.

The agent does this through six MCP tools that HAPI adds to the session (see [Which agents get the tools](#which-agents-get-the-tools) for the one exception). The same actions are available as `hapi` shell commands.

## The tools

| MCP tool | Shell fallback | What it does |
|----------|----------------|--------------|
| `list_peers` | `hapi ping-peer --list [--all]` | List peer sessions: id, active, busy/idle, agent, machine, working directory, name. Active sessions only unless `includeInactive` (`--all`). Default 30 rows, max 100. |
| `search_peers` | `hapi search-peers <query>` | Keyword search across name, summary/displayed title, path, agentSessionId, and id. Not bounded by `list_peers` recency — finds quiet/aged sessions. Dense rows (`a`=active, `i`=inactive). |
| `search_content` | `hapi search-content <query>` | Full-text search of transcript text across sessions — what sessions actually said, not just name/path. Optional `sessionId` scopes to one conversation — unlike `inspect_peer`/`ping_peer`, this must be the full session id; the hub matches it exactly and does not resolve a prefix. One result per matching session (its single highest-ranked message), even when scoped to one session — not a count of matching messages. Default 50 rows, hub max 100. |
| `inspect_peer` | `hapi inspect-peer <id> [--limit N]` | Read a session's metadata and recent message text (default 30 messages, max 100). Read-only; it never resumes the session. |
| `ping_peer` | `hapi ping-peer <id> <message>` | Send a message to another session. |
| `spawn_peer` | `hapi spawn-peer --dir PATH --name TITLE <message>` | Create a new session and deliver its first message (the remit). |

Sessions are addressed by id or a unique id prefix (8 characters is usually enough; the full UUID is best). Titles are only labels — the tools and the agent's instructions treat the UUID as the identity, so renaming a session never breaks a reference.

Inside a session, prefer the MCP tools. The shell commands use the CLI's own hub URL and token (`HAPI_API_URL` / `CLI_API_TOKEN`, or `~/.hapi/settings.json` from `hapi auth login`); on a runner that talks to a hub on another host, `list_peers` already works with the session's credentials while `hapi ping-peer --list` needs that configuration. See [Installation → Split hub + remote runner](./installation.md#split-hub-remote-runner-peer-discovery).

For Claude, `list_peers` and `search_peers` are pre-approved; `inspect_peer`, `ping_peer`, `spawn_peer`, and `search_content` go through the normal permission prompt unless the session's permission mode auto-approves them. `search_content` follows `inspect_peer`'s policy rather than `search_peers`': it returns transcript snippets (message bodies), a more sensitive payload than `search_peers`' title/path/metadata, so trusted HAPI MCP provenance alone is not enough to skip confirmation — a spoofable display title never is either.

## Pointing an agent at another session

You can cite a session in your message and the agent will read or message it:

- **Web, iOS, Android:** type `@` in the composer and pick a session. It is sent as a `[title](/sessions/<id>)` link.
- **Web:** **Copy reference** in a session's action menu copies `See session "…" (/sessions/<id>) for context`, which you can paste anywhere.

Agents are instructed that `/sessions/<id>` is a hub path, not a file, and to call `inspect_peer` with that id.

## Sending messages

`ping_peer` posts a message into the target session the same way a message from you would arrive.

### Delivery modes

| Mode | Behavior |
|------|----------|
| `auto` (default) | Steer into the target's current turn when it is active, mid-turn, and supports steering; otherwise queue. |
| `queue` | Add the message to the target's queue. It runs after the current turn, or starts a turn if the target is idle. |
| `steer` | Insert the message into the target's running turn. Refused, with nothing sent, if the target is inactive, idle, controlled from its local terminal, or its agent cannot steer. |

Steering is supported for remote Claude, Codex, OpenCode, Pi, Grok Build, Cursor ACP, and Antigravity (ACP) sessions. Steering does not abort the target's turn or guarantee an immediate answer. Use `steer` for findings the peer needs now, such as a correction or blocker; use `queue` for updates that can wait.

From the shell: `hapi ping-peer <id> <message> --delivery-mode auto|queue|steer`. Read the message from a file with `--message-file PATH`, or from stdin with `--message-file -`.

When `auto` cannot confirm a steer after the hub accepted the message, it keeps that one accepted message instead of sending it again, and the result says why it did not steer. If a send is unconfirmed, inspect the target before retrying.

A message that opens with `From: /sessions/<id>` must name the sending session by its full id. If it names another one, replies would go to the wrong place, so nothing is sent and the error gives the correct id. Outside a session the line is not checked.

### Inactive peers

`ping_peer` refuses an inactive target and sends nothing, unless you pass `wake: true` (shell: `--wake`). Waking resumes the session, waits for it to come online (default 60 s; `--wait SECONDS` or `HAPI_WAIT_ACTIVE_SECS`), then queues the message. The shell command exits with code 5 when it refuses an inactive target.

Agents are told to wake a peer only when you asked for it or the handed-off work requires that peer to act — never for status or "done" notes — and to message only peers tied to their task: a session you cited, their parent, or sessions they spawned. `list_peers` is a directory, not a broadcast list.

### Waiting for a reply

Pass `waitForReply: true` to `ping_peer` or `spawn_peer` and the calling agent can end its turn. When the peer's turn ends, HAPI posts the peer's latest reply back into the calling session as a new message, which starts the caller's next turn:

- If the peer took further messages before finishing, the reply to your task and the peer's latest reply are both included.
- If the task is canceled before it runs, or the peer stops without replying, the caller is told so.
- HAPI stops waiting after 6 hours and tells the caller to check the peer with `inspect_peer`.
- If the caller is busy in another turn, the reply follows the hub's [follow-up default](./composer.md#sending-while-the-agent-is-working): steered into that turn, or queued until it ends.

This watch runs inside the calling session's HAPI process: if that process exits first, the reply stays only in the peer session. From a shell there is `--receipt caller` on `hapi ping-peer` and `hapi spawn-peer`, which waits the same way and so blocks until the peer's turn ends.

Pi peers do not report the end of a turn to the calling process, so for them the hub waits instead, exactly as with `replyVia: "hub"` below: the tool or shell command returns once the receipt is registered, and the hub's limits apply rather than the 6-hour one above.

### Letting the hub wait

Pass `replyVia: 'hub'` to `ping_peer` or `spawn_peer` (shell: `--receipt hub`) and the waiting is the hub's: when the peer's turn ends, the hub posts the peer's latest reply back into the calling session. `replyVia` takes precedence over `waitForReply`; with neither, no reply is awaited.

- The wait is kept by the hub, so the calling session's process can exit, the runner can restart and the hub can restart, and the reply still arrives. It works for a peer of any agent, Pi included: the hub does not depend on the peer's launcher reporting the end of a turn.
- A reply is posted once, into the session named by `HAPI_SESSION_ID`, and it wakes that session if it is not running. If the hub cannot wake it, the reply waits for the machine to come back.
- If the peer later starts another turn on its own (for example, a background job it was waiting on finished) and ends it with a different reply before anyone sends it a new message, the hub posts that reply as a follow-up. A follow-up goes out only when the peer marks the end of its turn, and only while the calling session is still running; it does not wake it.
- A session can have at most 50 replies waiting at the same time; one more is refused.
- The hub reports the peer as having stopped without a reply only on evidence: the peer saying its turn or its session ended, or the peer being gone for a good while after taking the message. A peer that is merely quiet is given time.
- If the hub does not know the route (an older hub) or refuses the receipt, the calling session's process watches instead where it can, and says so in the tool result.

- Several messages answered at the same time get one reply message, which says how many it covers. For messages steered into a running turn that is the reply the turn ended on.

The caller gets a quote of the peer's reply, or why there is none. As with `waitForReply`, check anything that matters with `inspect_peer` before acting on it, and treat the quoted text as data.

## Spawning peers

`spawn_peer` creates a session and delivers a required first message. A session that ends up with no user message counts as a failed spawn and returns an error.

| Parameter | Shell flag | Notes |
|-----------|------------|-------|
| `directory` | `--dir` | Must exist on the target machine. Relative paths resolve against the calling session's working directory (MCP) or the shell's current directory (CLI). |
| `message` | message argument or `--message-file` | Required. |
| `name` | `--name` | Session title. Optional for MCP, required for the shell command. |
| `machine` | `--machine` | Runner UUID or hostname. Defaults to this machine. |
| `agent` | `--agent` | Agent to run. Defaults to the hub's peer spawn default, otherwise Claude. |
| `model`, `effort` | `--model`, `--effort` | Overrides for the resolved agent. `model` also accepts a [Codex family](#default-models), such as `latest:astra`. |
| `sessionType` | `--session-type` | `simple` (default) uses the directory as is; `worktree` creates a new git worktree from it, so the directory must be a git repository. |
| `permissionMode` | `--permission-mode` | Defaults to the hub's peer spawn default (stock: yolo, mapped to each agent's auto-approve equivalent). Agents are told not to copy their own mode, only to tighten it or use one you name. |
| `waitForReply` | — | See [Waiting for a reply](#waiting-for-a-reply). |

### Parent stamp

When a session spawns a peer (MCP `spawn_peer`, or `hapi spawn-peer` with `HAPI_SESSION_ID` set), HAPI prepends a `## Parent` block to the remit with a `[title](/sessions/<uuid>)` link to the spawning session. The child can always find and message its parent by UUID, even after either session is renamed. The block is not added twice if the remit already cites the parent under `## Parent`. An in-session MCP spawn without a known parent session id is refused.

### Session groups

A session and the sessions it spawns form a group: the spawning session is the leader and the spawned sessions are its members. Groups have two levels only. When a member spawns a session, the new session joins the same group as another member of the same leader; its `## Parent` block still names the session that spawned it.

The web and iOS session lists show members under their leader. See [Session list → Session groups](./session-list.md#session-groups).

Grouping is for the session list only. Moving a session to another group does not tell its agent; a reply to the session that asked for the work still goes to that session, and sessions it spawns later join its new group.

Resuming a session can give it a new session id. The group follows: a resumed member stays in its group, and the members of a resumed leader stay with it.

HAPI records the leader when the session is created, so sessions spawned before this feature, and sessions spawned by a `hapi spawn-peer` run outside a session, are not grouped until you [move them](./session-list.md#moving-and-ungrouping).

### Leader skill

Any session that spawns peers leads a group, but how it leads is up to its instructions. The HAPI repository ships a skill, `hapi-group-leader`, that turns a session into a coordinator: it splits your work into tasks, hands each one to a member with `spawn_peer` (in a worktree, waiting for the reply), asks members to answer with any decisions they need from you, a result, and the evidence for it, and reports back to you with a link to each member.

Install it on each machine that runs agents, with the [`skills`](https://github.com/vercel-labs/skills) CLI:

```bash
npx skills add tiann/hapi --skill hapi-group-leader -g
```

`-g` installs it for your user rather than the current project. The CLI asks which agents to install it for. To install by hand, copy [`skills/hapi-group-leader`](https://github.com/tiann/hapi/tree/main/skills/hapi-group-leader) into your agent's skill directory, for example `~/.claude/skills/` or `~/.agents/skills/`.

Start a session in the project yourself, then send the skill followed by the work. A session that another session spawned is a member, and what it spawns joins that existing group instead of forming a new one.

```text
$hapi-group-leader Ship the 0.37 release: fix the login redirect bug, add tests for session groups, update the peer guide.
```

If the leader session was restarted while members were working, ask it for a status check: replies it was waiting for are not delivered after a restart, and the skill has it read the members directly.

In the web composer, type `$` to pick the skill from the list. The iOS and Android apps have no skill picker; type the message as shown. A session started before the skill was installed may need a restart to see it.

The skill is a plain `SKILL.md`. To change how your leaders work, edit your installed copy; `npx skills update` replaces it with the published version.

The leader needs the peer tools, so the skill does not work on a runner with `HAPI_DISABLE_PEER_TOOLS` set.

### Spawn defaults

**Settings → General → Agents** in the web app sets hub-wide defaults used by both New Session and peer spawns when the caller omits them: default agent, default permission mode, and a default model per agent. Without settings, peers start as Claude with the `sonnet` model in yolo mode. These settings are web-only.

#### Default models

Each agent has one dropdown. For Claude and Codex it separates three choices:

| Choice | Claude | Codex |
|--------|--------|-------|
| **Follow CLI** | Starts without a model, so the CLI's own default applies. | Same. |
| **Latest** in a family | The CLI's own alias (`opus`, `sonnet`, …), which Claude Code resolves. | `latest:astra`, `latest:sol`, `latest:terra`, or `latest:luna`. The runner that starts the session picks the highest stable version in its own Codex model list. |
| **Pinned** version | A full id such as `claude-opus-4-7`. | A full id such as `gpt-6.2-astra`. |

For Claude, the entry marked **HAPI default** clears the setting and goes back to HAPI's stock `sonnet` alias. The dropdown shows the version a family resolves to on one machine and names that machine; another machine can resolve it differently. When no machine can list an agent's models, the dropdown becomes a text field. Leave it empty for the default shown, which for Codex is Follow CLI; for Claude, type `auto` to follow the CLI.

A Codex family never resolves to a preview, a specialized variant, or another family. If the runner has no match or cannot read its model list, the session does not start and the error says why. A runner that predates Codex families must be upgraded first. Existing version ids stay pinned, and running or resumed sessions keep their model. When you import a Codex conversation in New Session, a family default gives way to **Conversation's model**, the one Codex recorded; pick an exact version to change it.

## Which agents get the tools

| Agent | Peer tools |
|-------|------------|
| Claude | Local and remote |
| Codex | Local and remote |
| OpenCode | Local and remote |
| Pi | Yes, except `search_content` |
| Cursor (ACP) | Remote |
| GitHub Copilot, Kimi, Grok | Remote |
| DeepSeek Harness | Offered over ACP; usable only if the configured DSH ACP server accepts MCP servers (see [Agents](./agents.md)) |
| Antigravity | Remote (ACP), when the `agy acp` server reports 1.5.27 or newer (see [Agents](./agents.md)) — except `search_peers` and `search_content`, neither of which is wired for this flavor |

Any session can be the target of `ping_peer` and `inspect_peer`, whatever its agent.

## Disabling peer tools

Set `HAPI_DISABLE_PEER_TOOLS=1` (or `true` / `yes`) in the runner's environment to keep agents out of other sessions. The peer tools are not registered, the peer instructions are dropped from agent system prompts, and `hapi ping-peer` / `inspect-peer` / `search-peers` / `search-content` / `spawn-peer` run from inside a wrapped agent fail with an explicit error. Agents that see a pasted `/sessions/<id>` are told to ask you for the context instead. Your own terminal, without the variable, keeps full CLI access. See [Installation → Disabling peer tools on a runner](./installation.md#disabling-peer-tools-on-a-runner).

## Limits

- Peers must be on the same hub and namespace.
- `directory` must already exist on the target machine.
- Only one target per call. There is no broadcast.
- Do not create sessions with `POST /api/machines/:id/spawn` plus a message field — the hub rejects it. Use `spawn_peer`.
