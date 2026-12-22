/**
 * Dependency-free Cursor origin env helpers.
 *
 * Kept import-free so CLI entry (`runCli`) can statically clear an inherited
 * {@link HAPI_CURSOR_ORIGIN_SESSION_ID_ENV} without constructing Configuration
 * (which mkdirSync's HAPI_HOME). Do not add imports here — a configuration
 * singleton lazy-load belongs in a separate PR, not this leaf.
 */

/**
 * Canonical env var name exported into the wrapped agent / CLI child process so
 * it can self-target its own hub session (REST, shell helpers) without listing
 * `/api/sessions`. See tiann/hapi#1119.
 */
export const HAPI_SESSION_ID_ENV = 'HAPI_SESSION_ID'

/**
 * Cursor ACP originating-session stamp. Concurrent `hapi-*` overlays share one
 * user mcp.json; the stdio bridge compares this with `--hapi-session-id` so a
 * sibling overlay selected from another chat cannot publish with that sibling's
 * credential. Distinct from {@link HAPI_SESSION_ID_ENV} so mcp.json target stamps
 * cannot overwrite the launcher identity.
 */
export const HAPI_CURSOR_ORIGIN_SESSION_ID_ENV = 'HAPI_CURSOR_ORIGIN_SESSION_ID'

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
    delete env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
}
