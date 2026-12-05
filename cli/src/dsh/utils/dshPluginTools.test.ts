import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '@/agent/types'
import { DshPluginToolTracker } from './dshPluginTools'

function pluginManagerCall(overrides: Partial<Extract<AgentMessage, { type: 'tool_call' }>> = {}): AgentMessage {
    return {
        type: 'tool_call',
        id: 'call-1',
        name: 'plugin_manager',
        input: { action: 'install_bundle', bundle: 'demo' },
        status: 'in_progress',
        ...overrides
    }
}

function result(id: string, status: 'completed' | 'failed'): AgentMessage {
    return { type: 'tool_result', id, output: { ok: true }, status }
}

describe('DshPluginToolTracker', () => {
    it('signals once on a successful install_bundle result', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall())).toBe(false)
        expect(tracker.observe(result('call-1', 'completed'))).toBe(true)
        // The consumed call cannot signal again.
        expect(tracker.observe(result('call-1', 'completed'))).toBe(false)
    })

    it('matches the agent-native name and args when the derived name differs', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall({
            id: 'call-n',
            name: 'Tool',
            input: {},
            nativeName: 'plugin_manager',
            nativeArgs: { action: 'remove_bundle', bundle: 'demo' }
        }))).toBe(false)
        expect(tracker.observe(result('call-n', 'completed'))).toBe(true)
    })

    it('stays silent for read-only list actions', () => {
        const tracker = new DshPluginToolTracker()
        for (const action of ['list_bundles', 'list_plugins', 'list_available']) {
            expect(tracker.observe(pluginManagerCall({ id: `call-${action}`, input: { action } }))).toBe(false)
            expect(tracker.observe(result(`call-${action}`, 'completed'))).toBe(false)
        }
    })

    it('stays silent for other tools and for failed results', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall({ id: 'call-f', name: 'Bash', nativeName: undefined }))).toBe(false)
        expect(tracker.observe(result('call-f', 'completed'))).toBe(false)

        expect(tracker.observe(pluginManagerCall({ id: 'call-e' }))).toBe(false)
        expect(tracker.observe(result('call-e', 'failed'))).toBe(false)
    })

    it('ignores results with no matching tracked call', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(result('call-unknown', 'completed'))).toBe(false)
    })

    // dsh answers the model with JSON.stringify(result); `application` says
    // what it did with the change.
    const applied = JSON.stringify({ application: 'applied', changed: true })
    const restartRequired = JSON.stringify({
        application: 'restart-required',
        changed: true,
        restartReason: 'module-comparison',
        nextStep: 'Tell the user to restart DSH to apply this change.'
    })

    function resultWithOutput(id: string, output: unknown): AgentMessage {
        return { type: 'tool_result', id, output, status: 'completed' }
    }

    it('does not reload when dsh reports the change as applied to the running process', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall({ id: 'call-a' }))).toBe(false)
        expect(tracker.observe(resultWithOutput('call-a', applied))).toBe(false)
    })

    it('does not reload when dsh reports the change as cancelled, failed or overridden', () => {
        // "overridden": a higher-priority layer (e.g. the agent preset) wins
        // over the saved setting — a restart would not change that either.
        for (const application of ['cancelled', 'failed', 'overridden']) {
            const tracker = new DshPluginToolTracker()
            const id = `call-${application}`
            expect(tracker.observe(pluginManagerCall({ id }))).toBe(false)
            expect(tracker.observe(resultWithOutput(id, JSON.stringify({ application, changed: false })))).toBe(false)
        }
    })

    it('reloads when dsh says a restart is required', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall({ id: 'call-rq' }))).toBe(false)
        expect(tracker.observe(resultWithOutput('call-rq', restartRequired))).toBe(true)
    })

    it('reads the application from the other shapes a tool result takes', () => {
        // The ACP layer hands tool output over as { output, metadata }, as
        // content blocks, or with prose around the JSON.
        const shapes: Array<[unknown, boolean]> = [
            [{ output: applied, metadata: { durationMs: 3 } }, false],
            [[{ type: 'content', content: { type: 'text', text: applied } }], false],
            [[{ type: 'text', text: restartRequired }], true],
            [`Installed. Result: ${restartRequired}`, true]
        ]
        for (const [index, [output, expected]] of shapes.entries()) {
            const tracker = new DshPluginToolTracker()
            const id = `call-shape-${index}`
            expect(tracker.observe(pluginManagerCall({ id }))).toBe(false)
            expect(tracker.observe(resultWithOutput(id, output))).toBe(expected)
        }
    })

    it('reloads when the output is not the expected shape (older dsh, prose)', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall({ id: 'call-p' }))).toBe(false)
        expect(tracker.observe(resultWithOutput('call-p', 'Installed demo 1.2.3.'))).toBe(true)
        expect(tracker.observe(pluginManagerCall({ id: 'call-b' }))).toBe(false)
        expect(tracker.observe(resultWithOutput('call-b', JSON.stringify({ ok: true })))).toBe(true)
    })

    it('drops tracked calls on reset so stale child results stay inert', () => {
        const tracker = new DshPluginToolTracker()
        expect(tracker.observe(pluginManagerCall({ id: 'call-r' }))).toBe(false)
        tracker.reset()
        expect(tracker.observe(result('call-r', 'completed'))).toBe(false)
    })
})
