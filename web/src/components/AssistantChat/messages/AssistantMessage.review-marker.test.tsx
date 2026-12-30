import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { I18nProvider } from '@/lib/i18n-context'

// Window paging renames a joined reply's row, and the restore looks the
// visible part back up through its singular source marker. A codex review
// replaces the text part that would normally carry it, so AssistantMessage
// must keep the part's source message id on a wrapper.
const messageState = vi.hoisted(() => ({
    content: [] as Array<Record<string, unknown>>,
    metadata: { custom: {} as Record<string, unknown> },
    role: 'assistant',
    id: 'codex-review:m3:0',
    createdAt: new Date(0)
}))

vi.mock('@assistant-ui/react', () => ({
    MessagePrimitive: {
        Root: ({ children, id, ...rest }: PropsWithChildren<{ id: string } & Record<string, unknown>>) => (
            <div id={id} {...rest}>{children}</div>
        ),
        Content: () => null
    },
    useAuiState: (selector: (state: { message: typeof messageState; thread: { messages: [typeof messageState] } }) => unknown) =>
        selector({ message: messageState, thread: { messages: [messageState] } })
}))

vi.mock('@/components/AssistantChat/context', () => ({
    useHappyChatContext: () => ({
        sessionId: 'review-marker-session',
        metadata: null,
        disabled: false
    }),
    useOptionalHappyChatContext: () => null
}))

import { HappyAssistantMessage } from './AssistantMessage'

function renderReviewMessage() {
    return render(
        <I18nProvider>
            <HappyAssistantMessage />
        </I18nProvider>
    )
}

describe('HappyAssistantMessage codex review', () => {
    it('keeps the review part source id as the paging marker', () => {
        messageState.metadata.custom = {
            kind: 'codex-review',
            review: {
                overallCorrectness: 'patch is incorrect',
                overallExplanation: 'Sessions survive disconnects.',
                overallConfidenceScore: 0.8,
                findings: []
            },
            sourceMessageIds: ['m3']
        }
        messageState.content = [
            { type: 'text', text: 'review text', sourceMessageId: 'm3' }
        ]

        const { container } = renderReviewMessage()

        const marker = container.querySelector('[data-hapi-source-message-id]')
        expect(marker).toHaveAttribute('data-hapi-source-message-id', 'm3')
        expect(marker).toContainElement(screen.getByText('Codex review'))
    })

    it('renders no marker when the review part has no source id', () => {
        messageState.metadata.custom = {
            kind: 'codex-review',
            review: {
                overallCorrectness: null,
                overallExplanation: null,
                overallConfidenceScore: null,
                findings: []
            }
        }
        messageState.content = [{ type: 'text', text: 'review text' }]

        const { container } = renderReviewMessage()

        expect(container.querySelector('[data-hapi-source-message-id]')).toBeNull()
        expect(screen.getByText('Codex review')).toBeInTheDocument()
    })
})
