/**
 * HAPI MCP STDIO Bridge
 *
 * Minimal STDIO MCP server exposing HAPI tools such as `change_title`, `display_image`, `display_video`, `display_media`, `list_peers`, `search_peers`, `search_content`, `ping_peer`, `inspect_peer`, and `spawn_peer`.
 * `display_links` is Cursor-only and is registered only when `--tools` includes it.
 * On invocation it forwards the tool call to an existing HAPI HTTP MCP server
 * using the StreamableHTTPClientTransport.
 *
 * Configure the target HTTP MCP URL via env var `HAPI_HTTP_MCP_URL` or
 * via CLI flag `--url <http://127.0.0.1:PORT>`.
 *
 * Note: This process must not print to stdout as it would break MCP STDIO.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { PeerDeliveryModeSchema } from '@/modules/pingPeer/deliveryMode';
import { MAX_QUERY_CHARS, MIN_QUERY_CHARS, isWithinSearchContentQueryBudget } from '@/modules/searchContent/searchContent';
import { DISPLAY_IMAGE_TOOL_DESCRIPTION, DISPLAY_LINKS_TOOL_DESCRIPTION, DISPLAY_MEDIA_TOOL_DESCRIPTION, DISPLAY_VIDEO_TOOL_DESCRIPTION } from '@/modules/common/displayToolDescriptions';
import { CHANGE_TITLE_TOOL_DESCRIPTION } from '@/modules/common/titleInstruction';
import {
  INSPECT_PEER_TOOL_DESCRIPTION,
  LIST_PEERS_INCLUDE_INACTIVE_PARAM_DESCRIPTION,
  LIST_PEERS_TOOL_DESCRIPTION,
  PEER_DELIVERY_MODE_DESCRIPTION,
  PEER_WAKE_PARAM_DESCRIPTION,
  PEER_REPLY_VIA_PARAM_DESCRIPTION,
  PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION,
  PING_PEER_TOOL_DESCRIPTION,
  SESSION_ID_PREFIX_PARAM_DESCRIPTION,
  SPAWN_PEER_TOOL_DESCRIPTION,
} from '@hapi/protocol/sessionCitation';
import {
  SESSION_NAME_MAX_LENGTH,
  assertBoundDisplayLinksSession,
  buildDisplayLinksToolName,
  isDisplayLinksToolName,
} from '@hapi/protocol';
import { CREATABLE_AGENT_FLAVORS } from '@hapi/protocol/modes';
import { PermissionModeSchema } from '@hapi/protocol/schemas';
import { isPeerToolsDisabled, PEER_TOOL_NAMES } from '@/modules/common/peerTools';
import { SESSION_CONTROL_TOOLS } from '@/modules/sessionControl/sessionControlMcp';
import {
  overlayOwnerAllowsDisplayLinks,
  overlayOwnerGenerationStillLive,
  readConfiguredOverlayHome,
} from '@/cursor/utils/cursorOverlayOwner';
import {
  DISPLAY_LINKS_MCP_AUTH_ARG,
  ensureDisplayLinksToken,
  readDisplayLinksToken,
} from '@/claude/utils/displayLinksAuth';
import {
  SESSION_JOB_TOOL_DESCRIPTION,
  SESSION_JOB_TOOL_NAME,
  sessionJobInputSchema,
} from '@/modules/sessionJob/sessionJobMcp';
import {
  SESSION_WAITING_TOOL_DESCRIPTION,
  SESSION_WAITING_TOOL_NAME,
  sessionWaitingInputSchema,
} from '@/modules/sessionWaiting/sessionWaitingMcp';

const DEFAULT_TOOL_NAMES = [
  'change_title',
  // `link_pr` is opt-in; internal launchers add it via --tools after probing the hub.
  'display_image',
  'display_video',
  'display_media',
  'list_peers',
  'search_peers',
  'search_content',
  'ping_peer',
  'inspect_peer',
  'spawn_peer',
  'answer_peer_permission',
  'delete_peer',
  SESSION_JOB_TOOL_NAME,
  SESSION_WAITING_TOOL_NAME,
];

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * display_links injects the session credential into the MCP request. Only a
 * literal loopback HappyServer may receive it — never a configurable remote
 * --url / HAPI_HTTP_MCP_URL.
 */
export function assertDisplayLinksBridgeLoopback(baseUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('display-links MCP URL is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('display-links MCP URL must be http(s) on loopback');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('display-links MCP URL must be loopback (localhost / 127.0.0.1 / ::1)');
  }
  if (parsed.username || parsed.password) {
    throw new Error('display-links MCP URL must not contain embedded credentials');
  }
  return parsed;
}

function parseArgs(argv: string[]): { url: string | null; toolNames: Set<string>; sessionId: string | null } {
  let url: string | null = null;
  let sessionId: string | null = null;
  let toolNames = new Set(DEFAULT_TOOL_NAMES);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && i + 1 < argv.length) {
      url = argv[i + 1];
      i++;
    } else if (a === '--tools' && i + 1 < argv.length) {
      toolNames = new Set(argv[i + 1].split(',').map((name) => name.trim()).filter(Boolean));
      i++;
    } else if (a === '--hapi-session-id' && i + 1 < argv.length) {
      // Orphan-reap stamp (#2003) + display_links MCP auth injection.
      sessionId = argv[i + 1];
      i++;
    } else if (a.startsWith('--hapi-session-id=')) {
      sessionId = a.slice('--hapi-session-id='.length) || null;
    }
  }
  return { url, toolNames, sessionId };
}

export async function runHappyMcpStdioBridge(argv: string[]): Promise<void> {
  try {
    // Resolve target HTTP MCP URL
    const { url: urlFromArgs, toolNames, sessionId: sessionIdFromArgs } = parseArgs(argv);
    // Overlay target comes from launcher args (mcp.json). Do not fall back to
    // HAPI_SESSION_ID here — that env is the *originating* Cursor chat and may
    // differ when a sibling overlay is selected.
    const bridgeSessionId = (sessionIdFromArgs || '').trim() || null;
    // Fail closed: only the Cursor ACP launcher stamp counts. Do not fall back
    // to HAPI_SESSION_ID — a bare Cursor process loading a live overlay must
    // not advertise or load the target credential.
    // Cursor does not forward the launcher stamp to MCP children. When it is
    // absent, the bound session counts only if the overlay owner pid is still
    // that process and an ancestor of this bridge. A sibling loader's ancestor
    // is the sibling CLI, and a bare Cursor has no owning CLI ancestor.
    const stampedOrigin = process.env.HAPI_CURSOR_ORIGIN_SESSION_ID?.trim() || null;
    // Resolve ancestry once at bridge startup and keep that decision for this
    // bridge's lifetime. A CIM identity query starts PowerShell, so the
    // ancestor walk is not repeated on every display_links call. Call time
    // still rechecks the recorded owner generation, because an MCP helper can
    // survive the owning process after an OOM or a process-only kill.
    const overlayOwnerPid = Number(process.env.HAPI_MCP_OVERLAY_PID?.trim() ?? '')
    const overlayOwnerStart = process.env.HAPI_MCP_OVERLAY_PID_START?.trim() ?? ''
    const overlayOwnerAllowed = stampedOrigin
        ? false
        : overlayOwnerAllowsDisplayLinks(bridgeSessionId);
    const originSessionId = stampedOrigin
        ?? (overlayOwnerAllowed ? bridgeSessionId : null);

    // HAPI_DISABLE_PEER_TOOLS=1: drop peer tools even when explicitly listed,
    // so a wrapped agent cannot re-enable them via a stale --tools value.
    if (isPeerToolsDisabled()) {
      for (const name of PEER_TOOL_NAMES) toolNames.delete(name);
    }

    const baseUrl = urlFromArgs || process.env.HAPI_HTTP_MCP_URL || '';

    if (!baseUrl) {
      // Write to stderr; never stdout.
      process.stderr.write(
        '[hapi-mcp] Missing target URL. Set HAPI_HTTP_MCP_URL or pass --url <http://127.0.0.1:PORT>\n'
      );
      process.exit(2);
    }

    let httpClient: Client | null = null;

    async function ensureHttpClient(): Promise<Client> {
      if (httpClient) return httpClient;
      const client = new Client(
        { name: 'hapi-stdio-bridge', version: '1.0.0' },
        { capabilities: {} }
      );

      // Only when this bridge can inject a display-links credential: never
      // follow redirects (a body-preserving 307/308 would ship the token
      // off-box). Other bridges keep default transport redirect behavior so a
      // documented --url 307 to its canonical path still works for change_title.
      const mayPublishDisplayLinks = [...toolNames].some((name) => isDisplayLinksToolName(name));
      const transport = new StreamableHTTPClientTransport(
        new URL(baseUrl),
        mayPublishDisplayLinks ? { requestInit: { redirect: 'error' } } : undefined,
      );
      await client.connect(transport);
      httpClient = client;
      return client;
    }

    // Create STDIO MCP server
    const server = new McpServer({
      name: 'HAPI MCP Bridge',
      version: '1.0.0',
    });

    // Register tools and forward to HTTP MCP
    const changeTitleInputSchema: z.ZodTypeAny = z.object({
      title: z.string().describe('The new title for the chat session'),
    });

    if (toolNames.has('change_title')) {
      server.registerTool<any, any>(
        'change_title',
        {
          description: CHANGE_TITLE_TOOL_DESCRIPTION,
          title: 'Change Chat Title',
          inputSchema: changeTitleInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'change_title', arguments: args });
            // Pass-through response from HTTP server
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to change chat title: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const linkPrInputSchema: z.ZodTypeAny = z.object({
      url: z.string().optional().describe('GitHub PR URL'),
      repo: z.string().optional().describe('owner/repo'),
      number: z.number().int().positive().optional().describe('PR number'),
      role: z.enum(['primary', 'secondary']).optional(),
    });

    if (toolNames.has('link_pr')) {
      const linkPrTool = server.registerTool<any, any>(
        'link_pr',
        {
          description: 'Attach the current HAPI session to a GitHub pull request',
          title: 'Link Pull Request',
          inputSchema: linkPrInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            await syncLinkPrVisibilityFromHttp(client);
            if (!linkPrTool.enabled) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: 'GitHub PR awareness is disabled in Settings → Features. Enable it, then retry link_pr.',
                  },
                ],
                isError: true,
              };
            }
            const response = await client.callTool({ name: 'link_pr', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to link PR: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
      // Start hidden until the first HTTP listTools sync confirms awareness.
      linkPrTool.disable();

      async function syncLinkPrVisibilityFromHttp(client: Client): Promise<void> {
        try {
          const listed = await client.listTools();
          const visible = listed.tools.some((tool) => tool.name === 'link_pr');
          // Guard: SDK enable/disable always emit list_changed even when unchanged.
          if (visible === linkPrTool.enabled) return;
          if (visible) linkPrTool.enable();
          else linkPrTool.disable();
        } catch {
          // Keep prior visibility on transient HTTP errors.
        }
      }

      // Periodic sync so Codex listTools tracks hub toggles without destroying
      // the cached HTTP MCP session.
      const visibilityTimer = setInterval(() => {
        void ensureHttpClient()
          .then((client) => syncLinkPrVisibilityFromHttp(client))
          .catch(() => undefined);
      }, 15_000);
      visibilityTimer.unref?.();
      void ensureHttpClient()
        .then((client) => syncLinkPrVisibilityFromHttp(client))
        .catch(() => undefined);
    }

    const displayImageInputSchema: z.ZodTypeAny = z.object({
      path: z.string().describe('Absolute filesystem path of the local image to display to the human user. This file is sent for user display, not provided to the model for image inspection'),
      title: z.string().optional().describe('Optional display title or filename shown to the human user'),
    });

    if (toolNames.has('display_image')) {
      server.registerTool<any, any>(
        'display_image',
        {
          description: DISPLAY_IMAGE_TOOL_DESCRIPTION,
          title: 'Display Image',
          inputSchema: displayImageInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'display_image', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to display image: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const displayVideoInputSchema: z.ZodTypeAny = z.object({
      path: z.string().describe('Local filesystem path of the video to display inline (mp4 or webm)'),
      title: z.string().optional().describe('Optional display title or filename for the video'),
    });

    if (toolNames.has('display_video')) {
      server.registerTool<any, any>(
        'display_video',
        {
          description: DISPLAY_VIDEO_TOOL_DESCRIPTION,
          title: 'Display Video',
          inputSchema: displayVideoInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'display_video', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to display video: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const displayMediaInputSchema: z.ZodTypeAny = z.object({
      path: z.string().describe('Local filesystem path of the media or file to send to the user'),
      title: z.string().trim().min(1).max(255).optional().describe('Optional display title or filename'),
    });

    if (toolNames.has('display_media')) {
      server.registerTool<any, any>(
        'display_media',
        {
          description: DISPLAY_MEDIA_TOOL_DESCRIPTION,
          title: 'Display Media',
          inputSchema: displayMediaInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            return await client.callTool({ name: 'display_media', arguments: args }) as any;
          } catch (error) {
            return {
              content: [{ type: 'text' as const, text: `Failed to display media: ${error instanceof Error ? error.message : String(error)}` }],
              isError: true,
            };
          }
        }
      );
    }

    const displayLinksInputSchema: z.ZodTypeAny = z.object({
      urls: z.array(z.union([
        z.object({
          href: z.string().describe('http(s) URL to paint. Construct by concatenation for landmine strings (tia+nn), never copy from model prose.'),
          title: z.string().trim().min(1).max(255).optional().describe('Optional link label shown on the card'),
        }),
        z.string(),
      ])).min(1).max(20).describe('http(s) URLs to paint as tappable cards'),
      sessionId: z.string().min(1).describe('This chat\'s HAPI session id. Cursor routes duplicate MCP tool names to one server; a mismatch means the call landed on the wrong session MCP.'),
    });

    // Cursor keeps every session's hapi-* overlay enabled in one user MCP
    // config. Only advertise THIS bridge's bound session tool name, and refuse
    // when the originating Cursor chat (env) differs from the overlay target
    // (args) — selecting a sibling overlay must not load that sibling's token.
    if (toolNames.has('display_links') || [...toolNames].some((name) => isDisplayLinksToolName(name))) {
      if (!bridgeSessionId) {
        process.stderr.write(
          '[hapi-mcp] display_links requires --hapi-session-id so the tool binds to one session\n'
        );
      } else if (!originSessionId) {
        process.stderr.write(
          '[hapi-mcp] display_links skipped: missing HAPI_CURSOR_ORIGIN_SESSION_ID\n'
        );
      } else if (originSessionId !== bridgeSessionId) {
        process.stderr.write(
          '[hapi-mcp] display_links skipped: originating Cursor session does not match overlay target\n'
        );
      } else {
        let displayLinksToolName: string;
        try {
          displayLinksToolName = buildDisplayLinksToolName(bridgeSessionId);
        } catch (error) {
          process.stderr.write(
            `[hapi-mcp] display_links tool name: ${error instanceof Error ? error.message : String(error)}\n`
          );
          displayLinksToolName = '';
        }
        if (displayLinksToolName) {
          server.registerTool<any, any>(
            displayLinksToolName,
            {
              description: DISPLAY_LINKS_TOOL_DESCRIPTION,
              title: 'Display Links',
              inputSchema: displayLinksInputSchema,
            },
            async (args: Record<string, unknown>) => {
              try {
                if (!originSessionId || originSessionId !== bridgeSessionId) {
                  throw new Error(
                    'display_links refused: originating Cursor session does not match overlay target'
                  );
                }
                assertBoundDisplayLinksSession(bridgeSessionId, args.sessionId);
                // Load/create the credential only at call time so an unreadable
                // token file cannot take change_title / display_image offline at
                // boot, and restoring HAPI_HOME write access recovers without a
                // session restart when the file was never created.
                // Credential leaves this process only toward the session's
                // loopback HappyServer — never a configurable remote --url.
                try {
                  assertDisplayLinksBridgeLoopback(baseUrl);
                } catch (error) {
                  const detail = error instanceof Error ? error.message : String(error);
                  return {
                    content: [{
                      type: 'text' as const,
                      text: `Failed to display links: ${detail}`,
                    }],
                    isError: true,
                  };
                }
                let displayLinksAuthToken: string | null = null;
                try {
                  // Ancestry path: MCP children lack HAPI_HOME because Cursor
                  // does not forward agent env. Use the absolute home the
                  // owning CLI recorded. If that value is missing, withhold.
                  // Do not fall back to HAPI_SESSION_ID, $HOME, or the default home.
                  let homeDir: string | undefined
                  if (!stampedOrigin) {
                    if (
                    !overlayOwnerAllowed
                    || !overlayOwnerGenerationStillLive({
                      overlayPid: overlayOwnerPid,
                      recordedStart: overlayOwnerStart,
                    })
                  ) {
                      return {
                        content: [{
                          type: 'text' as const,
                          text: 'Failed to display links: display_links withheld (overlay owner is not this bridge ancestor, or owner home is missing)',
                        }],
                        isError: true,
                      }
                    }
                    const ownerHome = readConfiguredOverlayHome()
                    if (!ownerHome) {
                      return {
                        content: [{
                          type: 'text' as const,
                          text: 'Failed to display links: display-links credential unavailable (overlay owner home missing)',
                        }],
                        isError: true,
                      }
                    }
                    homeDir = ownerHome
                  }
                  displayLinksAuthToken = homeDir
                    ? (readDisplayLinksToken(bridgeSessionId, homeDir)
                      ?? ensureDisplayLinksToken(bridgeSessionId, homeDir))
                    : (readDisplayLinksToken(bridgeSessionId)
                      ?? ensureDisplayLinksToken(bridgeSessionId));
                } catch (error) {
                  const detail = error instanceof Error ? error.message : String(error);
                  return {
                    content: [{
                      type: 'text' as const,
                      text: `Failed to display links: display-links credential unavailable (${detail})`,
                    }],
                    isError: true,
                  };
                }
                if (!displayLinksAuthToken) {
                  return {
                    content: [{
                      type: 'text' as const,
                      text: 'Failed to display links: missing local display-links token (restart session CLI)',
                    }],
                    isError: true,
                  };
                }
                const client = await ensureHttpClient();
                return await client.callTool({
                  name: displayLinksToolName,
                  arguments: {
                    ...args,
                    sessionId: bridgeSessionId,
                    [DISPLAY_LINKS_MCP_AUTH_ARG]: displayLinksAuthToken,
                  },
                }) as any;
              } catch (error) {
                return {
                  content: [{ type: 'text' as const, text: `Failed to display links: ${error instanceof Error ? error.message : String(error)}` }],
                  isError: true,
                };
              }
            }
          );
        }
      }
    }

    if (toolNames.has(SESSION_JOB_TOOL_NAME)) {
      server.registerTool<any, any>(
        SESSION_JOB_TOOL_NAME,
        {
          description: SESSION_JOB_TOOL_DESCRIPTION,
          title: 'Session-Attached Job',
          inputSchema: sessionJobInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: SESSION_JOB_TOOL_NAME, arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Failed to run session_job: ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
              isError: true,
            };
          }
        }
      );
    }

    if (toolNames.has(SESSION_WAITING_TOOL_NAME)) {
      server.registerTool<any, any>(
        SESSION_WAITING_TOOL_NAME,
        {
          description: SESSION_WAITING_TOOL_DESCRIPTION,
          title: 'Session Waiting (External Block)',
          inputSchema: sessionWaitingInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: SESSION_WAITING_TOOL_NAME, arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Failed to run session_waiting: ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const pingPeerInputSchema: z.ZodTypeAny = z.object({
      sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
      message: z.string().min(1).describe('Message text to deliver to the target session'),
      deliveryMode: PeerDeliveryModeSchema.optional().describe(PEER_DELIVERY_MODE_DESCRIPTION),
      wake: z.boolean().optional().describe(PEER_WAKE_PARAM_DESCRIPTION),
      waitForReply: z.boolean().optional().describe(PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION),
      replyVia: z.enum(['caller', 'hub']).optional().describe(PEER_REPLY_VIA_PARAM_DESCRIPTION),
    });

    if (toolNames.has('ping_peer')) {
      server.registerTool<any, any>(
        'ping_peer',
        {
          description: PING_PEER_TOOL_DESCRIPTION,
          title: 'Ping Peer Session',
          inputSchema: pingPeerInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'ping_peer', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to ping peer: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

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
        .describe('simple or worktree. Default simple (use directory as cwd). worktree creates a new tree from directory.'),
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

    if (toolNames.has('spawn_peer')) {
      server.registerTool<any, any>(
        'spawn_peer',
        {
          description: SPAWN_PEER_TOOL_DESCRIPTION,
          title: 'Spawn Peer Session',
          inputSchema: spawnPeerInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'spawn_peer', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to spawn peer: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    for (const { name, config } of SESSION_CONTROL_TOOLS) {
      if (!toolNames.has(name)) continue;
      server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
        try {
          const client = await ensureHttpClient();
          return await client.callTool({ name, arguments: args }) as any;
        } catch (error) {
          return {
            content: [{ type: 'text' as const, text: `${name} failed: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      });
    }

    const inspectPeerInputSchema: z.ZodTypeAny = z.object({
      sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
      messageLimit: z.number().int().min(1).max(100).optional().describe(
        'Recent message page size (default 30, max 100). Text snippets only.'
      ),
    });

    if (toolNames.has('inspect_peer')) {
      server.registerTool<any, any>(
        'inspect_peer',
        {
          description: INSPECT_PEER_TOOL_DESCRIPTION,
          title: 'Inspect Peer Session',
          inputSchema: inspectPeerInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'inspect_peer', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to inspect peer: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const listPeersInputSchema: z.ZodTypeAny = z.object({
      limit: z.number().int().min(1).max(100).optional().describe(
        'Max sessions to return (default 30, max 100). Newest updatedAt first.'
      ),
      includeInactive: z.boolean().optional().describe(LIST_PEERS_INCLUDE_INACTIVE_PARAM_DESCRIPTION),
    });

    if (toolNames.has('list_peers')) {
      server.registerTool<any, any>(
        'list_peers',
        {
          description: LIST_PEERS_TOOL_DESCRIPTION,
          title: 'List Peer Sessions',
          inputSchema: listPeersInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'list_peers', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to list peers: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const searchPeersInputSchema: z.ZodTypeAny = z.object({
      query: z.string().trim().min(1).max(256).describe(
        'Keyword to match against session name, summary/displayed title, path, agentSessionId, or id.'
      ),
      limit: z.number().int().min(1).max(100).optional().describe(
        'Max matches to return (default 30, max 100). Ranked by match field then updatedAt.'
      ),
    });

    if (toolNames.has('search_peers')) {
      server.registerTool<any, any>(
        'search_peers',
        {
          description: 'Search peer HAPI sessions on the same hub/namespace by keyword (name, summary/displayed title, promptTitle, path, agentSessionId, id). Not bounded by list_peers recency — finds quiet/aged sessions. Returns a dense table: legend `# id a=active|i=inactive flavor title` then one row per hit (full UUID; a=active i=inactive — same as list_peers, not "idle"; title truncated). Prefer this over /proc→SQLite archaeology. Then call inspect_peer / ping_peer with a returned id.',
          title: 'Search Peer Sessions',
          inputSchema: searchPeersInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'search_peers', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to search peers: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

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

    if (toolNames.has('search_content')) {
      server.registerTool<any, any>(
        'search_content',
        {
          description:
            'Search transcript text across HAPI sessions on the same hub/namespace. Uses session CLI credentials — never hand-mint a JWT. Auth/backend failures are errors, never empty lists. Prefer distinctive nouns (trigram FTS).',
          title: 'Search Session Transcripts',
          inputSchema: searchContentInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'search_content', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to search content: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const skillLookupInputSchema: z.ZodTypeAny = z.object({
      name: z.string().trim().min(1).max(128).describe('Exact skill name shown by HAPI skill autocomplete'),
    });

    if (toolNames.has('skill_lookup')) {
      server.registerTool<any, any>(
        'skill_lookup',
        {
          description: 'Load a HAPI skill by exact name. When a user message starts with $name, call this tool with that name before acting.',
          title: 'Look Up Skill',
          inputSchema: skillLookupInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'skill_lookup', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to look up skill: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    // Start STDIO transport
    const stdio = new StdioServerTransport();
    await server.connect(stdio);
  } catch (err) {
    try {
      process.stderr.write(`[hapi-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    } finally {
      process.exit(1);
    }
  }
}
