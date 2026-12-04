/**
 * Per-turn session title updates for agent flavors.
 *
 * The stock steer tells agents to call change_title "sparingly", so session
 * titles drift stale on long, evolving conversations. When the operator opts
 * in (hub settings toggle or env), the rename rule the agent sees — the MCP
 * tool description and the short prompt pointer — switches from "once, only
 * if the goal changes substantially" to "rewrite at the end of every user
 * turn". With the toggle off both stay byte-identical to the stock text.
 *
 * Resolution order:
 * 1. Explicit `HAPI_AUTO_TITLE_PER_TURN` env (0|false|off|no → off; anything else → on)
 * 2. Hub preference applied via `applyHubAutoTitlePerTurn` (from session bootstrap)
 * 3. Default: off (sparingly steer, matches upstream behavior)
 *
 * Manual title protection is not this module's concern: `metadata.titleLocked`
 * (#2072) is enforced by the Hub and by the `change_title` handler, and the
 * user's lock keeps winning regardless of what the prompt asks for.
 */

let hubPreference: boolean | undefined

/** Apply the hub-resolved toggle from session create/get bootstrap. */
export function applyHubAutoTitlePerTurn(enabled: boolean): void {
    hubPreference = enabled
}

/** Test-only: clear hub preference between cases. */
export function resetAutoTitlePerTurnForTests(): void {
    hubPreference = undefined
}

export function isAutoTitlePerTurnEnabled(
    env: NodeJS.ProcessEnv = process.env
): boolean {
    const raw = env.HAPI_AUTO_TITLE_PER_TURN
    if (raw !== undefined && raw !== '') {
        const normalized = raw.trim().toLowerCase()
        return !(normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no')
    }
    return hubPreference === true
}

const STOCK_CHANGE_TITLE_TOOL_DESCRIPTION =
    'Change the title of the current HAPI chat session. ' +
    'Call once when the user\'s primary objective is clear; use a concise task title. ' +
    'Do not rename for routine progress, substeps, implementation details, or slightly better wording. ' +
    'Rename only when the objective changes substantially and the existing title would be misleading.'

const PER_TURN_CHANGE_TITLE_TOOL_DESCRIPTION =
    'Change the title of the current HAPI chat session. ' +
    'Per-turn mode is enabled: call this at the end of every user turn with a concise task title ' +
    '(eight words or fewer, in the conversation\'s language) that reflects the current focus of the conversation. ' +
    'Rewrite the title every turn, even when the focus has shifted only slightly. ' +
    'If a call fails, finish the turn normally without retrying more than once.'

/**
 * Per-turn mode prompt pointer. One line; flavors interpolate it where their
 * stock title line sits.
 */
export function buildPerTurnTitleParagraph(changeTitleTool: string): string {
    return `Per-turn title updates are enabled for this hub: before finishing each user turn, call the tool "${changeTitleTool}" with a concise task title (eight words or fewer, in the conversation's language) that reflects the current focus of the conversation. Rewrite the title every turn, even when the focus has shifted only slightly, and do not skip turns. If a call fails, finish the turn normally without retrying more than once.`
}

/** MCP `change_title` tool description. When to rename belongs here, not in every agent's prompt. */
export const CHANGE_TITLE_TOOL_DESCRIPTION: string = STOCK_CHANGE_TITLE_TOOL_DESCRIPTION

/**
 * The `change_title` tool description for the current toggle state. Evaluated
 * when an MCP server registers the tool, which happens after session bootstrap.
 */
export function getChangeTitleToolDescription(env: NodeJS.ProcessEnv = process.env): string {
    return isAutoTitlePerTurnEnabled(env) ? PER_TURN_CHANGE_TITLE_TOOL_DESCRIPTION : STOCK_CHANGE_TITLE_TOOL_DESCRIPTION
}

/** Always-on pointer: agents that list MCP tools by name only need a reason to call this one. */
export function buildTitleInstruction(tool: string, env: NodeJS.ProcessEnv = process.env): string {
    return isAutoTitlePerTurnEnabled(env)
        ? buildPerTurnTitleParagraph(tool)
        : `Set the chat title once with ${tool} when the task is clear; rename only if the goal changes substantially.`
}
