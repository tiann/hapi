import { describe, expect, it } from 'vitest'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import type { ChatBlock } from '@/chat/types'
import { resolveAssistantForkPoints } from '@/lib/assistant-fork-points'
import { buildVisibleChatBlocks } from '@/chat/toolGroups'
import { deriveDshHistoryPoints, isDshHistoricalForkMachine } from '@/lib/dshFork'

function userText(id: string, localId: string | null, invoked: boolean): ChatBlock {
    return { kind: 'user-text', id, localId, createdAt: 1, text: `text ${id}`,
        invokedAt: invoked ? 2 : null }
}

function agentText(id: string, text = 'answer'): ChatBlock {
    return { kind: 'agent-text', id, localId: null, createdAt: 3, text }
}

function machine(id: string, active: boolean, capabilities?: string[]) {
    return { id, active, metadata: capabilities ? { capabilities } : null }
}

describe('isDshHistoricalForkMachine', () => {
    const cap = MACHINE_CAPABILITIES.DshHistoricalFork
    const facts = { flavor: 'dsh' as const, machineId: 'm1', dshSessionId: 'dsh-1' }

    it('opens the entry for a dsh session whose machine is online with the capability', () => {
        expect(isDshHistoricalForkMachine(facts, [machine('m1', true, [cap])])).toBe(true)
    })

    it('stays hidden for other flavors or sessions without a native dsh id', () => {
        expect(isDshHistoricalForkMachine({ ...facts, flavor: 'codex' }, [machine('m1', true, [cap])])).toBe(false)
        expect(isDshHistoricalForkMachine({ ...facts, dshSessionId: null }, [machine('m1', true, [cap])])).toBe(false)
        expect(isDshHistoricalForkMachine({ ...facts, machineId: null }, [machine('m1', true, [cap])])).toBe(false)
        expect(isDshHistoricalForkMachine(null, [machine('m1', true, [cap])])).toBe(false)
    })

    it('stays hidden while the machine is offline or is another machine', () => {
        expect(isDshHistoricalForkMachine(facts, [machine('m1', false, [cap])])).toBe(false)
        expect(isDshHistoricalForkMachine(facts, [machine('m2', true, [cap])])).toBe(false)
        expect(isDshHistoricalForkMachine(facts, [])).toBe(false)
    })

    it('stays hidden for an older runner without the capability flag', () => {
        expect(isDshHistoricalForkMachine(facts, [machine('m1', true)])).toBe(false)
        expect(isDshHistoricalForkMachine(facts, [machine('m1', true, ['other-capability'])])).toBe(false)
        expect(isDshHistoricalForkMachine(facts, [machine('m1', true, [])])).toBe(false)
    })
})

describe('deriveDshHistoryPoints', () => {
    const options = { hasMoreMessages: false }

    it('anchors every invoked user with a completed round before it, excluding the first turn', () => {
        const blocks: ChatBlock[] = [
            userText('u1', 'u1-local', true),
            agentText('a1'),
            userText('u2', 'u2-local', true),
            agentText('a2'),
            userText('u3', 'u3-local', true),
        ]
        expect(deriveDshHistoryPoints(blocks, options)).toEqual({ 'u2-local': true, 'u3-local': true })
    })

    it('never anchors the first turn even when more turns follow', () => {
        const blocks: ChatBlock[] = [userText('u1', 'u1-local', true), agentText('a1')]
        expect(deriveDshHistoryPoints(blocks, options)).toBeNull()
    })

    it('does not count a round without assistant text as completed', () => {
        const blocks: ChatBlock[] = [
            userText('u1', 'u1-local', true),
            agentText('a1', '   '),
            userText('u2', 'u2-local', true),
            agentText('a2'),
            userText('u3', 'u3-local', true),
        ]
        expect(deriveDshHistoryPoints(blocks, options)).toEqual({ 'u3-local': true })
    })

    it('ignores queued or failed user rows as anchors and as round starts', () => {
        const blocks: ChatBlock[] = [
            userText('u1', 'u1-local', true),
            agentText('a1'),
            userText('q1', 'q1-local', false),
            userText('u2', 'u2-local', true),
            agentText('a2'),
            userText('u3', 'u3-local', true),
        ]
        expect(deriveDshHistoryPoints(blocks, options)).toEqual({ 'u2-local': true, 'u3-local': true })
    })

    it('ignores user rows without a localId', () => {
        const blocks: ChatBlock[] = [
            userText('u1', 'u1-local', true),
            agentText('a1'),
            userText('u2', null, true),
            agentText('a2'),
            userText('u3', 'u3-local', true),
        ]
        expect(deriveDshHistoryPoints(blocks, options)).toEqual({ 'u3-local': true })
    })

    it('feeds the assistant-row mapping: an assistant card resolves to the next user localId', () => {
        const blocks: ChatBlock[] = [
            userText('u1', 'u1-local', true),
            agentText('a1'),
            agentText('a1b'),
            userText('u2', 'u2-local', true),
            agentText('a2'),
            userText('u3', 'u3-local', true),
        ]
        const points = deriveDshHistoryPoints(blocks, options)
        expect(points).toEqual({ 'u2-local': true, 'u3-local': true })
        // The first assistant card of round 1 maps to the u2 anchor: fork
        // before u2 keeps the complete round-1 reply; the round-2 assistant
        // maps to u3. No mapping is invented for the last round (its next
        // user is not loaded / does not exist).
        const mapping = resolveAssistantForkPoints(buildVisibleChatBlocks([...blocks], options), points ?? undefined)
        expect(mapping.get('agent-text:a1')).toBe('u2-local')
        expect(mapping.get('agent-text:a2')).toBe('u3-local')
        expect(mapping.size).toBe(2)
    })

    it('does not bridge an assistant run across a CLI boundary to a later user', () => {
        const cliOutput: ChatBlock = { kind: 'cli-output', id: 'c1', localId: null, createdAt: 4, text: 'out', source: 'user' }
        const blocks: ChatBlock[] = [
            userText('u1', 'u1-local', true),
            agentText('a1'),
            cliOutput,
            userText('u2', 'u2-local', true),
            agentText('a2'),
        ]
        const points = deriveDshHistoryPoints(blocks, options)
        expect(points).toEqual({ 'u2-local': true })
        const mapping = resolveAssistantForkPoints(buildVisibleChatBlocks([...blocks], options), points ?? undefined)
        expect(mapping.size).toBe(0)
    })
})
