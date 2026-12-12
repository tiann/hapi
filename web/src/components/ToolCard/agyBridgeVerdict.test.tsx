import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ApiClient } from '@/api/client'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import { I18nProvider } from '@/lib/i18n-context'
import type { SessionMetadataSummary } from '@/types/api'
import { ToolCard } from './ToolCard'

describe('Antigravity bridge approval history', () => {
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
        const result = normalizeDecryptedMessage({
            id: 'verdict', localId: null, seq: 1, createdAt: 200,
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result', callId: requestId, output: { tool: request.tool, approval: decision },
                        is_error: !approved
                    }
                }
            }
        })
        if (!result) throw new Error('Missing bridge result')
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
