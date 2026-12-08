import { describe, expect, it } from 'vitest'
import { createQueryClient } from '@/lib/query-client'
import { queryKeys } from '@/lib/query-keys'
import type { AgentState, SessionResponse } from '@/types/api'

describe('session detail structural sharing', () => {
  it('takes a redirected survivor snapshot as is instead of merging the deleted session state', () => {
    const client = createQueryClient()
    // A detail GET for a deleted session rebinds to the survivor but lands
    // under the original query key, so the cached session and the incoming
    // one have different ids.
    const key = queryKeys.session('session-deleted')
    const deletedState: AgentState = { requests: { q: { tool: 'request_user_input', arguments: {} } } }
    const survivorState: AgentState = { requests: {} }
    client.setQueryData(key, {
      session: {
        id: 'session-deleted',
        agentStateVersion: 7,
        agentState: deletedState,
        contentRevision: 9,
        readState: { readRevision: 5, manualUnread: true, version: 4 }
      } as SessionResponse['session']
    })

    client.setQueryData(key, {
      session: {
        id: 'session-survivor',
        agentStateVersion: 3,
        agentState: survivorState,
        contentRevision: 2,
        readState: { readRevision: 1, manualUnread: false, version: 2 }
      } as SessionResponse['session']
    })

    expect(client.getQueryData<SessionResponse>(key)?.session).toEqual({
      id: 'session-survivor',
      agentStateVersion: 3,
      agentState: survivorState,
      contentRevision: 2,
      readState: { readRevision: 1, manualUnread: false, version: 2 }
    })
  })
})
