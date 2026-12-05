/**
 * Codex-specific system prompt for local mode.
 *
 * This prompt instructs Codex to call the hapi__change_title function
 * to set appropriate chat session titles.
 */

import { trimIdent } from '@/utils/trimIdent';
import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@hapi/protocol/sessionCitation';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';
import { buildTitleInstruction } from '@/modules/common/titleInstruction';

/**
 * Note: Codex exposes MCP tools under the `functions.` namespace,
 * so the tool is called as `functions.hapi__change_title`.
 */
const CODEX_CHANGE_TITLE_TOOL = 'functions.hapi__change_title (or its available alias)'

function buildCodexTitleInstruction(env: NodeJS.ProcessEnv): string {
    return trimIdent(`
    ${buildTitleInstruction(CODEX_CHANGE_TITLE_TOOL, env)}
    ${isPeerToolsDisabled() ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'functions.hapi__inspect_peer',
    })}
`);
}

/**
 * Title instruction for Codex to call the hapi MCP tool with the stock
 * (per-turn mode off) rename rule.
 */
export const TITLE_INSTRUCTION = buildCodexTitleInstruction({ ...process.env, HAPI_AUTO_TITLE_PER_TURN: '0' });

/**
 * The system prompt to inject via developer_instructions in local mode.
 * Session-summary contract and the title pointer are resolved at call time
 * (hub toggle / env); `root.config()` calls this after session bootstrap.
 */
export function getCodexSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
    return withSessionSummaryInstruction(withSessionJobInstruction(buildCodexTitleInstruction(env)), env)
}

/** Alias kept for existing call sites / tests that expect a string constant name. */
export const codexSystemPrompt = TITLE_INSTRUCTION
