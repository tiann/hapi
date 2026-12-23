import { describe, expect, it } from 'vitest'
import type { ChatBlock } from '@/chat/types'
import { getWorkingLabel } from './workingLabel'

const base = { localId: null, createdAt: 1, invokedAt: 1 }
const prompt = { ...base, kind: 'user-text', id: 'u', text: 'go' } as ChatBlock
const queued = { ...base, kind: 'user-text', id: 'q', text: 'next', invokedAt: null } as ChatBlock
const reasoning = { ...base, kind: 'agent-reasoning', id: 'r', text: 'hm' } as ChatBlock
const text = { ...base, kind: 'agent-text', id: 't', text: 'ok' } as ChatBlock
const tool = (state: 'running' | 'completed', id: string) => ({
    ...base,
    kind: 'tool-call',
    id,
    children: [],
    tool: { id, name: 'Bash', state, input: { command: 'sleep 8', description: 'Wait a bit' }, description: null }
}) as unknown as ChatBlock

function label(flavor: string, blocks: ChatBlock[] = [prompt], model: string | null = null, startedAt: number | null = 5) {
    return getWorkingLabel({ flavor, model, blocks, metadata: null, startedAt, wordSeed: 7 })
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

    it('follows the phase for Grok', () => {
        expect(label('grok', [text, prompt, queued])).toBe('Waiting for response… {elapsed}')
        expect(label('grok', [prompt, reasoning])).toBe('Thinking… {elapsed}')
        expect(label('grok', [prompt, tool('running', 'a'), tool('completed', 'b')])).toBe('Wait a bit… {elapsed}')
        expect(label('grok', [prompt, reasoning, tool('completed', 'a')])).toBe('Waiting for response… {elapsed}')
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
