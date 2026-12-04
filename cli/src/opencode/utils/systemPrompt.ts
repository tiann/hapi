/**
 * OpenCode-specific system prompt for HAPI title, peer, and skill tools.
 *
 * OpenCode exposes MCP tools with the naming pattern: <server-name>_<tool-name>
 * The hapi MCP server exposes `change_title`, `display_image`, `display_video`, and `display_media`.
 */

import { trimIdent } from '@/utils/trimIdent';
import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@hapi/protocol/sessionCitation';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { buildHapiMcpBridgePrompt } from '@/modules/common/hapiMcpBridgePrompt';
import { SKILL_LOOKUP_INSTRUCTION } from '@/modules/common/skillLookupInstruction';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';

function buildInstruction(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${buildHapiMcpBridgePrompt(env)}
    ${isPeerToolsDisabled() ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'hapi_inspect_peer',
    })}
    ${SKILL_LOOKUP_INSTRUCTION}
`);
}

/** Stock (per-turn mode off) text; runtime paths go through the getters below. */
export const TITLE_INSTRUCTION = buildInstruction({ ...process.env, HAPI_AUTO_TITLE_PER_TURN: '0' });

export function getTitleInstruction(env: NodeJS.ProcessEnv = process.env): string {
    return withSessionSummaryInstruction(withSessionJobInstruction(buildInstruction(env)), env)
}

/** Stock (per-turn mode off) text; runtime paths go through the getters below. */
export const OPENCODE_NATIVE_TOOL_INSTRUCTION = TITLE_INSTRUCTION;

/**
 * Instruction prepended to native ACP session prompts. change_title rides the
 * same MCP bridge; manual titles take precedence over native ACP title sync.
 */
export function getOpencodeNativeToolInstruction(env: NodeJS.ProcessEnv = process.env): string {
    return withSessionSummaryInstruction(withSessionJobInstruction(buildInstruction(env)), env)
}

/**
 * The system prompt to inject for OpenCode sessions.
 */
export const opencodeSystemPrompt = TITLE_INSTRUCTION;

/**
 * Instruction prepended to OpenCode prompts while HAPI plan mode is active.
 */
export const PLAN_MODE_INSTRUCTION = trimIdent(`
    You are in plan mode. Do not execute tools or make changes. Analyze the request, ask clarifying questions if needed, and respond with a concise implementation plan only.
`);
