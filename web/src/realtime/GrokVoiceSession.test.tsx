import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { GrokVoiceSession } from './QwenVoiceSession'
import { startRealtimeSession } from './RealtimeSession'
import { realtimeClientTools } from './realtimeClientTools'

vi.mock('./gemini/audioRecorder', () => ({
    GeminiAudioRecorder: class { start = async () => {}; setMuted() {}; dispose() {} }
}))
vi.mock('./gemini/audioPlayer', () => ({
    GeminiAudioPlayer: class { dispose() {} }
}))

class FakeSocket {
    static OPEN = 1
    static CONNECTING = 0
    static last: FakeSocket
    readyState = 1
    sent: Array<{ type: string; item?: { call_id?: string } }> = []
    onmessage: ((event: { data: string }) => void) | null = null
    constructor(public url: string) { FakeSocket.last = this }
    send(data: string) { this.sent.push(JSON.parse(data)) }
    close() {}
    deliver(payload: object) { this.onmessage?.({ data: JSON.stringify(payload) }) }
}

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

it('asks Grok to continue once, after every tool call of the turn has an output', async () => {
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('AudioContext', class { state = 'running'; resume = async () => {}; close = async () => {} })
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
    type ToolResult = Awaited<ReturnType<typeof realtimeClientTools.messageCodingAgent>>
    const result: ToolResult = 'error (no active session)'
    let finishSlowTool = (_result: ToolResult) => {}
    vi.spyOn(realtimeClientTools, 'messageCodingAgent')
        .mockImplementationOnce(() => new Promise<ToolResult>((resolve) => { finishSlowTool = resolve }))
        .mockResolvedValueOnce(result)
    const api = {
        fetchGrokToken: async () => ({ allowed: true, wsUrl: 'wss://hub.test/api/voice/grok-ws' }),
        getAuthToken: () => 'jwt'
    } as unknown as ApiClient

    render(<GrokVoiceSession api={api} />)
    const started = startRealtimeSession('session-1', '')
    await waitFor(() => expect(FakeSocket.last?.onmessage).toBeTruthy())
    const socket = FakeSocket.last
    await act(async () => {
        socket.deliver({ type: 'session.updated' })
        await started
    })
    socket.sent = []

    for (const call_id of ['slow', 'fast']) {
        socket.deliver({ type: 'response.function_call_arguments.done', call_id, name: 'messageCodingAgent', arguments: '{}' })
    }
    socket.deliver({ type: 'response.done' })
    await waitFor(() => expect(socket.sent).toHaveLength(1))
    expect(socket.sent[0]!.item?.call_id).toBe('fast')

    finishSlowTool(result)
    await waitFor(() => expect(socket.sent).toHaveLength(3))
    expect(socket.sent.map((e) => e.item?.call_id ?? e.type)).toEqual(['fast', 'slow', 'response.create'])
})
