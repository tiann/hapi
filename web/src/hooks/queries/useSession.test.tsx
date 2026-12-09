import type { ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { createQueryClient } from '@/lib/query-client'
import { queryKeys } from '@/lib/query-keys'
import { applySessionDetailPatch } from '@/lib/sessionPatch'
import type { AgentState, SessionResponse } from '@/types/api'
import { useSession } from './useSession'

it('preserves an SSE question when a session GET started before issuance returns afterward', async () => {
    const id = 'session'
    const key = queryKeys.session(id)
    const client = createQueryClient()
    const snapshot = (agentStateVersion: number, agentState: AgentState, activeAt: number): SessionResponse => ({
        session: { id, agentStateVersion, agentState, activeAt } as SessionResponse['session']
    })
    const before = snapshot(1, {}, 1)
    client.setQueryData(key, before)

    let finishGet!: (value: SessionResponse) => void
    const delayed = new Promise<SessionResponse>(resolve => { finishGet = resolve })
    const getSession = vi.fn().mockReturnValueOnce(delayed).mockResolvedValueOnce(snapshot(3, { requests: {} }, 3))
    const { result } = renderHook(() => useSession({ getSession } as unknown as ApiClient, id), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })

    const pending: AgentState = {
        requests: { question: { tool: 'request_user_input', arguments: {}, instanceId: 'issuance' } }
    }
    const first = result.current.refetch()
    await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
    act(() => {
        const patched = applySessionDetailPatch(before.session, { agentState: { version: 2, value: pending } })
        client.setQueryData(key, { session: patched })
    })
    await waitFor(() => expect(result.current.session?.agentState).toEqual(pending))

    await act(async () => {
        finishGet(snapshot(1, {}, 2))
        await first
    })
    expect(client.getQueryData<SessionResponse>(key)?.session).toMatchObject({
        agentStateVersion: 2, agentState: pending, activeAt: 2
    })

    await act(async () => { await result.current.refetch() })
    expect(client.getQueryData<SessionResponse>(key)?.session).toMatchObject({
        agentStateVersion: 3, agentState: { requests: {} }, activeAt: 3
    })
})

it.each(['snapshot', 'patch'])('fills missing issuance IDs from an equal-version %s', (source) => {
    const id = 'session'
    const key = queryKeys.session(id)
    const client = createQueryClient()
    const question = { tool: 'request_user_input', arguments: {} }
    const current: AgentState = {
        requests: { missing: question, known: { ...question, instanceId: 'known' } }
    }
    const incoming: AgentState = {
        requests: { missing: { ...question, instanceId: 'learned' }, known: question, extra: question }
    }
    const expected = { requests: { missing: { ...question, instanceId: 'learned' }, known: { ...question, instanceId: 'known' } } }
    const write = (agentStateVersion: number, agentState: AgentState) => client.setQueryData<SessionResponse>(key, previous => ({
        session: (source === 'patch' && previous
            ? applySessionDetailPatch(previous.session, { agentState: { version: agentStateVersion, value: agentState } }) ?? previous.session
            : { id, agentStateVersion, agentState } as SessionResponse['session'])
    }))
    const read = () => client.getQueryData<SessionResponse>(key)?.session.agentState

    write(2, current)
    write(1, incoming)
    expect(read()).toEqual(current)
    write(2, incoming)
    expect(read()).toEqual(expected)
    write(2, { requests: { missing: question, known: { ...question, instanceId: 'different' } } })
    expect(read()).toEqual(expected)
})

it('takes a redirected survivor detail as is instead of merging the deleted session state', async () => {
    const client = createQueryClient()
    const key = queryKeys.session('session-a')
    // A higher-value deleted session cached under this key.
    client.setQueryData(key, {
        session: {
            id: 'session-a', metadataVersion: 5, metadata: { title: 'A' },
            contentRevision: 9, readState: { readRevision: 7, manualUnread: true, version: 3 }
        } as SessionResponse['session']
    })
    // The detail GET redirects to the survivor, whose response carries a
    // different id and its own lower values.
    const getSession = vi.fn().mockResolvedValue({
        session: {
            id: 'session-b', metadataVersion: 1, metadata: { title: 'B' },
            contentRevision: 2, readState: { readRevision: 1, manualUnread: false, version: 1 }
        }
    } as SessionResponse)
    const { result } = renderHook(() => useSession({ getSession } as unknown as ApiClient, 'session-a'), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })
    // The cached snapshot is fresh, so drive the redirected fetch explicitly.
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.session?.id).toBe('session-b'))
    expect(result.current.session).toMatchObject({
        id: 'session-b', metadataVersion: 1, metadata: { title: 'B' },
        contentRevision: 2, readState: { readRevision: 1, manualUnread: false, version: 1 }
    })
})

it('still merges newer cached metadata and revisions for the same session id', async () => {
    const client = createQueryClient()
    const key = queryKeys.session('session-a')
    client.setQueryData(key, {
        session: {
            id: 'session-a', metadataVersion: 5, metadata: { title: 'A' },
            contentRevision: 9, readState: { readRevision: 7, manualUnread: true, version: 3 }
        } as SessionResponse['session']
    })
    // A stale same-id snapshot must not overwrite the newer cached values.
    const getSession = vi.fn().mockResolvedValue({
        session: {
            id: 'session-a', metadataVersion: 1, metadata: { title: 'stale' },
            contentRevision: 2, readState: { readRevision: 4, manualUnread: false, version: 1 }
        }
    } as SessionResponse)
    const { result } = renderHook(() => useSession({ getSession } as unknown as ApiClient, 'session-a'), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    })
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.session?.contentRevision).toBe(9))
    expect(result.current.session).toMatchObject({
        id: 'session-a', metadataVersion: 5, metadata: { title: 'A' }, contentRevision: 9,
        readState: { readRevision: 7, manualUnread: true, version: 3 }
    })
})

it('replaces legacy agent state when both detail snapshots omit the version', () => {
    const id = 'session'
    const key = queryKeys.session(id)
    const client = createQueryClient()
    const current: AgentState = { requests: { question: { tool: 'request_user_input', arguments: {} } } }
    const incoming: AgentState = { requests: {} }

    client.setQueryData(key, { session: { id, agentState: current } })
    client.setQueryData(key, { session: { id, agentState: incoming } })

    expect(client.getQueryData<SessionResponse>(key)?.session.agentState).toEqual(incoming)
})
