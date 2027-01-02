import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { useCursorModelsForMachine } from './useCursorModelsForMachine'

function makeWrapper(client: QueryClient) {
    return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
}

describe('useCursorModelsForMachine', () => {
    it('threads the selected workspace through to getMachineCursorModels', async () => {
        // Before this fix, this hook (and the RPC/route beneath it) carried
        // no workspace concept at all -- New Session could only ever see
        // the runner's own directory's catalog, never a specific selected
        // workspace's. This asserts the cwd arg actually reaches the API
        // call, not just that the hook accepts one.
        const client = new QueryClient()
        const getMachineCursorModels = vi.fn(async () => ({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        }))
        const api = { getMachineCursorModels } as unknown as ApiClient

        const view = renderHook(
            () => useCursorModelsForMachine({ api, machineId: 'machine-1', cwd: '/workspace/a', enabled: true }),
            { wrapper: makeWrapper(client) }
        )

        await waitFor(() => expect(view.result.current.isLoading).toBe(false))

        expect(getMachineCursorModels).toHaveBeenCalledWith('machine-1', '/workspace/a')
        expect(view.result.current.availableModels.map((row) => row.modelId)).toEqual(['composer-2.5[fast=true]'])
    })

    it('keeps separate workspaces in separate cache entries, not sharing a stale catalog', async () => {
        // The cache-collision risk the fix closes: without cwd in the query
        // key, switching the New Session target directory on the same
        // machine would silently reuse the FIRST workspace's cached Cursor
        // catalog for a second, different workspace.
        const client = new QueryClient()
        const getMachineCursorModels = vi.fn(async (_machineId: string, cwd?: string | null) => ({
            success: true,
            availableModels: [{ modelId: cwd === '/workspace/a' ? 'from-a' : 'from-b', name: 'x' }],
            currentModelId: null
        }))
        const api = { getMachineCursorModels } as unknown as ApiClient

        const first = renderHook(
            () => useCursorModelsForMachine({ api, machineId: 'machine-1', cwd: '/workspace/a', enabled: true }),
            { wrapper: makeWrapper(client) }
        )
        await waitFor(() => expect(first.result.current.isLoading).toBe(false))
        expect(first.result.current.availableModels.map((row) => row.modelId)).toEqual(['from-a'])

        const second = renderHook(
            () => useCursorModelsForMachine({ api, machineId: 'machine-1', cwd: '/workspace/b', enabled: true }),
            { wrapper: makeWrapper(client) }
        )
        await waitFor(() => expect(second.result.current.isLoading).toBe(false))

        expect(second.result.current.availableModels.map((row) => row.modelId)).toEqual(['from-b'])
        // The first workspace's own cached entry is untouched by the second's fetch.
        expect(first.result.current.availableModels.map((row) => row.modelId)).toEqual(['from-a'])
        expect(getMachineCursorModels).toHaveBeenCalledTimes(2)
    })
})
