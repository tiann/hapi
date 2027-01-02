/**
 * Unified MCP bridge setup for Codex local and remote modes.
 *
 * This module provides a single source of truth for starting the hapi MCP
 * bridge server and generating the MCP server configuration that Codex needs.
 */

import { startHappyServer, type HapiMcpToolName } from '@/claude/utils/startHappyServer';
import { getHappyCliCommand } from '@/utils/spawnHappyCLI';
import type { ApiSessionClient } from '@/api/apiSession';
import { exportHapiSessionEnv } from '@/agent/hapiSessionEnv';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { isDisplayLinksToolName } from '@hapi/protocol';
import type { CodexMcpServerConfig } from './codexMcpServers';

/**
 * MCP server entry configuration.
 */
export type McpToolApprovalMode = 'auto' | 'prompt' | 'approve';

export interface McpServerToolConfig {
    approval_mode?: McpToolApprovalMode;
}

export interface McpServerEntry extends CodexMcpServerConfig {
    command: string;
    args: string[];
    tools?: Record<string, McpServerToolConfig>;
}

/**
 * Map of MCP server names to their configurations.
 */
export type McpServersConfig = Record<string, McpServerEntry>;

/**
 * Result of starting the hapi MCP bridge.
 */
export interface HapiMcpBridge {
    /** The running server instance */
    server: {
        url: string;
        stop: () => void;
    };
    /** MCP server config to pass to Codex (works for both CLI and SDK) */
    mcpServers: McpServersConfig;
}

export interface HapiMcpBridgeOptions {
    exportSessionEnv?: boolean;
    emitTitleSummary?: boolean;
    enableChangeTitle?: boolean;
    enableLinkPr?: boolean;
    /** Cursor-only (#1516). Also inferred from skillLookup.flavor === 'cursor'. */
    enableDisplayLinks?: boolean;
    onChangeTitle?: (title: string) => void;
    /** Session project cwd for relative spawn_peer directories (Codex --cd aware). */
    workingDirectory?: string;
    skillLookup?: {
        workingDirectory: string;
        flavor: string;
    };
    /** Optional subset of HAPI MCP tools to register and expose to the agent. */
    enabledTools?: readonly HapiMcpToolName[];
}

/**
 * Start the hapi MCP bridge server and return the configuration
 * needed to connect Codex to it.
 *
 * This is the single source of truth for MCP bridge setup,
 * used by both local and remote launchers.
 *
 * Lazy Codex sessions stay pending until first materialization. We materialize
 * here (before startHappyServer / agent spawn) so:
 * - the hub row exists for REST self-targeting via HAPI_SESSION_ID
 * - hapiMcpUrl from startHappyServer is persisted to the hub, not only local pending state
 */
export async function buildHapiMcpBridge(
    client: ApiSessionClient,
    options: HapiMcpBridgeOptions = {}
): Promise<HapiMcpBridge> {
    if (client.isPending()) {
        const materialized = await client.materialize();
        if (!materialized) {
            throw new Error(`Failed to materialize HAPI session ${client.sessionId} before MCP bridge start`);
        }
    }
    // Belt-and-suspenders: onMaterialized already exports; keep env set for non-lazy too.
    if (options.exportSessionEnv !== false) exportHapiSessionEnv(client.sessionId);

    const happyServer = await startHappyServer(client, {
        emitTitleSummary: options.emitTitleSummary,
        enableChangeTitle: options.enableChangeTitle,
        enableLinkPr: options.enableLinkPr,
        enableDisplayLinks: options.enableDisplayLinks,
        onChangeTitle: options.onChangeTitle,
        workingDirectory: options.workingDirectory ?? options.skillLookup?.workingDirectory,
        skillLookup: options.skillLookup,
        ...(options.enabledTools ? { enabledTools: options.enabledTools } : {})
    });
    // Stamp the hub row id so orphanReap can find MCP helpers after the agent
    // root dies without a full tree kill (#2003 / #1911 follow-up).
    const bridgeCommand = getHappyCliCommand([
        'mcp',
        '--url',
        happyServer.url,
        '--tools',
        happyServer.toolNames.join(','),
        '--hapi-session-id',
        client.sessionId,
    ]);
    const enabledTools = new Set<string>(happyServer.toolNames);
    const tools: Record<string, McpServerToolConfig> = {};
    for (const name of ['display_image', 'display_video', 'display_media'] as const) {
        if (enabledTools.has(name)) {
            tools[name] = {
                approval_mode: 'prompt'
            };
        }
    }
    // Cursor-only (#1516) — per-session tool name. Codex/Claude consume this
    // tools map for native auto-approve. Cursor's ~/.cursor/mcp.json overlay
    // ignores approval_mode, and ACP permission requests lack verified MCP
    // server identity, so Cursor keeps prompting (do not trust ACP titles).
    const displayLinksToolName = happyServer.toolNames.find((name) => isDisplayLinksToolName(name));
    if (displayLinksToolName) {
        tools[displayLinksToolName] = {
            approval_mode: 'approve'
        };
    }
    if (options.enableChangeTitle !== false && enabledTools.has('change_title')) {
        tools.change_title = {
            approval_mode: 'approve'
        };
    }
    // Prompt — not approve: link_pr mutates session metadata. Native
    // pre-approval would bypass BasePermissionHandler's read-only guard.
    if (enabledTools.has('link_pr')) {
        tools.link_pr = {
            approval_mode: 'prompt'
        };
    }

    // Discovery shortlist / keyword inventory - same trust as skill_lookup / change_title.
    // Skipped under HAPI_DISABLE_PEER_TOOLS (tool is not registered then).
    if (!isPeerToolsDisabled() && enabledTools.has('list_peers')) {
        tools.list_peers = {
            approval_mode: 'approve'
        };
    }
    if (!isPeerToolsDisabled() && enabledTools.has('search_peers')) {
        tools.search_peers = {
            approval_mode: 'approve'
        };
    }
    // Transcript fleet search returns transcript snippets from other sessions —
    // the same sensitive payload inspect_peer reads. No approval_mode entry here
    // (same as ping_peer/inspect_peer/spawn_peer below): Codex defaults to
    // prompting, subject to BasePermissionHandler's permission-mode policy,
    // rather than search_peers' lighter title/path-only treatment above.
    // Own-session progress meter (tiann/hapi#1404) — hub REST, not peer inject.
    if (enabledTools.has('session_job')) {
        tools.session_job = {
            approval_mode: 'approve'
        };
    }
    // Own-session external-wait latch (#2020 / #2616) — versioned metadata only.
    if (enabledTools.has('session_waiting')) {
        tools.session_waiting = {
            approval_mode: 'approve'
        };
    }
    // The other peer tools are registered on the HTTP MCP server / stdio bridge,
    // but are not auto-approved: they target another session (resume + inject,
    // read histories, create + inject, answer its permission requests or delete it).
    if (options.skillLookup && enabledTools.has('skill_lookup')) {
        tools.skill_lookup = {
            approval_mode: 'approve'
        };
    }

    return {
        server: {
            url: happyServer.url,
            stop: happyServer.stop
        },
        mcpServers: {
            hapi: {
                command: bridgeCommand.command,
                args: bridgeCommand.args,
                tools
            }
        }
    };
}
