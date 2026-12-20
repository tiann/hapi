import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { OpenAILiveVoiceSession } from './OpenAILiveVoiceSession'
import { getCurrentRealtimeSessionId, getVoiceSession, isVoiceSessionStarted, startRealtimeSession, stopRealtimeSession } from './RealtimeSession'

const mocks = vi.hoisted(() => ({
    disposeRecorder: vi.fn(),
    startRecorder: vi.fn(),
    enqueueAudio: vi.fn(),
    tool: vi.fn(),
}))

vi.mock('./gemini/audioRecorder', () => ({
    GeminiAudioRecorder: class {
        start = mocks.startRecorder
        dispose = mocks.disposeRecorder
        setMuted = vi.fn()
    },
}))

vi.mock('./gemini/audioPlayer', () => ({
    GeminiAudioPlayer: class {
        enqueue = mocks.enqueueAudio
        dispose = vi.fn()
    },
}))

vi.mock('./realtimeClientTools', () => ({
    realtimeClientTools: { messageCodingAgent: mocks.tool },
    registerSessionStore: vi.fn(),
}))

class Socket {
    static readonly OPEN = 1
    static instances: Socket[] = []
    readyState = 1
    onmessage?: (event: { data: string }) => Promise<void>
    onclose?: (event: { code: number; reason: string }) => void
    send = vi.fn()
    close = vi.fn(() => { this.readyState = 3 })
    constructor() { Socket.instances.push(this) }

    receive(event: object) {
        return this.onmessage?.({ data: JSON.stringify(event) })
    }

    response(delegationId: string, event: object) {
        return this.receive({ type: 'response.event', delegation_id: delegationId, event })
    }

    sentEvents() {
        return this.send.mock.calls.map(([message]) => JSON.parse(message))
    }
}

function setup(micMuted = false) {
    vi.clearAllMocks()
    Socket.instances = []
    vi.stubGlobal('WebSocket', Socket)
    vi.stubGlobal('AudioContext', class {
        state = 'running'
        resume = vi.fn().mockResolvedValue(undefined)
        close = vi.fn().mockResolvedValue(undefined)
    })
    const api = {
        fetchOpenAILiveConnection: async () => ({ wsUrl: 'ws://test.example/live' }),
        getAuthToken: () => 'test-token',
    } as unknown as ApiClient
    const status = vi.fn()
    const view = render(<OpenAILiveVoiceSession api={api} micMuted={micMuted} onStatusChange={status} />)
    return { status, ...view }
}

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
})

it('handles provider tool events without item response IDs and continues on the same voice connection', async () => {
    setup()
    mocks.tool.mockResolvedValue('Success')
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    socket.send.mockClear()

    for (const id of ['first', 'second']) {
        await socket.response(id, { type: 'response.created', response: { id } })
        await socket.response(id, {
            type: 'response.output_item.done',
            item: { type: 'function_call', call_id: id, name: 'messageCodingAgent', arguments: '{"message":"hello"}' },
        })
        await socket.response(id, { type: 'response.completed', response: { id } })
        await socket.receive({ type: 'session.output_audio.delta', delta: id })
    }

    expect(mocks.tool).toHaveBeenCalledTimes(2)
    expect(socket.sentEvents()).toEqual(['first', 'second'].flatMap(id => [
        { type: 'response.item.create', item: { type: 'function_call_output', call_id: id, output: 'Success' } },
        { type: 'response.create' },
    ]))
    expect(mocks.enqueueAudio.mock.calls).toEqual([['first'], ['second']])
    expect(isVoiceSessionStarted()).toBe(true)
})

it('stops audio capture and clears shared state on a provider error', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started

    await act(async () => { await socket.receive({ type: 'error', error: { message: 'Provider rejected the request' } }) })

    expect(socket.close).toHaveBeenCalledOnce()
    expect(mocks.disposeRecorder).toHaveBeenCalledOnce()
    expect(status).toHaveBeenLastCalledWith('error', 'Provider rejected the request')
    expect(isVoiceSessionStarted()).toBe(false)
    expect(getCurrentRealtimeSessionId()).toBeNull()
})

it('preserves the new coding session if a stopped setup receives its close event late', async () => {
    setup()
    const oldStart = startRealtimeSession('old-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    await stopRealtimeSession()
    const replacement = startRealtimeSession('new-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(2))
    const [oldSocket, newSocket] = Socket.instances

    oldSocket.onclose?.({ code: 1000, reason: 'Stopped' })
    await oldStart
    await newSocket.receive({ type: 'session.started' })
    await replacement

    expect(getCurrentRealtimeSessionId()).toBe('new-session')
    expect(isVoiceSessionStarted()).toBe(true)
})


it('bounds Unicode context appends and keeps listening after a rejected append', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    socket.send.mockClear()
    const text = '界🎙'.repeat(260)
    getVoiceSession()!.sendContextualUpdate(text)
    getVoiceSession()!.sendTextMessage(text)

    const events = socket.sentEvents()
    expect(events.filter(e => e.type === 'session.thinking.append').map(e => e.content).join('')).toBe(text)
    expect(events.filter(e => e.type === 'session.commentary.append')).toHaveLength(1)
    expect(events.every(e => new TextEncoder().encode(e.content).length <= 480)).toBe(true)
    await socket.receive({ type: 'error', error: { client_event_id: events[0].event_id, code: 'invalid_value' } })
    expect(socket.close).not.toHaveBeenCalled()
    expect(status).toHaveBeenLastCalledWith('connected')
})

it('sends only silence when muted and reports disconnection before clearing the callback on unmount', async () => {
    const { status, unmount } = setup(true)
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started

    const [record] = mocks.startRecorder.mock.calls[0]
    record('AQI=')
    expect(socket.sentEvents()).toContainEqual({ type: 'session.input_audio.append', audio: 'AAA=' })

    unmount()
    expect(socket.close).toHaveBeenCalledOnce()
    expect(status).toHaveBeenLastCalledWith('disconnected')
})
