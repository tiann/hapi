import { beforeEach, describe, expect, it, vi } from 'vitest'

const stores = vi.hoisted(() => ({
    supportsCursorNewSessionId: vi.fn(async (_opts: { cwd: string }): Promise<boolean> => true),
    cursorTerminalStoreExists: vi.fn((_opts: { chatId: string; cwd: string }): boolean => false),
    cursorTerminalChatDirExists: vi.fn((_opts: { chatId: string; cwd: string }): boolean => false),
    syncCursorChatToTerminal: vi.fn(async (_opts: { chatId: string; cwd: string }) => ({ kind: 'up-to-date' as const }))
}))

vi.mock('./cursorChatStores', async (importOriginal) => ({
    CursorStoreHandoffError: (await importOriginal<typeof import('./cursorChatStores')>()).CursorStoreHandoffError,
    ...stores
}))

const cursorLocalMock = vi.hoisted(() => vi.fn(async (_opts: unknown) => {}))
vi.mock('./cursorLocal', () => ({ cursorLocal: cursorLocalMock }))

import {
    cursorLocalLauncher,
    hasCursorChatSelectionArgs,
    prepareCursorLocalChat,
    recordCursorNewChatIfCreated
} from './cursorLocalLauncher'
import type { CursorSession } from './session'

const CHAT_ID = '5f0c8a3e-2b1d-4c7e-9a10-3e2f1d0c9b8a'
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function makeSession(overrides: Partial<Pick<CursorSession, 'sessionId' | 'cursorArgs' | 'cursorWorktree'>> = {}) {
    return {
        path: '/work/project',
        sessionId: null,
        cursorArgs: undefined,
        cursorWorktree: undefined,
        onSessionFound: vi.fn(),
        onSessionFoundWithProtocol: vi.fn(),
        client: { updateMetadata: vi.fn() },
        ...overrides
    } as unknown as CursorSession & {
        onSessionFound: ReturnType<typeof vi.fn>
        onSessionFoundWithProtocol: ReturnType<typeof vi.fn>
    }
}

describe('prepareCursorLocalChat', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        stores.supportsCursorNewSessionId.mockResolvedValue(true)
        stores.cursorTerminalStoreExists.mockReturnValue(false)
    })

    it('picks a new UUIDv4 for a fresh run without recording it yet', async () => {
        const session = makeSession()

        const plan = await prepareCursorLocalChat(session)

        expect(plan.resumeChatId).toBeNull()
        expect(plan.newChatId).toMatch(UUID_V4)
        expect(stores.supportsCursorNewSessionId).toHaveBeenCalledWith({ cwd: '/work/project' })
        expect(session.onSessionFoundWithProtocol).not.toHaveBeenCalled()
    })

    it('falls back to a plain fresh terminal chat when agent lacks --new-session-id', async () => {
        stores.supportsCursorNewSessionId.mockResolvedValue(false)
        const session = makeSession()

        await expect(prepareCursorLocalChat(session)).resolves.toEqual({ resumeChatId: null, newChatId: null })
        expect(session.onSessionFound).not.toHaveBeenCalled()
    })

    it('brings phone turns into the terminal store before resuming a known chat', async () => {
        const session = makeSession({ sessionId: CHAT_ID })

        await expect(prepareCursorLocalChat(session)).resolves.toEqual({ resumeChatId: CHAT_ID, newChatId: null })
        expect(stores.syncCursorChatToTerminal).toHaveBeenCalledWith({ chatId: CHAT_ID, cwd: '/work/project' })
        expect(session.onSessionFound).toHaveBeenCalledWith(CHAT_ID)
        expect(stores.supportsCursorNewSessionId).not.toHaveBeenCalled()
    })

    it('refuses to resume a known chat whose terminal copy could not be updated', async () => {
        stores.syncCursorChatToTerminal.mockResolvedValueOnce({ kind: 'failed', message: 'ENOSPC: no space left on device' } as never)
        const session = makeSession({ sessionId: CHAT_ID })

        await expect(prepareCursorLocalChat(session)).rejects.toMatchObject({
            name: 'CursorStoreHandoffError',
            message: expect.stringContaining('ENOSPC')
        })
        expect(session.onSessionFound).not.toHaveBeenCalled()
    })

    it.each([true, '', 'feature-branch'] as const)('leaves Cursor-native worktree runs unmanaged (%s)', async (worktree) => {
        const fresh = makeSession({ cursorWorktree: worktree })
        await expect(prepareCursorLocalChat(fresh)).resolves.toEqual({ resumeChatId: null, newChatId: null })
        expect(stores.supportsCursorNewSessionId).not.toHaveBeenCalled()

        const resumed = makeSession({ sessionId: CHAT_ID, cursorWorktree: worktree })
        await expect(prepareCursorLocalChat(resumed)).resolves.toEqual({ resumeChatId: CHAT_ID, newChatId: null })
        expect(stores.syncCursorChatToTerminal).not.toHaveBeenCalled()
    })

    it('does not pick a chat when the user passed their own chat selection to agent', async () => {
        const session = makeSession({ cursorArgs: ['--continue'] })
        await expect(prepareCursorLocalChat(session)).resolves.toEqual({ resumeChatId: null, newChatId: null })
        expect(stores.supportsCursorNewSessionId).not.toHaveBeenCalled()
    })
})

describe('recordCursorNewChatIfCreated', () => {
    beforeEach(() => vi.clearAllMocks())

    it('waits for Cursor to write the store before binding the chat', () => {
        const session = makeSession()
        stores.cursorTerminalStoreExists.mockReturnValue(false)
        expect(recordCursorNewChatIfCreated(session, CHAT_ID)).toBe(false)
        expect(session.onSessionFoundWithProtocol).not.toHaveBeenCalled()

        stores.cursorTerminalStoreExists.mockReturnValue(true)
        expect(recordCursorNewChatIfCreated(session, CHAT_ID)).toBe(true)
        expect(stores.cursorTerminalStoreExists).toHaveBeenCalledWith({ chatId: CHAT_ID, cwd: '/work/project' })
        expect(session.onSessionFoundWithProtocol).toHaveBeenCalledWith(CHAT_ID, 'acp')
    })

    it('starts the replay checkpoint empty so every terminal turn is published on takeover', () => {
        stores.cursorTerminalStoreExists.mockReturnValue(true)
        const session = makeSession()

        recordCursorNewChatIfCreated(session, CHAT_ID)

        const write = vi.mocked(session.client.updateMetadata).mock.calls[0][0]
        expect(write({ path: '/work/project', host: 'h' } as never)).toMatchObject({
            cursorReplayCheckpoint: { chatId: CHAT_ID, turns: 0, userTextHashes: [] }
        })
    })

    it('does not record the same chat twice', () => {
        const session = makeSession({ sessionId: CHAT_ID })
        expect(recordCursorNewChatIfCreated(session, CHAT_ID)).toBe(true)
        expect(stores.cursorTerminalStoreExists).not.toHaveBeenCalled()
        expect(session.onSessionFoundWithProtocol).not.toHaveBeenCalled()
    })
})

describe('hasCursorChatSelectionArgs', () => {
    it.each([
        [['resume'], true],
        [['--resume', CHAT_ID], true],
        [[`--resume=${CHAT_ID}`], true],
        [['--continue'], true],
        [['--new-session-id', CHAT_ID], true],
        [['--model', 'auto'], false],
        [[], false],
        [undefined, false]
    ] as const)('%j → %s', (args, expected) => {
        expect(hasCursorChatSelectionArgs(args as readonly string[] | undefined)).toBe(expected)
    })
})

describe('cursorLocalLauncher', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('reports a failed store copy as a launch failure without starting the terminal UI', async () => {
        stores.syncCursorChatToTerminal.mockResolvedValueOnce({ kind: 'failed', message: 'ENOSPC: no space left on device' } as never)
        const session = {
            ...makeSession({ sessionId: CHAT_ID }),
            queue: { size: () => 0, reset: vi.fn(), setOnMessage: vi.fn() },
            client: { updateMetadata: vi.fn(), rpcHandlerManager: { registerHandler: vi.fn() } },
            startedBy: 'terminal',
            startingMode: 'local',
            getPermissionMode: () => 'default',
            sendAgentMessage: vi.fn(),
            recordLocalLaunchFailure: vi.fn()
        } as unknown as CursorSession & { recordLocalLaunchFailure: ReturnType<typeof vi.fn> }

        await expect(cursorLocalLauncher(session)).resolves.toBe('exit')

        expect(cursorLocalMock).not.toHaveBeenCalled()
        expect(session.recordLocalLaunchFailure).toHaveBeenCalledWith(expect.stringContaining('ENOSPC'), 'exit')
        expect(session.sessionId).toBe(CHAT_ID)
    })
})
