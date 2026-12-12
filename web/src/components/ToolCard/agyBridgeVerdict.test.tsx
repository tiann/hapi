import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ApiClient } from '@/api/client'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import { buildVisibleChatBlocks } from '@/chat/toolGroups'
import { I18nProvider } from '@/lib/i18n-context'
import type { SessionMetadataSummary } from '@/types/api'
import { ToolCard } from './ToolCard'

function message(seq: number, data: unknown) {
    const normalized = normalizeDecryptedMessage({
        id: `message-${seq}`, localId: null, seq, createdAt: 100 + seq,
        content: { role: 'agent', content: { type: 'codex', data } }
    })
    if (!normalized) throw new Error('Missing tool message')
    return normalized
}

describe('Antigravity bridge approval history', () => {
    it.each(['pending', 'missing'] as const)('renders the decision when the permission state is %s', (state) => {
        const callId = 'hapi-mcp-early'
        const tool = 'mcp__hapi__link_pr'
        const input = { number: 2849, repo: 'tiann/hapi' }
        const verdict = message(1, { type: 'tool-call-result', callId, output: { tool, approval: 'approved' }, is_error: false })
        const { blocks } = reduceChatBlocks([verdict], state === 'pending'
            ? { requests: { [callId]: { tool, arguments: input, createdAt: 100 } } }
            : null)
        expect(blocks).toHaveLength(1)
        const block = blocks[0]
        if (block?.kind !== 'tool-call') throw new Error('Missing bridge decision')
        expect(block.tool).toMatchObject({
            name: tool, input: state === 'pending' ? input : null,
            permission: { id: callId, status: 'approved', decision: 'approved' }
        })
        expect(block.tool.result).toBeUndefined()
        const { container } = render(<I18nProvider>
            <ToolCard api={{} as ApiClient} sessionId="session-1" metadata={{ flavor: 'agy' } as SessionMetadataSummary}
                terminalToolDisplayMode="compact" disabled={false} onDone={() => {}} block={block} />
        </I18nProvider>)
        expect(screen.getByText('Approved')).toBeVisible()
        expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument()
        expect(container.querySelector('.text-emerald-600')).toBeNull()
    })

    it.each([
        ['native', 'mcp__hapi__link_pr', 'approved'],
        ['hapi-mcp-unrelated', 'Bash', 'approved'],
        ['hapi-mcp-unknown', 'mcp__hapi__link_pr', 'unknown']
    ])('preserves ordinary output for %s', (callId, tool, approval) => {
        const output = { tool, approval }
        const { blocks } = reduceChatBlocks([message(1, { type: 'tool-call-result', callId, output })], null)
        expect(blocks).toMatchObject([{ tool: { result: output, permission: undefined } }])
    })

    it('shows an approval separately from a failed link_pr execution', () => {
        const requestId = 'hapi-mcp-approval'
        const tool = 'mcp__hapi__link_pr'
        const input = { url: 'https://github.com/tiann/hapi/pull/2849' }
        const { blocks } = reduceChatBlocks([
            message(1, { type: 'tool-call-result', callId: requestId, output: { tool, approval: 'approved' }, is_error: false }),
            message(2, { type: 'tool-call', name: tool, callId: 'native', input }),
            message(3, { type: 'tool-call-result', callId: 'native', output: 'Link failed', is_error: true })
        ], {
            completedRequests: {
                [requestId]: { tool, arguments: input, status: 'approved', decision: 'approved', completedAt: 101 }
            }
        })
        const { container } = render(<I18nProvider>
            {blocks.map(block => block.kind === 'tool-call' && (
                <ToolCard key={block.id} api={{} as ApiClient} sessionId="session-1" metadata={{ flavor: 'agy' } as SessionMetadataSummary}
                    terminalToolDisplayMode="compact" disabled={false} onDone={() => {}} block={block} />
            ))}
        </I18nProvider>)
        expect(screen.getByText('Approved')).toBeVisible()
        expect(container.querySelector('.text-emerald-600')).toBeNull()
        expect(container.querySelector('[data-hapi-source-message-id="tool-call:native"] .text-red-600')).toBeVisible()
        expect(buildVisibleChatBlocks(blocks, { hasMoreMessages: false }).map(block => block.kind))
            .toEqual(['tool-call', 'tool-call'])
    })

    it.each([
        ['denied', 'Rejected'],
        ['abort', 'Aborted'],
        ['approved_for_session', 'Approved For Session']
    ] as const)('shows the %s verdict after the pending card is removed', (decision, label) => {
        const requestId = 'hapi-mcp-123'
        const request = { tool: 'mcp__hapi__ping_peer', arguments: { sessionIdPrefix: 'peer', message: 'hello' }, createdAt: 100 }
        const approved = decision === 'approved_for_session'
        const pending = reduceChatBlocks([], { requests: { [requestId]: request } })
        expect(pending.blocks).toMatchObject([{ id: requestId, tool: { permission: { status: 'pending' } } }])
        const result = message(1, {
            type: 'tool-call-result', callId: requestId, output: { tool: request.tool, approval: decision },
            is_error: !approved
        })
        const { blocks } = reduceChatBlocks([result], {
            completedRequests: {
                [requestId]: { ...request, decision, status: approved ? 'approved' : 'denied', completedAt: 200 }
            }
        })
        expect(blocks).toHaveLength(1)
        const block = blocks[0]
        if (block?.kind !== 'tool-call') throw new Error('Missing bridge card')
        expect(block.tool).toMatchObject({ name: request.tool, input: request.arguments, permission: { id: requestId, decision } })
        render(<I18nProvider>
            <ToolCard api={{} as ApiClient} sessionId="session-1" metadata={{ flavor: 'agy' } as SessionMetadataSummary}
                terminalToolDisplayMode="compact" disabled={false} onDone={() => {}} block={block} />
        </I18nProvider>)
        expect(screen.getByText(label)).toBeVisible()
        expect(screen.queryByRole('button', { name: 'Abort' })).not.toBeInTheDocument()
    })
})
