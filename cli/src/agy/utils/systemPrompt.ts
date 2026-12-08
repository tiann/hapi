import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@hapi/protocol/sessionCitation';
import type { HapiMcpToolName } from '@/claude/utils/startHappyServer';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { SKILL_LOOKUP_INSTRUCTION } from '@/modules/common/skillLookupInstruction';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';

/**
 * Low-risk HAPI MCP tools safe to auto-approve on Antigravity without prompting
 * the user. Sensitive cross-session tools (`inspect_peer`, `ping_peer`,
 * `spawn_peer`), metadata mutations (`link_pr`), and arbitrary local media
 * readers (`display_*`) are gated at the HAPI MCP bridge itself so Antigravity
 * runtimes that skip ACP `session/request_permission` cannot bypass approval.
 */
export const AGY_SAFE_HAPI_MCP_TOOLS: readonly HapiMcpToolName[] = [
    'change_title',
    'session_job',
    'session_waiting',
    'skill_lookup',
    'list_peers'
] as const;

const AGY_ALL_HAPI_MCP_TOOLS: readonly HapiMcpToolName[] = [
    'change_title',
    'link_pr',
    'display_image',
    'display_video',
    'display_media',
    'list_peers',
    'ping_peer',
    'inspect_peer',
    'spawn_peer',
    'session_job',
    'session_waiting',
    'skill_lookup'
] as const;

const PEER_TOOL_SET = new Set<HapiMcpToolName>([
    'list_peers',
    'ping_peer',
    'inspect_peer',
    'spawn_peer'
]);

/** Default HAPI MCP tool list exposed to Antigravity when bridge approval is active. */
export function getDefaultAgyHapiMcpTools(env: NodeJS.ProcessEnv = process.env): readonly HapiMcpToolName[] {
    if (isPeerToolsDisabled(env)) {
        return AGY_ALL_HAPI_MCP_TOOLS.filter((name) => !PEER_TOOL_SET.has(name));
    }
    return AGY_ALL_HAPI_MCP_TOOLS;
}

const SESSION_CITATION_UNEXPOSED_STEER =
    'When the user cites another HAPI session as [title](/sessions/<id>), ' +
    'Copy-reference prose See session "…" (/sessions/<id>) for context, ' +
    'or a bare /sessions/<id>, extract that <id>. ' +
    '/sessions/<id> is a HAPI hub path, not a local filesystem path - do not Grep, Glob, or Read it as a file. ' +
    'Peer session MCP tools are not exposed in this Antigravity session; ' +
    'ask the user to paste the relevant context from that session instead.';

/**
 * Builds durable HAPI session guidance injected via Antigravity ACP's
 * `_meta.antigravity.systemPrompt.append` channel rather than prepending to
 * user messages, keeping guidance strictly scoped to `enabledTools`.
 */
export function getAgySystemPromptAppend(
    enabledTools?: readonly HapiMcpToolName[],
    env: NodeJS.ProcessEnv = process.env
): string {
    const toolSet = new Set<HapiMcpToolName>(enabledTools ?? getDefaultAgyHapiMcpTools(env));
    const lines: string[] = ['## HAPI Session Tools'];

    if (toolSet.has('change_title')) {
        lines.push(
            'For a new chat, call the "change_title" tool (on the "hapi" MCP server) once after the user\'s initial request is clear to set a concise task title. Do not rename for routine progress or substeps.'
        );
    }

    if (isPeerToolsDisabled(env)) {
        lines.push(SESSION_CITATION_DISABLED_STEER);
    } else if (toolSet.has('inspect_peer')) {
        // Prompt refactor (#8ae7729): citation steer is a short pointer; peer
        // contact rules live on the MCP tool descriptions.
        lines.push(buildSessionCitationSteerInstruction({
            inspectTool: 'inspect_peer',
        }));
    } else {
        lines.push(SESSION_CITATION_UNEXPOSED_STEER);
    }

    if (toolSet.has('skill_lookup')) {
        lines.push(SKILL_LOOKUP_INSTRUCTION);
    }

    const base = lines.join('\n');
    const withJob = toolSet.has('session_job') ? withSessionJobInstruction(base) : base;
    return withSessionSummaryInstruction(withJob, env);
}
