import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { ToolDetailDialogContent, ToolTimingSummary } from '@/components/ToolCard/ToolCard'
import { I18nProvider } from '@/lib/i18n-context'
import { backgroundExitCode } from '@/chat/backgroundWork'
import type { ToolCallBlock } from '@/chat/types'

function renderWithI18n(ui: ReactElement) {
    return render(<I18nProvider>{ui}</I18nProvider>)
}

describe('background exit code on a tool card', () => {
    it('shows the exit code of a completed background call', () => {
        const ref = {
            moment: 'complete' as const,
            terminal: { status: 'exited' as const, exitCode: 0 }
        }

        renderWithI18n(
            <ToolTimingSummary
                startedAt={100}
                completedAt={200}
                durationMs={100}
                exitCode={backgroundExitCode(ref)}
            />
        )

        expect(screen.getByText(/Exit code 0/)).toBeTruthy()
    })

    it('keeps a card without a background descriptor unchanged', () => {
        renderWithI18n(
            <ToolTimingSummary
                startedAt={100}
                completedAt={200}
                durationMs={100}
                exitCode={backgroundExitCode(undefined)}
            />
        )

        expect(screen.queryByText(/Exit code/i)).toBeNull()
    })

    it('shows the same exit status in the expanded timing details', () => {
        const block = {
            kind: 'tool-call',
            id: 'call-bg',
            localId: null,
            createdAt: 100,
            children: [],
            tool: {
                id: 'call-bg',
                name: 'Bash',
                state: 'completed',
                input: {},
                createdAt: 100,
                startedAt: 100,
                completedAt: 200,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                background: {
                    moment: 'complete',
                    terminal: { status: 'exited', exitCode: 18 }
                }
            }
        } as ToolCallBlock

        renderWithI18n(<ToolDetailDialogContent block={block} metadata={null} />)

        expect(screen.getByText('Exit code')).toBeTruthy()
        expect(screen.getByText('18')).toBeTruthy()
    })
})
