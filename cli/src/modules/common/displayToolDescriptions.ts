/** Media delivery contracts belong to the tools, rather than every agent's prompt. */
const DELIVERY_SCOPE = 'Respect explicit delivery preferences; do not redisplay user-provided files unless requested.';

export const DISPLAY_IMAGE_TOOL_DESCRIPTION = 'Display a local image to the human user in the current HAPI chat. Use an absolute filesystem path (up to 25 MiB). This does not provide image input to the model and cannot be used to read, inspect, or analyze image contents. ' + DELIVERY_SCOPE;

export const DISPLAY_VIDEO_TOOL_DESCRIPTION = 'Display a local MP4 or WebM video inline in the current HAPI chat. Use an absolute filesystem path (up to 25 MiB). ' + DELIVERY_SCOPE;

export const DISPLAY_MEDIA_TOOL_DESCRIPTION = 'Send a local file to the user in the current HAPI chat. Use an absolute filesystem path (up to 25 MiB). Recognized images, video, and audio are shown inline; other files use a download card. For file links, prefer Markdown paths relative to the session root for portability; canonical local file URLs within the workspace are also supported; deliver non-allowlisted types (.log/.pdf/.patch/.diff, extensionless files) via display_media. ' + DELIVERY_SCOPE;

/**
 * Cursor-only (#1516): doubled-letter URL recall is a Cursor-routed failure mode.
 * Per-session tool name ends with `_display_links` so concurrent Cursor overlays do not collide.
 */
export const DISPLAY_LINKS_TOOL_DESCRIPTION = 'Paint clickable http(s) URL cards into the current HAPI chat without a fake user turn. MCP discovery is Cursor-only (other flavors type URLs fine); shell fallback works on any flavor via the session loopback handler. Per-session tool name (ends with _display_links) so concurrent hapi-* MCP overlays do not collide. Call with { urls: [{ href, title? }], sessionId }. sessionId MUST be the operator chat UUID: prefer HAPI_CURSOR_ORIGIN_SESSION_ID when set (Cursor ACP owning chat); otherwise HAPI_SESSION_ID. Never pass a remote Cursor worker-row HAPI_SESSION_ID when origin is stamped — the bridge binds to the operator chat and will reject the worker id. Do not type landmine URLs in assistant prose — Cursor-routed models drop doubled letters (tiann→tian) and headset operators tap a 404. Tool arguments are JSON: pass finished href strings only (join fragments in a shell/JS step first, e.g. `hapi display-links "$(printf %s%s https://github.com/tia nn)/hapi/issues/1516"`). Never paste model prose into href. urls are http/https only.';

/** Pi returns an image block to both the chat and model, unlike the MCP tools. */
export const PI_DISPLAY_IMAGE_TOOL_DESCRIPTION = 'Use hapi_display_image to show a local PNG, JPEG, GIF, or WebP to the user in the HAPI chat. Use an absolute filesystem path (up to 25 MiB). The image also enters the model context; use a file-reading tool for analysis. ' + DELIVERY_SCOPE;
