import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { GrokVoiceSession } from './QwenVoiceSession'
import { getVoiceSession, isVoiceSessionStarted, startRealtimeSession, stopRealtimeSession } from './RealtimeSession'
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
    static all: FakeSocket[] = []
    readyState = 1
    sent: Array<{ type: string; event_id: string; item?: { call_id?: string } }> = []
    onmessage: ((event: { data: string }) => void) | null = null
    constructor(public url: string) { FakeSocket.all.push(this) }
    send(data: string) { this.sent.push(JSON.parse(data)) }
    close() {}
    deliver(payload: object) { this.onmessage?.({ data: JSON.stringify(payload) }) }
}

type ToolResult = Awaited<ReturnType<typeof realtimeClientTools.messageCodingAgent>>
const toolResult: ToolResult = 'error (no active session)'
const allowed = { allowed: true, wsUrl: 'wss://hub.test/api/voice/grok-ws' }
const fetchGrokToken = vi.fn(async () => allowed)
const api = { fetchGrokToken, getAuthToken: () => 'jwt' } as unknown as ApiClient

/** Start voice and return its connected socket, with the greeting already dropped. */
async function connect(streamChunks?: string[]): Promise<FakeSocket> {
    const count = FakeSocket.all.length
    const started = startRealtimeSession('session-1', { bootstrap: '', streamChunks })
    await waitFor(() => expect(FakeSocket.all.length).toBe(count + 1))
    const socket = FakeSocket.all[count]!
    await act(async () => {
        socket.deliver({ type: 'session.updated' })
        await started
        socket.deliver({ type: 'response.created' })
        socket.deliver({ type: 'response.done' })
    })
    socket.sent = []
    return socket
}

function callTool(socket: FakeSocket, call_id: string) {
    socket.deliver({ type: 'response.function_call_arguments.done', call_id, name: 'messageCodingAgent', arguments: '{}' })
}

beforeEach(() => {
    FakeSocket.all = []
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('AudioContext', class { state = 'running'; resume = async () => {}; close = async () => {} })
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
    render(<GrokVoiceSession api={api} />)
})

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

it('asks Grok to continue once, after every tool call of the turn has an output', async () => {
    let finishSlowTool = (_result: ToolResult) => {}
    vi.spyOn(realtimeClientTools, 'messageCodingAgent')
        .mockImplementationOnce(() => new Promise<ToolResult>((resolve) => { finishSlowTool = resolve }))
        .mockResolvedValueOnce(toolResult)
    const socket = await connect()

    callTool(socket, 'slow')
    callTool(socket, 'fast')
    socket.deliver({ type: 'response.done' })
    await waitFor(() => expect(socket.sent).toHaveLength(1))

    // A permission prompt that arrives now must wait for the tools and the model's answer to them.
    getVoiceSession()!.sendTextMessage('permission needed')
    finishSlowTool(toolResult)
    await waitFor(() => expect(socket.sent).toHaveLength(3))
    expect(socket.sent.map((e) => e.item?.call_id ?? e.type)).toEqual(['fast', 'slow', 'response.create'])

    socket.sent = []
    socket.deliver({ type: 'response.created' })
    socket.deliver({ type: 'response.done' })
    expect(socket.sent.map((e) => e.type)).toEqual(['conversation.item.create', 'response.create'])
})

it('answers a failed tool, and asks again when Grok refuses to continue because the user spoke', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(realtimeClientTools, 'messageCodingAgent').mockRejectedValueOnce(new Error('boom'))
    const socket = await connect()
    callTool(socket, 'broken')
    socket.deliver({ type: 'response.done' })
    await waitFor(() => expect(socket.sent).toHaveLength(2))
    expect(socket.sent[0]!.item?.call_id).toBe('broken')

    socket.deliver({ type: 'response.created' })
    socket.deliver({ type: 'error', error: { event_id: socket.sent[1]!.event_id } })
    expect(socket.sent).toHaveLength(2)
    socket.deliver({ type: 'response.done' })
    expect(socket.sent.slice(2).map((e) => e.type)).toEqual(['response.create'])
})

it('speaks a permission prompt that arrives while history is streaming, and retries one refusal', async () => {
    void startRealtimeSession('session-1', { bootstrap: '', streamChunks: Array(50).fill('old') })
    await waitFor(() => expect(FakeSocket.all).toHaveLength(1))
    const socket = FakeSocket.all[0]!
    socket.deliver({ type: 'session.updated' })
    await waitFor(() => expect(isVoiceSessionStarted()).toBe(true))

    getVoiceSession()!.sendTextMessage('permission needed')
    const requests = () => socket.sent.filter((e) => e.type === 'response.create')
    expect(requests()).toHaveLength(1)
    for (let i = 0; i < 3; i++) socket.deliver({ type: 'error', error: { event_id: requests().at(-1)!.event_id } })
    expect(requests()).toHaveLength(2)
    await stopRealtimeSession()
})

it('drops a tool result whose voice session was stopped and restarted', async () => {
    let finishTool = (_result: ToolResult) => {}
    vi.spyOn(realtimeClientTools, 'messageCodingAgent')
        .mockImplementationOnce(() => new Promise<ToolResult>((resolve) => { finishTool = resolve }))
    const first = await connect()
    callTool(first, 'late')
    first.deliver({ type: 'response.done' })

    await stopRealtimeSession()
    const second = await connect()
    await act(async () => finishTool(toolResult))

    expect(first.sent).toEqual([])
    expect(second.sent).toEqual([])
})

it('keeps old history out of a voice session that was restarted', async () => {
    const started = startRealtimeSession('session-1', { bootstrap: '', streamChunks: Array(50).fill('old') })
    await waitFor(() => expect(FakeSocket.all).toHaveLength(1))
    const first = FakeSocket.all[0]!
    first.deliver({ type: 'session.updated' })
    await waitFor(() => expect(first.sent.length).toBeGreaterThan(0))

    await stopRealtimeSession()
    await started
    expect(isVoiceSessionStarted()).toBe(false)
    const second = await connect()
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(second.sent).toEqual([])
})

it('opens no connection when voice is stopped while it is starting', async () => {
    let finishToken = (_token: typeof allowed) => {}
    fetchGrokToken.mockImplementationOnce(() => new Promise((resolve) => { finishToken = resolve }))
    const started = startRealtimeSession('session-1', '')
    await waitFor(() => expect(fetchGrokToken).toHaveBeenCalled())

    await stopRealtimeSession()
    finishToken(allowed)
    await started

    expect(FakeSocket.all).toEqual([])
    expect(isVoiceSessionStarted()).toBe(false)
})
