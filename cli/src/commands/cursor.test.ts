import { describe, expect, it, vi } from 'vitest'
import type { LocalResumeTarget, ResumableSession } from '@hapi/protocol'
import { applyCursorResumeIdentity, parseCursorCommandArgs, type CursorResumeIdentityDeps } from './cursor'

describe('parseCursorCommandArgs', () => {
    it('accepts --mode autoReview', () => {
        expect(parseCursorCommandArgs(['--mode', 'autoReview']).permissionMode).toBe('autoReview')
    })

    it('accepts all Cursor permission modes via --mode', () => {
        for (const mode of ['default', 'plan', 'ask', 'debug', 'autoReview', 'yolo'] as const) {
            expect(parseCursorCommandArgs(['--mode', mode]).permissionMode).toBe(mode)
        }
    })

    it('rejects invalid --mode values', () => {
        expect(() => parseCursorCommandArgs(['--mode', 'not-a-mode'])).toThrow('Invalid --mode value')
        expect(() => parseCursorCommandArgs(['--mode'])).toThrow('Invalid --mode value')
    })

    it('accepts --auto-review shorthand', () => {
        expect(parseCursorCommandArgs(['--auto-review']).permissionMode).toBe('autoReview')
    })

    it('does not let --auto-review override an earlier --mode', () => {
        expect(
            parseCursorCommandArgs(['--mode', 'plan', '--auto-review']).permissionMode
        ).toBe('plan')
    })

    it('parses --cursor-worktree and --cursor-add-dir', () => {
        const opts = parseCursorCommandArgs([
            '--cursor-worktree',
            'feature-x',
            '--cursor-add-dir',
            '../shared'
        ])
        expect(opts.cursorWorktree).toBe('feature-x')
        expect(opts.cursorAddDirs).toEqual(['../shared'])
    })
})

describe('applyCursorResumeIdentity', () => {
    const CHAT_ID = '5f0c8a3e-2b1d-4c7e-9a10-3e2f1d0c9b8a'

    function owner(overrides: Partial<ResumableSession> = {}): ResumableSession {
        return {
            sessionId: 'hapi-1',
            flavor: 'cursor',
            directory: '/work/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: CHAT_ID,
            updatedAt: 10,
            permissionMode: 'plan',
            model: 'composer-2',
            ...overrides
        }
    }

    function deps(sessions: ResumableSession[], prepare?: (target: LocalResumeTarget) => Promise<void>) {
        const calls: string[] = []
        const value: CursorResumeIdentityDeps = {
            machineId: 'machine-1',
            listResumableSessions: vi.fn(async () => sessions),
            getLocalResumeTarget: vi.fn(async (sessionId: string) => {
                const found = sessions.find((session) => session.sessionId === sessionId)!
                calls.push(`target:${sessionId}`)
                return found
            }),
            prepareLocalResume: vi.fn(async (target: LocalResumeTarget) => {
                calls.push(`prepare:${target.sessionId}`)
                await prepare?.(target)
            })
        }
        return { value, calls }
    }

    it('hands an ACP-owned chat over to this terminal before reopening its HAPI session', async () => {
        const options = parseCursorCommandArgs(['resume', CHAT_ID])
        const { value, calls } = deps([
            owner({ sessionId: 'hapi-old', active: false, updatedAt: 50 }),
            owner({ sessionId: 'hapi-live', active: true, updatedAt: 5 })
        ])

        await applyCursorResumeIdentity(options, value)

        expect(value.listResumableSessions).toHaveBeenCalledWith('machine-1')
        expect(calls).toEqual(['target:hapi-live', 'prepare:hapi-live'])
        expect(options).toMatchObject({
            resumeSessionId: CHAT_ID,
            existingSessionId: 'hapi-live',
            workingDirectory: '/work/project',
            permissionMode: 'plan',
            model: 'composer-2'
        })
    })

    it('refuses before any copy when the handoff is rejected', async () => {
        const options = parseCursorCommandArgs(['resume', CHAT_ID])
        const { value } = deps([owner({ controlledByUser: true })], async () => {
            throw new Error('Session is already controlled by a local terminal (/sessions/hapi-1)')
        })

        await expect(applyCursorResumeIdentity(options, value)).rejects.toThrow('already controlled by a local terminal')
        expect(options.existingSessionId).toBeUndefined()
    })

    it('starts a new HAPI session when no HAPI session owns the chat', async () => {
        const options = parseCursorCommandArgs(['--resume', CHAT_ID])
        const { value } = deps([
            owner({ agentSessionId: 'another-chat' }),
            owner({ sessionId: 'hapi-claude', flavor: 'claude' })
        ])

        await applyCursorResumeIdentity(options, value)

        expect(value.prepareLocalResume).not.toHaveBeenCalled()
        expect(options.existingSessionId).toBeUndefined()
    })

    it('keeps explicit flags and leaves runner spawns and reopen runs alone', async () => {
        const explicit = parseCursorCommandArgs(['resume', CHAT_ID, '--mode', 'ask', '--model', 'gpt-5'])
        const { value } = deps([owner()])
        await applyCursorResumeIdentity(explicit, value)
        expect(explicit).toMatchObject({ permissionMode: 'ask', model: 'gpt-5', existingSessionId: 'hapi-1' })

        for (const args of [
            ['resume', CHAT_ID, '--started-by', 'runner'],
            ['resume', CHAT_ID, '--existing-session-id', 'hapi-9'],
            ['resume', CHAT_ID, '--hapi-session-id', 'hapi-reserved']
        ]) {
            const options = parseCursorCommandArgs(args)
            const skipped = deps([owner()])
            await applyCursorResumeIdentity(options, skipped.value)
            expect(skipped.value.listResumableSessions).not.toHaveBeenCalled()
        }
    })
})
