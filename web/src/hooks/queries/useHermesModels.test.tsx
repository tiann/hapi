import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import { useHermesModelsForSession } from './useHermesModels'

function renderModels(getSessionHermesModels: ApiClient['getSessionHermesModels']) {
    const api = { getSessionHermesModels } as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } })
    return renderHook(({ catalogRevision }) => useHermesModelsForSession({ api, sessionId: 'same', enabled: true, catalogRevision }), {
        initialProps: { catalogRevision: 'first' },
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

it('recovers an exhausted catalog query when the replacement session republishes metadata', async () => {
    const getModels = vi.fn<ApiClient['getSessionHermesModels']>().mockResolvedValue({ success: false, error: 'unavailable' })
    const { result, rerender } = renderModels(getModels)
    await waitFor(() => expect(result.current.error).toBe('unavailable'))
    rerender({ catalogRevision: 'first' })
    expect(getModels).toHaveBeenCalledTimes(4)
    getModels.mockResolvedValue({ success: true, availableModels: [{ modelId: 'restored' }] })
    rerender({ catalogRevision: 'replacement' })
    await waitFor(() => expect(result.current.availableModels).toEqual([{ modelId: 'restored' }]))
    rerender({ catalogRevision: 'replacement' })
    expect(getModels).toHaveBeenCalledTimes(5)
})

it('replaces a healthy catalog when a new child advertises different models', async () => {
    const getModels = vi.fn<ApiClient['getSessionHermesModels']>()
        .mockResolvedValueOnce({ success: true, availableModels: [{ modelId: 'old' }] })
        .mockResolvedValue({ success: true, availableModels: [{ modelId: 'new' }] })
    const { result, rerender } = renderModels(getModels)
    await waitFor(() => expect(result.current.availableModels).toEqual([{ modelId: 'old' }]))
    rerender({ catalogRevision: 'replacement' })
    await waitFor(() => expect(result.current.availableModels).toEqual([{ modelId: 'new' }]))
    expect(getModels).toHaveBeenCalledTimes(2)
})

it('does not retry a denied request', async () => {
    const getModels = vi.fn().mockRejectedValue(new ApiError('denied', 403))
    const { result, rerender } = renderModels(getModels)
    await waitFor(() => expect(result.current.error).toBe('denied'))
    rerender({ catalogRevision: 'first' })
    expect(getModels).toHaveBeenCalledOnce()
})
