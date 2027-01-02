---
description: "Answers to common questions about installing, securing, connecting and troubleshooting HAPI."
---

# FAQ

## General

### What is HAPI?

HAPI is a local-first, self-hosted platform for running and controlling AI coding agents remotely (Claude Code, Codex, Cursor Agent, Grok Build, OpenCode, and more — see [Supported Agents](./agents.md)). It lets you start coding sessions on your computer and monitor/control them from your phone.

### What does HAPI stand for?

HAPI (哈皮) is a Chinese transliteration of "Happy", reflecting the project's goal of making AI coding assistance a happier experience by freeing you from the terminal.

### Is HAPI free?

Yes, HAPI is open source and free to use under the AGPL-3.0-only license.

### What AI agents does HAPI support?

HAPI supports several coding agents, with Claude Code as the recommended option. See [Supported Agents](./agents.md) for the full list and per-agent setup notes.

## Setup & Installation

### Do I need a hub?

HAPI includes an embedded hub. Just run `hapi hub` on your machine - no external hub required.

`hapi server` remains supported as an alias.

### How do I access HAPI from my phone?

Use the [native iOS / Android apps](./native-apps.md) or open the web app in
your browser/PWA. Native apps pair with the hub's URL and access token; the
guide covers building an app and scanning the companion QR.

For local network access:
```
http://<your-computer-ip>:3006
```

That cleartext URL is for a browser/PWA on your trusted LAN. Use HTTPS for
native pairing: Android rejects HTTP, and iOS HTTP input remains subject to
system network policy. Run `hapi hub --relay` or place an HTTPS reverse
proxy/tunnel in front of the hub.

One exception: saving a GitHub personal access token (Settings → GitHub)
always requires HTTPS or `localhost`, even over the cleartext LAN URL above —
unlike the hub's own session token, a leaked GitHub PAT works against GitHub
indefinitely and HAPI has no way to revoke it. Run `hapi hub --relay`, or
place an HTTPS reverse proxy/tunnel in front of the hub, then save the token
from its HTTPS URL.

If your phone cannot connect, make sure the hub is not only listening on `127.0.0.1`. For LAN access, set `listenHost` to `0.0.0.0` in `~/.hapi/settings.json` or set `HAPI_LISTEN_HOST=0.0.0.0`, then restart `hapi hub`.

For internet access:
- Use the built-in relay tunnel: start the hub with `hapi hub --relay` to get a public URL via the tunwg relay (defaults to the official `relay.hapi.run`)
- If the hub has a public IP, access it directly (use HTTPS via reverse proxy for production)
- If behind NAT, set up your own tunnel (Cloudflare Tunnel, Tailscale, or ngrok)

### What's the access token for?

The `CLI_API_TOKEN` is a shared secret that authenticates:
- CLI connections to the hub
- Web app logins
- Native app pairing and authentication
- Telegram account binding

It's auto-generated on first hub start and saved to `~/.hapi/settings.json`.

After signing in once with the token, you can add **passkeys** (Face ID, Touch ID, Windows Hello, or a security key) in Settings and use them to sign in to the web app and native apps. Passkeys are bound to the token that was current when you added them: rotating `CLI_API_TOKEN` disables every existing passkey, so sign in with the new token and add them again. See [Authentication](./authentication.md).

### Do you support multiple accounts?

Yes. We support lightweight multi-account access via namespaces for shared team hubs. See [Namespace (Advanced)](./namespace.md).

### Can I use HAPI without Telegram?

Yes. Telegram is optional. You can open the free web app in a browser, install it as a PWA, or use the paid native apps from the [App Store](https://apps.apple.com/app/id6805699104) or [Google Play](https://play.google.com/store/apps/details?id=run.hapi.companion).

### Are the apps free?

HAPI's CLI, hub and Web/PWA client are open source and free. The Web/PWA is full-featured, including the remote terminal and voice assistant. The native iOS and Android apps are paid downloads that add a native interface and native push notifications; see [Native apps](./native-apps.md).

## Usage

### How do I approve permissions remotely?

1. When your AI agent requests permission (e.g., to edit a file), you'll see a notification
2. Open HAPI on your phone
3. Navigate to the active session
4. Approve or deny the pending permission

### How do I receive notifications?

HAPI supports these notification channels:

1. **PWA Push Notifications** - Enable in Settings → General; works even when the app is closed
2. **Telegram Bot** - See [Telegram Setup](./notifications.md#telegram-setup)
3. **Native app notifications** - App Store and Google Play apps use encrypted push delivery; pair your hub and allow notifications, with no push-provider setup required
4. **ServerChan (Server酱)** - Send notifications to WeChat and other channels; see [ServerChan Setup](./notifications.md#serverchan-server酱-setup)

### Can I start sessions remotely?

Yes, with runner mode:

1. Run `hapi runner start` on your computer
2. Open New Session in a native app or the web app
3. Select the online machine, directory and available agent, then create the session

### How do I see what files were changed?

In the web session view, open **Files**. In native apps, open **Session files**
from the chat menu to:

- Browse project files
- View git status
- See diffs of changed files

### Can I send messages to the AI from my phone?

Yes. Open any session and use the chat interface to send messages directly to the AI agent.

### Why did my session look idle when the agent woke itself?

Some agents (especially Cursor) can resume after idle from harness signals such as background Shell `notify_on_output` or `/loop`, without you sending a new HAPI message. HAPI updates the session's thinking indicator when the agent resumes work or requests permission, so the list reflects that activity.

### How do I show progress for a long batch that outlives the agent?

Use session-attached jobs (`hapi job run --progress …`). The CLI babysitter registers a job on the session, heartbeats while the child runs, and marks completed/failed on exit. The session list shows remaining / fraction / or an indeterminate "running" meter even when the agent is idle. See [Session-attached jobs](./session-jobs.md). This is Layer 0 list chrome - not an A2A Layer 1 work advertisement ([#1332](https://github.com/tiann/hapi/discussions/1332)).

Exception: when the previous turn already closed with an `AGENT_NOTIFY_SUMMARY` line whose `status` is `done`, Cursor's finished-shell *"Briefly inform the user…"* wake does not open a second spoken reply (assistant text/reasoning and thinking bumps are dropped). Tool activity from a follow-up wake still surfaces. A new message from you re-opens normal speech.


### Can I access a terminal remotely?

Yes. Open a session in the web app and tap the Terminal tab for a remote shell.

Linux and macOS hosts use Bun's POSIX PTY support. Windows hosts use Bun's ConPTY support, which requires Bun 1.3.14 or newer.

### How do I use voice control?

The web voice assistant supports ElevenLabs, Gemini Live, Qwen Realtime, and Grok Voice.
Native apps support standard dictation: configure a transcription provider on
the hub, record in the composer, then review and send the inserted text.
See [Voice input and assistant](./voice-assistant.md) for setup details.

## Security

### Is my data safe?

HAPI keeps session history on the hub you operate, in `~/.hapi/` by default,
rather than on a central HAPI account server. Your devices connect to that hub.
Coding agents still use their configured model providers; optional voice,
title generation, and notification features also contact external services.
See the [Privacy Policy](../privacy.md) for data handling and encrypted native push.

### How secure is the token authentication?

The auto-generated token is 256-bit (cryptographically secure). For external access, always use HTTPS via a tunnel.

### Can others access my HAPI instance?

Only if they have your access token or one of the passkeys registered on your hub. For additional security:
- Use a strong, unique token
- Remove passkeys you no longer use in Settings; rotate the token to revoke all of them at once
- Always use HTTPS for external access
- Consider Tailscale for private networking

## Troubleshooting

### Why does a session stop when its laptop host sleeps?

Remote mode changes where you control the agent, not where it executes. The machine running the CLI or runner must remain awake. If the hub runs elsewhere, the web app may still load while that execution machine is unavailable. Running the hub on a server does not move an existing laptop session to that server.

First verify a small request with the laptop open. If that fails too, check the agent's pending permissions, CLI connection, and network before changing power settings. Terminal disconnection and operating-system sleep are separate problems: preserving a process after an SSH disconnect does not let it execute while its host is asleep.

For a MacBook that must work with the lid closed, use a supported external-display setup or a compatible closed-lid solution. Leaving the lid open with idle sleep managed is another option. Keep an active laptop powered and ventilated. After closing the lid, confirm new command output from the phone before relying on a long run.

This [Apple Silicon MacBook setup guide](https://clamshell.dev/guides/keep-claude-code-running-lid-closed#phone-check) includes a two-minute timestamp check and an optional Clamshell setup. Clamshell is a separate paid app with a trial; HAPI does not require it.

### "Connection refused" error

- Ensure hub is running: `hapi hub`
- Check firewall allows port 3006
- Verify `HAPI_API_URL` is correct

### My phone cannot access HAPI on the local network

If HAPI works on your computer but not from another device on the same LAN, check the hub bind address first. By default, HAPI listens on `127.0.0.1`, which only accepts localhost connections.

Use one of these:

```json
{
  "listenHost": "0.0.0.0"
}
```

```bash
export HAPI_LISTEN_HOST=0.0.0.0
```

Then restart `hapi hub` and open:

```bash
http://<your-computer-ip>:3006
```

This direct LAN URL is for browser/PWA access. The native Android companion
requires HTTPS (`hapi hub --relay`, or your own HTTPS reverse proxy/tunnel).

Also verify your OS firewall allows inbound connections on port `3006`.

### "Invalid token" error

Run `hapi doctor` first - it shows whether `CLI_API_TOKEN` is set and where it comes from (environment variable or settings file).

- Re-run `hapi auth login`
- Check token matches in CLI and hub
- Verify `~/.hapi/settings.json` has correct `cliApiToken`

### Runner won't start

Run `hapi doctor` first - it shows runner status (including stale state), all hapi processes, and recent log files.

```bash
# Check status
hapi runner status

# List sessions the runner is aware of
hapi runner list

# Stop a specific runner-spawned session
hapi runner stop-session <session-id>

# Clear stale lock file
rm ~/.hapi/runner.state.json.lock

# Check logs
hapi runner logs

# Kill runaway hapi processes
hapi doctor clean
```

### Claude Code not found

Install Claude Code or set custom path:
```bash
npm install -g @anthropic-ai/claude-code
# or
export HAPI_CLAUDE_PATH=/path/to/claude
```

### Cursor Agent not found

Install Cursor Agent CLI:
```bash
# macOS/Linux
curl https://cursor.com/install -fsS | bash

# Windows (PowerShell)
irm 'https://cursor.com/install?win32=true' | iex
```

Ensure `agent` is on your PATH.

### How do I run diagnostics?

```bash
hapi doctor
```

This is the first diagnostic step for most issues. It prints:

- CLI version, platform, and spawn diagnostics
- Configuration and relevant environment variables
- Contents of `settings.json` (token redacted)
- Whether `CLI_API_TOKEN` is set, and its source (it does not contact the hub or validate the token)
- Runner status and runner state (including stale state)
- All running hapi processes
- Recent log files (including runner logs)

To clean up runaway processes:

```bash
hapi doctor clean
```

## Comparison

### HAPI vs Happy

| Aspect | Happy | HAPI |
|--------|-------|------|
| Design | Cloud-first | Local-first |
| Users | Multi-user | Single user by default; lightweight multi-account isolation via [namespaces](./namespace.md) |
| Deployment | Multiple services | Single binary |
| Session history | Encrypted on server | Stored on your own hub |

See [Why HAPI](./why-hapi.md) for detailed comparison.

### HAPI vs running Claude Code directly

| Feature | Claude Code | HAPI + Claude Code |
|---------|-------------|-------------------|
| Remote access | No | Yes |
| Mobile control | No | Yes |
| Permission approval | Terminal only | Phone/web |
| Session persistence | No | Yes |
| Multi-machine | Manual | Built-in |

## Contributing

### How can I contribute?

Visit our [GitHub repository](https://github.com/tiann/hapi) to:
- Report issues
- Submit pull requests
- Suggest features

### Where do I report bugs?

Open an issue on [GitHub Issues](https://github.com/tiann/hapi/issues).
