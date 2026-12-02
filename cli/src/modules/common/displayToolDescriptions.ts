/** Media delivery contracts belong to the tools, rather than every agent's prompt. */
const DELIVERY_SCOPE = 'Respect explicit delivery preferences; do not redisplay user-provided files unless requested.';

export const DISPLAY_IMAGE_TOOL_DESCRIPTION = 'Display a local image to the human user in the current HAPI chat. Use an absolute filesystem path (up to 25 MiB). This does not provide image input to the model and cannot be used to read, inspect, or analyze image contents. ' + DELIVERY_SCOPE;

export const DISPLAY_VIDEO_TOOL_DESCRIPTION = 'Display a local MP4 or WebM video inline in the current HAPI chat. Use an absolute filesystem path (up to 25 MiB). ' + DELIVERY_SCOPE;

export const DISPLAY_MEDIA_TOOL_DESCRIPTION = 'Send a local file to the user in the current HAPI chat. Use an absolute filesystem path (up to 25 MiB). Recognized images, video, and audio are shown inline; other files use a download card. ' + DELIVERY_SCOPE;

/**
 * Cursor-only (#1516): doubled-letter URL recall is a Cursor-routed failure mode.
 * Per-session tool name ends with `_display_links` so concurrent Cursor overlays do not collide.
 */
export const DISPLAY_LINKS_TOOL_DESCRIPTION = 'Paint clickable http(s) URL cards and/or exact-copy strings into the current HAPI chat without a fake user turn. Cursor-only: other flavors type URLs and secrets fine. Per-session tool name (ends with _display_links) so concurrent hapi-* MCP overlays do not collide. When the operator needs a tappable URL or a byte-accurate copyable string, call this session\'s display-links tool with { urls: [{ href, title? }], texts: [{ value, title? }], sessionId } (at least one of urls or texts). sessionId MUST be this chat\'s HAPI_SESSION_ID. Do not type URLs, secrets, tokens, SHAs, tags, or MagicDNS labels in assistant prose — Cursor-routed models drop doubled letters (tiann→tian, VKK→VK) and headset operators paste a 403/404. Construct values by concatenation in the tool arguments ("tia"+"nn", "VK"+"K"), never copy from your own text. Never echo secrets in assistant prose after painting the card. urls are http/https only.';

/** Pi returns an image block to both the chat and model, unlike the MCP tools. */
export const PI_DISPLAY_IMAGE_TOOL_DESCRIPTION = 'Use hapi_display_image to show a local PNG, JPEG, GIF, or WebP to the user in the HAPI chat. Use an absolute filesystem path (up to 25 MiB). The image also enters the model context; use a file-reading tool for analysis. ' + DELIVERY_SCOPE;
