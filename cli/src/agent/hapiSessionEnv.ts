import { configuration } from '@/configuration';

/**
 * Canonical env var name exported into the wrapped agent / CLI child process so
 * it can self-target its own hub session (REST, shell helpers) without listing
 * `/api/sessions`. See tiann/hapi#1119.
 */
export const HAPI_SESSION_ID_ENV = 'HAPI_SESSION_ID';

/**
 * Cursor ACP originating-session stamp. Concurrent `hapi-*` overlays share one
 * user mcp.json; the stdio bridge compares this with `--hapi-session-id` so a
 * sibling overlay selected from another chat cannot publish with that sibling's
 * credential. Distinct from {@link HAPI_SESSION_ID_ENV} so mcp.json target stamps
 * cannot overwrite the launcher identity.
 */
export const HAPI_CURSOR_ORIGIN_SESSION_ID_ENV = 'HAPI_CURSOR_ORIGIN_SESSION_ID';

/**
 * Publish the hub session id into `process.env` so every downstream agent spawn
 * inherits it. HAPI runs one hub session per CLI process (the runner forks a
 * fresh `hapi` child per session, and local invocations are 1:1), and every
 * flavor's agent spawn derives its child env from `process.env` — so setting it
 * here covers claude / codex / copilot / cursor / gemini / opencode / kimi / grok / pi at
 * once, including future flavors, without touching each launcher.
 *
 * Prefer the MCP `display_image` tool when available; Cursor sessions also get `display_links`.
 * `HAPI_SESSION_ID` is the deterministic fallback for hub REST and shell tooling.
 * To discover / read / message another session, prefer MCP `list_peers` /
 * `inspect_peer` / `ping_peer` (or `hapi ping-peer --list` / `inspect-peer` /
 * `ping-peer`). To spawn a new peer with work, prefer MCP `spawn_peer` or
 * `hapi spawn-peer` - do not reinvent JWT+curl or stuff `message` into machine spawn.
 *
 * For lazy Codex sessions the id must only be exported after the hub row is
 * materialized — exporting the provisional id early makes GET /api/sessions/:id
 * fail until materialize completes.
 *
 * Does **not** touch {@link HAPI_CURSOR_ORIGIN_SESSION_ID_ENV}. Clearing
 * inherited origin belongs in {@link clearInheritedCursorOrigin} at wrapped-
 * session CLI entry — a function that also runs after Cursor stamps origin
 * cannot tell "parent shell leak" from "this process just stamped".
 */
export function exportHapiSessionEnv(sessionId: string): void {
    if (!sessionId) {
        return;
    }
    process.env[HAPI_SESSION_ID_ENV] = sessionId;
}

/**
 * Drop a parent Cursor owning-chat stamp once at wrapped-session process
 * startup (before bootstrap / Cursor ACP stamp). At that moment the env can
 * only mean "inherited". Do not call from `exportHapiSessionEnv` or mid-loop
 * bridge setup — those also run after this process stamps origin for MCP
 * children (`hapi mcp` / display_links refuse when missing).
 */
export function clearInheritedCursorOrigin(
    env: NodeJS.ProcessEnv = process.env,
): void {
    delete env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV];
}

/**
 * Stamp Cursor ACP's originating chat id (`client.sessionId`) for display_links
 * overlay binding **and** shell self-target (`resolveDisplayLinksOwningSessionId`).
 * Call only from Cursor ACP launch paths — never from shared session bootstrap
 * (wrapper-parity captures Claude/Codex/Gemini child env snapshots).
 */
export function exportCursorOriginSessionEnv(sessionId: string): void {
    if (!sessionId) {
        return;
    }
    process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = sessionId;
}

/**
 * Hub session row that owns the operator chat for display-links shell paint.
 *
 * Remote Cursor can export a worker-row {@link HAPI_SESSION_ID_ENV} while the
 * operator watches a different chat UUID (docs/guide/session-jobs.md). The
 * Cursor ACP launcher stamps {@link HAPI_CURSOR_ORIGIN_SESSION_ID_ENV} with
 * `client.sessionId` — that is the explicit owning-chat source. When it is
 * set, use it and **do not** fall through to `HAPI_SESSION_ID` (a true id of
 * the wrong row). When unset (non-Cursor / one-row-per-chat), `HAPI_SESSION_ID`
 * is the chat. Prefer refusing over painting to a silent wrong session.
 */
export function resolveDisplayLinksOwningSessionId(
    env: NodeJS.ProcessEnv = process.env,
): string {
    const origin = env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]?.trim() ?? '';
    if (origin) return origin;
    return env[HAPI_SESSION_ID_ENV]?.trim() ?? '';
}

/**
 * Mirror an explicit hub URL into `process.env` so child shells that spawn a
 * fresh `hapi` hit the same non-default hub the session CLI resolved from env
 * or settings. Never export the implicit localhost default (breaks hub
 * auto-start — #1372) and never mirror `CLI_API_TOKEN` into the agent
 * environment (settings/prompt-backed secrets must stay out of wrapped agents;
 * a fresh `hapi` re-reads settings, and env-backed tokens already inherit).
 *
 * Prefer MCP `list_peers` when available - it uses in-process credentials.
 * See tiann/hapi#1371.
 */
export type ExportHapiHubAuthEnvOptions = {
    /** When true, mirror `configuration.apiUrl` into `HAPI_API_URL`. */
    exportApiUrl?: boolean
}

export function exportHapiHubAuthEnv(options: ExportHapiHubAuthEnvOptions = {}): void {
    if (!options.exportApiUrl) {
        return;
    }
    const apiUrl = configuration.apiUrl?.trim();
    if (apiUrl) {
        process.env.HAPI_API_URL = apiUrl;
    }
}
