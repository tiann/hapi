import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it } from 'vitest'
import { ApiError } from '@/api/client'
import { createQueryClient } from '@/lib/query-client'
import { queryKeys } from '@/lib/query-keys'
import type { AgentState } from '@/types/api'
import {
    CodexQuestionSubmissionProvider,
    type CodexQuestionSubmission,
    getCodexQuestionSubmission,
    useCodexQuestionSubmission
} from './CodexQuestionSubmission'

const state = (instanceId: string): AgentState => ({
    requests: { question: { tool: 'request_user_input', arguments: {}, instanceId } }
})

function setup(instanceId: string) {
    const client = createQueryClient()
    const key = queryKeys.session('session')
    let agentStateVersion = 0
    const write = (agentState: AgentState | null, id = 'session') =>
        client.setQueryData(key, { session: { id, agentStateVersion: ++agentStateVersion, agentState } })
    write(state(instanceId))
    const { result } = renderHook(() => useCodexQuestionSubmission('session'), {
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}><CodexQuestionSubmissionProvider>{children}</CodexQuestionSubmissionProvider></QueryClientProvider>
        )
    })
    return {
        write,
        record: (submission: CodexQuestionSubmission) => result.current.record!('session', 'question', instanceId, submission),
        lookup: (id = instanceId) => getCodexQuestionSubmission(result.current.submissions, 'question', id)
    }
}

it('matches the issuance both before pruning and when pruning a replaced request', () => {
    const { record, write, lookup } = setup('original')
    const receipt: CodexQuestionSubmission = { status: 'answered', answers: { q: { answers: ['Web'] } } }
    act(() => record(receipt))
    expect(lookup()).toEqual(receipt)
    expect(lookup('replacement')).toBeUndefined()

    act(() => { write(state('replacement')) })
    expect(lookup()).toBeUndefined()
})

it('reconciles a cached session update without mounting a chat', () => {
    const { record, write, lookup } = setup('issuance')
    act(() => record({ status: 'dismissed' }))
    act(() => { write(null) })
    expect(lookup()).toEqual({ status: 'dismissed' })
    act(() => { write({}) })
    expect(lookup()).toBeUndefined()
    act(() => record({ status: 'dismissed' }))
    expect(lookup()).toBeUndefined()
})

it('retains an accepted dismissal when the same issuance returns missing later', () => {
    const { record, lookup } = setup('issuance')
    act(() => {
        record({ status: 'dismissed' })
        record({ status: 'missing' })
    })
    expect(lookup()).toEqual({ status: 'dismissed' })
})

it('keeps an answered receipt when the session detail query is evicted while unfocused', () => {
    const client = createQueryClient()
    client.setQueryData(queryKeys.session('session'), { session: { id: 'session', agentStateVersion: 1, agentState: { requests: {
        question: { tool: 'request_user_input', arguments: {}, instanceId: 'issuance' }
    } } } })
    const { result } = renderHook(() => useCodexQuestionSubmission('session'), {
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}><CodexQuestionSubmissionProvider>{children}</CodexQuestionSubmissionProvider></QueryClientProvider>
        )
    })
    const receipt: CodexQuestionSubmission = { status: 'answered', answers: { q: { answers: ['Web'] } } }
    act(() => result.current.record!('session', 'question', 'issuance', receipt))
    expect(getCodexQuestionSubmission(result.current.submissions, 'question', 'issuance')).toEqual(receipt)

    // QueryCache returns to its document defaults once the client is back at zero
    // observers, so a rebuilt snapshot must not count as an authoritative one.
    act(() => { client.getQueryCache().clear() })
    expect(getCodexQuestionSubmission(result.current.submissions, 'question', 'issuance')).toEqual(receipt)
    // Once the hub reports a new issuance, a stale snapshot for the old one is no longer authoritative.
    act(() => { client.setQueryData(queryKeys.session('session'), { session: { id: 'session', agentState: { requests: {} } } }) })
    expect(getCodexQuestionSubmission(result.current.submissions, 'question', 'issuance')).toBeUndefined()
})

function setupReceiptWithFailingDetail() {
    const client = createQueryClient()
    const key = queryKeys.session('session')
    client.setQueryData(key, { session: { id: 'session', agentStateVersion: 1, agentState: state('issuance') } })
    let failure: Error = new Error('Network request failed')
    const failWith = (error: Error) => { failure = error }
    const fetchDetail = async () => {
        // Drop the data-seeded query so the fetch really runs this spec's
        // queryFn; an existing query keeps its own (missing) queryFn.
        client.removeQueries({ queryKey: key })
        const detailQuery = client.getQueryCache().build(client, {
            queryKey: key,
            queryFn: async () => { throw failure },
            retry: false
        })
        await detailQuery.fetch().catch(() => {})
    }
    const { result } = renderHook(() => useCodexQuestionSubmission('session'), {
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}><CodexQuestionSubmissionProvider>{children}</CodexQuestionSubmissionProvider></QueryClientProvider>
        )
    })
    const receipt: CodexQuestionSubmission = { status: 'answered', answers: { q: { answers: ['Web'] } } }
    act(() => result.current.record!('session', 'question', 'issuance', receipt))
    const lookup = () => getCodexQuestionSubmission(result.current.submissions, 'question', 'issuance')
    return { client, failWith, fetchDetail, lookup, receipt }
}

it('clears receipts after a confirmed session detail 404 but keeps them on transient failures and eviction', async () => {
    const { client, failWith, fetchDetail, lookup, receipt } = setupReceiptWithFailingDetail()

    failWith(new ApiError('HTTP 503 Service Unavailable: {"error":"try again"}', 503))
    await act(async () => { await fetchDetail() })
    await waitFor(() => expect(lookup()).toEqual(receipt))
    act(() => { client.getQueryCache().clear() })
    expect(lookup()).toEqual(receipt)

    // The 404 body and code mirror what the hub's session guard answers.
    failWith(new ApiError('HTTP 404 Not Found: {"error":"Session not found"}', 404, 'Session not found', '{"error":"Session not found"}'))
    await act(async () => { await fetchDetail() })
    await waitFor(() => expect(lookup()).toBeUndefined())
})

it('keeps receipts when a proxy or tunnel answers the detail query 404 without the hub body', async () => {
    const { failWith, fetchDetail, lookup, receipt } = setupReceiptWithFailingDetail()

    failWith(new ApiError('HTTP 404 Not Found: <html><body>404 Not Found</body></html>', 404))
    await act(async () => { await fetchDetail() })
    await waitFor(() => expect(lookup()).toEqual(receipt))
})

it('drops receipts when a successful detail update carries another session id', () => {
    const { record, write, lookup } = setup('issuance')
    const receipt: CodexQuestionSubmission = { status: 'answered', answers: { q: { answers: ['Web'] } } }
    act(() => record(receipt))
    expect(lookup()).toEqual(receipt)

    // A redirected detail GET lands under the original query key but carries
    // the survivor's id: the old session was merged away. The survivor state
    // still lists the same request id, so per-request filtering alone would
    // keep the stale receipts.
    act(() => { write(state('issuance'), 'survivor') })
    expect(lookup()).toBeUndefined()
})

it('ignores a late receipt when the cached detail under the key is another session', () => {
    const { record, write, lookup } = setup('issuance')
    // A redirected detail GET left the survivor's detail under this key; a
    // late acknowledgement for the merged-away session must not recreate a
    // receipt because the survivor state still lists the same request id.
    act(() => { write(state('issuance'), 'survivor') })
    act(() => record({ status: 'answered', answers: { q: { answers: ['Web'] } } }))
    expect(lookup()).toBeUndefined()
})
