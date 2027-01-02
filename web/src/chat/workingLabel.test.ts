import { describe, expect, it } from 'vitest'
import type { ChatBlock, NormalizedMessage } from '@/chat/types'
import { getThinkingTitle, isTitlesOnly } from './thinkingTitle'
import { getWorkingLabel } from './workingLabel'

const base = { localId: null, createdAt: 10, invokedAt: 10 }
const oldReply = { ...base, kind: 'agent-text', id: 'o', text: 'earlier', createdAt: 1, invokedAt: 1 } as ChatBlock
const prompt = { ...base, kind: 'user-text', id: 'u', text: 'go' } as ChatBlock
const queued = { ...base, kind: 'user-text', id: 'q', text: 'next', invokedAt: null } as ChatBlock
const reasoning = { ...base, kind: 'agent-reasoning', id: 'r', text: 'hm' } as ChatBlock
const text = { ...base, kind: 'agent-text', id: 't', text: 'ok' } as ChatBlock
const tool = (state: 'running' | 'completed', id: string) => ({
    ...base,
    kind: 'tool-call',
    id,
    children: [],
    tool: { id, name: 'Bash', state, input: { command: 'sleep 8', description: '' }, description: null, nativeTitle: 'Wait a bit' }
}) as unknown as ChatBlock

function label(flavor: string, blocks: ChatBlock[] = [prompt], model: string | null = null, hubStartedAt: number | null = 5, startedAt = hubStartedAt, thinkingTitle: string | null = null) {
    return getWorkingLabel({ flavor, model, blocks, thinkingTitle, metadata: null, hubStartedAt, startedAt, wordSeed: 7 })
}

describe('getWorkingLabel', () => {
    it('keeps one Claude word for a turn, and only for Claude', () => {
        const word = label('claude')
        expect(word).toMatch(/^[A-Z][a-z]+… \(\{elapsed\}\)$/)
        expect(label('claude', [prompt, tool('running', 'a')], null, 6)).toBe(word)
        expect(label('codex')).toBe('Working ({elapsed})')
        expect(label('pi')).toBe('Working')
        expect(label('opencode')).toBeNull()
    })

    it('shows the newest title of this turn for Codex', () => {
        const thought = (createdAt: number, text: string) => ({
            id: text, localId: null, createdAt, role: 'agent', isSidechain: false,
            content: [{ type: 'reasoning', streamId: 'codex:thread:turn:thought', text, uuid: text, parentUUID: null }]
        }) as NormalizedMessage
        const titles = thought(20, '**Reading the parser**\n\n  **Checking edge cases**')
        expect(getThinkingTitle([titles, thought(30, 'No title here')], 10)).toBe('Checking edge cases')
        expect(getThinkingTitle([titles, { ...thought(1, 'No title'), invokedAt: 30 }], 10)).toBe('Checking edge cases')
        expect(getThinkingTitle([thought(20, '**   **')], 10)).toBeNull()
        expect(isTitlesOnly('**Reading**\n\n'.repeat(1000) + 'Explanation')).toBe(false)
        expect(getThinkingTitle([titles], 25)).toBeNull()
        expect(label('codex', [prompt], null, 5, 5, 'Checking edge cases')).toBe('Checking edge cases ({elapsed})')
    })

    it('follows the phase for Grok', () => {
        expect(label('grok', [oldReply, prompt, queued])).toBe('Waiting for response… {elapsed}')
        expect(label('grok', [prompt, reasoning])).toBe('Thinking… {elapsed}')
        expect(label('grok', [prompt, tool('running', 'a'), tool('completed', 'b')])).toBe('Wait a bit… {elapsed}')
        expect(label('grok', [prompt, reasoning, tool('completed', 'a')])).toBe('Waiting for response… {elapsed}')
        expect(label('grok', [prompt, text])).toBe('Responding… {elapsed}')
    })

    it('keeps the running tool when a prompt is steered into the turn', () => {
        const steered = { ...prompt, id: 's', steered: true } as ChatBlock
        expect(label('grok', [prompt, tool('running', 'a'), steered], null, null)).toBe('Wait a bit…')
        // Reloaded from the hub, the steer has no flag.
        expect(label('grok', [prompt, tool('running', 'a'), { ...prompt, id: 's' } as ChatBlock])).toBe('Wait a bit… {elapsed}')
    })

    it('does not take the phase from an earlier turn', () => {
        expect(label('grok', [oldReply])).toBe('Waiting for response… {elapsed}')
        expect(label('grok', [oldReply, queued])).toBe('Waiting for response… {elapsed}')
        expect(label('grok', [tool('running', 'a'), prompt], null, null)).toBe('Waiting for response…')
        expect(label('grok', [oldReply, prompt], null, null)).toBe('Waiting for response…')
    })

    it('takes the last delivered prompt as the boundary without a hub start', () => {
        // The page saw the turn begin only after its first output.
        expect(label('grok', [prompt, reasoning], null, null, 20)).toBe('Thinking… {elapsed}')
        expect(label('grok', [prompt, text], null, null)).toBe('Responding…')
    })

    it('uses Cursor verbs and shows Kimi text only while it thinks or writes', () => {
        expect(label('cursor', [prompt, reasoning])).toBe('Thinking')
        expect(label('cursor', [prompt, tool('running', 'a')])).toBe('Running')
        expect(label('cursor', [prompt, text], 'composer-2')).toBe('Composing')
        expect(label('cursor', [prompt, text], 'gpt-6')).toBe('Working')
        expect(label('kimi', [prompt, reasoning])).toBe('Working for {elapsed}')
        expect(label('kimi', [prompt, tool('running', 'a')])).toBeNull()
    })
})
