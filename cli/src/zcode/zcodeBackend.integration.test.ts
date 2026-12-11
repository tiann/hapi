import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage, PermissionRequest } from '@/agent/types'
import { createZcodeBackend } from './utils/zcodeBackend'

/**
 * Live integration test: spawns the real `zcode app-server` and drives a full
 * turn — create session → send a Write-tool prompt → answer the permission
 * request → assert turn_complete + the file lands on disk.
 *
 * Gated behind HAPI_ZCODE_INTEGRATION=1 (it costs a real model turn):
 *
 *   HAPI_ZCODE_INTEGRATION=1 HAPI_ZCODE_PATH=/path/to/zcode.cjs \
 *     vitest run src/zcode/zcodeBackend.integration.test.ts
 *
 * HAPI_ZCODE_PATH is optional; common install locations are probed otherwise.
 */
const RUN = process.env.HAPI_ZCODE_INTEGRATION === '1'

function resolveZcodeCjs(): string | null {
    const env = process.env.HAPI_ZCODE_PATH
    if (env && existsSync(env)) return env
    const candidates = [
        join(homedir(), '.local/opt/zcode-extract/opt/ZCode/resources/glm/zcode.cjs'),
        join(homedir(), '.local/opt/ZCode/resources/glm/zcode.cjs'),
        join(homedir(), '.zcode/cli/zcode.cjs'),
        '/opt/ZCode/resources/glm/zcode.cjs',
    ]
    return candidates.find((c) => existsSync(c)) ?? null
}

describe.runIf(RUN)('ZCodeSdkBackend integration', () => {
    it('create → Write tool → permission → turn_complete → file on disk', async () => {
        const zcodeCjs = resolveZcodeCjs()
        expect(zcodeCjs, 'set HAPI_ZCODE_PATH or install ZCode').toBeTruthy()

        const workspace = mkdtempSync(join(tmpdir(), 'hapi-zcode-it-'))
        const backend = createZcodeBackend({
            command: process.execPath, // node
            args: [zcodeCjs as string, 'app-server', '--surface', 'terminal'],
            spawnCwd: workspace,
        })

        const messages: AgentMessage[] = []
        const permissionRequests: PermissionRequest[] = []

        await backend.initialize()
        const sessionId = await backend.newSession({ cwd: workspace, mcpServers: [] })
        expect(sessionId).toMatch(/^sess_/)

        // Auto-approve every permission request with the allow_once option.
        backend.onPermissionRequest((request) => {
            permissionRequests.push(request)
            const allowOnce = request.options.find((o) => o.kind === 'allow_once') ?? request.options[0]
            void backend.respondToPermission(request.sessionId, request, {
                outcome: 'selected',
                optionId: allowOnce.optionId,
            })
        })

        try {
            await backend.prompt(
                sessionId,
                [{ type: 'text', text: 'Create a file named hello.txt in the current directory containing exactly the text: hi. Use the Write tool to do it. Do not use any other tool.' }],
                (msg) => messages.push(msg),
            )

            // The turn produced a Write tool call that went through approval.
            const toolCalls = messages.filter((m) => m.type === 'tool_call')
            expect(toolCalls.length).toBeGreaterThan(0)
            expect(toolCalls.some((m) => m.type === 'tool_call' && m.name === 'Write')).toBe(true)

            expect(permissionRequests.length).toBeGreaterThan(0)
            expect(permissionRequests[0].toolCallId).toBeTruthy()
            expect(permissionRequests[0].options.some((o) => o.kind === 'allow_once')).toBe(true)

            // The turn completed and the file was written.
            expect(messages.some((m) => m.type === 'turn_complete')).toBe(true)
            expect(existsSync(join(workspace, 'hello.txt'))).toBe(true)
        } finally {
            await backend.disconnect()
            rmSync(workspace, { recursive: true, force: true })
        }
    }, 120_000)
})
describe.runIf(RUN)('ZCodeSdkBackend — P6 protocol surface (live)', () => {
    it('create accepts mcpServers · usage/subagents/fork respond', async () => {
        const zcodeCjs = resolveZcodeCjs()
        expect(zcodeCjs, 'set HAPI_ZCODE_PATH or install ZCode').toBeTruthy()

        const workspace = mkdtempSync(join(tmpdir(), 'hapi-zcode-p6-'))
        const backend = createZcodeBackend({
            command: process.execPath,
            args: [zcodeCjs as string, 'app-server', '--surface', 'terminal'],
            spawnCwd: workspace,
        })

        await backend.initialize()
        try {
            // P3: the hapi MCP bridge entries ride session/create natively
            // (probe-verified strict schema: {name, command, args, env[]}).
            const sessionId = await backend.newSession({
                cwd: workspace,
                mcpServers: [{ name: 'hapi-probe', command: '/bin/true', args: [], env: [] }],
            })
            expect(sessionId).toMatch(/^sess_/)

            // Persist the session with one cheap tool turn: prompt-less sessions
            // stay `deferred`-persisted, session/subagents + session/fork read
            // through the persisted session store, and workspace checkpoints
            // (the fork target) only materialize at tool-call boundaries — a
            // pure-text turn forks with "No workspace checkpoint is available yet".
            backend.onPermissionRequest((request) => {
                const allowOnce = request.options.find((o) => o.kind === 'allow_once') ?? request.options[0]
                void backend.respondToPermission(request.sessionId, request, {
                    outcome: 'selected',
                    optionId: allowOnce.optionId,
                })
            })
            const messages: AgentMessage[] = []
            await backend.prompt(
                sessionId,
                [{
                    type: 'text',
                    text: 'Create a file named pong.txt in the current directory containing exactly: PONG. Use the Write tool to do it. Then reply with exactly PONG.',
                }],
                (msg) => messages.push(msg),
            )
            expect(messages.some((m) => m.type === 'turn_complete')).toBe(true)

            // P4a: cumulative usage
            const usage = await backend.getUsage(sessionId)
            expect(usage.sessionId).toBe(sessionId)
            expect(usage.totalTokens).toBeGreaterThan(0)
            expect(typeof usage.modelRequestCount).toBe('number')

            // P2: subagent state
            const subagents = await backend.getSubagents(sessionId)
            expect(Array.isArray(subagents.running)).toBe(true)
            expect(Array.isArray(subagents.childSessionIds)).toBe(true)

            // P4b: fork from the latest checkpoint re-points the backend.
            const forked = await backend.forkSession(sessionId)
            expect(forked.forkedSessionId).toMatch(/^sess_/)
            expect(forked.parentSessionId).toBe(sessionId)
            expect(backend.getCurrentSessionId()).toBe(forked.forkedSessionId)
        } finally {
            await backend.disconnect()
            rmSync(workspace, { recursive: true, force: true })
        }
    }, 180_000)
})
