import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import { useHermesModelsForSession } from './useHermesModels'

function renderModels(getSessionHermesModels: ApiClient['getSessionHermesModels']) {
    const api = { getSessionHermesModels } as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } })
    return renderHook(() => useHermesModelsForSession({ api, sessionId: 'same', enabled: true }), {
        wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })
}

it('recovers the same session catalog after RPC registration and Hermes readiness failures', async () => {
    const getModels = vi.fn<ApiClient['getSessionHermesModels']>()
        .mockRejectedValueOnce(new ApiError('RPC target missing', 503))
        .mockResolvedValueOnce({ success: false, error: 'Hermes session is not available' })
        .mockResolvedValue({ success: true, availableModels: [{ modelId: 'ready' }] })
    const { result } = renderModels(getModels)
    await waitFor(() => expect(result.current.availableModels).toEqual([{ modelId: 'ready' }]))
    expect(result.current.error).toBeNull()
    expect(getModels).toHaveBeenCalledTimes(3)
})

it('stops retrying unavailable Hermes catalogs and surfaces the error', async () => {
    const getModels = vi.fn(async () => ({ success: false, error: 'unavailable' }))
    const { result } = renderModels(getModels)
    await waitFor(() => expect(result.current.error).toBe('unavailable'))
    expect(getModels).toHaveBeenCalledTimes(4)
})

it('does not retry a denied request', async () => {
    const getModels = vi.fn().mockRejectedValue(new ApiError('denied', 403))
    const { result } = renderModels(getModels)
    await waitFor(() => expect(result.current.error).toBe('denied'))
    expect(getModels).toHaveBeenCalledOnce()
})
