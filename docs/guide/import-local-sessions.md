---
description: "Import Antigravity, Claude Code, Codex, Cursor, OpenCode and Pi conversations started outside HAPI and continue them from the web app."
---

# Import local sessions

Conversations you had with an agent **outside** HAPI — in a plain terminal, before you installed HAPI, or on another tool that shares the agent's history — can be imported into HAPI and continued from the web app.

Importing copies the native transcript into the hub as a HAPI session on the machine that owns it. The original history on disk is not modified. Cursor is the exception: import verifies the ACP store (and may transplant a legacy chat), then attaches a HAPI row; scrollback comes from ACP resume.

## Supported agents

| Agent | Reads history from | Imported session lands as |
|-------|--------------------|---------------------------|
| Antigravity | `~/.gemini/antigravity-cli/` (`conversation_summaries.db` and `brain/<id>/.system_generated/logs/`, or `$AGY_APP_DATA_DIR`) | Archived |
| Claude Code | `~/.claude/projects/` (or `$CLAUDE_CONFIG_DIR/projects/`), including subagent transcripts | Archived |
| Codex | `~/.codex/sessions/` (or `$CODEX_HOME/sessions/`) | Imported |
| Cursor | `~/.cursor/acp-sessions/` and legacy `~/.cursor/chats/` (ACP verify required) | Imported |
| OpenCode | `opencode.db` under `~/.local/share/opencode` (or `$OPENCODE_HOME`, `$XDG_DATA_HOME/opencode`) | Archived |
| Pi | `~/.pi/agent/sessions/` (or `$PI_CODING_AGENT_DIR/sessions`, `$PI_CODING_AGENT_SESSION_DIR`) | Archived |

Antigravity, Claude, Codex, OpenCode and Pi go through one message-backfill import pipeline on the hub. Cursor uses the same discovery REST pair and machine selection, but prepare/verify is Cursor-specific. Continuing an imported Antigravity conversation requires Antigravity 1.5.0 or newer (`agy acp`); older installations can still bulk-import conversations as archives. Other agents do not support history import.

## Importing from the web app

1. Open **New session** and pick the machine and agent (Antigravity, Claude, Codex, Cursor, OpenCode or Pi).
2. Below the agent picker, find **Import \<agent\> history** and choose **Choose history**.
3. The dialog lists the most recent local sessions on that machine, newest first. Filter by working directory or search by title, prompt, path or ID. Sessions already in HAPI are marked **Imported** (for Codex, this badge is remembered by the browser that imported them).
4. Select one or more sessions:
   - **One selection** becomes the session to continue: press **Import** and the dialog closes with that session selected in the form. Adjust model / effort / permission mode, then create the session. HAPI imports the transcript (or, for Cursor, verifies ACP and attaches; for an Antigravity session already continued in HAPI, reopens the existing HAPI session directly), applies your settings, and opens the session ready for the next message.
   - **Several selections** are imported right away when you press **Import**, without opening any of them. A toast reports how many succeeded, and the sessions appear in the session list.

::: warning Close other copies first
Several processes can open the same native session. Before continuing an imported session in HAPI, close or reload any other Antigravity / Claude / Codex / Cursor / OpenCode / Pi process that has it open, so the two do not write diverging histories.
:::

The iOS and Android apps do not have an import picker. Sessions imported from the web appear in their session lists like any other.

## Machine selection

Native history lives on one machine, so the import runs on that machine's runner:

1. The machine selected in the New session form, if it is online
2. Otherwise, the one online machine whose workspace roots contain the requested directory
3. Otherwise, the first online machine

If no machine is online the import fails with *No online machine available*. Codex, OpenCode and Pi import also work with older runners through their previous per-agent path; Antigravity, Claude and Cursor imports need a current runner that advertises the corresponding import capability, and an older one reports that the runner does not support local history import — upgrade HAPI on that machine and restart the runner.

## Importing again (deduplication)

Importing the same native session again does not create a duplicate. HAPI finds the session it already created (by the native session ID, including Claude's rotated IDs after a resume) and appends only the messages that are new since the last import. The result is one of:

| Result | Meaning |
|--------|---------|
| Created | First import; a new HAPI session |
| Updated | New native messages were appended |
| Unchanged | Nothing new to add |

Messages you sent from HAPI after the import stay in place — re-importing never replaces them. For Codex and Pi, re-importing can still append newer native messages after HAPI turns; for Antigravity, Claude Code and OpenCode, once an imported session has been continued in HAPI, continue it by reopening the HAPI session rather than re-importing (re-importing refuses to merge further native transcript growth so messages are not duplicated or reordered). A HAPI rename of the session is also preserved.

An import is refused when:

- **The HAPI session is active** and the native history has new messages. Stop the HAPI session first; HAPI never interleaves imported messages into a live session.
- **The native history diverged** from what was imported (for example, it was rewound or edited elsewhere, or an anchored session without a live cursor continued in both HAPI and native history). Review the session before continuing; Pi marks such sessions **Needs attention**. For Codex, the existing session on that machine is left unchanged; to import the new history as a separate session, delete the existing one first.
- **The session already lives in HAPI.** A conversation that was started in HAPI has nothing to import.

Concurrent imports of the same native session run one after another, so the second sees nothing new.

In the session list, sessions from these five agents are de-duplicated per machine: the same native ID on two different machines shows as two sessions.

## Limits

- The picker lists at most the **200** most recent sessions per agent on a machine.
- One import request accepts at most **200** sessions; more is rejected.
- For Codex, a batch stops at the first failed session. For Antigravity, Claude, OpenCode and Pi, failures are reported per session and the rest continue.
- A forked Codex session is imported with the history it inherited from its parent sessions (including archived ones). If a parent's file is gone, is shorter than when the fork was made, or belongs to a different working directory, that session is not imported (*transcript not found*) rather than imported with only its tail.
- Token usage recorded in imported transcripts is not counted in the [token usage dashboard](./usage-and-quotas.md#token-usage-dashboard).

## Codex: import vs. shared sessions

Import copies Codex history from disk into a new HAPI session. To share one live Codex execution between the official terminal UI and HAPI clients, use a shared session instead (`hapi codex`, `hapi resume`, `hapi codex resume`). See [Codex shared sessions](./codex-shared-sessions.md).

## Related

- [Supported agents](./agents.md)
- [Session list](./session-list.md)
- [Codex shared sessions](./codex-shared-sessions.md)
