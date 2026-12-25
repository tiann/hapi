import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { useSlashCommands } from './useSlashCommands'

it('drops the previous Hermes child’s commands while the replacement catalog loads', async () => {
    const getSlashCommands = vi.fn<ApiClient['getSlashCommands']>()
        .mockResolvedValueOnce({ success: true, commands: [{ name: 'old-only', source: 'builtin' }, { name: 'tools', source: 'builtin' }] })
        .mockResolvedValue({ success: true, commands: [] })
    const api = { getSlashCommands } as unknown as ApiClient
    const client = new QueryClient()
    const { result, rerender } = renderHook(revision => useSlashCommands(api, 'same', 'hermes', revision), {
        initialProps: 'first',
        wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })
    const names = () => result.current.commands.map(command => command.name)
    await waitFor(() => expect(names()).toContain('old-only'))
    expect(names()).toEqual(['old-only', 'tools'])
    rerender('replacement')
    expect(names()).not.toContain('old-only')
    expect(names()).toContain('help')
    await waitFor(() => expect(getSlashCommands).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(names()).toEqual([]))
})
