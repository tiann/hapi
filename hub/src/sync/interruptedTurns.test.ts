import { describe, expect, it } from 'bun:test'
import type { Session } from '@hapi/protocol/types'
import { CONTINUE_MESSAGE_LOCAL_ID_PREFIX, InterruptedTurnContinuer } from './interruptedTurns'

const MACHINE = 'machine-1'
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness() {
    const state = { now: 1_000_000, online: true }
    const sessions = new Map<string, Session>()
    const prompts = new Map<string, string[]>()
    const sent: string[] = []
    const woken: string[] = []
    let wake = async (sessionId: string): Promise<string | null> => sessionId
    const translations: Array<Promise<void>> = []
    const openedInTerminal = new Map<string, number>()
    const continuer = new InterruptedTurnContinuer({
        getSession: (sessionId) => sessions.get(sessionId),
        isMachineOnline: () => state.online,
        openedInTerminalAt: (sessionId) => openedInTerminal.get(sessionId),
        getNewestPromptIds: (sessionId, limit) => (prompts.get(sessionId) ?? []).slice(0, limit),
        wake: (sessionId) => { woken.push(sessionId); return wake(sessionId) },
        whenTranslated: () => translations.shift(),
        sendMessage: async (sessionId, { localId }) => {
            sent.push(sessionId)
            prompts.set(sessionId, [localId, ...prompts.get(sessionId) ?? []])
        },
        now: () => state.now
    })
    return {
        state, sessions, prompts, sent, woken, translations, openedInTerminal,
        setWake: (next: typeof wake) => { wake = next },
        merge: (from: string, to: string) => {
            sessions.set(to, { ...sessions.get(from)!, id: to })
            sessions.delete(from)
            continuer.followMergedSession(from, to)
        },
        cutOff: (id: string, session: Partial<Session> = {}, interruptedAt = state.now) => {
            sessions.set(id, { id, metadata: {}, agentState: null, ...session } as Session)
            continuer.add(id, MACHINE, interruptedAt)
        },
        tick: async () => { continuer.tick(); await settle() }
    }
}

describe('InterruptedTurnContinuer', () => {
    it('reopens one session at a time per machine', async () => {
        const h = harness()
        const started: Array<(id: string) => void> = []
        h.setWake(() => new Promise((resolve) => started.push(resolve)))
        h.cutOff('a')
        h.cutOff('b')
        await h.tick()
        await h.tick()
        expect(h.woken).toEqual(['a'])

        started[0]!('a')
        await settle()
        expect(h.sent).toEqual(['a'])
        expect(h.woken).toEqual(['a', 'b'])
    })

    it('posts once into the session a resume merged it into', async () => {
        const h = harness()
        h.setWake(async (id) => { h.merge(id, 'merged'); return 'merged' })
        h.cutOff('a')
        await h.tick()
        await h.tick()
        expect(h.sent).toEqual(['merged'])
    })

    it('follows a session that is merged into another one', async () => {
        const h = harness()
        h.cutOff('a')
        h.merge('a', 'b')
        await h.tick()
        expect(h.woken).toEqual(['b'])
        expect(h.sent).toEqual(['b'])
    })

    it('sends one prompt to a session that was reported twice or absorbed another one', async () => {
        const h = harness()
        h.cutOff('a')
        h.cutOff('b')
        h.cutOff('b')
        h.merge('a', 'b')
        await h.tick()
        await h.tick()
        expect(h.sent).toEqual(['b'])
    })

    it('leaves a session alone that got a prompt between two reports of the same turn', async () => {
        const h = harness()
        const interruptedAt = h.state.now
        h.cutOff('a', {}, interruptedAt)
        h.state.now += 1_000
        h.cutOff('a', { lastUserMessageAt: h.state.now }, interruptedAt)
        await h.tick()
        expect(h.woken).toEqual([])

        h.state.now += 1_000
        h.cutOff('a', { lastUserMessageAt: h.state.now - 1_000 }, interruptedAt)
        await h.tick()
        expect(h.woken).toEqual([])
    })

    it('leaves a turn alone that was cut off more than a day ago', async () => {
        const h = harness()
        h.state.online = false
        h.cutOff('a', {}, h.state.now - 22 * 60 * 60_000)
        h.cutOff('b', {}, h.state.now - 23 * 60 * 60_000)
        h.state.now += 90 * 60_000
        h.state.online = true
        await h.tick()
        expect(h.sent).toEqual(['a'])
    })

    it.each([
        { isPrompted: true },
        { isPrompted: false }
    ])('continues once if a newer turn was cut off while the one before was still waiting (prompt in between: $isPrompted)', async ({ isPrompted }) => {
        const h = harness()
        h.state.online = false
        h.cutOff('a')
        h.state.now += 60_000
        h.cutOff('a', isPrompted ? { lastUserMessageAt: h.state.now - 1 } : {})
        h.state.online = true
        await h.tick()
        expect(h.sent).toEqual(['a'])
    })

    it.each([
        { translations: 0, prompt: 'a prompt' },
        { translations: 1, prompt: 'a prompt that is still being translated' },
        { translations: 2, prompt: 'a prompt that has to wait for the translation of another one' }
    ])('stays quiet when somebody sent $prompt while the session was starting', async ({ translations }) => {
        const h = harness()
        h.setWake(async (id) => {
            const storePrompt = () => { h.sessions.get(id)!.lastUserMessageAt = h.state.now + 1 }
            if (translations === 0) storePrompt()
            for (let left = translations; left > 0; left -= 1) {
                h.translations.push(settle().then(() => { if (left === 1) storePrompt() }))
            }
            return id
        })
        h.cutOff('a')
        await h.tick()
        await h.tick()
        expect(h.woken).toEqual(['a'])
        expect(h.sent).toHaveLength(0)
    })

    it('waits for prompts that are being translated, and leaves the session alone if one is newer', async () => {
        const h = harness()
        const cutOffWhileTranslating = async (sentAt: number) => {
            h.cutOff('a')
            let finish!: () => void
            h.translations.push(new Promise((resolve) => { finish = resolve }))
            await h.tick()
            const sentEarly = h.sent.length
            h.sessions.get('a')!.lastUserMessageAt = sentAt
            finish()
            await settle()
            return h.sent.length - sentEarly
        }
        expect(await cutOffWhileTranslating(h.state.now - 1)).toBe(1)
        h.state.now += 60_000
        expect(await cutOffWhileTranslating(h.state.now + 1)).toBe(0)
        expect(h.woken).toEqual(['a', 'a'])
        expect(h.sent).toEqual(['a'])
    })

    it('leaves a session alone that a terminal went on to open after it was cut off', async () => {
        const h = harness()
        h.openedInTerminal.set('a', h.state.now - 1)
        h.openedInTerminal.set('b', h.state.now)
        h.cutOff('a')
        h.cutOff('b')
        await h.tick()
        h.state.now += 10 * 60_000
        await h.tick()
        expect(h.woken).toEqual(['a'])
    })

    it('waits for the machine, retries with a growing delay, then gives up', async () => {
        const h = harness()
        h.setWake(async () => null)
        h.state.online = false
        h.cutOff('a')
        await h.tick()
        expect(h.woken).toHaveLength(0)

        h.state.online = true
        for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 5_000) {
            await h.tick()
            h.state.now += 5_000
        }
        expect(h.woken).toHaveLength(5)
        expect(h.sent).toHaveLength(0)
    })

    it('stops after three restarts in a row without another prompt', async () => {
        const h = harness()
        const restart = async () => {
            h.state.now += 60_000
            h.cutOff('a')
            await h.tick()
        }
        for (let restarts = 0; restarts < 5; restarts += 1) await restart()
        expect(h.sent).toHaveLength(3)
        expect(h.prompts.get('a')!.every((id) => id.startsWith(CONTINUE_MESSAGE_LOCAL_ID_PREFIX))).toBe(true)

        h.prompts.get('a')!.unshift('from-the-user')
        await restart()
        expect(h.sent).toHaveLength(4)
    })

    it.each<[string, Partial<Session>]>([
        ['is archived', { metadata: { lifecycleState: 'archived' } as Session['metadata'] }],
        ['got a prompt since', { lastUserMessageAt: 1_000_001 }],
        ['is used from a terminal', { agentState: { controlledByUser: true } }],
        ['runs in a terminal', { agentState: { startingMode: 'pty' } }],
        ['waits for an answer', { agentState: { requests: { r1: { tool: 'AskUserQuestion', arguments: {} } } } }],
        ['reported that it needs somebody', { lastNotify: { status: 'needs_decision', at: 999_000, note: null } }]
    ])('leaves a session alone that %s', async (_reason, session) => {
        const h = harness()
        h.cutOff('a', session)
        await h.tick()
        expect(h.woken).toHaveLength(0)
    })

    it.each<[string, Partial<Session>]>([
        ['reported progress', { lastNotify: { status: 'in_progress', at: 999_000, note: null } }],
        ['reported a blocker that was dismissed', {
            lastNotify: { status: 'blocked', at: 999_000, note: null },
            blockedAck: { at: 999_500, reason: 'solved', keys: ['notify:999000'] }
        }]
    ])('continues a session that %s', async (_reason, session) => {
        const h = harness()
        h.cutOff('a', session)
        await h.tick()
        expect(h.sent).toEqual(['a'])
    })
})
