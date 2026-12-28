import { describe, expect, it } from 'bun:test'
import type { MachineHealth, Session } from '@hapi/protocol/types'
import { CONTINUE_MESSAGE_LOCAL_ID_PREFIX, continuePrompt, type Interruption, InterruptedTurnContinuer } from './interruptedTurns'

const MACHINE = 'machine-1'
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness() {
    const state: { now: number; online: boolean; health?: MachineHealth } = { now: 1_000_000, online: true }
    const sessions = new Map<string, Session>()
    const prompts = new Map<string, string[]>()
    const sent: string[] = []
    const texts: string[] = []
    const woken: string[] = []
    let wake = async (sessionId: string): Promise<string | null> => sessionId
    const translations: Array<Promise<void>> = []
    const openedInTerminal = new Map<string, number>()
    const queued = new Set<string>()
    const continuer = new InterruptedTurnContinuer({
        getSession: (sessionId) => sessions.get(sessionId),
        isMachineOnline: () => state.online,
        getMachineHealth: () => state.health,
        openedInTerminalAt: (sessionId) => openedInTerminal.get(sessionId),
        getNewestPromptIds: (sessionId, limit) => (prompts.get(sessionId) ?? []).slice(0, limit),
        hasQueuedMessage: (sessionId) => queued.has(sessionId),
        wake: async (sessionId) => {
            woken.push(sessionId)
            const activeSessionId = await wake(sessionId)
            if (activeSessionId) sessions.get(activeSessionId)!.active = true
            return activeSessionId
        },
        whenTranslated: () => translations.shift(),
        sendMessage: async (sessionId, { text, localId }) => {
            sent.push(sessionId)
            texts.push(text)
            prompts.set(sessionId, [localId, ...prompts.get(sessionId) ?? []])
        },
        now: () => state.now
    })
    return {
        state, sessions, prompts, sent, texts, woken, translations, openedInTerminal, queued,
        setWake: (next: typeof wake) => { wake = next },
        merge: (from: string, to: string) => {
            sessions.set(to, { ...sessions.get(from)!, id: to })
            sessions.delete(from)
            continuer.followMergedSession(from, to)
        },
        cutOff: (id: string, session: Partial<Session> = {}, interruption: Partial<Interruption> = {}) => {
            sessions.set(id, { id, metadata: {}, agentState: null, ...session } as Session)
            continuer.add(id, MACHINE, { process: String(interruption.at ?? state.now), at: state.now, ...interruption })
        },
        tick: async () => { continuer.tick(); await settle() },
        /** The machine reports its memory, and enough ticks pass to start every session that may. */
        readMemory: async (memoryPercent?: number) => {
            state.now += 20_000
            state.health = { collectedAt: state.now, memoryPercent }
            for (let i = 0; i < 4; i++) { continuer.tick(); await settle() }
        }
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
        const at = h.state.now
        h.cutOff('a', {}, { at })
        h.state.now += 1_000
        h.cutOff('a', { lastUserMessageAt: h.state.now }, { at })
        await h.tick()
        expect(h.woken).toEqual([])

        h.state.now += 1_000
        h.cutOff('a', { lastUserMessageAt: h.state.now - 1_000 }, { at })
        await h.tick()
        expect(h.woken).toEqual([])
    })

    it('leaves a turn alone that was cut off more than a day ago', async () => {
        const h = harness()
        h.state.online = false
        h.cutOff('a', {}, { at: h.state.now - 22 * 60 * 60_000 })
        h.cutOff('b', {}, { at: h.state.now - 23 * 60 * 60_000 })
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

    it('starts over with a session that is killed, and opened by a person, while prompts are being translated for it', async () => {
        const h = harness()
        let finish!: () => void
        h.setWake(async (id) => {
            h.translations.push(new Promise((resolve) => { finish = resolve }))
            return id
        })
        h.cutOff('a')
        await h.tick()
        h.setWake(async (id) => id)
        h.state.now += 1_000
        h.cutOff('a', { active: true }, { killed: true })
        finish()
        await settle()
        expect(h.sent).toEqual([])

        await h.readMemory(50)
        expect(h.woken).toEqual(['a', 'a'])
        expect(h.texts).toEqual([continuePrompt({ killed: true })])
    })

    it('tries again if the session has ended by the time the prompts are translated', async () => {
        const h = harness()
        h.setWake(async (id) => {
            h.translations.push(settle().then(() => { h.sessions.get(id)!.active = false }))
            return id
        })
        h.cutOff('a')
        await h.tick()
        await settle()
        expect(h.sent).toEqual([])

        h.setWake(async (id) => id)
        h.state.now += 15_000
        await h.tick()
        expect(h.woken).toEqual(['a', 'a'])
        expect(h.sent).toEqual(['a'])
    })

    it.each([
        { queued: true, takenAt: 'later' },
        { queued: true, takenAt: 'while it starts' },
        { queued: false, takenAt: 'later' }
    ])('does not send another message to a session that has yet to take the last one (nothing else to do: $queued, takes it $takenAt)', async ({ queued, takenAt }) => {
        const h = harness()
        h.setWake(async (id) => {
            if (takenAt === 'while it starts') h.queued.delete(id)
            return id
        })
        h.queued.add('a')
        h.cutOff('a', {}, { queued })
        await h.tick()
        h.state.now += 60_000
        await h.tick()
        expect(h.woken).toEqual(['a'])
        expect(h.sent).toEqual([])
    })

    it('leaves a session closed if somebody cancelled the message that it had yet to take', async () => {
        const h = harness()
        h.cutOff('a', {}, { queued: true })
        await h.tick()
        h.state.now += 60_000
        await h.tick()
        expect(h.woken).toEqual([])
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

    it('gives up after five processes in a row that died before they did anything', async () => {
        const h = harness()
        const at = h.state.now
        const cutOffAgain = () => h.cutOff('a', {}, { at, process: `process ${h.woken.length}` })
        h.setWake(async () => {
            // Fails instead of going on for ever.
            if (h.woken.length < 10) cutOffAgain()
            return null
        })
        h.cutOff('a')
        for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 5_000) {
            await h.tick()
            h.state.now += 5_000
        }
        cutOffAgain()
        await h.tick()
        expect(h.woken).toHaveLength(5)
    })

    it('waits for free memory once the process that it started after a restart is killed', async () => {
        const h = harness()
        const at = h.state.now
        await h.readMemory(95)
        h.setWake(async () => {
            h.cutOff('a', {}, { at, process: 'started again', killed: true })
            return null
        })
        h.cutOff('a', {}, { at })
        await h.tick()
        expect(h.woken).toHaveLength(1)

        h.setWake(async (id) => id)
        await h.readMemory(95)
        expect(h.woken).toHaveLength(1)
        await h.readMemory(50)
        expect(h.sent).toEqual(['a'])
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

    it('stops after three starts in a row that did not get a session to take the message', async () => {
        const h = harness()
        const messageAt = h.state.now
        const restart = async (interruption: Partial<Interruption> = {}) => {
            h.state.now += 60_000
            const report = { at: messageAt, process: String(h.state.now), queued: true, ...interruption }
            h.cutOff('a', {}, report)
            h.cutOff('a', {}, report)
            await h.tick()
            h.cutOff('a', {}, report)
            await h.tick()
        }
        await restart({ queued: false })
        h.queued.add('a')
        for (let restarts = 0; restarts < 4; restarts += 1) await restart()
        expect(h.woken).toHaveLength(3)

        h.queued.delete('a')
        await restart({ queued: false })
        expect(h.woken).toHaveLength(4)
        expect(h.sent).toHaveLength(2)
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
        h.cutOff('b', session, { waiting: true })
        await h.tick()
        expect(h.woken).toHaveLength(0)
    })

    it.each(['waiting', 'pending'])('continues a session that only reported that it is %s', async (status) => {
        const h = harness()
        const session = { lastNotify: { status, at: 999_000, note: null } }
        h.cutOff('a', session)
        h.cutOff('b', session, { waiting: true })
        await h.tick()
        expect(h.sent).toEqual(['a', 'b'])
    })

    it('tells the agent what cut it off, and from what', async () => {
        const h = harness()
        h.cutOff('a')
        h.cutOff('b', {}, { waiting: true })
        h.cutOff('c', {}, { killed: true })
        h.cutOff('d', {}, { waiting: true, killed: true })
        for (let i = 0; i < 3; i++) await h.readMemory(50)
        expect(h.texts).toEqual([
            '[hapi] This session was cut off mid-turn when its machine restarted. Commands and background tasks you had running are gone. Check what was already done, then continue.',
            '[hapi] This session was waiting for something when its machine restarted. Commands and background tasks you had running are gone. Check what you were waiting for, then continue or start waiting for it again.',
            '[hapi] This session was cut off mid-turn when its process was killed, possibly because the machine ran out of memory. Commands and background tasks you had running are gone. Check what was already done, then continue.',
            '[hapi] This session was waiting for something when its process was killed, possibly because the machine ran out of memory. Commands and background tasks you had running are gone. Check what you were waiting for, then continue or start waiting for it again.'
        ])
    })

    it('holds back a killed session until its machine has free memory', async () => {
        const h = harness()
        await h.readMemory(10)
        h.cutOff('killed', {}, { killed: true })
        h.cutOff('restarted')
        await h.tick()
        expect(h.sent).toEqual(['restarted'])

        for (let i = 0; i < 30; i++) await h.readMemory(i % 2 ? 90 : undefined)
        expect(h.sent).toEqual(['restarted'])

        await h.readMemory(89)
        expect(h.sent).toEqual(['restarted', 'killed'])
    })

    it('does not hold a killed session back again when the report of it is repeated', async () => {
        const h = harness()
        const interruption = { at: h.state.now, killed: true }
        h.cutOff('a', {}, interruption)
        h.state.health = { collectedAt: h.state.now, memoryPercent: 50 }
        h.cutOff('a', {}, interruption)
        await h.tick()
        expect(h.sent).toEqual(['a'])
    })

    it('waits for another memory reading after each killed session that it starts', async () => {
        const h = harness()
        h.cutOff('a', {}, { killed: true })
        h.cutOff('picked up by somebody', { lastUserMessageAt: h.state.now + 1 }, { killed: true })
        h.cutOff('b', {}, { killed: true })
        h.cutOff('c', {}, { killed: true })
        await h.readMemory(80)
        expect(h.sent).toEqual(['a'])
        await h.readMemory(95)
        expect(h.sent).toEqual(['a'])
        await h.readMemory(80)
        expect(h.sent).toEqual(['a', 'b'])
        await h.readMemory(80)
        expect(h.sent).toEqual(['a', 'b', 'c'])
    })

    it.each([
        { outcome: 'started', wakes: 'a' },
        { outcome: 'failed', wakes: null }
    ])('does not count a memory reading from before a start has $outcome', async ({ wakes }) => {
        const h = harness()
        let finish!: (sessionId: string | null) => void
        h.setWake(() => new Promise((resolve) => { finish = resolve }))
        h.cutOff('a', {}, { killed: true })
        h.cutOff('b', {}, { killed: true })
        await h.readMemory(80)
        await h.readMemory(80)
        expect(h.woken).toEqual(['a'])

        finish(wakes)
        await settle()
        await h.tick()
        expect(h.woken).toEqual(['a'])
        await h.readMemory(80)
        expect(h.woken[1]).toBe(wakes ? 'b' : 'a')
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
