import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast } from '@/lib/toast-context'
import { formatPermissionRequest } from './hooks/contextFormatters'
import { registerVoiceHooksStore, voiceHooks } from './hooks/voiceHooks'
import { OPENAI_LIVE_MODEL_STORAGE_KEY } from '@/lib/voicePickerPreferences'
import { OpenAILiveVoiceSession } from './OpenAILiveVoiceSession'
import { getCurrentRealtimeSessionId, getVoiceSession, isVoiceSessionStarted, startRealtimeSession, stopRealtimeSession } from './RealtimeSession'

const mocks = vi.hoisted(() => ({
    disposeRecorder: vi.fn(),
    startRecorder: vi.fn(),
    enqueueAudio: vi.fn(),
    clearAudio: vi.fn(),
    tool: vi.fn(),
    permissionTool: vi.fn(),
    getMicrophone: vi.fn(),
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
        clearQueue = mocks.clearAudio
        dispose = vi.fn()
    },
}))

vi.mock('./realtimeClientTools', () => ({
    realtimeClientTools: { messageCodingAgent: mocks.tool, processPermissionRequest: mocks.permissionTool },
    registerSessionStore: vi.fn(),
}))

class Socket {
    static readonly OPEN = 1
    static instances: Socket[] = []
    readyState = 1
    onopen?: () => void
    onmessage?: (event: { data: string }) => Promise<void>
    onclose?: (event: { code: number; reason: string }) => void
    send = vi.fn()
    close = vi.fn(() => { this.readyState = 3 })
    constructor(readonly url: URL) { Socket.instances.push(this) }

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

function ToastProbe() {
    const { toasts } = useToast()
    return <div>{toasts.map(toast => <p key={toast.id}>{toast.body}</p>)}</div>
}

function liveMicrophone() {
    return { getTracks: () => [], getAudioTracks: () => [{ readyState: 'live' }] } as unknown as MediaStream
}

function setup(micMuted = false) {
    vi.clearAllMocks()
    Socket.instances = []
    vi.stubGlobal('WebSocket', Socket)
    mocks.getMicrophone.mockResolvedValue(liveMicrophone())
    vi.stubGlobal('navigator', {
        language: 'en',
        languages: ['en'],
        mediaDevices: { getUserMedia: mocks.getMicrophone },
    })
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
    localStorage.setItem('hapi-lang', 'en')
    const view = render(
        <I18nProvider><ToastProvider>
            <OpenAILiveVoiceSession api={api} micMuted={micMuted} onStatusChange={status} />
            <ToastProbe />
        </ToastProvider></I18nProvider>
    )
    return { status, ...view }
}

afterEach(() => {
    cleanup()
    registerVoiceHooksStore(() => null, () => [])
    localStorage.removeItem('hapi-voice-proactive')
    localStorage.removeItem(OPENAI_LIVE_MODEL_STORAGE_KEY)
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

it.each([[null, 'gpt-live-1.1'], ['gpt-live-1.9-preview', 'gpt-live-1.9-preview']])(
    'sends the saved GPT-Live model on the next connection (%s)', async (saved, expected) => {
        setup()
        if (saved) localStorage.setItem(OPENAI_LIVE_MODEL_STORAGE_KEY, saved)
        const started = startRealtimeSession('coding-session', '')
        await waitFor(() => expect(Socket.instances).toHaveLength(1))
        const [socket] = Socket.instances
        expect(socket.url.searchParams.get('model')).toBe(expected)
        await socket.receive({ type: 'session.started' })
        await started
    }
)

it('reports a synchronous audio initialization failure in the voice status', async () => {
    const { status } = setup()
    vi.stubGlobal('AudioContext', class {
        constructor() { throw new Error('Audio unavailable') }
    })
    await startRealtimeSession('coding-session', '')
    expect(status).toHaveBeenLastCalledWith('error', 'Audio unavailable')
    expect(isVoiceSessionStarted()).toBe(false)
    expect(Socket.instances).toHaveLength(0)
})

it.each([false, true])('announces a pending permission before a single opening briefing, ready=%s', async (agentFinishes) => {
    const session = { id: 'coding-session', agentState: { requests: {
        permission: { tool: 'Read', arguments: { path: 'notes.md' } },
    } } } as unknown as Session
    registerVoiceHooksStore(() => session, () => [{
        id: 'previous-reply', seq: 1, localId: null, createdAt: 1,
        content: { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Earlier reply' } } },
    }])
    setup()
    localStorage.setItem('hapi-voice-proactive', 'true')
    const started = startRealtimeSession(session.id, { bootstrap: '', streamChunks: ['older context'] })
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    const deliveringHistory = socket.receive({ type: 'session.started' })
    await started
    if (agentFinishes) {
        voiceHooks.onReady(session.id)
        voiceHooks.onMessages(session.id, [{
            id: 'latest-reply', seq: 2, localId: null, createdAt: 2,
            content: { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Final result' } } },
        }])
    }
    await deliveringHistory
    const commentary = () => socket.sentEvents().filter(event => event.type === 'session.commentary.append')
    const [permission] = commentary()
    expect(commentary()).toHaveLength(1)
    expect(permission.content).toContain('notes.md')
    await socket.receive({ type: 'session.commentary.appended', client_event_id: permission.event_id })
    expect(commentary().slice(1)).toEqual([expect.objectContaining({ content: expect.stringContaining('latest chat context') })])
    if (agentFinishes) {
        const events = socket.sentEvents()
        const replyIndex = events.findIndex(event => event.type === 'session.thinking.append' && event.content.includes('Final result'))
        const briefingIndex = events.findIndex(event => event.type === 'session.commentary.append' && event.content.includes('latest chat context'))
        expect(replyIndex).toBeGreaterThanOrEqual(0)
        expect(briefingIndex).toBeGreaterThan(replyIndex)
        expect(commentary()[1].content).not.toContain('Earlier reply')
    }
})

it.each([true, false])('opens after the only permission resolves during context delivery, briefing=%s', async (briefing) => {
    const session = { id: 'coding-session', agentState: { requests: {
        permission: { tool: 'Read', arguments: { path: 'a'.repeat(600) } },
    } } } as unknown as Session
    let current = session
    registerVoiceHooksStore(() => current, () => [])
    setup()
    localStorage.setItem('hapi-voice-proactive', String(briefing))
    const started = startRealtimeSession(session.id, '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    const chunks = socket.sentEvents()
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every(event => event.type === 'session.thinking.append')).toBe(true)
    current = { ...session, agentState: { ...session.agentState, requests: {} } } as Session
    for (const chunk of chunks) await socket.receive({ type: 'session.thinking.appended', client_event_id: chunk.event_id })

    expect(socket.sentEvents().slice(chunks.length)).toEqual([
        expect.objectContaining({ type: 'session.commentary.append', content: expect.stringContaining(briefing ? 'brief spoken summary' : 'Greet the user') }),
    ])
})

it('notifies the user when a short permission announcement is never acknowledged', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    const [greeting] = socket.sentEvents()
    await socket.receive({ type: 'session.commentary.appended', client_event_id: greeting.event_id })
    vi.useFakeTimers()
    voiceHooks.onPermissionRequested('coding-session', 'missing-ack', 'Read', { path: 'notes.md' })
    act(() => vi.advanceTimersByTime(60_000))

    expect(screen.getByText(/review any pending permissions/)).toBeVisible()
    expect(status).toHaveBeenLastCalledWith('connected')
    expect(socket.close).not.toHaveBeenCalled()
})

it.each([true, false])('handles a late permission acknowledgment when still pending is %s', async (stillPending) => {
    const session = { id: 'coding-session', agentState: { requests: {
        permission: { tool: 'Read', arguments: { path: 'notes.md' } },
    } } } as unknown as Session
    let activeSession: Session | null = null
    registerVoiceHooksStore(() => activeSession, () => [])
    setup()
    mocks.permissionTool.mockResolvedValue('done (allowed)')
    const started = startRealtimeSession(session.id, '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    const [greeting] = socket.sentEvents()
    await socket.receive({ type: 'session.commentary.appended', client_event_id: greeting.event_id })
    activeSession = session
    vi.useFakeTimers()
    voiceHooks.onPermissionRequested(session.id, 'permission', 'Read', { path: 'notes.md' })
    const late = socket.sentEvents().at(-1)
    act(() => vi.advanceTimersByTime(60_000))
    expect(screen.getByText(/review any pending permissions/)).toBeVisible()

    if (!stillPending) activeSession = { ...session, agentState: { ...session.agentState, requests: {} } } as Session
    await socket.receive({ type: 'session.commentary.appended', client_event_id: late.event_id })
    await socket.response('permission', { type: 'response.created', response: { id: 'response' } })
    await socket.response('permission', { type: 'response.output_item.done', item: {
        type: 'function_call', call_id: 'permission-call', name: 'processPermissionRequest',
        arguments: JSON.stringify({ request_id: 'permission', decision: 'allow' }),
    } })
    await socket.response('permission', { type: 'response.completed', response: { id: 'response' } })

    expect(mocks.permissionTool).toHaveBeenCalledTimes(stillPending ? 1 : 0)
})

it('sends the persona after upgrade and queues permission speech during history delivery', async () => {
    setup()
    const started = startRealtimeSession('coding-session', { bootstrap: 'recent context', streamChunks: ['older history'] })
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    expect(socket.url.searchParams.has('systemPrompt')).toBe(false)
    socket.onopen?.()
    expect(socket.sentEvents()).toEqual([
        expect.objectContaining({ type: 'hapi.openai-live.setup', instructions: expect.any(String) }),
    ])

    const deliveringHistory = socket.receive({ type: 'session.started' })
    await started
    voiceHooks.onPermissionRequested('coding-session', 'request-1', 'Read', { path: '/project/sample.txt' })
    expect(socket.sentEvents().some(event => event.type === 'session.commentary.append')).toBe(false)
    await deliveringHistory

    const spoken = socket.sentEvents().filter(event => event.type === 'session.commentary.append')
    expect(spoken).toEqual([expect.objectContaining({ content: expect.stringContaining('request-1') })])
})

it('starts the setup timeout only after a slow microphone grant', async () => {
    let current: Pick<Session, 'id' | 'agentState'> = { id: 'coding-session', agentState: { requests: {
        'already-pending': { tool: 'Read', arguments: { path: 'already-pending.txt' } },
    } } }
    registerVoiceHooksStore(id => id === current.id ? current as Session : null, () => [])
    const { status } = setup()
    let grant!: (microphone: MediaStream) => void
    const permission = new Promise<MediaStream>(resolve => { grant = resolve })
    mocks.getMicrophone.mockReturnValueOnce(permission)
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(mocks.getMicrophone).toHaveBeenCalledOnce())
    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(21_000)
    expect(status).toHaveBeenLastCalledWith('connecting')
    expect(Socket.instances).toHaveLength(0)
    voiceHooks.onPermissionRequested('coding-session', 'resolved-before-grant', 'Read', { path: 'resolved.txt' })
    voiceHooks.onPermissionRequested('coding-session', 'already-pending', 'Read', { path: 'previous.txt' })
    current = { ...current, agentState: { requests: {
        'already-pending': { tool: 'Read', arguments: { path: 'current.txt' } },
    } } }
    const microphone = liveMicrophone()
    await act(async () => { grant(microphone) })
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    expect(mocks.startRecorder).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), microphone)
    expect(status).toHaveBeenLastCalledWith('connected')
    const spoken = socket.sentEvents().filter(event => event.type === 'session.commentary.append')
    expect(spoken).toEqual([expect.objectContaining({ content: expect.stringContaining('current.txt') })])
    expect(spoken[0].content).not.toMatch(/resolved\.txt|previous\.txt/)
})

it('rejects setup if the microphone ends while the recorder is initializing', async () => {
    const { status } = setup()
    let finishRecorder!: () => void
    mocks.startRecorder.mockReturnValueOnce(new Promise<void>(resolve => { finishRecorder = resolve }))
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    const receiving = socket.receive({ type: 'session.started' })
    const [, disconnect] = mocks.startRecorder.mock.calls[0]
    disconnect(new Error('Microphone disconnected'))
    await started
    expect(status).toHaveBeenLastCalledWith('error', 'Microphone disconnected')
    expect(socket.close).toHaveBeenCalledOnce()
    finishRecorder()
    await receiving
    expect(status).not.toHaveBeenCalledWith('connected')
})

it('dispatches a permission decision only for an identified and acknowledged request', async () => {
    setup()
    mocks.permissionTool.mockResolvedValueOnce('error (failed to allow permission)').mockResolvedValue('done [confirmed]')
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    socket.send.mockClear()
    voiceHooks.onPermissionRequested('coding-session', 'first', 'Read', { path: 'first.txt' })
    voiceHooks.onPermissionRequested('coding-session', 'second', 'Read', { path: 'second.txt' })
    const announcements = socket.sentEvents().filter(event => event.type === 'session.commentary.append')
    for (const announcement of announcements) {
        await socket.receive({ type: 'session.commentary.appended', client_event_id: announcement.event_id })
    }
    for (const [id, args] of [
        ['first-attempt', { decision: 'allow', request_id: 'second' }],
        ['identified', { decision: 'allow', request_id: 'second' }],
        ['ambiguous', { decision: 'allow' }],
        ['repeat', { decision: 'allow', request_id: 'second' }],
    ] as const) {
        await socket.response(id, { type: 'response.created', response: { id } })
        await socket.response(id, {
            type: 'response.output_item.done',
            item: { type: 'function_call', call_id: id, name: 'processPermissionRequest', arguments: JSON.stringify(args) },
        })
        await socket.response(id, { type: 'response.completed', response: { id } })
    }
    expect(mocks.permissionTool.mock.calls).toEqual([
        [{ decision: 'allow', request_id: 'second' }],
        [{ decision: 'allow', request_id: 'second' }],
    ])
    expect(socket.sentEvents()).toContainEqual(expect.objectContaining({
        type: 'response.item.create', item: expect.objectContaining({ call_id: 'ambiguous', output: expect.stringContaining('clarify') }),
    }))
})

it('stops a microphone granted after the user has stopped the connection', async () => {
    const { status } = setup()
    let grant!: (microphone: MediaStream) => void
    const permission = new Promise<MediaStream>(resolve => { grant = resolve })
    mocks.getMicrophone.mockReturnValueOnce(permission)
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(mocks.getMicrophone).toHaveBeenCalledOnce())
    await stopRealtimeSession()
    const stop = vi.fn()
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    await started
    expect(stop).toHaveBeenCalledOnce()
    expect(Socket.instances).toHaveLength(0)
    expect(status).toHaveBeenLastCalledWith('disconnected')
})

it('includes messages from the microphone prompt before the opening briefing', async () => {
    setup()
    localStorage.setItem('hapi-voice-proactive', 'true')
    let grant!: (microphone: MediaStream) => void
    mocks.getMicrophone.mockReturnValueOnce(new Promise<MediaStream>(resolve => { grant = resolve }))
    const started = startRealtimeSession('coding-session', { bootstrap: 'starting context', streamChunks: ['older context'] })
    await waitFor(() => expect(mocks.getMicrophone).toHaveBeenCalledOnce())
    voiceHooks.onMessages('coding-session', [{
        id: 'new-reply', seq: 1, localId: null, createdAt: 1,
        content: { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'The tests passed.' } } },
    }])
    expect(Socket.instances).toHaveLength(0)
    grant(liveMicrophone())
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started

    expect(socket.sentEvents().map(event => event.content)).toEqual([
        'older context', 'starting context', expect.stringContaining('The tests passed.'),
        expect.stringContaining('brief spoken summary'),
    ])
})

it('reports a late Responses configuration error and releases the microphone', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    expect(status).toHaveBeenLastCalledWith('connected')

    await act(async () => {
        await socket.receive({ type: 'error', error: { code: 'responses_validation_failed' } })
    })
    expect(status).toHaveBeenLastCalledWith('error', expect.stringContaining('gpt-6-luna'))
    expect(socket.close).toHaveBeenCalledOnce()
    expect(mocks.disposeRecorder).toHaveBeenCalledOnce()
    expect(isVoiceSessionStarted()).toBe(false)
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

it('keeps recording when the provider interrupts speech and tears down on session closure', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started

    await socket.receive({ type: 'session.output_audio.delta', delta: 'first' })
    await act(async () => { await socket.receive({ type: 'error', error: { message: 'Speech interrupted' } }) })
    expect(mocks.clearAudio).toHaveBeenCalledOnce()
    expect(socket.close).not.toHaveBeenCalled()
    expect(mocks.disposeRecorder).not.toHaveBeenCalled()
    expect(status).toHaveBeenLastCalledWith('connected')

    const [record] = mocks.startRecorder.mock.calls[0]
    record('AQI=')
    expect(socket.sentEvents()).toContainEqual({ type: 'session.input_audio.append', audio: 'AQI=' })
    await socket.receive({ type: 'session.output_audio.delta', delta: 'second' })
    expect(mocks.enqueueAudio.mock.calls).toEqual([['first'], ['second']])

    await act(async () => { await socket.receive({ type: 'session.closed', reason: 'content' }) })

    expect(socket.close).toHaveBeenCalledOnce()
    expect(mocks.disposeRecorder).toHaveBeenCalledOnce()
    expect(status).toHaveBeenLastCalledWith('disconnected')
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


it('bounds Unicode context appends and waits for the complete permission request before asking for speech', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    socket.send.mockClear()
    const text = '界🎙'.repeat(260)
    getVoiceSession()!.sendContextualUpdate(text)

    const events = socket.sentEvents()
    expect(events.filter(e => e.type === 'session.thinking.append').map(e => e.content).join('')).toBe(text)
    expect(events.every(e => new TextEncoder().encode(e.content).length <= 480)).toBe(true)
    await socket.receive({ type: 'error', error: { client_event_id: events[0].event_id, code: 'invalid_value' } })
    expect(socket.close).not.toHaveBeenCalled()
    expect(status).toHaveBeenLastCalledWith('connected')
    expect(mocks.clearAudio).not.toHaveBeenCalled()

    socket.send.mockClear()
    const request = formatPermissionRequest('coding-session', 'request-1', 'Read', {
        explanation: text,
        path: '/project/final-target.txt',
    }, 'Codex')
    getVoiceSession()!.sendTextMessage(request)
    const chunks = socket.sentEvents()
    const complete = chunks.map(event => event.content).join('')
    expect(complete.split('\n').slice(1).join('\n')).toBe(request)
    expect(chunks[0].content).not.toContain('/project/final-target.txt')
    expect(chunks.every(event => event.type === 'session.thinking.append' &&
        new TextEncoder().encode(event.content).length <= 480)).toBe(true)

    for (const chunk of chunks.slice(1)) {
        await socket.receive({ type: 'session.thinking.appended', client_event_id: chunk.event_id })
    }
    expect(socket.sentEvents()).toEqual(chunks)
    await socket.receive({ type: 'session.thinking.appended', client_event_id: chunks[0].event_id })
    expect(socket.sentEvents().slice(chunks.length)).toEqual([
        expect.objectContaining({ type: 'session.commentary.append', content: expect.stringContaining('HAPI voice update') }),
    ])

    socket.send.mockClear()
    getVoiceSession()!.sendTextMessage(request)
    const rejected = socket.sentEvents()
    await act(async () => {
        await socket.receive({ type: 'error', error: { client_event_id: rejected[0].event_id, code: 'invalid_value' } })
    })
    for (const chunk of rejected) {
        await socket.receive({ type: 'session.thinking.appended', client_event_id: chunk.event_id })
    }
    expect(socket.sentEvents()).toEqual(rejected)
    expect(screen.getByText(/review any pending permissions/)).toBeVisible()
    expect(socket.close).not.toHaveBeenCalled()
})

it('reports a permission announcement that never receives a context acknowledgment', async () => {
    const { status } = setup()
    const started = startRealtimeSession('coding-session', '')
    await waitFor(() => expect(Socket.instances).toHaveLength(1))
    const [socket] = Socket.instances
    await socket.receive({ type: 'session.started' })
    await started
    socket.send.mockClear()

    vi.useFakeTimers()
    getVoiceSession()!.sendTextMessage('Read ' + 'x'.repeat(800))
    act(() => vi.advanceTimersByTime(60_000))

    expect(screen.getByText(/review any pending permissions/)).toBeVisible()
    expect(socket.sentEvents().every(event => event.type === 'session.thinking.append')).toBe(true)
    expect(status).toHaveBeenLastCalledWith('connected')
    expect(socket.close).not.toHaveBeenCalled()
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
