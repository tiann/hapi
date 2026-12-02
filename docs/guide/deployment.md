---
description: "Run the HAPI hub and runner as persistent background services and expose the hub through the relay, a tunnel or a reverse proxy."
---

# Deployment

Run the hub and runner as persistent background services, and configure remote access tunnels.

[Native iOS / Android apps](./native-apps.md#pair-with-your-hub) connect to the
same hub as the web app. Provide an HTTPS hub origin for pairing; Android
rejects cleartext URLs. The push relay used for native notifications is a
separate service from the network tunnels described here.

## Relay tunnel details

The default public relay (`hapi hub --relay`) works out of the box. This section covers how relay authentication works and how to tune it.

The hub automatically stores an individually revocable relay key in `settings.json` (`relayAuthKey`). If that persisted key is revoked or the relay rotates its signing secret, HAPI discards it after HTTP 403, requests one replacement, and restarts the tunnel. Relay issuance is limited per public IP; HTTP 429 is reported explicitly, which can affect users sharing a CGNAT or corporate egress address. Set `HAPI_RELAY_AUTH` only when an operator has provided a key manually; rejected environment keys are never overwritten automatically.

> **Tip:** The relay uses UDP by default. If you experience connectivity issues, set `HAPI_RELAY_FORCE_TCP=true` to force TCP mode.

Other relay-related environment variables:

- `HAPI_RELAY_API` - Relay API domain (default: `relay.hapi.run`)
- `HAPI_OFFICIAL_WEB_URL` - Official web app origin allowed via CORS when the relay is enabled (default: `https://app.hapi.run`)

## Self-hosted tunnels

If you prefer not to use the public relay (e.g., for lower latency or self-managed infrastructure), you can use these alternatives:

<details>
<summary>Cloudflare Tunnel</summary>

https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/

> **Note:** Cloudflare Quick Tunnels (TryCloudflare) are not supported because they [do not support SSE](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), which HAPI uses for real-time updates. Use a Named Tunnel instead.

**Named tunnel setup:**

```bash
# Install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/

# Create and configure a named tunnel
cloudflared tunnel create hapi
cloudflared tunnel route dns hapi hapi.yourdomain.com

# Run the tunnel
cloudflared tunnel --protocol http2 run hapi
```

> **Tip:** Use `--protocol http2` instead of QUIC (the default) to avoid potential timeout issues with long-lived connections.

</details>

<details>
<summary>Tailscale</summary>

https://tailscale.com/download

```bash
sudo tailscale up
```

The default hub listens only on loopback. For browser access directly via
your Tailscale IP, start it with:

```bash
HAPI_LISTEN_HOST=0.0.0.0 hapi hub
```

Restrict inbound access to the trusted network with your firewall, then open:

```
http://100.x.x.x:3006
```

For native apps and HTTPS-only browser features, use an HTTPS endpoint
(for example, Tailscale Serve forwarding to the loopback hub) instead.
</details>

<details>
<summary>Public IP / Reverse Proxy</summary>

Keep the hub on its default `127.0.0.1:3006` and put an HTTPS reverse proxy
(Nginx, Caddy, etc.) in front of it. A public IP alone does not make the
loopback listener remotely accessible. Set `HAPI_LISTEN_HOST` only when you
need another bind address, and restrict direct access with your firewall.

Set `HAPI_PUBLIC_URL` to the proxy's HTTPS origin (for example
`https://hapi.example.com`, without a path). Passkeys, the Telegram Mini App
and the default CORS origin depend on it; see
[Authentication](./authentication.md#passkeys). Proxy the hub at the root of
that origin, not under a path prefix, and keep long-lived SSE and WebSocket
connections open (no response buffering).

**Self-signed certificates (HTTPS)**

If `HAPI_API_URL` is set to an `https://...` URL with a self-signed (or otherwise untrusted) certificate, the CLI may fail with:

```
Error: self signed certificate
```

Recommended fixes (in order):

1. Use a publicly trusted certificate (e.g., Let's Encrypt)
2. Trust your private CA (recommended for private networks)
3. Dev-only workaround: disable TLS verification (insecure)

```bash
# Preferred: trust your own CA
export NODE_EXTRA_CA_CERTS="/path/to/your-ca.pem"

# Dev-only workaround: disable TLS verification (INSECURE)
export NODE_TLS_REJECT_UNAUTHORIZED=0
```

If you use the dev-only workaround, assume MITM risk; do not use on public networks.

</details>

## Cloudflare Access (optional web login)

Instead of typing the long-lived HAPI access token, allowlisted users can open
the web app directly when the hub is fronted by
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/).
Configure an Access application (for example with Google as the identity
provider) in front of the hub origin, then set `HAPI_PUBLIC_URL` and the three
Cloudflare Access variables on the hub:

```bash
export HAPI_PUBLIC_URL="https://your-domain.example"
export HAPI_CLOUDFLARE_ACCESS_TEAM_DOMAIN="myteam.cloudflareaccess.com"
export HAPI_CLOUDFLARE_ACCESS_AUD="your-access-application-audience"
export HAPI_CLOUDFLARE_ACCESS_USERS='{"alice@example.com":"default","bob@example.com":"work"}'
hapi hub
```

- Set these variables in the environment of the **Hub process** before it
  starts. For systemd, use the service's `Environment` or `EnvironmentFile`;
  for Docker Compose, use the Hub service's `environment` or `env_file`.
  Restart the Hub after changing them. Browsers and CLI runners do not need
  these variables.
- Keep `HAPI_PUBLIC_URL` set to the canonical public `https://` origin exposed
  by Cloudflare Access. By default, the Hub derives its browser origin
  allow-list from that URL. If you allow multiple browser origins, also set
  `CORS_ORIGINS` to a comma-separated list containing every allowed origin,
  including the canonical origin. This explicit allow-list also applies to
  Web Terminal Socket.IO origin checks.
- The Gemini and Qwen voice routes use `HAPI_PUBLIC_URL` to build their
  WebSocket URLs and fall back to the origin of the incoming Hub request when
  that environment variable is unset. A TLS-terminating tunnel can forward
  the request over HTTP, causing the Hub to return `ws://` URLs that HTTPS
  pages block. Keeping `HAPI_PUBLIC_URL` on `https://` produces `wss://` URLs;
  `CORS_ORIGINS` does not affect them.
- Keep the Hub listener private behind Cloudflare Access (`HAPI_LISTEN_HOST`
  defaults to `127.0.0.1`). In Docker Compose or reverse-proxy deployments, do
  not publish or firewall-expose the Hub port directly to the public internet:
  only traffic routed through the Cloudflare Tunnel / Access edge should be
  able to reach the Hub.
- `TEAM_DOMAIN` is the team's `<team>.cloudflareaccess.com` hostname without
  `https://` or a path. To find `AUD`, open Cloudflare **Zero Trust → Access
  controls → Applications → your application's Configure → Additional
  settings → Application Audience (AUD) Tag**. See the
  [official AUD instructions](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/#get-your-aud-tag).
- Each Hub supports one Access team and one application audience. That
  application can use multiple identity providers. Map each allowed email
  to the intended existing HAPI namespace; `default` grants Hub owner access.
- Open the Hub-hosted web app through the protected Access application,
  complete Access login, and HAPI signs in automatically. Telegram, URL-token
  and saved-token sources take precedence. To try automatic Access discovery,
  open a URL without `token=` in a browser profile with no saved HAPI access token.
- The three Cloudflare Access variables are env-only and are never written to
  `settings.json`. The feature stays disabled unless all three are set; a
  partial or malformed bundle aborts startup.
- `HAPI_CLOUDFLARE_ACCESS_USERS` is an exact-email allowlist: assertions
  whose email is not listed are rejected (403). Email matching is
  case-insensitive. Identity-provider selection (Google, or any other IdP)
  happens in the Cloudflare Access policy — HAPI is provider-independent and
  only consumes the verified `sub` and `email` claims.
- Assertions are verified at the hub origin (RS256, fixed issuer/audience,
  expiry) against the team's JWKS endpoint. The issuer and JWKS URL are always
  derived from `HAPI_CLOUDFLARE_ACCESS_TEAM_DOMAIN`, never from JWT claims or
  incoming `Host`/`Forwarded` headers; the email-only forwarded header is
  untrusted.
- The issued web session is bound to the Access identity and expires at the
  earlier of 4 hours and the Access assertion expiry. Protected REST/SSE
  requests, terminal WebSocket handshakes, and voice WebSocket upgrades
  re-verify the current Access assertion, so a captured bound JWT alone is not
  enough to authenticate. Already-open SSE/WS streams are not continuously
  revoked — the checks apply to HTTP requests/handshakes and authentication
  refreshes.
- The web app only attempts Cloudflare discovery for same-origin hub requests
  and gives up after 5 s, so hubs without the capability (or older hubs)
  fall back to the existing manual login. Telegram login, URL-token login,
  and stored-token login are unchanged, and no native SSO pairing is added.

## Background service deployment

Keep HAPI running persistently so it survives terminal closes, system restarts, and continues running in the background.

<details>
<summary>Quick: nohup</summary>

Simple one-liner for quick background runs:

```bash
# Hub
mkdir -p ~/.hapi/logs
nohup hapi hub --relay > ~/.hapi/logs/hub.log 2>&1 &

# Runner
nohup hapi runner start-sync > ~/.hapi/logs/runner.log 2>&1 &
```

View logs:

```bash
tail -f ~/.hapi/logs/hub.log
tail -f ~/.hapi/logs/runner.log
```

Stop processes:

```bash
pkill -f "hapi hub"
pkill -f "hapi runner"
```
</details>

<details>
<summary>pm2 (recommended for Node.js users)</summary>

pm2 provides process management with auto-restart on crashes and system reboot.

```bash
# Install pm2
npm install -g pm2

# Start hub and runner
pm2 start "hapi hub --relay" --name hapi-hub
# HAPI_RUNNER_SUPERVISED=1 lets the web Restart button stop the runner knowing
# pm2 will cold-start it again (unsupervised stop would leave the host offline).
HAPI_RUNNER_SUPERVISED=1 pm2 start "hapi runner start-sync" --name hapi-runner

# View status and logs
pm2 status
pm2 logs hapi-hub
pm2 logs hapi-runner

# Auto-restart on system reboot
pm2 startup    # Follow the printed instructions
pm2 save       # Save current process list
```
</details>

<details>
<summary>macOS: launchd</summary>

Create plist files for automatic startup on macOS.

**Hub** (`~/Library/LaunchAgents/com.hapi.hub.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.hapi.hub</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/hapi</string>
        <string>hub</string>
        <string>--relay</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/YOUR_USERNAME/.hapi/logs/hub.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOUR_USERNAME/.hapi/logs/hub.log</string>
</dict>
</plist>
```

**Runner** (`~/Library/LaunchAgents/com.hapi.runner.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.hapi.runner</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/hapi</string>
        <string>runner</string>
        <string>start-sync</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HAPI_RUNNER_SUPERVISED</key>
        <string>1</string>
    </dict>
    <key>SoftResourceLimits</key>
    <dict>
        <key>NumberOfFiles</key>
        <integer>65536</integer>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/YOUR_USERNAME/.hapi/logs/runner.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOUR_USERNAME/.hapi/logs/runner.log</string>
</dict>
</plist>
```

Load/unload services:

```bash
# Load (start)
launchctl load ~/Library/LaunchAgents/com.hapi.hub.plist
launchctl load ~/Library/LaunchAgents/com.hapi.runner.plist

# Unload (stop)
launchctl unload ~/Library/LaunchAgents/com.hapi.hub.plist
launchctl unload ~/Library/LaunchAgents/com.hapi.runner.plist
```

> **macOS sleep note:** macOS may suspend background processes when the display sleeps. Use `caffeinate` to prevent this:
> ```bash
> caffeinate -dimsu hapi hub --relay
> ```
> Or run `caffeinate -dimsu` in a separate terminal while HAPI is running.
</details>

<details>
<summary>Linux: systemd</summary>

Create user-level systemd services for automatic startup.

**Hub** (`~/.config/systemd/user/hapi-hub.service`):

```ini
[Unit]
Description=HAPI Hub
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/hapi hub --relay
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

**Runner** (`~/.config/systemd/user/hapi-runner.service`):

```ini
[Unit]
Description=HAPI Runner
After=network.target hapi-hub.service

[Service]
Type=simple
KillMode=process
# Advertise supervisedRestart so the web UI Restart button may stop-runner
# knowing systemd will cold-start the unit again.
Environment=HAPI_RUNNER_SUPERVISED=1
ExecStart=/usr/local/bin/hapi runner start-sync
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

> **Why `KillMode=process`?** Agent sessions are detached from the runner. The default `KillMode=control-group` would terminate them when the runner service stops; `KillMode=process` preserves them during runner restarts and upgrades. It does not keep processes running through an operating-system shutdown or sleep.

Enable and start:

```bash
# Reload systemd
systemctl --user daemon-reload

# Enable (auto-start on login)
systemctl --user enable hapi-hub
systemctl --user enable hapi-runner

# Start now
systemctl --user start hapi-hub
systemctl --user start hapi-runner

# View status/logs
systemctl --user status hapi-hub
journalctl --user -u hapi-hub -f
```

> **Persist after logout:** To keep services running even when not logged in:
> ```bash
> loginctl enable-linger $USER
> ```
</details>
