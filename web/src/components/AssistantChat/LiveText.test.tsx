import { act, cleanup, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useConciseChatMode } from '@/hooks/useConciseChatMode'
import { I18nProvider } from '@/lib/i18n-context'
import { applyLiveText } from '@/lib/live-text-store'
import { hideLiveSummaryFooter, LiveText } from './LiveText'

vi.mock('@assistant-ui/react', async (importOriginal) => ({
    ...await importOriginal<typeof import('@assistant-ui/react')>(),
    useAuiState: () => ''
}))

describe('LiveText', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { cleanup(); vi.runAllTimers(); vi.useRealTimers() })

    it.each(['AGENT_NOTI', 'AGENT_NOTIFY_SUMMARY {"status":', 'AGENT_NOTIFY_SUMMARY {"status":"done"}\n'])('hides the footer %j', (footer) => {
        expect(hideLiveSummaryFooter(`Done.\n${footer}`).trim()).toBe('Done.')
    })

    it('links a reference whose definition comes in a later block', () => {
        const { container } = render(<I18nProvider><LiveText sessionId="r" /></I18nProvider>)
        act(() => {
            applyLiveText('r', { streamId: 'a', kind: 'text', offset: 0, text: 'See [setup][guide].\n\nMore.\n\n[guide]: https://example.com/setup\n' })
            vi.advanceTimersByTime(200)
        })
        expect(container.querySelector('a')?.textContent).toBe('setup')
        expect(container.textContent).not.toContain('example.com')
    })

    it('leaves reasoning out of the concise view', () => {
        const { result } = renderHook(() => useConciseChatMode())
        const { container } = render(<I18nProvider><LiveText sessionId="c" /></I18nProvider>)
        act(() => {
            applyLiveText('c', { streamId: 'r', kind: 'reasoning', offset: 0, text: 'thinking' })
            applyLiveText('c', { streamId: 'a', kind: 'text', offset: 0, text: 'answer' })
            vi.advanceTimersByTime(200)
        })
        expect(container.textContent).toContain('thinking')
        act(() => result.current.setConciseChatMode(true))
        expect(container.textContent).toBe('answer')
        act(() => result.current.setConciseChatMode(false))
    })

    it('shows finished and open blocks, and keeps them while hidden', () => {
        const view = (hidden: boolean) => <I18nProvider><LiveText sessionId="s" hidden={hidden} /></I18nProvider>
        const { container, rerender } = render(view(false))
        act(() => {
            applyLiveText('s', { streamId: 'a', kind: 'text', offset: 0, text: 'The **tide**\n\nrises' })
            vi.advanceTimersByTime(200)
        })
        expect(container.querySelector('strong')?.textContent).toBe('tide')
        expect(container.textContent).toContain('rises')

        rerender(view(true))
        expect(container.textContent).toBe('')
        act(() => {
            applyLiveText('s', { streamId: 'a', kind: 'text', offset: 19, text: ' twice' })
            vi.advanceTimersByTime(200)
        })
        rerender(view(false))
        expect(container.textContent).toContain('rises twice')
    })
})
