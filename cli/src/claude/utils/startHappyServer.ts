/**
 * HAPI MCP server
 * Provides HAPI CLI specific tools including chat session title management
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, type IncomingMessage } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AddressInfo } from "node:net";
import { z } from "zod";
import { PeerDeliveryModeSchema, type PeerDeliveryMode } from '@/modules/pingPeer/deliveryMode';
import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import { randomUUID } from "node:crypto";
import {
    MAX_GENERATED_IMAGE_BYTES,
    detectDisplayMediaMimeType,
    detectImageMimeType,
    detectVideoMimeType,
    readBoundedRegularFile,
    registerGeneratedImage,
    registerStreamedMedia,
} from "@/modules/common/generatedImages";
import type { InlineMediaSource } from "@/modules/common/inlineMediaSource";
import { DISPLAY_IMAGE_TOOL_DESCRIPTION, DISPLAY_LINKS_TOOL_DESCRIPTION, DISPLAY_MEDIA_TOOL_DESCRIPTION, DISPLAY_VIDEO_TOOL_DESCRIPTION } from "@/modules/common/displayToolDescriptions";
import { CHANGE_TITLE_TOOL_DESCRIPTION } from "@/modules/common/titleInstruction";
import { isNameOnceTitleLockEnforced } from "@/modules/common/agentTitlePolicy";
import { resolveSkill } from "@/modules/common/skills";
import {
    SESSION_NAME_MAX_LENGTH,
    DISPLAY_LINKS_LOCAL_PATH,
    MAX_DISPLAY_LINKS_REQUEST_BODY_BYTES,
    assertBoundDisplayLinksSession,
    buildDisplayLinksPayload,
    buildDisplayLinksToolName,
    parseDisplayLinksToolInput,
    toSessionSummaryMetadata,
} from '@hapi/protocol'
import { isPeerToolsDisabled } from "@/modules/common/peerTools";
import {
    DISPLAY_LINKS_MCP_AUTH_ARG,
    DisplayLinksUnauthorizedError,
    createDisplayLinksCredentialSource,
    readDisplayLinksRequestToken,
} from '@/claude/utils/displayLinksAuth';
import {
    INSPECT_PEER_TOOL_DESCRIPTION,
    LIST_PEERS_INCLUDE_INACTIVE_PARAM_DESCRIPTION,
    LIST_PEERS_TOOL_DESCRIPTION,
    PEER_DELIVERY_MODE_DESCRIPTION,
    PEER_REPLY_VIA_PARAM_DESCRIPTION,
    PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION,
    PEER_WAKE_PARAM_DESCRIPTION,
    PING_PEER_TOOL_DESCRIPTION,
    SESSION_ID_PREFIX_PARAM_DESCRIPTION,
    SPAWN_PEER_TOOL_DESCRIPTION,
} from '@hapi/protocol/sessionCitation'
import { buildGithubPrExternalRef, isSameGithubPrIdentity, parseGithubPrInput } from "@hapi/protocol";
import { fetchGithubPrAwarenessEnabled } from "@/api/fetchGithubPrAwareness";
import { upsertSessionExternalRef } from "@/api/upsertSessionExternalRef";
import { CREATABLE_AGENT_FLAVORS } from '@hapi/protocol/modes'
import { PermissionModeSchema } from '@hapi/protocol/schemas'
import { PingPeerError, formatInspectPeerReport, formatPeerSessionsList, formatSearchPeersEmptyMessage, forwardPeerReply, inspectPeer, listPeerSessions, peerListFetchLimit, pingPeer, searchPeerSessions, supportsPeerReply } from "@/modules/pingPeer/pingPeer";
import {
    MAX_QUERY_CHARS,
    MIN_QUERY_CHARS,
    SearchContentError,
    formatSearchContentMatches,
    isWithinSearchContentQueryBudget,
    searchSessionContent,
} from "@/modules/searchContent/searchContent";
import { resolveReplyVia, settlePeerReply, type PeerReplyVia } from "@/modules/pingPeer/replyVia";
import { registerSessionReceipt } from "@/modules/pingPeer/sessionReceipt";
import { applySessionDisplayRename, normalizeSessionDisplayTitle } from "@/agent/sessionDisplayRename";

type TitleLockMeta = {
    titleLocked?: boolean
    titleLockSource?: string
    name?: string
} | null | undefined

function isTitleEffectivelyLocked(meta: TitleLockMeta): boolean {
    if (!meta?.titleLocked) return false
    // name_once stamps only block while the hub policy is still name_once (#2831).
    if (meta.titleLockSource === 'name_once' && !isNameOnceTitleLockEnforced()) return false
    return true
}

function describeTitleLockRefusal(meta: TitleLockMeta): string {
    // Only an explicit name_once stamp uses the policy copy. Missing source on
    // a locked row is a legacy #2072 user padlock (#372 cold review).
    if (meta?.titleLockSource === 'name_once') {
        return 'Session title is already set under the name-once policy. Unlock it in the rename dialog to rename again.'
    }
    return 'Session title is locked by the user. Only the user can unlock it.'
}

function sessionTitleMatches(meta: TitleLockMeta, normalizedTitle: string): boolean {
    const name = typeof meta?.name === 'string' ? meta.name.trim() : ''
    return name.length > 0 && name === normalizedTitle
}
import {
    SESSION_JOB_TOOL_DESCRIPTION,
    SESSION_JOB_TOOL_NAME,
    handleSessionJobTool,
    sessionJobInputSchema,
    type SessionJobToolArgs,
} from "@/modules/sessionJob/sessionJobMcp";
import {
    SESSION_WAITING_TOOL_DESCRIPTION,
    SESSION_WAITING_TOOL_NAME,
    handleSessionWaitingTool,
    sessionWaitingInputSchema,
    type SessionWaitingToolArgs,
} from "@/modules/sessionWaiting/sessionWaitingMcp";
import { SpawnPeerError, spawnPeer } from "@/modules/spawnPeer/spawnPeer";

export type HapiMcpToolName =
    | 'change_title'
    | 'link_pr'
    | 'display_image'
    | 'display_video'
    | 'display_media'
    | 'display_links'
    | 'list_peers'
    | 'search_peers'
    | 'search_content'
    | 'ping_peer'
    | 'inspect_peer'
    | 'spawn_peer'
    | 'session_job'
    | 'session_waiting'
    | 'skill_lookup';

// Every MCP tool description is resident in the model's context on every
// request, for every user, so it is priced per-call rather than per-use. Keep
// it to what a caller cannot work out from the name and schema: the fact that
// this searches transcript CONTENT rather than titles (the distinction from
// search_peers), what comes back, and the one query habit that changes hit
// quality. The auth guarantee this used to carry lives in code instead —
// searchContent.ts documents it and SearchContentError raises rather than
// returning [] — which is where a behavioural guarantee belongs.
const SEARCH_CONTENT_DESCRIPTION =
    'Search transcript text across HAPI sessions on the same hub/namespace — what sessions actually said, ' +
    'not their titles or paths (that is search_peers). Optional sessionId scopes to one session. ' +
    'Returns session id, name, timestamp and a snippet, for inspect_peer / ping_peer follow-up. ' +
    'Prefer distinctive nouns: short or common substrings match poorly under trigram search.';

type StartHappyServerOptions = {
    /**
     * When true (default), change_title writes metadata.name (web rename
     * semantics). Set false for Codex collab so child agents do not rename
     * the parent HAPI session; the parent launcher applies the title later.
     */
    emitTitleSummary?: boolean;
    enableChangeTitle?: boolean;
    enableLinkPr?: boolean;
    /**
     * Cursor-only (#1516): doubled-letter URL recall is a Cursor-routed failure mode.
     * Defaults on when skillLookup.flavor === 'cursor'.
     */
    enableDisplayLinks?: boolean;
    /**
     * How often to re-read hub githubPrAwareness and sync RegisteredTool
     * visibility for idle HTTP MCP clients (Claude). `0` disables polling.
     * Default 15s. Tests may pass a shorter interval.
     */
    awarenessPollMs?: number;
    /**
     * When true (default), each HTTP MCP request re-syncs link_pr visibility
     * before handling. Tests can disable this to prove poll-only updates.
     */
    syncLinkPrOnRequest?: boolean;
    onChangeTitle?: (title: string) => void;
    /**
     * Session project cwd for resolving relative `spawn_peer` directories.
     * Prefer the launcher's effective cwd (including Codex `--cd` overrides).
     * Falls back to `skillLookup.workingDirectory`, then hub metadata.path.
     */
    workingDirectory?: string;
    skillLookup?: {
        workingDirectory: string;
        flavor: string;
    };
    /**
     * Restrict the server to an explicit subset of HAPI tools. Omit to keep
     * the historical behavior where launchers choose through the other flags.
     */
    enabledTools?: readonly HapiMcpToolName[];
};

function resolveEnableDisplayLinks(options: StartHappyServerOptions): boolean {
    if (options.enableDisplayLinks !== undefined) {
        return options.enableDisplayLinks;
    }
    return options.skillLookup?.flavor === 'cursor';
}

/**
 * Session-bound paint path shared by Cursor MCP discovery and the shell
 * loopback handler (available on every flavor that runs HappyServer).
 */
export function paintDisplayLinks(
    client: ApiSessionClient,
    args: { urls?: unknown; sessionId?: unknown }
): { urlCount: number } {
    assertBoundDisplayLinksSession(client.sessionId, args.sessionId);
    const parsed = parseDisplayLinksToolInput(args);
    client.sendAgentMessage(buildDisplayLinksPayload({
        urls: parsed.urls,
        id: randomUUID(),
    }));
    return { urlCount: parsed.urls.length };
}

/** Cap POST /display-links bodies from shared validator limits (UTF-8 + framing). */
const DISPLAY_LINKS_MAX_BODY_BYTES = MAX_DISPLAY_LINKS_REQUEST_BODY_BYTES;

class RequestBodyTooLargeError extends Error {
    constructor() {
        super('request body too large');
        this.name = 'RequestBodyTooLargeError';
    }
}

async function readRequestJsonBody(req: IncomingMessage, maxBytes = DISPLAY_LINKS_MAX_BODY_BYTES): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        total += buf.length;
        if (total > maxBytes) {
            throw new RequestBodyTooLargeError();
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw) as unknown;
}

/**
 * Unauthenticated GET is reachability only. A GET that presents the terminal
 * credential reports whether this listener accepts it, without painting a card.
 */
function answerDisplayLinksHealth(
    req: IncomingMessage,
    res: { writeHead: (status: number, headers?: Record<string, string>) => void; end: (body?: string) => void },
    sessionId: string,
    credentials: { authorizeRequest(req: IncomingMessage): void },
): void {
    const presented = readDisplayLinksRequestToken(req)
    if (!presented) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId }));
        return;
    }
    try {
        credentials.authorizeRequest(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId, credential: 'accepted' }));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = error instanceof DisplayLinksUnauthorizedError ? 401 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: message }));
    }
}

/**
 * Thin session-scoped loopback for shell display-links. Publishes
 * hapiDisplayLinksUrl (not hapiMcpUrl) so remote HappyServer handoffs cannot
 * strand shell callers. MCP discovery stays off because no tools are registered.
 */
export async function startDisplayLinksLoopback(client: ApiSessionClient): Promise<{
    url: string
    stop: () => void
} | null> {
    const displayLinksCredentials = createDisplayLinksCredentialSource(client.sessionId)
    const startupCredential = displayLinksCredentials.peekStartup()
    if (!startupCredential.ok) {
        logger.debug('[display-links-loopback] Credential setup deferred:', startupCredential.error)
    }
    const server = createServer(async (req, res) => {
        try {
            const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
            // Health GET before anything else — shell probes must not publish a card
            // and must identify this session so a reused port cannot pass.
            if (req.method === 'GET' && requestUrl.pathname === DISPLAY_LINKS_LOCAL_PATH) {
                answerDisplayLinksHealth(req, res, client.sessionId, displayLinksCredentials);
                return;
            }
            if (req.method === 'POST' && requestUrl.pathname === DISPLAY_LINKS_LOCAL_PATH) {
                try {
                    displayLinksCredentials.authorizeRequest(req);
                    const body = await readRequestJsonBody(req);
                    const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
                    const painted = paintDisplayLinks(client, {
                        urls: record.urls,
                        sessionId: record.sessionId,
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: true,
                        urlCount: painted.urlCount,
                        text: `Displayed ${painted.urlCount} link${painted.urlCount === 1 ? '' : 's'}`,
                    }));
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    logger.debug('[display-links-loopback] Failed:', message);
                    const status = error instanceof DisplayLinksUnauthorizedError
                        ? 401
                        : error instanceof RequestBodyTooLargeError ? 413 : 400;
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: message }));
                }
                return;
            }
            res.writeHead(404).end();
        } catch (error) {
            logger.debug('[display-links-loopback] Error handling request:', error);
            if (!res.headersSent) {
                res.writeHead(500).end();
            }
        }
    });

    let baseUrl: URL
    try {
        baseUrl = await new Promise<URL>((resolve, reject) => {
            const onError = (error: Error) => {
                reject(error)
            }
            server.once('error', onError)
            server.listen(0, '127.0.0.1', () => {
                server.removeListener('error', onError)
                const addr = server.address() as AddressInfo | null
                if (!addr) {
                    reject(new Error('display-links loopback bound without an address'))
                    return
                }
                resolve(new URL(`http://127.0.0.1:${addr.port}`))
            })
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.debug('[display-links-loopback] Bind failed; continuing without shell fallback:', message)
        try { server.close() } catch { /* ignore */ }
        return null
    }
    const url = baseUrl.toString();
    // Dedicated field so HappyServer / remote bridges can overwrite hapiMcpUrl
    // without stranding shell callers after ownership handoff.
    client.updateMetadata((metadata) => ({
        ...metadata,
        hapiDisplayLinksUrl: url,
    }));
    return {
        url,
        stop: () => {
            logger.debug('[display-links-loopback] Stopping');
            server.close();
        },
    };
}

/**
 * Resolve the base cwd for MCP spawn_peer relative directories.
 * Prefer launcher workingDirectory (Codex --cd), then skillLookup, then
 * session metadata.path so bridges without skillLookup still anchor to the
 * session tree instead of the long-lived HAPI process cwd.
 */
export function resolveMcpSpawnPeerCwd(options: {
    workingDirectory?: string | null
    skillWorkingDirectory?: string | null
    sessionPath?: string | null
}): string | undefined {
    const fromLauncher = (options.workingDirectory ?? '').trim()
    if (fromLauncher) return fromLauncher
    const fromSkill = (options.skillWorkingDirectory ?? '').trim()
    if (fromSkill) return fromSkill
    const fromSession = (options.sessionPath ?? '').trim()
    return fromSession || undefined
}

/** Registered on the MCP server, but never pre-approved via Claude --allowedTools. */
const CLAUDE_MANUAL_APPROVAL_HAPI_TOOLS = new Set([
    'display_media',
    'display_video',
    'ping_peer',
    'inspect_peer',
    'spawn_peer',
    // Returns peer transcript snippets — the same sensitive payload inspect_peer
    // reads. A native --allowedTools entry would bypass the permission-mode
    // check in BasePermissionHandler before it ever runs, same hazard as
    // ping_peer/inspect_peer/spawn_peer, unlike search_peers' title/path-only
    // results below.
    'search_content'
]);

/**
 * Map HAPI MCP tool names to Claude `--allowedTools` entries.
 * Keeps `display_media` / `display_video` (arbitrary local-path readers), `ping_peer`,
 * `inspect_peer`, `spawn_peer`, and `search_content` off the auto-allow list so they
 * still prompt (subject to BasePermissionHandler's permission-mode policy).
 * `list_peers` / `search_peers` stay allowed (discovery shortlist / keyword
 * inventory — read-only hub REST over title/path/metadata, not message content).
 */
export function toClaudeAllowedHapiMcpTools(toolNames: string[]): string[] {
    return toolNames
        .filter((toolName) => !CLAUDE_MANUAL_APPROVAL_HAPI_TOOLS.has(toolName))
        .map((toolName) => `mcp__hapi__${toolName}`);
}

type LinkPrMode = boolean | 'dynamic'

function createHapiMcpServer(
    client: ApiSessionClient,
    emitTitleSummary: boolean,
    enableChangeTitle: boolean,
    /**
     * `true`/`false` pin registration. `'dynamic'` registers `link_pr` and
     * toggles list visibility via RegisteredTool.enable/disable + list_changed
     * without destroying the MCP transport (stdio bridge caches its session).
     */
    enableLinkPr: LinkPrMode,
    skillLookup: StartHappyServerOptions['skillLookup'],
    enableDisplayLinks: boolean,
    workingDirectory: string | undefined,
    enabledTools: ReadonlySet<string>,
    authorizeDisplayLinksToken: (provided: unknown) => void,
    onChangeTitle?: StartHappyServerOptions['onChangeTitle']
): {
    mcp: McpServer
    setLinkPrVisible?: (enabled: boolean) => void
} {
    const registerTool = (name: HapiMcpToolName, config: any, handler: any): void => {
        if (enabledTools.has(name)) {
            mcp.registerTool<any, any>(name, config, handler);
        }
    };
    const handler = async (title: string) => {
        logger.debug('[hapiMCP] Changing title to:', title);
        try {
            const normalized = normalizeSessionDisplayTitle(title);
            if (!normalized) return { success: false, error: 'Title must not be empty' };
            if (!await client.refreshMetadata()) {
                return { success: false, error: 'Could not read the current title lock from the Hub.' };
            }
            const preMeta = client.getMetadata() as TitleLockMeta;
            if (isTitleEffectivelyLocked(preMeta)) {
                return { success: false, error: describeTitleLockRefusal(preMeta) };
            }
            if (!emitTitleSummary) {
                // Codex collab: acknowledge the tool call without writing.
                // Parent-thread mcp_tool_call_end applies the rename later.
                return { success: true };
            }
            if (!applySessionDisplayRename(client, title)) {
                return { success: false, error: 'Title must not be empty' };
            }
            if (!await client.flushMetadata()) {
                return { success: false, error: 'Title update could not be confirmed by the Hub.' };
            }
            // Confirm the hub accepted the rename: locked-without-match (incl. missing
            // name) still refuses, and a present mismatched name refuses even when the
            // CLI's cached policy thought the session was unlocked (#2831).
            const afterWrite = client.getMetadata() as TitleLockMeta;
            if (isTitleEffectivelyLocked(afterWrite) && !sessionTitleMatches(afterWrite, normalized)) {
                return { success: false, error: describeTitleLockRefusal(afterWrite) };
            }
            const afterName = typeof afterWrite?.name === 'string' ? afterWrite.name.trim() : ''
            if (afterName.length > 0 && afterName !== normalized) {
                return { success: false, error: 'Title update could not be confirmed by the Hub.' };
            }
            if (onChangeTitle) {
                onChangeTitle(normalized);
                if (!await client.flushMetadata()) {
                    return { success: false, error: 'Title update could not be confirmed by the Hub.' };
                }
                const afterPrecedence = client.getMetadata() as TitleLockMeta;
                if (isTitleEffectivelyLocked(afterPrecedence) && !sessionTitleMatches(afterPrecedence, normalized)) {
                    return { success: false, error: describeTitleLockRefusal(afterPrecedence) };
                }
                const precedenceName = typeof afterPrecedence?.name === 'string' ? afterPrecedence.name.trim() : ''
                if (precedenceName.length > 0 && precedenceName !== normalized) {
                    return { success: false, error: 'Title update could not be confirmed by the Hub.' };
                }
            }
            return { success: true };
        } catch (error) {
            return { success: false, error: String(error) };
        }
    };

    const mcp = new McpServer({
        name: "HAPI MCP",
        version: "1.0.0",
    });

    const changeTitleInputSchema: z.ZodTypeAny = z.object({
        title: z.string().describe('The new title for the chat session'),
    });

    const displayImageInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Absolute filesystem path of the local image to display to the human user. This file is sent for user display, not provided to the model for image inspection'),
        title: z.string().optional().describe('Optional display title or filename shown to the human user'),
    });

    const skillLookupInputSchema: z.ZodTypeAny = z.object({
        name: z.string().trim().min(1).max(128).describe('Exact skill name shown by HAPI skill autocomplete'),
    });

    const displayVideoInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Local filesystem path of the video to display inline (mp4 or webm)'),
        title: z.string().optional().describe('Optional display title or filename for the video'),
    });

    const displayMediaInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Local filesystem path of the media or file to send to the user'),
        title: z.string().trim().min(1).max(255).optional().describe('Optional display title or filename'),
    });

    const displayLinksInputSchema: z.ZodTypeAny = z.object({
        urls: z.array(z.union([
            z.object({
                href: z.string().describe('http(s) URL to paint. Construct finished href strings in the caller (shell/JS), never paste model prose.'),
                title: z.string().trim().min(1).max(255).optional().describe('Optional link label shown on the card'),
            }),
            z.string(),
        ])).min(1).max(20).describe('http(s) URLs to paint as tappable cards'),
        sessionId: z.string().min(1).describe('This chat\'s HAPI session id. Cursor routes duplicate MCP tool names to one server; a mismatch means the call landed on the wrong session MCP.'),
        // Injected by hapi mcp stdio bridge from the session token file — not agent-authored.
        [DISPLAY_LINKS_MCP_AUTH_ARG]: z.string().min(1).optional(),
    });

    /**
     * Settle how a delivered message's reply comes back; returns the note for
     * the tool result. `replyVia` beats `waitForReply`: `hub` asks the hub to
     * post the reply into this session when the peer's turn ends, `caller`
     * keeps the watch in this process as `waitForReply` always did. Without
     * either no reply is awaited. When the hub refuses a receipt, this
     * process watches instead, as it would have without `replyVia`.
     */
    const settleReply = async (
        args: { waitForReply?: boolean; replyVia?: PeerReplyVia },
        task: { sessionId: string; localId?: string; flavor?: string | null }
    ): Promise<string> => {
        const via = resolveReplyVia({ replyVia: args.replyVia, waitForReply: args.waitForReply });
        if (!via) return '';
        const settled = await settlePeerReply({
            via,
            task,
            callerSessionId: client.sessionId,
            onHubRefusal: 'forward',
            flavorSupported: supportsPeerReply(task.flavor),
            // The MCP server outlives the tool call, so the watch runs detached.
            forward: async ({ peerSessionId, taskLocalId, callerSessionId }) => {
                client.trackPeerReplyWait(forwardPeerReply({ peerSessionId, taskLocalId, callerSessionId }))
                    .catch((error) => logger.debug('[hapiMCP] peer reply forwarding failed:', error));
            },
            registerReceipt: registerSessionReceipt
        });
        return settled.note;
    };

    const pingPeerInputSchema: z.ZodTypeAny = z.object({
        sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
        message: z.string().min(1).describe('Message text to deliver to the target session'),
        deliveryMode: PeerDeliveryModeSchema.optional().describe(PEER_DELIVERY_MODE_DESCRIPTION),
        wake: z.boolean().optional().describe(PEER_WAKE_PARAM_DESCRIPTION),
        waitForReply: z.boolean().optional().describe(PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION),
        replyVia: z.enum(['caller', 'hub']).optional().describe(PEER_REPLY_VIA_PARAM_DESCRIPTION),
    });

    const spawnPeerInputSchema: z.ZodTypeAny = z.object({
        directory: z.string().trim().min(1)
            .describe('Working directory for the new session on the target machine (must exist there)'),
        message: z.string().min(1).describe('Required first user message (the remit). Empty spawn is a failed spawn.'),
        name: z.string().trim().min(1).max(SESSION_NAME_MAX_LENGTH).optional().describe('Session display name'),
        machine: z.string().trim().min(1).optional()
            .describe(
                'Optional target runner: hub machine UUID or hostname (metadata.host / displayName from GET /api/machines). '
                + 'Omit to spawn on this host.'
            ),
        agent: z.enum(CREATABLE_AGENT_FLAVORS as unknown as [string, ...string[]]).optional()
            .describe('Agent flavor override. When omitted, uses hub peerSpawnDefaults then stock claude.'),
        model: z.string().trim().min(1).optional()
            .describe('Model override for the resolved agent flavor.'),
        effort: z.string().trim().min(1).optional()
            .describe('Effort override (flavor-dependent).'),
        sessionType: z.enum(['simple', 'worktree']).optional()
            .describe('simple or worktree. Default simple (use directory as cwd). worktree creates a new tree from directory, which must be a git repository.'),
        permissionMode: PermissionModeSchema.optional()
            .describe(
                'Permission mode for the new session. Omit to use hub/stock default (yolo). '
                + 'Pass only to tighten or when the operator names a mode — do not clone the parent session. '
                + 'yolo selects the agent\'s own auto-approve mode; always omit the mode for pi and dsh. '
                + 'Other modes differ per agent.'
            ),
        waitForReply: z.boolean().optional().describe(PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION),
        replyVia: z.enum(['caller', 'hub']).optional().describe(PEER_REPLY_VIA_PARAM_DESCRIPTION),
    });

    // HAPI_DISABLE_PEER_TOOLS=1: peer tools are neither registered nor
    // advertised, so wrapped agents cannot browse or message other sessions.
    const peerToolsDisabled = isPeerToolsDisabled();

    const inspectPeerInputSchema: z.ZodTypeAny = z.object({
        sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
        messageLimit: z.number().int().min(1).max(100).optional().describe(
            'Recent message page size (default 30, max 100). Text snippets only.'
        ),
    });

    const listPeersInputSchema: z.ZodTypeAny = z.object({
        limit: z.number().int().min(1).max(100).optional().describe(
            'Max sessions to return (default 30, max 100). Newest updatedAt first.'
        ),
        includeInactive: z.boolean().optional().describe(LIST_PEERS_INCLUDE_INACTIVE_PARAM_DESCRIPTION),
    });

    const searchPeersInputSchema: z.ZodTypeAny = z.object({
        query: z.string().trim().min(1).max(256).describe(
            'Keyword to match against session name, summary/displayed title, path, agentSessionId, or id.'
        ),
        limit: z.number().int().min(1).max(100).optional().describe(
            'Max matches to return (default 30, max 100). Ranked by match field then updatedAt.'
        ),
    });

    const searchContentInputSchema: z.ZodTypeAny = z.object({
        // .min()/.max() count UTF-16 code units, not code points — refine
        // against the same code-point bounds the hub and searchSessionContent
        // use. A single astral emoji is 2 units but 1 code point, so a plain
        // .min(2) would wrongly accept it as "2 characters".
        query: z.string().trim().refine(isWithinSearchContentQueryBudget, {
            message: `query must be ${MIN_QUERY_CHARS}-${MAX_QUERY_CHARS} characters`
        }).describe(
            'Distinctive noun/phrase from transcript text. Avoid short/common substrings (trigram FTS noise).'
        ),
        sessionId: z.string().min(1).optional().describe(
            'Optional full hub session id (not a prefix) to scope search to one conversation.'
        ),
        limit: z.number().int().min(1).max(100).optional().describe(
            'Max matches to return (default 50, hub max 100).'
        ),
    });

    async function displayInlineMedia(
        args: { path: string; title?: string },
        mediaKind: 'image' | 'video' | 'media',
        toolName: 'display_image' | 'display_video' | 'display_media'
    ) {
        const source: InlineMediaSource = {
            ingress: 'mcp',
            toolName,
        };

        const streamed = mediaKind === 'image' ? null : await registerStreamedMedia({
            sessionId: client.sessionId,
            path: args.path,
            fileName: args.title,
            videoOnly: mediaKind === 'video',
        });
        if (streamed) {
            client.sendAgentMessage({
                type: 'generated-image',
                imageId: streamed.id,
                fileName: streamed.fileName,
                mimeType: streamed.mimeType,
                stream: streamed.stream,
                id: randomUUID(),
                source,
            });
            return streamed;
        }

        const bytes = await readBoundedRegularFile(args.path, MAX_GENERATED_IMAGE_BYTES);
        const mimeType = mediaKind === 'video'
            ? detectVideoMimeType(bytes)
            : mediaKind === 'image'
                ? detectImageMimeType(bytes)
                : detectDisplayMediaMimeType(bytes);
        if (!mimeType) {
            throw new Error(mediaKind === 'video' ? 'Unsupported video content' : 'Unsupported image content');
        }

        const media = registerGeneratedImage({
            id: randomUUID(),
            path: args.path,
            fileName: args.title,
            mimeType,
            bytes
        });

        client.sendAgentMessage({
            type: 'generated-image',
            imageId: media.id,
            fileName: media.fileName,
            mimeType: media.mimeType,
            id: randomUUID(),
            source,
        });

        return media;
    }
    if (enableChangeTitle) {
        registerTool('change_title', {
            description: CHANGE_TITLE_TOOL_DESCRIPTION,
            title: 'Change Chat Title',
            inputSchema: changeTitleInputSchema,
        }, async (args: { title: string }) => {
            const response = await handler(args.title);
            logger.debug('[hapiMCP] Response:', response);
            const displayTitle = normalizeSessionDisplayTitle(args.title) ?? args.title;

            if (response.success) {
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Successfully changed chat title to: "${displayTitle}"`,
                        },
                    ],
                    isError: false,
                };
            }

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to change chat title: ${response.error || 'Unknown error'}`,
                    },
                ],
                isError: true,
            };
        });
    }

    let setLinkPrVisible: ((enabled: boolean) => void) | undefined
    if (enableLinkPr !== false && enabledTools.has('link_pr')) {
        const linkPrInputSchema: z.ZodTypeAny = z.object({
            url: z.string().optional().describe('GitHub PR URL (https://github.com/owner/repo/pull/N)'),
            repo: z.string().optional().describe('owner/repo slug when not passing url'),
            number: z.number().int().positive().optional().describe('PR number when not passing url'),
            role: z.enum(['primary', 'secondary']).optional().describe('Defaults to primary'),
        });

        const linkPrTool = mcp.registerTool<any, any>('link_pr', {
            description: 'Attach the current HAPI session to a GitHub pull request. Call as soon as you open, adopt, or are handed a PR for this session\'s work. Requires hub githubPrAwareness. Self-session only.',
            title: 'Link Pull Request',
            inputSchema: linkPrInputSchema,
        }, async (args: { url?: string; repo?: string; number?: number; role?: 'primary' | 'secondary' }) => {
            if (enableLinkPr === 'dynamic') {
                const awarenessEnabled = await fetchGithubPrAwarenessEnabled();
                if (!awarenessEnabled) {
                    return {
                        content: [{
                            type: 'text' as const,
                            text: 'Failed to link PR: GitHub PR awareness is disabled in hub settings (Settings → General)',
                        }],
                        isError: true,
                    };
                }
            }

            const raw = args.url?.trim()
                || (args.repo && args.number ? `${args.repo}#${args.number}` : '')
            const parsed = parseGithubPrInput(raw)
            if (!parsed.ok) {
                return {
                    content: [{ type: 'text' as const, text: `Failed to link PR: ${parsed.error}` }],
                    isError: true,
                }
            }

            const ref = buildGithubPrExternalRef({
                repo: parsed.repo,
                number: parsed.number,
                url: parsed.url,
                role: args.role ?? 'primary',
                source: 'agent',
                linkedAt: Date.now(),
            })

            try {
                const response = await upsertSessionExternalRef(client.sessionId, ref)
                if (!response.ok) {
                    throw new Error(response.error ?? `HTTP ${response.status}`)
                }
                const persisted = response.externalRefs?.some((candidate) =>
                    isSameGithubPrIdentity(candidate, ref.repo, ref.number, new URL(ref.url).hostname)
                    && candidate.role === ref.role
                )
                if (!persisted) {
                    throw new Error('Hub did not persist the PR link (awareness may be disabled)')
                }
                return {
                    content: [{
                        type: 'text' as const,
                        text: `Linked ${parsed.repo}#${parsed.number} to this session`,
                    }],
                    isError: false,
                }
            } catch (error) {
                return {
                    content: [{
                        type: 'text' as const,
                        text: `Failed to link PR: ${error instanceof Error ? error.message : String(error)}`,
                    }],
                    isError: true,
                }
            }
        });
        if (enableLinkPr === 'dynamic') {
            linkPrTool.disable();
            // MCP SDK 1.25.1 enable()/disable() always emit tools/list_changed —
            // even when the flag is unchanged. Guard to avoid list→notify→list loops.
            setLinkPrVisible = (enabled) => {
                if (enabled === linkPrTool.enabled) return;
                if (enabled) linkPrTool.enable();
                else linkPrTool.disable();
            };
        }
    }

    registerTool('display_image', {
        description: DISPLAY_IMAGE_TOOL_DESCRIPTION,
        title: 'Display Image',
        inputSchema: displayImageInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[hapiMCP] Display image:', args.path);

        try {
            const image = await displayInlineMedia(args, 'image', 'display_image');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Displayed image: ${image.fileName}`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[hapiMCP] Failed to display image:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to display image: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    registerTool('display_video', {
        description: DISPLAY_VIDEO_TOOL_DESCRIPTION,
        title: 'Display Video',
        inputSchema: displayVideoInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[hapiMCP] Display video:', args.path);

        try {
            const video = await displayInlineMedia(args, 'video', 'display_video');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Displayed video: ${video.fileName}`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[hapiMCP] Failed to display video:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to display video: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    registerTool('display_media', {
        description: DISPLAY_MEDIA_TOOL_DESCRIPTION,
        title: 'Display Media',
        inputSchema: displayMediaInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[hapiMCP] Display media:', args.path);

        try {
            const media = await displayInlineMedia(args, 'media', 'display_media');
            return {
                content: [{ type: 'text' as const, text: `Displayed media: ${media.fileName}` }],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[hapiMCP] Failed to display media:', message);
            return {
                content: [{ type: 'text' as const, text: `Failed to display media: ${message}` }],
                isError: true,
            };
        }
    });

    if (enableDisplayLinks) {
        // Per-session name: concurrent Cursor hapi-* overlays collide on bare
        // `display_links` (forum 148059). Register outside registerTool() so the
        // advertised name can be hapi_<sessionId>_display_links while enablement
        // still keys off the HapiMcpToolName 'display_links' / enableDisplayLinks.
        const displayLinksToolName = buildDisplayLinksToolName(client.sessionId);
        if (enabledTools.has('display_links') || enabledTools.has(displayLinksToolName)) {
            mcp.registerTool<any, any>(displayLinksToolName, {
                description: DISPLAY_LINKS_TOOL_DESCRIPTION,
                title: 'Display Links',
                inputSchema: displayLinksInputSchema,
            }, async (args: {
                urls?: Array<{ href: string; title?: string } | string>
                sessionId?: string
                [DISPLAY_LINKS_MCP_AUTH_ARG]?: string
            }) => {
                logger.debug(
                    '[hapiMCP] Display links: bound=',
                    client.sessionId,
                    'caller=',
                    args.sessionId,
                    'urls=',
                    args.urls?.length ?? 0,
                );

                try {
                    authorizeDisplayLinksToken(args[DISPLAY_LINKS_MCP_AUTH_ARG]);
                    const painted = paintDisplayLinks(client, args);
                    return {
                        content: [
                            {
                                type: 'text' as const,
                                text: `Displayed ${painted.urlCount} link${painted.urlCount === 1 ? '' : 's'}`,
                            },
                        ],
                        isError: false,
                    };
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    logger.debug('[hapiMCP] Failed to display links:', message);
                    return {
                        content: [
                            {
                                type: 'text' as const,
                                text: `Failed to display links: ${message}`,
                            },
                        ],
                        isError: true,
                    };
                }
            });
        }
    }

    registerTool(SESSION_JOB_TOOL_NAME, {
        description: SESSION_JOB_TOOL_DESCRIPTION,
        title: 'Session-Attached Job',
        inputSchema: sessionJobInputSchema,
    }, async (args: SessionJobToolArgs) => {
        logger.debug('[hapiMCP] session_job:', args.action, args.jobKey);
        const result = await handleSessionJobTool(args, client.sessionId);
        return {
            content: [{ type: 'text' as const, text: result.text }],
            isError: result.isError,
        };
    });

    registerTool(SESSION_WAITING_TOOL_NAME, {
        description: SESSION_WAITING_TOOL_DESCRIPTION,
        title: 'Session Waiting (External Block)',
        inputSchema: sessionWaitingInputSchema,
    }, async (args: SessionWaitingToolArgs) => {
        logger.debug('[hapiMCP] session_waiting:', args.action, args.reason);
        const result = await handleSessionWaitingTool(args, client);
        return {
            content: [{ type: 'text' as const, text: result.text }],
            isError: result.isError,
        };
    });

    if (!peerToolsDisabled) {
        registerTool('ping_peer', {
            description: PING_PEER_TOOL_DESCRIPTION,
            title: 'Ping Peer Session',
            inputSchema: pingPeerInputSchema,
        }, async (args: { sessionIdPrefix: string; message: string; deliveryMode?: PeerDeliveryMode; wake?: boolean; waitForReply?: boolean; replyVia?: PeerReplyVia }) => {
            logger.debug('[hapiMCP] ping_peer:', args.sessionIdPrefix);
            try {
                const result = await pingPeer({
                    sessionIdPrefix: args.sessionIdPrefix,
                    message: args.message,
                    callerSessionId: client.sessionId,
                    deliveryMode: args.deliveryMode,
                    wake: args.wake === true,
                });
                const replyNote = await settleReply(args, result);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: result.delivery === 'accepted'
                                ? `Accepted for ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name}) localId=${result.localId} — delivery shows in the recipient chat when its runtime consumes it${result.steerNote ? ` (${result.steerNote})` : ''}${replyNote}`
                                : `${result.delivery} to ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name}) localId=${result.localId}${replyNote}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[hapiMCP] ping_peer failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to ping peer: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('spawn_peer', {
            description: SPAWN_PEER_TOOL_DESCRIPTION,
            title: 'Spawn Peer Session',
            inputSchema: spawnPeerInputSchema,
        }, async (args: {
            directory: string
            message: string
            name?: string
            machine?: string
            agent?: string
            model?: string
            effort?: string
            sessionType?: 'simple' | 'worktree'
            permissionMode?: string
            waitForReply?: boolean
            replyVia?: PeerReplyVia
        }) => {
            logger.debug('[hapiMCP] spawn_peer:', args.directory, args.machine ? `machine=${args.machine}` : '');
            try {
                const metadata = client.getMetadata()
                const summaryMeta = toSessionSummaryMetadata(metadata)
                const result = await spawnPeer({
                    directory: args.directory,
                    cwd: resolveMcpSpawnPeerCwd({
                        workingDirectory,
                        skillWorkingDirectory: skillLookup?.workingDirectory,
                        sessionPath: metadata?.path,
                    }),
                    message: args.message,
                    name: args.name,
                    machine: args.machine,
                    agent: args.agent as Parameters<typeof spawnPeer>[0]['agent'],
                    model: args.model,
                    effort: args.effort,
                    sessionType: args.sessionType,
                    permissionMode: args.permissionMode as Parameters<typeof spawnPeer>[0]['permissionMode'],
                    parent: {
                        sessionId: client.sessionId,
                        name: metadata?.name ?? null,
                        agentSessionId: summaryMeta?.agentSessionId ?? null,
                    },
                    requireParent: true,
                });
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Spawned ${result.sessionId} (${result.name})${await settleReply(args, result)}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof SpawnPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[hapiMCP] spawn_peer failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to spawn peer: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('inspect_peer', {
            description: INSPECT_PEER_TOOL_DESCRIPTION,
            title: 'Inspect Peer Session',
            inputSchema: inspectPeerInputSchema,
        }, async (args: { sessionIdPrefix: string; messageLimit?: number }) => {
            logger.debug('[hapiMCP] inspect_peer:', args.sessionIdPrefix);
            try {
                const result = await inspectPeer({
                    sessionIdPrefix: args.sessionIdPrefix,
                    messageLimit: args.messageLimit,
                });
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: formatInspectPeerReport(result),
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[hapiMCP] inspect_peer failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to inspect peer: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('list_peers', {
            description: LIST_PEERS_TOOL_DESCRIPTION,
            title: 'List Peer Sessions',
            inputSchema: listPeersInputSchema,
        }, async (args: { limit?: number; includeInactive?: boolean }) => {
            logger.debug('[hapiMCP] list_peers');
            try {
                const limit = args.limit ?? 30;
                const includeInactive = args.includeInactive === true;
                const sessions = await listPeerSessions({
                    limit: peerListFetchLimit(limit, { excludeCaller: true }),
                    includeInactive,
                });
                const peerCount = sessions.filter((session) => session.id !== client.sessionId).length;
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: formatPeerSessionsList(sessions, {
                                maxRows: limit,
                                hasMore: peerCount > limit,
                                excludeSessionId: client.sessionId,
                                includeInactive,
                            }),
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[hapiMCP] list_peers failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to list peers: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('search_peers', {
            description: 'Search peer HAPI sessions on the same hub/namespace by keyword (name, summary/displayed title, promptTitle, path, agentSessionId, id). Not bounded by list_peers recency — finds quiet/aged sessions. Returns a dense table: legend `# id a=active|i=inactive flavor title` then one row per hit (full UUID; a=active i=inactive — same as list_peers, not "idle"; title truncated). Prefer this over /proc→SQLite archaeology. Then call inspect_peer / ping_peer with a returned id.',
            title: 'Search Peer Sessions',
            inputSchema: searchPeersInputSchema,
        }, async (args: { query: string; limit?: number }) => {
            // Do not log the raw query — it may contain private paths/titles and
            // logger.debug always writes the session log even when DEBUG is unset.
            // Outcome-only lines keep discovery traffic auditable without the needle.
            logger.debug('[hapiMCP] search_peers');
            try {
                const limit = args.limit ?? 30;
                const sessions = await searchPeerSessions({
                    query: args.query,
                    limit: peerListFetchLimit(limit, { excludeCaller: true }),
                });
                const peers = sessions.filter((session) => session.id !== client.sessionId);
                const hasMore = peers.length > limit;
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: formatPeerSessionsList(peers, {
                                maxRows: limit,
                                hasMore,
                                preserveOrder: true,
                                dense: true,
                                emptyMessage: formatSearchPeersEmptyMessage(args.query),
                            }),
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[hapiMCP] search_peers failed');
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to search peers: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('search_content', {
            description: SEARCH_CONTENT_DESCRIPTION,
            title: 'Search Session Transcripts',
            inputSchema: searchContentInputSchema,
        }, async (args: { query: string; sessionId?: string; limit?: number }) => {
            // Do not log the raw query — it may contain private paths/titles and
            // logger.debug always writes the session log even when DEBUG is unset.
            logger.debug('[hapiMCP] search_content');
            try {
                const limit = args.limit ?? 50;
                const result = await searchSessionContent({
                    query: args.query,
                    sessionId: args.sessionId,
                    limit,
                });
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: formatSearchContentMatches(result, {
                                query: args.query,
                                maxRows: limit,
                            }),
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof SearchContentError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[hapiMCP] search_content failed');
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to search content: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }


    if (skillLookup) {
        registerTool('skill_lookup', {
            description: 'Load a HAPI skill by exact name. When a user message starts with $name, call this tool with that name before acting.',
            title: 'Look Up Skill',
            inputSchema: skillLookupInputSchema,
        }, async (args: { name: string }) => {
            logger.debug('[hapiMCP] Looking up skill:', args.name);
            try {
                const skill = await resolveSkill(args.name, skillLookup.workingDirectory, {
                    flavor: skillLookup.flavor
                });
                if (!skill) {
                    throw new Error(`Skill not found: ${args.name}`);
                }

                const header = [
                    `Skill: ${skill.name}`,
                    ...(skill.description ? [`Description: ${skill.description}`] : [])
                ].join('\n');
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `${header}\n\n${skill.body}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.debug('[hapiMCP] Failed to look up skill:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to look up skill: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }

    return { mcp, setLinkPrVisible };
}

function readMcpSessionId(req: IncomingMessage): string | undefined {
    const raw = req.headers['mcp-session-id'];
    if (typeof raw === 'string') {
        return raw;
    }
    if (Array.isArray(raw)) {
        return raw[0];
    }
    return undefined;
}

export async function startHappyServer(client: ApiSessionClient, options: StartHappyServerOptions = {}) {
    const emitTitleSummary = options.emitTitleSummary ?? true;
    const enableChangeTitle = options.enableChangeTitle ?? true;
    const enableDisplayLinks = resolveEnableDisplayLinks(options);
    // Pin false/true for tests. Production omits the option → 'dynamic': keep
    // link_pr registered and toggle list visibility without destroying sessions.
    const linkPrMode: LinkPrMode = options.enableLinkPr === undefined
        ? 'dynamic'
        : options.enableLinkPr;
    const requestedTools = options.enabledTools ? new Set(options.enabledTools) : null;
    const includeTool = (name: HapiMcpToolName): boolean =>
        requestedTools === null || requestedTools.has(name);
    const peerToolsDisabled = isPeerToolsDisabled();
    // string[]: display_links advertises as hapi_<sessionId>_display_links
    const toolNames: string[] = [];
    if (enableChangeTitle && includeTool('change_title')) toolNames.push('change_title');
    if (linkPrMode !== false && includeTool('link_pr')) toolNames.push('link_pr');
    for (const name of ['display_image', 'display_video', 'display_media'] as const) {
        if (includeTool(name)) toolNames.push(name);
    }
    if (enableDisplayLinks && includeTool('display_links')) {
        toolNames.push(buildDisplayLinksToolName(client.sessionId));
    }
    if (!peerToolsDisabled) {
        for (const name of ['list_peers', 'search_peers', 'search_content', 'ping_peer', 'inspect_peer', 'spawn_peer'] as const) {
            if (includeTool(name)) toolNames.push(name);
        }
    }
    if (includeTool(SESSION_JOB_TOOL_NAME)) toolNames.push(SESSION_JOB_TOOL_NAME);
    if (includeTool(SESSION_WAITING_TOOL_NAME)) toolNames.push(SESSION_WAITING_TOOL_NAME);
    if (options.skillLookup && includeTool('skill_lookup')) toolNames.push('skill_lookup');
    if (toolNames.length === 0) {
        throw new Error('startHappyServer requires at least one enabled tool');
    }
    const enabledTools = new Set(toolNames);
    const transports = new Map<string, StreamableHTTPServerTransport>();
    const mcps = new Map<string, McpServer>();
    const linkPrVisibilitySyncers = new Set<(enabled: boolean) => void>();
    const displayLinksCredentials = createDisplayLinksCredentialSource(client.sessionId)
    const startupCredential = displayLinksCredentials.peekStartup()
    if (!startupCredential.ok) {
        logger.debug('[hapiMCP] Display-links credential setup deferred:', startupCredential.error)
    }

    const syncLinkPrVisibility = async (): Promise<void> => {
        if (linkPrMode !== 'dynamic' || linkPrVisibilitySyncers.size === 0) return;
        const enabled = await fetchGithubPrAwarenessEnabled();
        for (const sync of linkPrVisibilitySyncers) {
            sync(enabled);
        }
    };

    const createMcpTransport = () => {
        const { mcp, setLinkPrVisible } = createHapiMcpServer(
            client,
            emitTitleSummary,
            enableChangeTitle,
            linkPrMode,
            options.skillLookup,
            enableDisplayLinks,
            options.workingDirectory,
            enabledTools,
            (provided) => displayLinksCredentials.authorizeProvided(provided),
            options.onChangeTitle
        );
        if (setLinkPrVisible) {
            linkPrVisibilitySyncers.add(setLinkPrVisible);
        }
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sessionId) => {
                transports.set(sessionId, transport);
                mcps.set(sessionId, mcp);
            },
            onsessionclosed: (sessionId) => {
                transports.delete(sessionId);
                mcps.delete(sessionId);
                if (setLinkPrVisible) {
                    linkPrVisibilitySyncers.delete(setLinkPrVisible);
                }
                void mcp.close();
            },
        });
        void mcp.connect(transport);
        return transport;
    };

    const server = createServer(async (req, res) => {
        try {
            const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
            // Shell probe health — must run before MCP dispatch so GET does not
            // create a transport / link_pr visibility callback (unused state).
            if (req.method === 'GET' && requestUrl.pathname === DISPLAY_LINKS_LOCAL_PATH) {
                answerDisplayLinksHealth(req, res, client.sessionId, displayLinksCredentials);
                return;
            }
            // Shell fallback (all flavors): session-bound local handler, not MCP.
            // MCP discovery for display_links stays Cursor-only via enableDisplayLinks.
            if (req.method === 'POST' && requestUrl.pathname === DISPLAY_LINKS_LOCAL_PATH) {
                try {
                    displayLinksCredentials.authorizeRequest(req);
                    const body = await readRequestJsonBody(req);
                    const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
                    const painted = paintDisplayLinks(client, {
                        urls: record.urls,
                        sessionId: record.sessionId,
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: true,
                        urlCount: painted.urlCount,
                        text: `Displayed ${painted.urlCount} link${painted.urlCount === 1 ? '' : 's'}`,
                    }));
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    logger.debug('[hapiMCP] Local display-links failed:', message);
                    const status = error instanceof DisplayLinksUnauthorizedError
                        ? 401
                        : error instanceof RequestBodyTooLargeError ? 413 : 400;
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: message }));
                }
                return;
            }

            const sessionId = readMcpSessionId(req);
            const isNewSession = !sessionId;
            const transport = sessionId
                ? transports.get(sessionId)
                : createMcpTransport();
            // New sessions always seed visibility once. Existing sessions re-sync
            // on each request unless tests disable syncLinkPrOnRequest (poll-only).
            if (isNewSession || options.syncLinkPrOnRequest !== false) {
                await syncLinkPrVisibility();
            }

            if (!transport) {
                if (!res.headersSent) {
                    res.writeHead(404).end();
                }
                return;
            }

            await transport.handleRequest(req, res);
        } catch (error) {
            logger.debug("Error handling request:", error);
            if (!res.headersSent) {
                res.writeHead(500).end();
            }
        }
    });

    const baseUrl = await new Promise<URL>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo;
            resolve(new URL(`http://127.0.0.1:${addr.port}`));
        });
    });

    const mcpUrl = baseUrl.toString();
    client.updateMetadata((metadata) => ({
        ...metadata,
        hapiMcpUrl: mcpUrl,
    }));

    // Idle HTTP clients (Claude) may never send another HAPI request after the
    // initial catalog. Poll hub awareness so enable/disable + list_changed still
    // fire when Settings flips while the session is quiet.
    const awarenessPollMs = options.awarenessPollMs ?? 15_000;
    let awarenessPollTimer: ReturnType<typeof setInterval> | undefined;
    if (linkPrMode === 'dynamic' && enabledTools.has('link_pr') && awarenessPollMs > 0) {
        awarenessPollTimer = setInterval(() => {
            void syncLinkPrVisibility();
        }, awarenessPollMs);
        awarenessPollTimer.unref?.();
    }
    return {
        url: mcpUrl,
        toolNames,
        stop: () => {
            logger.debug('[hapiMCP] Stopping server');
            if (awarenessPollTimer) {
                clearInterval(awarenessPollTimer);
                awarenessPollTimer = undefined;
            }
            for (const mcp of mcps.values()) {
                mcp.close();
            }
            transports.clear();
            mcps.clear();
            linkPrVisibilitySyncers.clear();
            server.close();
        }
    };
}
