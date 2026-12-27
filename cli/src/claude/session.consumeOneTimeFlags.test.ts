import { describe, expect, it } from 'vitest'
import { Session } from './session'

function makeSession(claudeArgs: string[] | undefined): Session {
    return new Session({
        api: {} as never,
        client: {
            updateMetadata() {},
            keepAlive() {},
            emitMessagesConsumed() {}
        } as never,
        path: '/tmp',
        logPath: '/tmp/test.log',
        sessionId: null,
        claudeArgs,
        mcpServers: {},
        messageQueue: { onBatchConsumed: null } as never,
        onModeChange: () => {},
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hooks.json'
    })
}

describe('Session.consumeOneTimeFlags', () => {
    it('consumes --resume and --fork-session together', () => {
        const session = makeSession(['--resume', 'claude-source-id', '--fork-session', '--permission-mode', 'default'])
        session.consumeOneTimeFlags()
        expect(session.claudeArgs).toEqual(['--permission-mode', 'default'])
    })

    it('consumes -r and --resume= aliases with their session ids', () => {
        const dashed = makeSession(['-r', 'aaaaaaaa-1111-4111-8111-111111111111', '--permission-mode', 'default'])
        dashed.consumeOneTimeFlags()
        expect(dashed.claudeArgs).toEqual(['--permission-mode', 'default'])

        const equals = makeSession(['--resume=bbbbbbbb-2222-4222-8222-222222222222', '--permission-mode', 'default'])
        equals.consumeOneTimeFlags()
        expect(equals.claudeArgs).toEqual(['--permission-mode', 'default'])
    })

    it('consumes a lone --fork-session flag', () => {
        const session = makeSession(['--fork-session'])
        session.consumeOneTimeFlags()
        expect(session.claudeArgs).toBeUndefined()
    })

    it('leaves unrelated args alone', () => {
        const session = makeSession(['--permission-mode', 'acceptEdits'])
        session.consumeOneTimeFlags()
        expect(session.claudeArgs).toEqual(['--permission-mode', 'acceptEdits'])
    })

    it('leaves the rewind boundary flag for the spawn-time derivation', () => {
        // The boundary is never managed through this buffer: spawns derive it
        // fresh from the durable rewind intent (deriveSpawnArgs), and a stale
        // flag left on claudeArgs is filtered out at every spawn. The one-shot
        // consumption here covers --resume/--fork-session only.
        const session = makeSession(['--resume-session-at', 'boundary-uuid', '--permission-mode', 'default'])
        session.consumeOneTimeFlags()
        expect(session.claudeArgs).toEqual(['--resume-session-at', 'boundary-uuid', '--permission-mode', 'default'])
    })

    it('consumes startupResumeSessionAt when consumeOneTimeFlags runs even with undefined claudeArgs', () => {
        const session = makeSession(undefined)
        ;(session as { startupResumeSessionAt?: string }).startupResumeSessionAt = 'user-boundary'
        session.consumeOneTimeFlags()
        expect((session as { startupResumeSessionAt?: string }).startupResumeSessionAt).toBeUndefined()
    })

    it('consumes startupResumeSessionAt directly without stripping claudeArgs', () => {
        const session = makeSession(['--permission-mode', 'acceptEdits'])
        ;(session as { startupResumeSessionAt?: string }).startupResumeSessionAt = 'user-boundary'
        ;(session as { consumeStartupResumeSessionAt?: () => void }).consumeStartupResumeSessionAt?.()
        expect((session as { startupResumeSessionAt?: string }).startupResumeSessionAt).toBeUndefined()
        expect(session.claudeArgs).toEqual(['--permission-mode', 'acceptEdits'])
    })
})
