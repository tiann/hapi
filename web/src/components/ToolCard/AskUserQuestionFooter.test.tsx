import { StrictMode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { ChatToolCall } from '@/chat/types'

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({ haptic: { notification: vi.fn(), selection: vi.fn() } })
}))
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key })
}))

import { AskUserQuestionFooter } from './AskUserQuestionFooter'
import { AskUserQuestionView } from './views/AskUserQuestionView'

function makeTool(id: string, allowFreeText?: boolean): ChatToolCall {
    return {
        id, name: 'AskUserQuestion', state: 'pending',
        input: { questions: [{ question: 'Pick one', options: [{ label: 'Alpha', description: null }, { label: 'Beta', description: null }], multiSelect: false, ...(allowFreeText === undefined ? {} : { allowFreeText }) }] },
        createdAt: 1, startedAt: null, completedAt: null, execStartedAt: null, execCompletedAt: null, description: null,
        permission: { id: 'permission-1', status: 'pending' }
    } as unknown as ChatToolCall
}

function makeHeaderTool(questions: Array<{ header?: string; question: string }>): ChatToolCall {
    return {
        id: 'tool-header', name: 'AskUserQuestion', state: 'pending',
        input: { questions: questions.map(question => ({ question: question.question, header: question.header, multiSelect: false, options: [{ label: 'Alpha', description: null }, { label: 'Beta', description: null }] })) },
        createdAt: 1, startedAt: null, completedAt: null, execStartedAt: null, execCompletedAt: null, description: null,
        permission: { id: 'permission-1', status: 'pending' }
    } as unknown as ChatToolCall
}

function renderFooter(
    sessionId: string,
    tool: ChatToolCall,
    approvePermission = vi.fn().mockResolvedValue(undefined),
    denyPermission = vi.fn().mockResolvedValue(undefined)
) {
    return {
        ...render(
            <AskUserQuestionFooter
                api={{ approvePermission, denyPermission } as unknown as ApiClient}
                sessionId={sessionId}
                tool={tool}
                disabled={false}
                onDone={vi.fn()}
            />
        ),
        approvePermission,
        denyPermission,
    }
}

// SessionChat.tsx keys the whole chat subtree by `session.id`, so switching
// sessions unmounts and remounts everything under it — this wrapper mirrors
// that exactly rather than just re-rendering with new props.
function SessionKeyedWrapper(props: { sessionId: string; tool: ChatToolCall }) {
    return (
        <div key={props.sessionId}>
            <AskUserQuestionFooter
                api={{ approvePermission: vi.fn() } as unknown as ApiClient}
                sessionId={props.sessionId}
                tool={props.tool}
                disabled={false}
                onDone={vi.fn()}
            />
        </div>
    )
}

describe('native DSH questions', () => {
    it('skips just the middle question and preserves a custom answer matching an option', async () => {
        const tool = makeHeaderTool([{ question: 'First?' }, { question: 'Second?' }, { question: 'Third?' }])
        tool.input = { ...(tool.input as object), hapiDshQuestionVersion: 1 }
        const { approvePermission, denyPermission } = renderFooter('native-session', tool)
        fireEvent.click(screen.getByRole('radio', { name: /tool.other/ }))
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Alpha' } })
        fireEvent.click(screen.getByRole('button', { name: 'tool.next' }))
        fireEvent.click(screen.getByRole('button', { name: 'tool.skip' }))
        expect(screen.getByText('Third?')).toBeVisible()
        expect(approvePermission).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('radio', { name: /Beta/ }))
        fireEvent.click(screen.getByRole('button', { name: 'tool.submit' }))
        expect(denyPermission).not.toHaveBeenCalled()
        await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledWith('native-session', 'permission-1', { answers: {
            0: ['Alpha'], 1: [], 2: ['Beta'],
            __hapi_dsh_ask_user_v1: [JSON.stringify({ 0: { selected: [], custom: 'Alpha' }, 1: { selected: [] }, 2: { selected: ['Beta'] } })],
        } }))
    })

    it('submits Skip on the final step as an empty native answer, not a denial', async () => {
        const tool = makeTool('skip-only')
        tool.input = { ...(tool.input as object), hapiDshQuestionVersion: 1 }
        const { approvePermission, denyPermission } = renderFooter('native-skip-only', tool)
        fireEvent.click(screen.getByRole('button', { name: 'tool.skip' }))
        await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledWith('native-skip-only', 'permission-1', { answers: {
            0: [], __hapi_dsh_ask_user_v1: ['{"0":{"selected":[]}}'],
        } }))
        expect(denyPermission).not.toHaveBeenCalled()
    })

    it('persists a draft on pagehide and leaves it in place when the RPC rejects a stale answer', async () => {
        const tool = makeTool('draft-native')
        tool.input = { ...(tool.input as object), hapiDshQuestionVersion: 1 }
        const approve = vi.fn().mockRejectedValue(new Error('409: This question is no longer active'))
        renderFooter('native-draft', tool, approve)
        fireEvent.click(screen.getByRole('radio', { name: /tool\.other/ }))
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'do not lose my answer' } })
        window.dispatchEvent(new Event('pagehide'))
        const storedDraft = () => JSON.parse(sessionStorage.getItem('hapi:ask-user-question-drafts') ?? '{}')['native-draft:permission-1']
        expect(storedDraft()).toMatchObject({ otherTextByQuestion: ['do not lose my answer'] })

        fireEvent.click(screen.getByRole('button', { name: 'tool.submit' }))
        expect(await screen.findByText('409: This question is no longer active')).toBeVisible()
        expect(screen.getByRole('textbox')).toHaveValue('do not lose my answer')
        expect(storedDraft()).toMatchObject({ otherTextByQuestion: ['do not lose my answer'] })
    })

    it('renders custom text and a skip distinctly on a completed native card', () => {
        const tool = makeHeaderTool([{ question: 'First?' }, { question: 'Second?' }])
        tool.input = { ...(tool.input as object), hapiDshQuestionVersion: 1 }
        tool.permission = { id: 'permission-1', status: 'approved', answers: {
            0: ['Alpha'], 1: [],
            __hapi_dsh_ask_user_v1: ['{"0":{"selected":[],"custom":"Alpha"},"1":{"selected":[]}}']
        } }
        render(<AskUserQuestionView block={{ kind: 'tool-call', id: 'q', localId: null, createdAt: 1, children: [], tool }} metadata={null} />)
        const selected = [...document.querySelectorAll('div[class*="border-[var(--app-md-quote-border)]"][class*="p-[2px]"]')]
        expect(selected.map(card => card.textContent)).toEqual([expect.stringContaining('(custom answer)')])
        expect(selected[0]).toHaveTextContent('Alpha')
        expect(screen.getByText('tool.questionSkipped')).toBeVisible()
    })
})

describe('AskUserQuestionFooter draft persistence (hapi#1734)', () => {
    it('restores an in-progress answer after a session-switch remount', () => {
        const tool = makeTool('tool-1')
        const { rerender } = render(<SessionKeyedWrapper sessionId="session-A" tool={tool} />)

        fireEvent.click(screen.getByRole('radio', { name: /Alpha/ }))
        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true')

        rerender(<SessionKeyedWrapper sessionId="session-B" tool={tool} />) // switch away
        rerender(<SessionKeyedWrapper sessionId="session-A" tool={tool} />) // switch back

        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true')
    })

    it('still resets to blank when the same instance moves to a different tool call', () => {
        const { rerender } = renderFooter('session-A', makeTool('tool-1'))
        fireEvent.click(screen.getByRole('radio', { name: /Alpha/ }))
        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true')

        rerender(
            <AskUserQuestionFooter
                api={{ approvePermission: vi.fn() } as unknown as ApiClient}
                sessionId="session-A"
                tool={makeTool('tool-2')}
                disabled={false}
                onDone={vi.fn()}
            />
        )

        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'false')
    })

    it('restores an in-progress answer after a session-switch remount under StrictMode', () => {
        // Dev-only StrictMode replays this effect as setup -> cleanup -> setup
        // right on mount, before the setState calls in setup have flowed
        // through a render. A naive cleanup would read pre-restore ref values
        // and, being blank, delete the draft its own setup just loaded —
        // caught by review on tiann/hapi#1853.
        const tool = makeTool('tool-1')
        const { rerender } = render(
            <StrictMode><SessionKeyedWrapper sessionId="session-A" tool={tool} /></StrictMode>
        )

        fireEvent.click(screen.getByRole('radio', { name: /Alpha/ }))
        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true')

        rerender(<StrictMode><SessionKeyedWrapper sessionId="session-B" tool={tool} /></StrictMode>) // switch away
        rerender(<StrictMode><SessionKeyedWrapper sessionId="session-A" tool={tool} /></StrictMode>) // switch back

        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true')
    })

    it('clears the stored draft once the answer is submitted', async () => {
        const tool = makeTool('tool-1')
        const { approvePermission, rerender } = renderFooter('session-A', tool)

        fireEvent.click(screen.getByRole('radio', { name: /Alpha/ }))
        fireEvent.click(screen.getByRole('button', { name: 'tool.submit' }))
        await vi.waitFor(() => expect(approvePermission).toHaveBeenCalled())

        // Re-mount the same session/tool pair as if the widget were shown again
        rerender(<SessionKeyedWrapper sessionId="session-A" tool={tool} />)
        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'false')
    })

    it('denies the question once on Skip and clears the draft', async () => {
        const tool = makeTool('tool-1')
        const { approvePermission, denyPermission, rerender } = renderFooter('session-A', tool)

        fireEvent.click(screen.getByRole('radio', { name: /Alpha/ }))
        fireEvent.click(screen.getByRole('button', { name: 'tool.skip' }))
        await vi.waitFor(() => expect(denyPermission).toHaveBeenCalledTimes(1))
        expect(denyPermission).toHaveBeenCalledWith('session-A', 'permission-1')
        expect(approvePermission).not.toHaveBeenCalled()

        rerender(<SessionKeyedWrapper sessionId="session-A" tool={tool} />)
        expect(screen.getByRole('radio', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'false')
    })

    it('skips on Escape from inside the card', async () => {
        const { denyPermission } = renderFooter('session-A', makeTool('tool-1'))

        fireEvent.keyDown(screen.getByRole('radio', { name: /Alpha/ }), { key: 'Escape' })

        await vi.waitFor(() => expect(denyPermission).toHaveBeenCalledTimes(1))
    })

    it('only leaves the Other field on Escape, keeping the typed text', async () => {
        const { denyPermission } = renderFooter('session-A', makeTool('tool-1'))

        fireEvent.click(screen.getByRole('radio', { name: /tool\.other/ }))
        const field = screen.getByPlaceholderText('tool.askUserQuestion.otherPlaceholder') as HTMLTextAreaElement
        field.focus()
        fireEvent.change(field, { target: { value: 'my answer' } })
        fireEvent.keyDown(field, { key: 'Escape' })

        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(denyPermission).not.toHaveBeenCalled()
        expect(field.value).toBe('my answer')
        expect(document.activeElement).not.toBe(field)
    })

    it('marks the chosen Cursor option by ID when a completed question is reopened', () => {
        const tool: ChatToolCall = { ...makeTool('cursor-q'), name: 'CursorAskQuestion', input: {
            questions: [{ id: 'branch', prompt: 'Which branch?', options: [
                { id: 'dev', label: 'Development' }, { id: 'main', label: 'Main branch' }
            ] }]
        }, permission: { id: 'p', status: 'approved', answers: { branch: ['dev'] } } }
        render(<AskUserQuestionView block={{ kind: 'tool-call', id: 'q', localId: null, createdAt: 1, children: [], tool }} metadata={null} />)
        const selected = document.querySelector('div[class*="border-[var(--app-md-quote-border)]"][class*="p-[2px]"]')
        expect(selected?.textContent).toContain('Development')
        expect(selected?.textContent).not.toContain('Main branch')
        expect(screen.queryByText('dev')).toBeNull()
    })

    it('submits only an advertised option ID from a Cursor question', async () => {
        const tool: ChatToolCall = { ...makeTool('cursor-q'), name: 'CursorAskQuestion', input: {
            questions: [{ id: 'branch', prompt: 'Which branch?', options: [{ id: 'dev', label: 'Development' }] }]
        } }
        const { approvePermission } = renderFooter('session-A', tool)
        expect(screen.queryByText('tool.other')).toBeNull()
        fireEvent.click(screen.getByRole('radio', { name: /Development/ }))
        fireEvent.click(screen.getByRole('button', { name: 'tool.submit' }))
        await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledWith(
            'session-A', 'permission-1', { answers: { branch: ['dev'] } }
        ))
    })

    it('hides Other when the question does not allow free text, and submits an option as accept', async () => {
        const { approvePermission } = renderFooter('session-A', makeTool('tool-1', false))

        expect(screen.queryByRole('radio', { name: /tool\.other/ })).toBeNull()
        fireEvent.click(screen.getByRole('radio', { name: /Beta/ }))
        fireEvent.click(screen.getByRole('button', { name: 'tool.submit' }))

        await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledWith('session-A', 'permission-1', { answers: { '0': ['Beta'] } }))
    })

    it('still shows Other when free text is allowed or the flag is absent', () => {
        const allowed = renderFooter('session-A', makeTool('tool-1', true))
        expect(screen.getByRole('radio', { name: /tool\.other/ })).toBeTruthy()
        allowed.unmount()

        renderFooter('session-B', makeTool('tool-2'))
        expect(screen.getByRole('radio', { name: /tool\.other/ })).toBeTruthy()
    })

    it('is not shown once the question is no longer pending', () => {
        const tool = makeTool('tool-1')
        const resolved = { ...tool, permission: { id: 'permission-1', status: 'denied' } } as unknown as ChatToolCall

        renderFooter('session-A', resolved)

        expect(screen.queryByRole('button', { name: 'tool.skip' })).toBeNull()
    })
})

describe('AskUserQuestionFooter header chip dedupe', () => {
    it('drops the header chip for a single question because the card title already shows it', () => {
        renderFooter('session-A', makeHeaderTool([{ header: 'Database', question: 'Which database?' }]))
        expect(screen.queryByText('Database')).toBeNull()
        expect(screen.getByText('Which database?')).toBeVisible()
    })

    it('keeps the header chip for multi-question steps where it adds information', () => {
        renderFooter('session-A', makeHeaderTool([
            { header: 'Database', question: 'Which database?' },
            { header: 'Region', question: 'Which region?' }
        ]))
        expect(screen.getByText('Database')).toBeVisible()
    })

    it('keeps the question text visible when the single question has no header', () => {
        renderFooter('session-A', makeHeaderTool([{ question: 'Which database?' }]))
        expect(screen.getByText('Which database?')).toBeVisible()
    })
})
