import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@hapi/protocol/sessionCitation';
import type { HapiMcpToolName } from '@/claude/utils/startHappyServer';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { SKILL_LOOKUP_INSTRUCTION } from '@/modules/common/skillLookupInstruction';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';

/**
 * Self-session HAPI MCP tools HAPI auto-approves on Antigravity. Excludes
 * cross-session peer tools, metadata/external-ref mutations (`link_pr`), and
 * arbitrary local media readers (`display_*`).
 */
export const AGY_SAFE_HAPI_MCP_TOOLS: readonly HapiMcpToolName[] = [
    'change_title',
    'session_job',
    'skill_lookup'
] as const;

/**
 * HAPI MCP tools exposed on an agy ACP runtime that asks before ACP-supplied
 * MCP calls. Peer tools are not auto-approved, so they follow the session's
 * permission mode like any other agy tool.
 */
export const AGY_HAPI_MCP_TOOLS: readonly HapiMcpToolName[] = [
    ...AGY_SAFE_HAPI_MCP_TOOLS,
    'display_image',
    'display_video',
    'display_media',
    'list_peers',
    'ping_peer',
    'inspect_peer',
    'spawn_peer'
] as const;

/**
 * agy 1.5.2 ran ACP-supplied MCP calls without `session/request_permission`
 * (google-antigravity/antigravity-cli#1450). The request, and a rejection
 * that stops the call, are verified on agy 1.5.26, whose `agy acp` reports
 * 1.5.27 in `agentInfo`. Older or unknown runtimes keep the self-session tools.
 */
export function agyHapiMcpToolsFor(agentVersion: string | null | undefined): readonly HapiMcpToolName[] {
    const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(agentVersion ?? '');
    if (!match) return AGY_SAFE_HAPI_MCP_TOOLS;
    const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
    // 1.5.27-beta sorts below 1.5.27.
    const verified = major !== 1 ? major > 1 : minor !== 5 ? minor > 5 : patch > 27 || (patch === 27 && !match[4]);
    return verified ? AGY_HAPI_MCP_TOOLS : AGY_SAFE_HAPI_MCP_TOOLS;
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
    enabledTools: readonly HapiMcpToolName[] = AGY_SAFE_HAPI_MCP_TOOLS,
    env: NodeJS.ProcessEnv = process.env
): string {
    const toolSet = new Set<HapiMcpToolName>(enabledTools);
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
