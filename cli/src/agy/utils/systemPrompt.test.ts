import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge';
import {
    AGY_SAFE_HAPI_MCP_TOOLS,
    getAgySystemPromptAppend,
    getDefaultAgyHapiMcpTools
} from './systemPrompt';

function makeRealSessionClient(sessionId = 'agy-session-1'): ApiSessionClient {
    return {
        sessionId,
        isPending: () => false,
        materialize: vi.fn(async () => true),
        getMetadata: () => ({}),
        refreshMetadata: vi.fn(async () => true),
        flushMetadata: vi.fn(async () => true),
        updateMetadata: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    } as unknown as ApiSessionClient;
}

describe('getAgySystemPromptAppend & AGY HAPI MCP bridge exposure', () => {
    const cleanups: Array<() => void> = [];

    afterEach(() => {
        for (const stop of cleanups.splice(0)) {
            stop();
        }
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
    });

    it('includes peer citation steer by default and respects HAPI_DISABLE_PEER_TOOLS', () => {
        const prompt = getAgySystemPromptAppend(undefined, {});
        expect(prompt).toContain('"change_title"');
        expect(prompt).toContain('skill_lookup');
        expect(prompt).toContain('Session jobs (`hapi job run`)');
        expect(prompt).toContain('read it with inspect_peer');
        expect(prompt).not.toContain('Peer session MCP tools are not exposed');

        const disabledPrompt = getAgySystemPromptAppend(getDefaultAgyHapiMcpTools({ HAPI_DISABLE_PEER_TOOLS: '1' }), {
            HAPI_DISABLE_PEER_TOOLS: '1'
        });
        expect(disabledPrompt).toContain('Peer session tools (inspect_peer / ping_peer / list_peers) are disabled on this machine');
        expect(disabledPrompt).not.toContain('read it with inspect_peer');
    });

    it('preserves unexposed steer when inspect_peer is explicitly omitted from enabledTools', () => {
        const prompt = getAgySystemPromptAppend(AGY_SAFE_HAPI_MCP_TOOLS, {});
        expect(prompt).toContain('"change_title"');
        expect(prompt).toContain('skill_lookup');
        expect(prompt).toContain('Session jobs (`hapi job run`)');
        expect(prompt).toContain('/sessions/<id> is a HAPI hub path');
        expect(prompt).toContain('Peer session MCP tools are not exposed in this Antigravity session');
        expect(prompt).not.toContain('read it with inspect_peer');
        expect(getAgySystemPromptAppend(['change_title'], {})).not.toContain('Session jobs (`hapi job run`)');
    });

    it('exposes the full HAPI MCP toolset on the real HTTP/stdio bridge with server-side authorizer support', async () => {
        const bridge = await buildHapiMcpBridge(makeRealSessionClient(), {
            workingDirectory: process.cwd(),
            skillLookup: { workingDirectory: process.cwd(), flavor: 'agy' },
            authorizeToolCall: async () => ({ approved: true })
        });
        cleanups.push(bridge.server.stop);

        const toolsArgIdx = bridge.mcpServers.hapi.args.indexOf('--tools');
        expect(toolsArgIdx).toBeGreaterThanOrEqual(0);
        const tools = bridge.mcpServers.hapi.args[toolsArgIdx + 1]!.split(',');
        expect(tools).toEqual(expect.arrayContaining([
            'change_title',
            'list_peers',
            'inspect_peer',
            'ping_peer',
            'spawn_peer',
            'session_job',
            'session_waiting',
            'skill_lookup',
            'display_image',
            'display_video',
            'display_media',
            'link_pr'
        ]));
        expect(bridge.server.toolNames).toEqual(tools);
    });

    it('still honors explicit enabledTools subsets when requested', async () => {
        const bridge = await buildHapiMcpBridge(makeRealSessionClient(), {
            workingDirectory: process.cwd(),
            skillLookup: { workingDirectory: process.cwd(), flavor: 'agy' },
            enabledTools: AGY_SAFE_HAPI_MCP_TOOLS
        });
        cleanups.push(bridge.server.stop);

        const toolsArgIdx = bridge.mcpServers.hapi.args.indexOf('--tools');
        expect(toolsArgIdx).toBeGreaterThanOrEqual(0);
        expect(bridge.mcpServers.hapi.args[toolsArgIdx + 1]).toBe(
            'change_title,list_peers,session_job,session_waiting,skill_lookup'
        );
        expect(Object.keys(bridge.mcpServers.hapi.tools ?? {}).sort()).toEqual([
            'change_title',
            'list_peers',
            'session_job',
            'session_waiting',
            'skill_lookup'
        ]);
    });
});
