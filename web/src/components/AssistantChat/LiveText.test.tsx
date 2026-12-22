import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { applyLiveText } from '@/lib/live-text-store'
import { hideLiveSummaryFooter, LiveText } from './LiveText'

vi.mock('@assistant-ui/react', async (importOriginal) => ({
    ...await importOriginal<typeof import('@assistant-ui/react')>(),
    useAuiState: () => ''
}))

describe('LiveText', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it.each(['AGENT_NOTI', 'AGENT_NOTIFY_SUMMARY {"status":', 'AGENT_NOTIFY_SUMMARY {"status":"done"}\n'])('hides the footer %j', (footer) => {
        expect(hideLiveSummaryFooter(`Done.\n${footer}`).trim()).toBe('Done.')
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
