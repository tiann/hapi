/**
 * OpenCode-specific system prompt for HAPI title, peer, and skill tools.
 *
 * OpenCode exposes MCP tools with the naming pattern: <server-name>_<tool-name>
 * The hapi MCP server exposes `change_title`, `display_image`, `display_video`, and `display_media`.
 */

import { trimIdent } from '@/utils/trimIdent';
import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@hapi/protocol/sessionCitation';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { HAPI_MCP_BRIDGE_PROMPT } from '@/modules/common/hapiMcpBridgePrompt';
import { SKILL_LOOKUP_INSTRUCTION } from '@/modules/common/skillLookupInstruction';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';

/**
 * Title, peer, and skill instructions for OpenCode to call the HAPI MCP tools.
 * The peer steer is resolved per call so the hub switch applied at session
 * bootstrap (after module import) is honored.
 */
function buildOpencodeTitleInstruction(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${HAPI_MCP_BRIDGE_PROMPT}
    ${isPeerToolsDisabled(env) ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'hapi_inspect_peer',
    })}
    ${SKILL_LOOKUP_INSTRUCTION}
`);
}

export function getTitleInstruction(env: NodeJS.ProcessEnv = process.env): string {
    return withSessionSummaryInstruction(withSessionJobInstruction(buildOpencodeTitleInstruction(env)), env)
}

/**
 * Instruction prepended to native ACP session prompts. change_title rides the
 * same MCP bridge; manual titles take precedence over native ACP title sync.
 * The peer steer is resolved per call (hub switch / env).
 */
function buildOpencodeNativeToolInstruction(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${HAPI_MCP_BRIDGE_PROMPT}
    ${isPeerToolsDisabled(env) ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'hapi_inspect_peer',
    })}
    ${SKILL_LOOKUP_INSTRUCTION}
`);
}

export function getOpencodeNativeToolInstruction(env: NodeJS.ProcessEnv = process.env): string {
    return withSessionSummaryInstruction(withSessionJobInstruction(buildOpencodeNativeToolInstruction(env)), env)
}

/**
 * Import-time snapshot resolved from process.env only; does not reflect the
 * hub switch applied at session bootstrap. Kept for existing tests — use
 * getOpencodeNativeToolInstruction(env) in production paths.
 *
 * @deprecated use getOpencodeNativeToolInstruction(env)
 */
export const OPENCODE_NATIVE_TOOL_INSTRUCTION = buildOpencodeNativeToolInstruction(process.env)

/**
 * Import-time snapshot resolved from process.env only; does not reflect the
 * hub switch applied at session bootstrap. Kept for existing tests — use
 * getTitleInstruction(env) in production paths.
 *
 * @deprecated use getTitleInstruction(env)
 */
export const TITLE_INSTRUCTION = buildOpencodeTitleInstruction(process.env)

/**
 * The system prompt to inject for OpenCode sessions.
 *
 * @deprecated use getTitleInstruction(env)
 */
export const opencodeSystemPrompt = TITLE_INSTRUCTION;

/**
 * Instruction prepended to OpenCode prompts while HAPI plan mode is active.
 */
export const PLAN_MODE_INSTRUCTION = trimIdent(`
    You are in plan mode. Do not execute tools or make changes. Analyze the request, ask clarifying questions if needed, and respond with a concise implementation plan only.
`);
