import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PermissionAdapter } from '@/agent/permissionAdapter'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentState } from '@/api/types'
import { CopilotPermissionHandler } from '@/copilot/utils/permissionHandler'
import { GrokPermissionHandler } from '@/grok/utils/permissionHandler'
import { OpencodePermissionHandler } from '@/opencode/utils/permissionHandler'
import { AcpPermissionHandler } from './AcpPermissionHandler'
import { AcpSessionGrants } from './acpSessionGrants'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }))

type Mode = 'default' | 'yolo'

const grants = () => new AcpSessionGrants('/repo')
type Create = (session: ApiSessionClient, backend: AgentBackend, mode: Mode) => unknown

const handlers: [string, 'session' | 'permanent', Create][] = [
    ['cursor', 'permanent', (session, backend, mode) => new PermissionAdapter(session, backend, () => mode, undefined, undefined, grants())],
    ['kimi', 'session', (session, backend, mode) => new AcpPermissionHandler(session, backend, () => mode, {
        optionTraits: { lastingScope: 'session', abort: true }
    })],
    ['grok', 'permanent', (session, backend, mode) => new GrokPermissionHandler(session, backend, () => mode === 'yolo' ? 'bypassPermissions' : mode, grants())],
    ['opencode', 'permanent', (session, backend, mode) => new OpencodePermissionHandler(session, backend, () => mode, grants())],
    ['copilot', 'session', (session, backend, mode) => new CopilotPermissionHandler(session, backend, () => mode)]
]

function setup(create: Create, mode: Mode) {
    let ask: (request: PermissionRequest) => void = () => {}
    let answer: (response: unknown) => unknown = () => {}
    let state: AgentState = {}
    const respondToPermission = vi.fn(async () => {})
    const cancelPrompt = vi.fn(async () => {})
    create({
        updateAgentState: (update: (current: AgentState) => AgentState) => { state = update(state) },
        rpcHandlerManager: { registerHandler: (_method: string, handler: typeof answer) => { answer = handler } }
    } as unknown as ApiSessionClient, {
        onPermissionRequest: (handler: typeof ask) => { ask = handler },
        cancelPrompt,
        respondToPermission
    } as unknown as AgentBackend, mode)
    return {
        ask: (request: PermissionRequest) => ask(request),
        answer: (response: unknown) => answer(response),
        state: () => state,
        respondToPermission,
        cancelPrompt
    }
}

const command: PermissionRequest = {
    id: 'r1',
    sessionId: 'agent-session',
    toolCallId: 'r1',
    title: 'curl example.com',
    kind: 'execute',
    rawInput: { command: 'curl example.com' },
    options: [
        { optionId: 'always', name: 'Don\'t ask again', kind: 'allow_always' },
        { optionId: 'once', name: 'Yes, proceed', kind: 'allow_once' },
        { optionId: 'no', name: 'No', kind: 'reject_once' }
    ]
}

const agyCommand = (CommandLine: string, more: object = {}): PermissionRequest => ({
    ...command,
    title: CommandLine,
    rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: `Run ${Math.random()}`, ...more },
    options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ]
})

const planReview: PermissionRequest = {
    ...command,
    title: 'ExitPlanMode',
    kind: undefined,
    options: [
        { optionId: 'plan_opt_0', name: 'Small fix', kind: 'allow_once' },
        { optionId: 'plan_opt_1', name: 'Rewrite', kind: 'allow_once' },
        { optionId: 'plan_revise', name: 'Revise', kind: 'reject_once' }
    ]
}

const singlePlanReview: PermissionRequest = {
    ...planReview,
    options: [
        { optionId: 'plan_approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'plan_revise', name: 'Revise', kind: 'reject_once' },
        { optionId: 'plan_reject_and_exit', name: 'Reject and Exit', kind: 'reject_once' }
    ]
}

describe.each(handlers)('%s permission options', (_name, scope, create) => {
    it('lists the agent\'s options and answers with the chosen one', async () => {
        const { ask, answer, state, respondToPermission, cancelPrompt } = setup(create, 'default')
        ask(command)
        expect(state().requests?.r1?.options).toEqual([
            { id: 'once', kind: 'allow', label: 'Yes, proceed', scope: 'once' },
            { id: 'always', kind: 'allow', label: 'Don\'t ask again', scope },
            { id: 'no', kind: 'deny', label: 'No', scope: 'once' },
            { id: 'hapi:abort', kind: 'abort', label: 'Abort', action: 'abort' }
        ])

        await answer({ id: 'r1', approved: true, optionId: 'always' })
        expect(respondToPermission).toHaveBeenLastCalledWith('agent-session', command, { outcome: 'selected', optionId: 'always' })
        expect(state().completedRequests?.r1).toMatchObject({
            status: 'approved',
            decision: scope === 'session' ? 'approved_for_session' : 'approved'
        })

        ask({ ...command, id: 'r2' })
        await answer({ id: 'r2', approved: false, optionId: 'hapi:abort' })
        expect(cancelPrompt).toHaveBeenCalledOnce()
        expect(state().completedRequests?.r2).toMatchObject({ status: 'denied', decision: 'abort' })
    })

    it.each([planReview, singlePlanReview])('leaves a question or plan review to the user in YOLO', async (request) => {
        const { ask, answer, state, respondToPermission } = setup(create, 'yolo')
        ask(request)
        expect(respondToPermission).not.toHaveBeenCalled()
        expect(state().requests?.r1?.options).toHaveLength(4)

        const chosen = request.options[1]!
        await answer({ id: 'r1', approved: chosen.kind === 'allow_once', optionId: chosen.optionId })
        expect(respondToPermission).toHaveBeenCalledWith('agent-session', request, { outcome: 'selected', optionId: chosen.optionId })
    })
})

const grantHandlers: [string, Create][] = [
    ['agy', (session, backend, mode) => new AcpPermissionHandler(session, backend, () => mode, { sessionGrants: grants() })],
    ...handlers.flatMap(([name, scope, create]): [string, Create][] => scope === 'permanent' ? [[name, create]] : [])
]

describe.each(grantHandlers)('%s HAPI session approval', (name, create) => {
    it('answers only the same command, with the one-time option', async () => {
        const { ask, answer, state, respondToPermission } = setup(create, 'default')
        const first = agyCommand('make test', { Cwd: '/repo' })
        ask(first)
        await answer({ id: 'r1', approved: true, optionId: 'hapi:allow_same_request' })
        expect(respondToPermission).toHaveBeenLastCalledWith('agent-session', first, { outcome: 'selected', optionId: 'allow' })
        expect(state().completedRequests?.r1).toMatchObject({ status: 'approved', decision: 'approved_for_session' })

        const same = { ...agyCommand('make test', { Cwd: '/repo' }), id: 'same' }
        ask(same)
        await vi.waitFor(() => expect(state().completedRequests?.same).toMatchObject({ status: 'approved' }))
        expect(respondToPermission).toHaveBeenLastCalledWith('agent-session', same, { outcome: 'selected', optionId: 'allow' })

        ask({ ...agyCommand('make test && rm x', { Cwd: '/repo' }), id: 'other-command' })
        ask({ ...agyCommand('make test', { Cwd: '/etc' }), id: 'other-directory' })
        ask({ ...agyCommand('make test', { Cwd: '/repo', BypassSandbox: true }), id: 'no-sandbox' })
        expect(Object.keys(state().requests ?? {})).toEqual(['other-command', 'other-directory', 'no-sandbox'])
    })

    it('covers later file edits in the working directory, but no command and no plan', async () => {
        const { ask, answer, state } = setup(create, 'default')
        const edit = { ...agyCommand(''), title: 'a.txt', kind: 'edit', rawInput: undefined, paths: ['a.txt'] }
        ask(edit)
        await answer({ id: 'r1', approved: true, optionId: 'hapi:allow_edits' })

        ask({ ...edit, id: 'edit-2', title: 'b.txt', paths: ['/repo/src/../b.txt'] })
        await vi.waitFor(() => expect(state().completedRequests?.['edit-2']).toMatchObject({ status: 'approved' }))

        ask({ ...agyCommand('ls'), id: 'command' })
        ask({ ...edit, id: 'plan-file', rawInput: { ArtifactMetadata: { Summary: 'Plan' } } })
        ask({ ...edit, id: 'outside', paths: ['a.txt', '../other/a.txt'] })
        ask({ ...edit, id: 'sibling', paths: ['/repo-2/a.txt'] })
        ask({ ...edit, id: 'unknown-path', paths: undefined })
        ask({ ...planReview, id: 'plan-review', kind: 'edit' })
        expect(Object.keys(state().requests ?? {})).toEqual(['command', 'plan-file', 'outside', 'sibling', 'unknown-path', 'plan-review'])
        for (const id of ['plan-file', 'outside', 'sibling', 'unknown-path', 'plan-review']) {
            expect(state().requests?.[id]?.options?.some((option) => option.scope === 'session')).toBe(false)
        }
    })

    it('is not used in plan mode', async () => {
        let mode: 'default' | 'plan' = 'default'
        const { ask, answer, state, respondToPermission } = setup((session, backend) => name === 'grok'
            ? new GrokPermissionHandler(session, backend, () => mode, grants())
            : name === 'opencode'
                ? new OpencodePermissionHandler(session, backend, () => mode, grants())
                : name === 'cursor'
                    ? new PermissionAdapter(session, backend, () => mode, undefined, undefined, grants())
                    : new AcpPermissionHandler(session, backend, () => mode, { sessionGrants: grants() }), 'default')
        const edit = { ...command, kind: 'edit', rawInput: undefined, paths: ['a.txt'] }
        // The choice was offered before the switch to plan mode, so it no longer applies.
        ask({ ...edit, id: 'late' })
        mode = 'plan'
        await answer({ id: 'late', approved: true, optionId: 'hapi:allow_edits' })
        expect(state().completedRequests?.late).toMatchObject({
            status: 'denied', decision: 'denied', reason: expect.stringContaining('no longer applies')
        })
        expect(respondToPermission).toHaveBeenLastCalledWith('agent-session', expect.anything(), { outcome: 'selected', optionId: 'no' })

        mode = 'default'
        ask(edit)
        await answer({ id: 'r1', approved: true, optionId: 'hapi:allow_edits' })
        mode = 'plan'
        ask({ ...edit, id: 'r2' })
        await vi.waitFor(() => expect(state().completedRequests?.r2?.status ?? state().requests?.r2).toBeTruthy())
        expect(state().completedRequests?.r2?.status).not.toBe('approved')
    })
})

it('stops using approvals as soon as the session switches to plan mode, even during a turn', async () => {
    let sessionMode = 'default'
    const { ask, answer, state } = setup((session, backend) => new AcpPermissionHandler(
        session, backend, () => 'default', { sessionGrants: grants(), sessionPermissionMode: () => sessionMode }
    ), 'default')
    ask({ ...agyCommand('make test'), id: 'late' })
    sessionMode = 'plan'
    await answer({ id: 'late', approved: true, optionId: 'hapi:allow_same_request' })
    expect(state().completedRequests?.late).toMatchObject({ status: 'denied' })
})

it('follows links before it decides that an edit is inside the working directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'hapi-session-grants-'))
    try {
        const repo = join(root, 'repo')
        mkdirSync(repo)
        mkdirSync(join(root, 'outside'))
        symlinkSync(join(root, 'outside'), join(repo, 'link'))
        symlinkSync(join(root, 'outside', 'missing.txt'), join(repo, 'dangling.txt'))
        symlinkSync(repo, join(root, 'repo-link'))
        const offers = (path: string) =>
            new AcpSessionGrants(repo).option({ ...command, kind: 'edit', rawInput: undefined, paths: [path] }) !== null

        expect(offers('new-folder/a.txt')).toBe(true)
        expect(offers(join(root, 'repo-link', 'a.txt'))).toBe(true)
        expect(offers('link/a.txt')).toBe(false)
        expect(offers('link/../a.txt')).toBe(false)
        expect(offers('dangling.txt')).toBe(false)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})
