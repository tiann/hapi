import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard'
import { buildGrokLocalArgs, grokLocal } from './grokLocal'

vi.mock('@/utils/spawnWithTerminalGuard', () => ({ spawnWithTerminalGuard: vi.fn() }))

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')

afterEach(() => {
    vi.clearAllMocks()
    if (originalPlatformDescriptor) {
        Object.defineProperty(process, 'platform', originalPlatformDescriptor)
    }
})

function setWindowsPlatform(): void {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
}

describe('buildGrokLocalArgs', () => {
    it('uses a caller-supplied id for a new native session', () => {
        expect(buildGrokLocalArgs({
            sessionId: '11111111-1111-4111-8111-111111111111',
            resume: false
        })).toEqual([
            '--session-id', '11111111-1111-4111-8111-111111111111'
        ])
    })

    it('resumes with low effort and plan mode using official Grok flags', () => {
        expect(buildGrokLocalArgs({
            sessionId: 'grok-session-1',
            resume: true,
            model: 'grok-4.5',
            effort: 'low',
            permissionMode: 'plan'
        })).toEqual([
            '--resume', 'grok-session-1',
            '--model', 'grok-4.5',
            '--reasoning-effort', 'low',
            '--permission-mode', 'plan'
        ])
    })

    it.each([
        ['plan', '--plan'],
        ['bypassPermissions', '--always-approve']
    ] as const)('uses unified effort and permission flags for %s', (permissionMode, flag) => {
        expect(buildGrokLocalArgs({
            runtime: { kind: 'unified', command: 'grok' },
            sessionId: 'grok-session-1',
            resume: true,
            effort: 'low',
            permissionMode
        })).toEqual(['--resume', 'grok-session-1', '--effort', 'low', flag])
    })

    it('reports unavailable Auto mode before unified terminal launch', async () => {
        await expect(grokLocal({
            runtime: { kind: 'unified', command: 'agent' },
            path: '/tmp/project',
            abort: new AbortController().signal,
            sessionId: 'grok-session-1',
            resume: false,
            permissionMode: 'auto'
        })).rejects.toThrow('Auto permission mode is unavailable')
        expect(spawnWithTerminalGuard).not.toHaveBeenCalled()
    })

    it('starts the TUI through the resolved unified alias in the session directory', async () => {
        await grokLocal({
            runtime: { kind: 'unified', command: 'agent' },
            path: '/tmp/project',
            abort: new AbortController().signal,
            sessionId: 'grok-session-1',
            resume: false
        })

        expect(spawnWithTerminalGuard).toHaveBeenCalledWith(expect.objectContaining({
            command: 'agent',
            cwd: '/tmp/project',
            args: ['--session-id', 'grok-session-1']
        }))
    })

    it('rejects shell metacharacters in dynamic Windows arguments', () => {
        setWindowsPlatform()

        expect(() => buildGrokLocalArgs({
            sessionId: 'session&whoami',
            resume: true
        })).toThrow('Invalid sessionId')
        expect(() => buildGrokLocalArgs({
            sessionId: 'session-1',
            resume: true,
            model: 'grok|whoami'
        })).toThrow('Invalid model')
        expect(() => buildGrokLocalArgs({
            sessionId: 'session-1',
            resume: true,
            effort: 'low%PATH%'
        })).toThrow('Invalid effort')
    })
})
