import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { ScheduleTimePicker, type ScheduleQuotaSource } from './ScheduleTimePicker'

const getMachineAgentQuotas = vi.fn()

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getMachineAgentQuotas } })
}))

function renderPicker(quotaSource?: ScheduleQuotaSource, client = new QueryClient()) {
    const onSchedule = vi.fn()
    const onClose = vi.fn()
    const onParentKeyDown = vi.fn()
    render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <div onKeyDown={onParentKeyDown}>
                    <ScheduleTimePicker
                        anchorRef={{ current: document.createElement('button') }}
                        onSchedule={onSchedule}
                        onClose={onClose}
                        quotaSource={quotaSource}
                    />
                </div>
            </I18nProvider>
        </QueryClientProvider>
    )
    return { onSchedule, onClose, onParentKeyDown }
}

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

describe('ScheduleTimePicker interactions', () => {
    it('submits the prefilled custom time when Enter is pressed', () => {
        const { onSchedule, onClose, onParentKeyDown } = renderPicker()
        const input = screen.getByLabelText<HTMLInputElement>('Custom time')

        expect(screen.queryByText('After limit reset')).toBeNull()
        expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
        expect(onParentKeyDown).not.toHaveBeenCalled()

        const { ms } = onSchedule.mock.calls[0]![0]
        expect(ms).toBe(new Date(input.value).getTime())
        expect(Math.abs(ms - Date.now() - 60 * 60_000)).toBeLessThanOrEqual(31 * 60_000)
        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('waits for a new reading, then schedules 1 to 5 minutes after the limit resets', async () => {
        const resetsAt = Date.now() + 2 * 60 * 60_000
        const reading = (usedPercent: number) => ({
            fetchedAt: 0,
            accounts: [{
                agent: 'claude',
                available: true,
                status: 'ok',
                updatedAt: 0,
                buckets: [{ id: '5h', label: '5h', window: '5h', usedPercent, remainingPercent: 100 - usedPercent, resetsAt }],
            }],
        })
        // The cached reading is from just before the limit was hit.
        const client = new QueryClient()
        client.setQueryData(queryKeys.machineAgentQuotas('m1'), reading(99))
        let finishReading = (_reading: unknown) => {}
        getMachineAgentQuotas.mockReturnValue(new Promise((resolve) => { finishReading = resolve }))
        const { onSchedule } = renderPicker({ machineId: 'm1', agentFlavor: 'claude' }, client)
        const option = screen.getByRole<HTMLButtonElement>('button', { name: /After limit reset/ })
        expect(option.disabled).toBe(true)

        finishReading(reading(100))
        await waitFor(() => expect(option.disabled).toBe(false))
        fireEvent.click(option)

        const { ms } = onSchedule.mock.calls[0]![0]
        expect(ms - resetsAt).toBeGreaterThanOrEqual(60_000)
        expect(ms - resetsAt).toBeLessThanOrEqual(5 * 60_000)

        // The panel stayed open until that time passed: nothing is scheduled and the option goes away.
        vi.spyOn(Date, 'now').mockReturnValue(resetsAt + 10 * 60_000)
        fireEvent.click(option)
        expect(onSchedule).toHaveBeenCalledTimes(1)
        expect(screen.queryByText('After limit reset')).toBeNull()
    })
})
