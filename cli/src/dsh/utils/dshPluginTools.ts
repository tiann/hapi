import type { AgentMessage } from '@/agent/types'

/** dsh's plugin_manager tool. Its actions include install_bundle /
 * remove_bundle / set_plugin and read-only list_* variants — only the
 * mutating ones can need a reload. */
const PLUGIN_MANAGER_TOOL_NAME = 'plugin_manager'

/** Actions that change the installed plugin set. Prefix-matched so future
 * spellings (install_bundle_from_market, set_plugin_enabled, …) stay covered
 * while every list_* read stays inert. */
function isMutatingAction(action: unknown): boolean {
    return typeof action === 'string'
        && (action.startsWith('install') || action.startsWith('remove') || action.startsWith('set_'))
}

function actionOf(value: unknown): unknown {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return (value as { action?: unknown }).action
}

/** The text a tool result carries, across the shapes the ACP layer produces
 * for it: a plain string, `{ output, metadata }`, or content blocks that wrap
 * the text one or two levels deep. */
function textOf(value: unknown): string {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.map(textOf).join('\n')
    if (value !== null && typeof value === 'object') {
        const record = value as Record<string, unknown>
        if (typeof record.text === 'string') return record.text
        if (typeof record.output === 'string') return record.output
        if (record.content !== undefined) return textOf(record.content)
    }
    return ''
}

/**
 * What dsh's plugin manager reports it did with a change. The tool answers
 * the model with `JSON.stringify(result)`, whose `application` is one of
 * "applied" (the running process already loaded it), "restart-required"
 * (with a `restartReason`), "overridden" (a higher-priority setting wins),
 * "cancelled" or "failed". Undefined when the output is not that shape — an
 * older dsh, a failed call's error text, or prose around it.
 */
export function pluginChangeApplication(output: unknown): string | undefined {
    const text = textOf(output)
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(text.slice(start, end + 1))
    } catch {
        return undefined
    }
    if (parsed === null || typeof parsed !== 'object') return undefined
    const application = (parsed as { application?: unknown }).application
    return typeof application === 'string' ? application : undefined
}

/**
 * Tracks plugin_manager tool calls across the ACP message stream and turns
 * the completion of a mutating call into a single boolean signal that says
 * whether the dsh child must be replaced for the change to take effect.
 *
 * Identity comes from the tool_call event — the derived `name` or the agent's
 * own `nativeName` (AcpMessageHandler populates both shapes) — and the
 * outcome from the matching tool_result: its status, and the `application`
 * dsh reports in its output. "restart-required" means the running process
 * cannot take the change over — under `dsh --profile acp` that is every
 * successful change, because the ACP bundle disables dsh's live reload —
 * and asks for the reload. "applied" (a dsh with live reload enabled already
 * loaded it), "cancelled", "failed" and "overridden" do not. Neither does a
 * result that failed outright. A completed change whose output is not the
 * expected shape (an older dsh, prose) still asks: better one reload too
 * many than a change that never reaches the session.
 *
 * Harmless while the tool is disabled: no matching tool_call ever arrives,
 * so observe() always returns false.
 */
export class DshPluginToolTracker {
    private readonly mutatingCalls = new Set<string>()

    /**
     * Feed every agent message from the backend stream. Returns true exactly
     * once — on the completed tool_result of a tracked mutating call that
     * needs the child restarted.
     */
    observe(message: AgentMessage): boolean {
        if (message.type === 'tool_call') {
            if (
                message.nativeName === PLUGIN_MANAGER_TOOL_NAME
                || message.name === PLUGIN_MANAGER_TOOL_NAME
            ) {
                if (isMutatingAction(actionOf(message.input)) || isMutatingAction(actionOf(message.nativeArgs))) {
                    this.mutatingCalls.add(message.id)
                }
            }
            return false
        }
        if (message.type === 'tool_result') {
            if (this.mutatingCalls.delete(message.id)) {
                if (message.status !== 'completed') return false
                const application = pluginChangeApplication(message.output)
                return application === undefined || application === 'restart-required'
            }
        }
        return false
    }

    /** Forget tracked calls: a respawn swaps the dsh child, and late results
     * from the dead process must not read as fresh installs. */
    reset(): void {
        this.mutatingCalls.clear()
    }
}
