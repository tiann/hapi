import { describe, expect, it, mock, test, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createVoiceRoutes } from './voice'
import { resetProviderCredentialEnvLocksForTests } from '../../config/providerCredentials'

const JWT_SECRET = new TextEncoder().encode('test-secret')

async function authHeaders() {
    const token = await new SignJWT({ uid: 1, ns: 'default' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
    return { authorization: `Bearer ${token}` }
}

function createApp(dataDir?: string) {
    const app = new Hono<WebAppEnv>()
    app.use('*', createAuthMiddleware(JWT_SECRET))
    app.route('/api', createVoiceRoutes(dataDir ? { dataDir } : {}))
    return app
}

describe('GET /api/voice/voices', () => {
    it('returns 401 without auth', async () => {
        const app = createApp()
        const res = await app.request('/api/voice/voices')
        expect(res.status).toBe(401)
    })

    it('returns empty list when ELEVENLABS_API_KEY is not set', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const prev = process.env.ELEVENLABS_API_KEY
        delete process.env.ELEVENLABS_API_KEY

        const res = await app.request('/api/voice/voices', { headers })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ voices: [] })

        if (prev) process.env.ELEVENLABS_API_KEY = prev
    })

    it('maps ElevenLabs voice fields correctly', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const prev = process.env.ELEVENLABS_API_KEY
        process.env.ELEVENLABS_API_KEY = 'test-key'

        const fetchMock = mock(() => Promise.resolve(new Response(JSON.stringify({
            voices: [
                { voice_id: 'v1', name: 'Alice', preview_url: 'https://cdn.example/a.mp3', category: 'premade' },
                { voice_id: 'v2', name: 'MyClone', preview_url: 'https://cdn.example/c.mp3', category: 'cloned' },
            ]
        }), { status: 200 })))

        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = fetchMock

        const res = await app.request('/api/voice/voices', { headers })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({
            voices: [
                { id: 'v1', name: 'Alice', previewUrl: 'https://cdn.example/a.mp3', category: 'premade' },
                { id: 'v2', name: 'MyClone', previewUrl: 'https://cdn.example/c.mp3', category: 'cloned' },
            ]
        })

        global.fetch = originalFetch
        if (prev) process.env.ELEVENLABS_API_KEY = prev
        else delete process.env.ELEVENLABS_API_KEY
    })
})

describe('voice transcription routes', () => {
    test('discovers only providers configured at hub startup', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const previous = {
            openai: process.env.OPENAI_API_KEY,
            elevenlabs: process.env.ELEVENLABS_API_KEY,
            deepgram: process.env.DEEPGRAM_API_KEY,
            groq: process.env.GROQ_API_KEY,
            baseUrl: process.env.TRANSCRIPTION_BASE_URL,
            model: process.env.TRANSCRIPTION_MODEL
        }
        delete process.env.OPENAI_API_KEY
        delete process.env.ELEVENLABS_API_KEY
        delete process.env.DEEPGRAM_API_KEY
        delete process.env.GROQ_API_KEY
        delete process.env.TRANSCRIPTION_BASE_URL
        delete process.env.TRANSCRIPTION_MODEL
        process.env.OPENAI_API_KEY = 'server-only-key'
        process.env.GROQ_API_KEY = 'groq-server-key'
        process.env.TRANSCRIPTION_BASE_URL = 'http://localhost:8000/v1'
        process.env.TRANSCRIPTION_MODEL = 'local-whisper'

        const res = await app.request('/api/voice/transcription/providers', { headers })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ providers: [
            { id: 'openai', label: 'OpenAI', modes: ['standard', 'realtime'] },
            { id: 'groq', label: 'Groq', modes: ['standard'] },
            { id: 'openai-compatible', label: 'OpenAI-compatible / local', modes: ['standard'] }
        ] })

        for (const [key, value] of Object.entries({
            OPENAI_API_KEY: previous.openai,
            ELEVENLABS_API_KEY: previous.elevenlabs,
            DEEPGRAM_API_KEY: previous.deepgram,
            GROQ_API_KEY: previous.groq,
            TRANSCRIPTION_BASE_URL: previous.baseUrl,
            TRANSCRIPTION_MODEL: previous.model
        })) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })

    test('proxies a bounded recording to OpenAI with the default best model', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const previousKey = process.env.OPENAI_API_KEY
        process.env.OPENAI_API_KEY = 'server-only-key'
        const originalFetch = global.fetch
        let upstreamUrl = ''
        let upstreamInit: RequestInit | undefined
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            upstreamUrl = String(input)
            upstreamInit = init
            return new Response(JSON.stringify({ text: 'transcribed text', language: 'en' }), { status: 200 })
        }) as typeof fetch

        const form = new FormData()
        form.set('provider', 'openai')
        form.set('mode', 'standard')
        form.set('language', 'zh-CN')
        form.set('file', new File(['audio bytes'], 'speech.webm', { type: 'audio/webm' }))
        const res = await app.request('/api/voice/transcription', { method: 'POST', headers, body: form })

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ text: 'transcribed text', language: 'en' })
        expect(upstreamUrl).toBe('https://api.openai.com/v1/audio/transcriptions')
        expect(new Headers(upstreamInit?.headers).get('authorization')).toBe('Bearer server-only-key')
        expect(upstreamInit?.body).toBeInstanceOf(FormData)
        expect((upstreamInit?.body as FormData).get('model')).toBe('gpt-transcribe')
        expect((upstreamInit?.body as FormData).get('languages[]')).toBe('zh-cn')

        form.set('language', 'en-US')
        const englishRes = await app.request('/api/voice/transcription', { method: 'POST', headers, body: form })
        expect(englishRes.status).toBe(200)
        expect((upstreamInit?.body as FormData).get('languages[]')).toBe('en')

        global.fetch = originalFetch
        if (previousKey === undefined) delete process.env.OPENAI_API_KEY
        else process.env.OPENAI_API_KEY = previousKey
    })

    test('preserves the selected locale for OpenAI-compatible transcription', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const previous = {
            baseUrl: process.env.TRANSCRIPTION_BASE_URL,
            model: process.env.TRANSCRIPTION_MODEL,
            apiKey: process.env.TRANSCRIPTION_API_KEY
        }
        process.env.TRANSCRIPTION_BASE_URL = 'http://localhost:8000/v1'
        process.env.TRANSCRIPTION_MODEL = 'local-whisper'
        process.env.TRANSCRIPTION_API_KEY = 'server-only-key'
        const originalFetch = global.fetch
        let upstreamInit: RequestInit | undefined
        // @ts-expect-error test override
        global.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            upstreamInit = init
            return new Response(JSON.stringify({ text: 'transcribed text' }), { status: 200 })
        }) as typeof fetch

        const form = new FormData()
        form.set('provider', 'openai-compatible')
        form.set('mode', 'standard')
        form.set('language', 'zh-TW')
        form.set('file', new File(['audio bytes'], 'speech.webm', { type: 'audio/webm' }))
        const res = await app.request('/api/voice/transcription', { method: 'POST', headers, body: form })

        expect(res.status).toBe(200)
        expect((upstreamInit?.body as FormData).get('language')).toBe('zh-TW')

        global.fetch = originalFetch
        for (const [key, value] of Object.entries({
            TRANSCRIPTION_BASE_URL: previous.baseUrl,
            TRANSCRIPTION_MODEL: previous.model,
            TRANSCRIPTION_API_KEY: previous.apiKey
        })) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })

    test('proxies a bounded recording to Groq with whisper-large-v3', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const previousKey = process.env.GROQ_API_KEY
        process.env.GROQ_API_KEY = 'groq-server-key'
        const originalFetch = global.fetch
        let upstreamUrl = ''
        let upstreamInit: RequestInit | undefined
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            upstreamUrl = String(input)
            upstreamInit = init
            return new Response(JSON.stringify({ text: 'groq transcription', language: 'zh' }), { status: 200 })
        }) as typeof fetch

        const form = new FormData()
        form.set('provider', 'groq')
        form.set('mode', 'standard')
        form.set('language', 'zh-CN')
        form.set('file', new File(['audio bytes'], 'speech.webm', { type: 'audio/webm' }))
        const res = await app.request('/api/voice/transcription', { method: 'POST', headers, body: form })

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ text: 'groq transcription', language: 'zh' })
        expect(upstreamUrl).toBe('https://api.groq.com/openai/v1/audio/transcriptions')
        expect(new Headers(upstreamInit?.headers).get('authorization')).toBe('Bearer groq-server-key')
        expect(upstreamInit?.body).toBeInstanceOf(FormData)
        expect((upstreamInit?.body as FormData).get('model')).toBe('whisper-large-v3')
        expect((upstreamInit?.body as FormData).get('language')).toBe('zh')

        global.fetch = originalFetch
        if (previousKey === undefined) delete process.env.GROQ_API_KEY
        else process.env.GROQ_API_KEY = previousKey
    })

    test('rejects unsupported files before calling a provider', async () => {
        const app = createApp()
        const headers = await authHeaders()
        const form = new FormData()
        form.set('provider', 'openai')
        form.set('file', new File(['not audio'], 'notes.txt', { type: 'text/plain' }))

        const res = await app.request('/api/voice/transcription', { method: 'POST', headers, body: form })
        expect(res.status).toBe(400)
        expect(await res.json()).toEqual({ error: 'Unsupported audio file type' })
    })

    test('rejects oversized request bodies before multipart parsing', async () => {
        const app = createApp()
        const res = await app.request('/api/voice/transcription', {
            method: 'POST',
            headers: {
                ...(await authHeaders()),
                'content-length': String(27 * 1024 * 1024),
                'content-type': 'multipart/form-data; boundary=test'
            },
            body: '--test--'
        })

        expect(res.status).toBe(413)
        expect(await res.json()).toEqual({ error: 'Audio file too large' })
    })

    test('mints provider-specific short-lived realtime credentials without exposing API keys', async () => {
        const app = createApp()
        const headers = { ...(await authHeaders()), 'content-type': 'application/json' }
        const previous = {
            openai: process.env.OPENAI_API_KEY,
            elevenlabs: process.env.ELEVENLABS_API_KEY,
            deepgram: process.env.DEEPGRAM_API_KEY
        }
        process.env.OPENAI_API_KEY = 'openai-server-key'
        process.env.ELEVENLABS_API_KEY = 'elevenlabs-server-key'
        process.env.DEEPGRAM_API_KEY = 'deepgram-server-key'
        const originalFetch = global.fetch
        const requests: Array<{ url: string; init?: RequestInit }> = []
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            requests.push({ url, init })
            if (url.endsWith('/realtime/client_secrets')) {
                return new Response(JSON.stringify({ value: 'openai-client-token' }), { status: 200 })
            }
            if (url.endsWith('/single-use-token/realtime_scribe')) {
                return new Response(JSON.stringify({ token: 'elevenlabs-client-token' }), { status: 200 })
            }
            return new Response(JSON.stringify({ access_token: 'deepgram-client-token' }), { status: 200 })
        }) as typeof fetch

        for (const provider of ['openai', 'elevenlabs', 'deepgram'] as const) {
            const res = await app.request('/api/voice/transcription/realtime-token', {
                method: 'POST',
                headers,
                body: JSON.stringify({ provider, language: 'zh-TW' })
            })
            expect(res.status).toBe(200)
            expect(await res.json()).toEqual({ token: `${provider}-client-token` })
        }
        const englishOpenAI = await app.request('/api/voice/transcription/realtime-token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ provider: 'openai', language: 'en-US' })
        })
        expect(englishOpenAI.status).toBe(200)

        expect(requests.map((request) => request.url)).toEqual([
            'https://api.openai.com/v1/realtime/client_secrets',
            'https://api.elevenlabs.io/v1/single-use-token/realtime_scribe',
            'https://api.deepgram.com/v1/auth/grant',
            'https://api.openai.com/v1/realtime/client_secrets'
        ])
        expect(new Headers(requests[0]?.init?.headers).get('authorization')).toBe('Bearer openai-server-key')
        expect(JSON.parse(String(requests[0]?.init?.body))).toMatchObject({
            session: {
                type: 'transcription',
                audio: { input: { transcription: { model: 'gpt-live-transcribe', languages: ['zh-tw'] } } }
            }
        })
        expect(JSON.parse(String(requests[3]?.init?.body))).toMatchObject({
            session: { audio: { input: { transcription: { languages: ['en'] } } } }
        })
        expect(new Headers(requests[1]?.init?.headers).get('xi-api-key')).toBe('elevenlabs-server-key')
        expect(new Headers(requests[2]?.init?.headers).get('authorization')).toBe('Token deepgram-server-key')

        global.fetch = originalFetch
        for (const [key, value] of Object.entries({
            OPENAI_API_KEY: previous.openai,
            ELEVENLABS_API_KEY: previous.elevenlabs,
            DEEPGRAM_API_KEY: previous.deepgram
        })) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })
})

describe('POST /api/voice/token', () => {
    it('rejects a malformed body instead of using the default agent', async () => {
        const prevKey = process.env.ELEVENLABS_API_KEY
        const originalFetch = global.fetch
        process.env.ELEVENLABS_API_KEY = 'test-key'
        let upstreamCalls = 0
        // @ts-expect-error test override
        global.fetch = (async () => {
            upstreamCalls += 1
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        try {
            const res = await createApp().request('/api/voice/token', {
                method: 'POST',
                headers: { ...(await authHeaders()), 'content-type': 'application/json' },
                body: '{"customAgentId":"agent_custom"'
            })

            expect(res.status).toBe(400)
            expect(await res.json()).toEqual({ allowed: false, error: 'Invalid JSON body' })
            expect(upstreamCalls).toBe(0)
        } finally {
            global.fetch = originalFetch
            if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY
            else process.env.ELEVENLABS_API_KEY = prevKey
        }
    })

    it('creates/selects voice-specific agent when voiceId is provided', async () => {
        const app = createApp()
        const headers = {
            ...(await authHeaders()),
            'content-type': 'application/json'
        }

        const prevKey = process.env.ELEVENLABS_API_KEY
        const prevAgent = process.env.ELEVENLABS_AGENT_ID
        process.env.ELEVENLABS_API_KEY = 'test-key'
        delete process.env.ELEVENLABS_AGENT_ID

        const requests: Array<{ url: string; init?: RequestInit }> = []
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            requests.push({ url, init })

            if (url.endsWith('/convai/agents') && init?.method === 'GET') {
                return new Response(JSON.stringify({ agents: [] }), { status: 200 })
            }
            if (url.endsWith('/convai/agents/create') && init?.method === 'POST') {
                return new Response(JSON.stringify({ agent_id: 'agent_voice_alice' }), { status: 200 })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) {
                return new Response(JSON.stringify({ token: 'tok_alice' }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        const res = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId: 'alice-voice-id' })
        })

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({
            allowed: true,
            token: 'tok_alice',
            agentId: 'agent_voice_alice'
        })

        const createCall = requests.find(r => r.url.endsWith('/convai/agents/create'))
        expect(createCall).toBeTruthy()
        const createBody = JSON.parse(String(createCall?.init?.body))
        expect(createBody.name).toContain('[voice:alice-voice-id]')
        expect(createBody.conversation_config?.tts?.voice_id).toBe('alice-voice-id')

        global.fetch = originalFetch
        if (prevKey) process.env.ELEVENLABS_API_KEY = prevKey
        else delete process.env.ELEVENLABS_API_KEY
        if (prevAgent) process.env.ELEVENLABS_AGENT_ID = prevAgent
        else delete process.env.ELEVENLABS_AGENT_ID
    })

    it('reconciles platform_settings.overrides on existing agents (one PATCH per process)', async () => {
        const app = createApp()
        const headers = {
            ...(await authHeaders()),
            'content-type': 'application/json'
        }

        const prevKey = process.env.ELEVENLABS_API_KEY
        const prevAgent = process.env.ELEVENLABS_AGENT_ID
        process.env.ELEVENLABS_API_KEY = 'test-key-ensure'
        delete process.env.ELEVENLABS_AGENT_ID

        const existingAgentId = `agent_ensure_${Math.random().toString(36).slice(2, 10)}`
        const existingAgentName = `Hapi Voice Assistant [voice:ensure-voice-${Math.random().toString(36).slice(2, 6)}]`
        const voiceId = existingAgentName.match(/\[voice:([^\]]+)\]/)?.[1] ?? ''

        const patchCalls: Array<{ url: string; body: unknown }> = []
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)

            if (url.endsWith('/convai/agents') && init?.method === 'GET') {
                return new Response(JSON.stringify({
                    agents: [{ agent_id: existingAgentId, name: existingAgentName }]
                }), { status: 200 })
            }
            if (
                url.includes(`/convai/agents/${existingAgentId}`)
                && init?.method === 'PATCH'
            ) {
                const body = init?.body ? JSON.parse(String(init.body)) : null
                patchCalls.push({ url, body })
                return new Response(JSON.stringify({ agent_id: existingAgentId }), { status: 200 })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) {
                return new Response(JSON.stringify({ token: 'tok_ensure' }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        const first = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId })
        })
        expect(first.status).toBe(200)
        expect(await first.json()).toMatchObject({
            allowed: true,
            agentId: existingAgentId,
            token: 'tok_ensure'
        })

        expect(patchCalls.length).toBeGreaterThanOrEqual(1)
        const patchedBody = patchCalls[0]?.body as {
            platform_settings?: {
                overrides?: {
                    conversation_config_override?: {
                        agent?: { language?: boolean; prompt?: { prompt?: boolean } }
                        tts?: {
                            voice_id?: boolean
                            stability?: boolean
                            similarity_boost?: boolean
                            style?: boolean
                            speed?: boolean
                        }
                    }
                }
            }
        }
        const overrides = patchedBody.platform_settings?.overrides?.conversation_config_override
        expect(overrides?.agent?.language).toBe(true)
        expect(overrides?.agent?.prompt?.prompt).toBe(true)
        expect(overrides?.tts?.voice_id).toBe(true)
        expect(overrides?.tts?.stability).toBe(true)
        expect(overrides?.tts?.similarity_boost).toBe(true)
        expect(overrides?.tts?.style).toBe(true)
        expect(overrides?.tts?.speed).toBe(true)

        // Second call within the same process must NOT re-issue the PATCH.
        const before = patchCalls.length
        const second = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId })
        })
        expect(second.status).toBe(200)
        expect(patchCalls.length).toBe(before)

        global.fetch = originalFetch
        if (prevKey) process.env.ELEVENLABS_API_KEY = prevKey
        else delete process.env.ELEVENLABS_API_KEY
        if (prevAgent) process.env.ELEVENLABS_AGENT_ID = prevAgent
        else delete process.env.ELEVENLABS_AGENT_ID
    })

    it('prefers voice-specific agent over ELEVENLABS_AGENT_ID when voiceId is provided', async () => {
        const app = createApp()
        const headers = {
            ...(await authHeaders()),
            'content-type': 'application/json'
        }

        const prevKey = process.env.ELEVENLABS_API_KEY
        const prevAgent = process.env.ELEVENLABS_AGENT_ID
        process.env.ELEVENLABS_API_KEY = 'test-key'
        process.env.ELEVENLABS_AGENT_ID = 'env_default_agent'

        const requests: Array<{ url: string; init?: RequestInit }> = []
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            requests.push({ url, init })

            if (url.endsWith('/convai/agents') && init?.method === 'GET') {
                return new Response(JSON.stringify({ agents: [] }), { status: 200 })
            }
            if (url.endsWith('/convai/agents/create') && init?.method === 'POST') {
                return new Response(JSON.stringify({ agent_id: 'agent_voice_jessicax' }), { status: 200 })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) {
                return new Response(JSON.stringify({ token: 'tok_jessicax' }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        const res = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId: 'jessicax-voice-id' })
        })

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({
            allowed: true,
            token: 'tok_jessicax',
            agentId: 'agent_voice_jessicax'
        })

        const tokenCall = requests.find(r => r.url.includes('/convai/conversation/token?agent_id='))
        expect(tokenCall?.url).toContain('agent_id=agent_voice_jessicax')
        expect(tokenCall?.url).not.toContain('agent_id=env_default_agent')

        global.fetch = originalFetch
        if (prevKey) process.env.ELEVENLABS_API_KEY = prevKey
        else delete process.env.ELEVENLABS_API_KEY
        if (prevAgent) process.env.ELEVENLABS_AGENT_ID = prevAgent
        else delete process.env.ELEVENLABS_AGENT_ID
    })
})

describe('POST /api/voice/token default voice choice', () => {
    const JADE = 'g7LVvkPWALzPxOQbF6OE'
    const accountVoices = [
        { voice_id: 'library_pro', category: 'professional', is_owner: false },
        { voice_id: 'library_generated', category: 'generated', is_owner: false },
        { voice_id: 'premade_voice', category: 'premade', is_owner: false },
        { voice_id: 'unconfirmed_generated', category: 'generated' },
        { voice_id: 'own_generated', category: 'generated', is_owner: true }
    ]

    // ElevenLabs accepts every voice at creation here, so only the choice made before it matters.
    async function runToken(opts: { tier?: string; voices?: readonly unknown[] | number | 'offline'; voiceId?: string }) {
        const prevKey = process.env.ELEVENLABS_API_KEY
        const prevAgent = process.env.ELEVENLABS_AGENT_ID
        // The agent cache is keyed by the first and last four characters of the key.
        process.env.ELEVENLABS_API_KEY = `${Math.random().toString(36).slice(2, 6)}-default-${Math.random().toString(36).slice(2, 6)}`
        delete process.env.ELEVENLABS_AGENT_ID

        const createdWith: string[] = []
        const calls: string[] = []
        const fail = (status: number) => Response.json({ detail: { status: 'error' } }, { status })
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            calls.push(url)
            if (url.endsWith('/convai/agents')) return Response.json({ agents: [] })
            if (url.endsWith('/user/subscription')) return opts.tier ? Response.json({ tier: opts.tier }) : fail(401)
            if (url.endsWith('/voices')) {
                if (opts.voices === 'offline') throw new TypeError('fetch failed')
                if (typeof opts.voices === 'number') return fail(opts.voices)
                return Response.json({ voices: opts.voices ?? accountVoices })
            }
            if (url.endsWith('/convai/agents/create')) {
                const id = JSON.parse(String(init?.body)).conversation_config.tts.voice_id as string
                createdWith.push(id)
                return Response.json({ agent_id: `agent_${id}` })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) return Response.json({ token: 'tok' })
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        try {
            const res = await createApp().request('/api/voice/token', {
                method: 'POST',
                headers: { ...(await authHeaders()), 'content-type': 'application/json' },
                body: JSON.stringify(opts.voiceId ? { voiceId: opts.voiceId } : {})
            })
            const body = await res.json() as { allowed: boolean; agentId?: string; error?: string }
            const checkedAccount = calls.some(url => url.endsWith('/user/subscription') || url.endsWith('/voices'))
            return { status: res.status, body, createdWith, checkedAccount }
        } finally {
            global.fetch = originalFetch
            if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY
            else process.env.ELEVENLABS_API_KEY = prevKey
            if (prevAgent === undefined) delete process.env.ELEVENLABS_AGENT_ID
            else process.env.ELEVENLABS_AGENT_ID = prevAgent
        }
    }

    for (const tier of ['free', undefined]) {
        it(`uses a voice the account owns when the plan is ${tier ?? 'unknown'}`, async () => {
            const { status, body, createdWith } = await runToken({ tier })
            expect(status).toBe(200)
            expect(body).toMatchObject({ allowed: true, agentId: 'agent_own_generated' })
            expect(createdWith).toEqual(['own_generated'])
        })
    }

    it('uses a voice the account cloned', async () => {
        const { createdWith } = await runToken({
            tier: 'free',
            voices: [...accountVoices.slice(0, 4), { voice_id: 'own_cloned', category: 'cloned', is_owner: true }]
        })
        expect(createdWith).toEqual(['own_cloned'])
    })

    // The agent outlives the request, so an expiring premade voice would be kept past its end date.
    it('creates nothing on a free plan with only premade voices and voices it may not own, and says why', async () => {
        const { status, body, createdWith } = await runToken({ tier: 'free', voices: accountVoices.slice(0, 4) })
        expect(status).toBe(500)
        expect(body.error).toContain('Create a voice in ElevenLabs')
        expect(createdWith).toEqual([])
    })

    for (const [voices, advice] of [
        [401, 'Check that your API key can read voices'],
        [403, 'Check that your API key can read voices'],
        [429, 'Try again in a few minutes'],
        [503, 'Try again in a few minutes'],
        ['offline', 'Try again in a few minutes']
    ] as const) {
        it(`creates nothing on a free plan when the voice list fails (${voices}), and gives matching advice`, async () => {
            const { status, body, createdWith } = await runToken({ tier: 'free', voices })
            expect(status).toBe(500)
            expect(body.error).toContain('Could not list your ElevenLabs voices')
            expect(body.error).toContain(advice)
            expect(createdWith).toEqual([])
        })
    }

    it('keeps the default voice on a paid plan', async () => {
        const { createdWith } = await runToken({ tier: 'starter' })
        expect(createdWith).toEqual([JADE])
    })

    for (const [label, voices] of [
        ['is empty', []],
        ['is unreadable', 401],
        ['is unavailable', 503],
        ['has no lasting voice', accountVoices.slice(0, 4)]
    ] as const) {
        it(`keeps the default voice when the plan is unknown and the voice list ${label}`, async () => {
            const { createdWith } = await runToken({ voices })
            expect(createdWith).toEqual([JADE])
        })
    }

    it('keeps a voice the user chose, without checking the account', async () => {
        const { createdWith, checkedAccount } = await runToken({ tier: 'free', voiceId: 'chosen_voice' })
        expect(createdWith).toEqual(['chosen_voice'])
        expect(checkedAccount).toBe(false)
    })
})

describe('POST /api/voice/token max conversation duration', () => {
    type Call = { url: string; method?: string; body: any }

    async function runToken(opts: {
        env?: string
        existingAgent?: boolean
        envAgentId?: string
    }) {
        const app = createApp()
        const headers = { ...(await authHeaders()), 'content-type': 'application/json' }
        const suffix = Math.random().toString(36).slice(2, 10)
        const voiceId = `dur-voice-${suffix}`
        const prev = {
            key: process.env.ELEVENLABS_API_KEY,
            agent: process.env.ELEVENLABS_AGENT_ID,
            max: process.env.ELEVENLABS_MAX_DURATION_SECONDS
        }
        process.env.ELEVENLABS_API_KEY = `dur-key-${suffix}`
        if (opts.envAgentId) process.env.ELEVENLABS_AGENT_ID = opts.envAgentId
        else delete process.env.ELEVENLABS_AGENT_ID
        if (opts.env === undefined) delete process.env.ELEVENLABS_MAX_DURATION_SECONDS
        else process.env.ELEVENLABS_MAX_DURATION_SECONDS = opts.env

        const calls: Call[] = []
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            const body = init?.body ? JSON.parse(String(init.body)) : null
            calls.push({ url, method: init?.method, body })
            if (url.endsWith('/convai/agents') && init?.method === 'GET') {
                return new Response(JSON.stringify({
                    agents: opts.existingAgent
                        ? [{ agent_id: `agent_${suffix}`, name: `Hapi Voice Assistant [voice:${voiceId}]` }]
                        : []
                }), { status: 200 })
            }
            if (url.endsWith('/convai/agents/create')) {
                return new Response(JSON.stringify({ agent_id: `agent_${suffix}` }), { status: 200 })
            }
            if (init?.method === 'PATCH') {
                return new Response(JSON.stringify({}), { status: 200 })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) {
                return new Response(JSON.stringify({ token: 'tok' }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        try {
            const res = await app.request('/api/voice/token', {
                method: 'POST',
                headers,
                body: JSON.stringify(opts.envAgentId ? {} : { voiceId })
            })
            return { res, calls }
        } finally {
            global.fetch = originalFetch
            for (const [name, value] of [
                ['ELEVENLABS_API_KEY', prev.key],
                ['ELEVENLABS_AGENT_ID', prev.agent],
                ['ELEVENLABS_MAX_DURATION_SECONDS', prev.max]
            ] as const) {
                if (value === undefined) delete process.env[name]
                else process.env[name] = value
            }
        }
    }

    it('creates new agents with the default 1800s cap (not ElevenLabs\' 600s)', async () => {
        const { res, calls } = await runToken({})
        expect(res.status).toBe(200)
        const create = calls.find(c => c.url.endsWith('/convai/agents/create'))
        expect(create?.body.conversation_config.conversation.max_duration_seconds).toBe(1800)
    })

    it('creates new agents with the configured cap', async () => {
        const { calls } = await runToken({ env: '3600' })
        const create = calls.find(c => c.url.endsWith('/convai/agents/create'))
        expect(create?.body.conversation_config.conversation.max_duration_seconds).toBe(3600)
    })

    it('reconciles the cap onto existing hub-managed agents', async () => {
        const { res, calls } = await runToken({ env: '3600', existingAgent: true })
        expect(res.status).toBe(200)
        expect(calls.some(c => c.url.endsWith('/convai/agents/create'))).toBe(false)
        const patch = calls.find(c => c.method === 'PATCH')
        expect(patch?.body.conversation_config.conversation.max_duration_seconds).toBe(3600)
    })

    it('records the cap it sent when the setting changes during the account lookup', async () => {
        const headers = { ...(await authHeaders()), 'content-type': 'application/json' }
        const names = ['ELEVENLABS_API_KEY', 'ELEVENLABS_AGENT_ID', 'ELEVENLABS_MAX_DURATION_SECONDS'] as const
        const prev = names.map(name => process.env[name])
        const suffix = Math.random().toString(36).slice(2, 10)
        process.env.ELEVENLABS_API_KEY = `${suffix}-cap-${suffix}`
        delete process.env.ELEVENLABS_AGENT_ID
        process.env.ELEVENLABS_MAX_DURATION_SECONDS = '1800'

        const sent: Array<[string | undefined, number | undefined]> = []
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            if (url.endsWith('/convai/agents')) return Response.json({ agents: [] })
            if (url.endsWith('/user/subscription')) {
                process.env.ELEVENLABS_MAX_DURATION_SECONDS = '3600'
                return Response.json({ tier: 'starter' })
            }
            if (url.endsWith('/convai/agents/create') || init?.method === 'PATCH') {
                const body = JSON.parse(String(init?.body))
                sent.push([init?.method, body.conversation_config?.conversation?.max_duration_seconds])
                return Response.json({ agent_id: `agent_${suffix}` })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) return Response.json({ token: 'tok' })
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        try {
            const app = createApp()
            const request = () => app.request('/api/voice/token', { method: 'POST', headers, body: '{}' })
            expect((await request()).status).toBe(200)
            process.env.ELEVENLABS_MAX_DURATION_SECONDS = '1800'
            expect((await request()).status).toBe(200)
            expect(sent).toEqual([['POST', 3600], ['PATCH', 1800]])
        } finally {
            global.fetch = originalFetch
            names.forEach((name, i) => {
                if (prev[i] === undefined) delete process.env[name]
                else process.env[name] = prev[i]
            })
        }
    })

    it('does not touch the cap on operator-supplied agents', async () => {
        const { calls } = await runToken({ env: '3600', envAgentId: 'agent_operator_owned' })
        const patch = calls.find(c => c.method === 'PATCH')
        expect(patch).toBeTruthy()
        expect(patch?.body.conversation_config).toBeUndefined()
    })

    for (const bad of ['59', '7201', 'abc', '1800.5']) {
        it(`rejects out-of-range/invalid value "${bad}" with a clear message and creates nothing`, async () => {
            const { res, calls } = await runToken({ env: bad })
            expect(res.status).toBe(500)
            const json = await res.json() as { allowed: boolean; error: string }
            expect(json.allowed).toBe(false)
            expect(json.error).toContain('ELEVENLABS_MAX_DURATION_SECONDS must be an integer between 60 and 7200')
            expect(calls.some(c => c.url.endsWith('/convai/agents/create'))).toBe(false)
        })
    }
})

describe('GET /api/voice/backend', () => {
    const originalEnv = {
        VOICE_BACKEND: process.env.VOICE_BACKEND,
        ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
        DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
        QWEN_API_KEY: process.env.QWEN_API_KEY
    }

    afterEach(() => {
        for (const [key, value] of Object.entries(originalEnv)) {
            if (value === undefined) {
                delete process.env[key]
            } else {
                process.env[key] = value
            }
        }
    })

    test('returns no backend when no voice credentials are configured', async () => {
        delete process.env.VOICE_BACKEND
        delete process.env.ELEVENLABS_API_KEY
        delete process.env.GEMINI_API_KEY
        delete process.env.GOOGLE_API_KEY
        delete process.env.DASHSCOPE_API_KEY
        delete process.env.QWEN_API_KEY
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/backend', { headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { backend: string | null; backends: string[] }
        expect(body).toEqual({ backend: null, backends: [] })
    })

    test('returns elevenlabs by default with backends list', async () => {
        delete process.env.VOICE_BACKEND
        delete process.env.GEMINI_API_KEY
        delete process.env.GOOGLE_API_KEY
        delete process.env.DASHSCOPE_API_KEY
        delete process.env.QWEN_API_KEY
        process.env.ELEVENLABS_API_KEY = 'test-el'
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/backend', { headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { backend: string; backends: string[] }
        expect(body.backend).toBe('elevenlabs')
        expect(body.backends).toEqual(['elevenlabs'])
    })

    test('returns gemini-live when configured and key present', async () => {
        process.env.VOICE_BACKEND = 'gemini-live'
        process.env.GEMINI_API_KEY = 'test-gm'
        delete process.env.ELEVENLABS_API_KEY
        delete process.env.DASHSCOPE_API_KEY
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/backend', { headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { backend: string; backends: string[] }
        expect(body.backend).toBe('gemini-live')
        expect(body.backends).toEqual(['gemini-live'])
    })

    test('lists every backend with credentials', async () => {
        process.env.VOICE_BACKEND = 'gemini-live'
        process.env.ELEVENLABS_API_KEY = 'test-el'
        process.env.GEMINI_API_KEY = 'test-gm'
        process.env.DASHSCOPE_API_KEY = 'test-qw'
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/backend', { headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { backend: string; backends: string[] }
        expect(body.backend).toBe('gemini-live')
        expect(body.backends).toEqual(['elevenlabs', 'gemini-live', 'qwen-realtime'])
    })

    test('falls back to elevenlabs for unknown VOICE_BACKEND values', async () => {
        process.env.VOICE_BACKEND = 'unknown-backend'
        delete process.env.GEMINI_API_KEY
        delete process.env.GOOGLE_API_KEY
        delete process.env.DASHSCOPE_API_KEY
        delete process.env.QWEN_API_KEY
        process.env.ELEVENLABS_API_KEY = 'test-el'
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/backend', { headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { backend: string; backends: string[] }
        expect(body.backend).toBe('elevenlabs')
        expect(body.backends).toEqual(['elevenlabs'])
    })
})

describe('POST /api/voice/gemini-token', () => {
    const origGemini = process.env.GEMINI_API_KEY
    const origGoogle = process.env.GOOGLE_API_KEY

    afterEach(() => {
        if (origGemini === undefined) delete process.env.GEMINI_API_KEY
        else process.env.GEMINI_API_KEY = origGemini
        if (origGoogle === undefined) delete process.env.GOOGLE_API_KEY
        else process.env.GOOGLE_API_KEY = origGoogle
    })

    test('returns 400 when no API key configured', async () => {
        delete process.env.GEMINI_API_KEY
        delete process.env.GOOGLE_API_KEY
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/gemini-token', { method: 'POST', headers })
        expect(res.status).toBe(400)
        const body = await res.json() as { allowed: boolean; error: string }
        expect(body.allowed).toBe(false)
        expect(body.error).toContain('not configured')
    })

    test('returns proxied wsUrl when GEMINI_API_KEY is set', async () => {
        process.env.GEMINI_API_KEY = 'test-gemini-key'
        delete process.env.GOOGLE_API_KEY
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/gemini-token', { method: 'POST', headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { allowed: boolean; apiKey: string; wsUrl: string }
        expect(body.allowed).toBe(true)
        expect(body.apiKey).toBe('proxied')
        expect(body.wsUrl).toContain('/api/voice/gemini-ws')
    })

    test('falls back to GOOGLE_API_KEY', async () => {
        delete process.env.GEMINI_API_KEY
        process.env.GOOGLE_API_KEY = 'test-google-key'
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/gemini-token', { method: 'POST', headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { allowed: boolean; apiKey: string; wsUrl: string }
        expect(body.allowed).toBe(true)
        expect(body.apiKey).toBe('proxied')
        expect(body.wsUrl).toContain('/api/voice/gemini-ws')
    })
})

describe('POST /api/voice/qwen-token', () => {
    const origDash = process.env.DASHSCOPE_API_KEY
    const origQwen = process.env.QWEN_API_KEY

    afterEach(() => {
        if (origDash === undefined) delete process.env.DASHSCOPE_API_KEY
        else process.env.DASHSCOPE_API_KEY = origDash
        if (origQwen === undefined) delete process.env.QWEN_API_KEY
        else process.env.QWEN_API_KEY = origQwen
    })

    test('returns 400 when no API key configured', async () => {
        delete process.env.DASHSCOPE_API_KEY
        delete process.env.QWEN_API_KEY
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/qwen-token', { method: 'POST', headers })
        expect(res.status).toBe(400)
        const body = await res.json() as { allowed: boolean; error: string }
        expect(body.allowed).toBe(false)
        expect(body.error).toContain('not configured')
    })

    test('returns wsUrl when DASHSCOPE_API_KEY is set (no raw key exposed)', async () => {
        process.env.DASHSCOPE_API_KEY = 'test-dash-key'
        delete process.env.QWEN_API_KEY
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/qwen-token', { method: 'POST', headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { allowed: boolean; wsUrl: string }
        expect(body.allowed).toBe(true)
        expect(body.wsUrl).toContain('/api/voice/qwen-ws')
        expect(body).not.toHaveProperty('apiKey')
    })

    test('falls back to QWEN_API_KEY', async () => {
        delete process.env.DASHSCOPE_API_KEY
        process.env.QWEN_API_KEY = 'test-qwen-key'
        const app = createApp()
        const headers = await authHeaders()
        const res = await app.request('/api/voice/qwen-token', { method: 'POST', headers })
        expect(res.status).toBe(200)
        const body = await res.json() as { allowed: boolean; wsUrl: string }
        expect(body.allowed).toBe(true)
        expect(body.wsUrl).toContain('/api/voice/qwen-ws')
        expect(body).not.toHaveProperty('apiKey')
    })
})

describe('transcription credentials onboarding', () => {
    const managedKeys = [
        'OPENAI_API_KEY',
        'ELEVENLABS_API_KEY',
        'DEEPGRAM_API_KEY',
        'GROQ_API_KEY',
        'TRANSCRIPTION_BASE_URL',
        'TRANSCRIPTION_MODEL',
        'TRANSCRIPTION_API_KEY',
        'ELEVENLABS_MAX_DURATION_SECONDS',
    ] as const
    const previous = new Map<string, string | undefined>()
    let dir: string | null = null

    afterEach(() => {
        for (const key of managedKeys) {
            const value = previous.get(key)
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        previous.clear()
        resetProviderCredentialEnvLocksForTests()
        if (dir) {
            rmSync(dir, { recursive: true, force: true })
            dir = null
        }
    })

    function clearManagedEnv(): void {
        for (const key of managedKeys) {
            previous.set(key, process.env[key])
            delete process.env[key]
        }
        resetProviderCredentialEnvLocksForTests()
    }

    test('PUT saves a key, masks GET response, and discovers the provider live', async () => {
        clearManagedEnv()
        dir = mkdtempSync(join(tmpdir(), 'hapi-voice-creds-'))
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({}))
        const app = createApp(dir)
        const headers = await authHeaders()

        const put = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ openai: 'sk-live-onboard-secret' }),
        })
        expect(put.status).toBe(200)
        const putBody = await put.json() as { openai: { configured: boolean; hint: string | null; source: string } }
        expect(putBody.openai.configured).toBe(true)
        expect(putBody.openai.source).toBe('settings')
        expect(putBody.openai.hint).toBe('••••cret')
        expect(JSON.stringify(putBody)).not.toContain('sk-live-onboard-secret')
        // Settings-backed secrets must stay out of process.env (tunnel/ACP/Codex inherit it).
        expect(process.env.OPENAI_API_KEY).toBeUndefined()

        const providers = await app.request('/api/voice/transcription/providers', { headers })
        expect(await providers.json()).toEqual({
            providers: [{ id: 'openai', label: 'OpenAI', modes: ['standard', 'realtime'] }],
        })

        const get = await app.request('/api/voice/transcription/credentials', { headers })
        expect(get.status).toBe(200)
        const getBody = await get.json() as { openai: { hint: string | null } }
        expect(getBody.openai.hint).toBe('••••cret')
        expect(JSON.stringify(getBody)).not.toContain('sk-live-onboard-secret')
    })

    test('PUT refuses to overwrite an env-locked key', async () => {
        clearManagedEnv()
        process.env.OPENAI_API_KEY = 'env-locked-key'
        resetProviderCredentialEnvLocksForTests()
        // Re-lock as if hub started with this env
        const { applyProviderCredentialsFromSettings } = await import('../../config/providerCredentials')
        dir = mkdtempSync(join(tmpdir(), 'hapi-voice-creds-env-'))
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({}))
        await applyProviderCredentialsFromSettings(dir)

        const app = createApp(dir)
        const headers = await authHeaders()
        const put = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ openai: 'ui-attempt' }),
        })
        expect(put.status).toBe(409)
        expect(process.env.OPENAI_API_KEY).toBe('env-locked-key')
    })

    test('credentials routes refuse non-owner namespaces', async () => {
        clearManagedEnv()
        dir = mkdtempSync(join(tmpdir(), 'hapi-voice-creds-ns-'))
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({}))
        const app = createApp(dir)
        const token = await new SignJWT({ uid: 2, ns: 'other' })
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuedAt()
            .setExpirationTime('1h')
            .sign(JWT_SECRET)
        const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

        const get = await app.request('/api/voice/transcription/credentials', { headers })
        expect(get.status).toBe(403)

        const put = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ openai: 'ns-attack' }),
        })
        expect(put.status).toBe(403)
        expect(process.env.OPENAI_API_KEY).toBeUndefined()
        const { readFileSync } = await import('node:fs')
        const saved = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
            providerCredentials?: Record<string, string>
        }
        expect(saved.providerCredentials?.OPENAI_API_KEY).toBeUndefined()
    })

    test('PUT elevenLabsMaxDurationSeconds persists and takes effect on the next token request without a restart', async () => {
        clearManagedEnv()
        dir = mkdtempSync(join(tmpdir(), 'hapi-voice-creds-maxdur-'))
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({}))
        const app = createApp(dir)
        const headers = { ...(await authHeaders()), 'content-type': 'application/json' }

        const defaultGet = await app.request('/api/voice/transcription/credentials', { headers })
        expect((await defaultGet.json() as { elevenLabsMaxDurationSeconds: { value: number; source: string; editable: boolean } }).elevenLabsMaxDurationSeconds)
            .toEqual({ value: 1800, source: 'none', editable: true })

        const put = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ elevenLabsMaxDurationSeconds: 3600 }),
        })
        expect(put.status).toBe(200)
        expect((await put.json() as { elevenLabsMaxDurationSeconds: { value: number; source: string; editable: boolean } }).elevenLabsMaxDurationSeconds)
            .toEqual({ value: 3600, source: 'settings', editable: true })

        // Same process, no restart: the next token request's agent-creation payload
        // must already reflect the new cap.
        process.env.ELEVENLABS_API_KEY = 'maxdur-live-key'
        const calls: Array<{ url: string; method?: string; body: unknown }> = []
        const originalFetch = global.fetch
        // @ts-expect-error test override
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            const body = init?.body ? JSON.parse(String(init.body)) : null
            calls.push({ url, method: init?.method, body })
            if (url.endsWith('/convai/agents') && init?.method === 'GET') {
                return new Response(JSON.stringify({ agents: [] }), { status: 200 })
            }
            if (url.endsWith('/convai/agents/create')) {
                return new Response(JSON.stringify({ agent_id: 'agent_maxdur' }), { status: 200 })
            }
            if (url.endsWith('/convai/agents/agent_maxdur') && init?.method === 'PATCH') {
                return new Response(JSON.stringify({ agent_id: 'agent_maxdur' }), { status: 200 })
            }
            if (url.includes('/convai/conversation/token?agent_id=')) {
                return new Response(JSON.stringify({ token: 'tok' }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        }) as typeof fetch

        const tokenRes = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId: 'maxdur-voice' }),
        })
        expect(tokenRes.status).toBe(200)
        const create = calls.find((call) => call.url.endsWith('/convai/agents/create'))
        expect((create?.body as any).conversation_config.conversation.max_duration_seconds).toBe(3600)

        // Regression for a real finding: the in-process agent-id cache must not
        // shield an already-used agent from a later Settings change. Change the
        // cap again and request a token for the SAME voice (now cached) a second
        // time — the cached agent must be PATCHed to the new cap, not left stale
        // until a hub restart.
        calls.length = 0
        const secondPut = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ elevenLabsMaxDurationSeconds: 900 }),
        })
        expect(secondPut.status).toBe(200)

        const secondTokenRes = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId: 'maxdur-voice' }),
        })
        expect(secondTokenRes.status).toBe(200)
        expect(calls.some((call) => call.url.endsWith('/convai/agents/create'))).toBe(false)
        expect(calls.some((call) => call.url.endsWith('/convai/agents') && call.method === 'GET')).toBe(false)
        const patch = calls.find((call) => call.method === 'PATCH')
        expect((patch?.body as any)?.conversation_config?.conversation?.max_duration_seconds).toBe(900)

        // A third request for the same (now up-to-date) voice must not re-PATCH.
        calls.length = 0
        const thirdTokenRes = await app.request('/api/voice/token', {
            method: 'POST',
            headers,
            body: JSON.stringify({ voiceId: 'maxdur-voice' }),
        })
        expect(thirdTokenRes.status).toBe(200)
        expect(calls.some((call) => call.method === 'PATCH')).toBe(false)

        global.fetch = originalFetch
    })

    test('PUT elevenLabsMaxDurationSeconds rejects out-of-range values', async () => {
        clearManagedEnv()
        dir = mkdtempSync(join(tmpdir(), 'hapi-voice-creds-maxdur-bad-'))
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({}))
        const app = createApp(dir)
        const headers = { ...(await authHeaders()), 'content-type': 'application/json' }

        const put = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ elevenLabsMaxDurationSeconds: 30 }),
        })
        expect(put.status).toBe(400)
        const body = await put.json() as { error: string }
        expect(body.error).toContain('must be an integer between 60 and 7200')

        const saved = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
            elevenLabsMaxDurationSeconds?: number
        }
        expect(saved.elevenLabsMaxDurationSeconds).toBeUndefined()
    })

    test('PUT elevenLabsMaxDurationSeconds refuses to override an env-locked value', async () => {
        clearManagedEnv()
        process.env.ELEVENLABS_MAX_DURATION_SECONDS = '3600'
        resetProviderCredentialEnvLocksForTests()
        const { applyProviderCredentialsFromSettings } = await import('../../config/providerCredentials')
        dir = mkdtempSync(join(tmpdir(), 'hapi-voice-creds-maxdur-locked-'))
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({}))
        await applyProviderCredentialsFromSettings(dir)

        const app = createApp(dir)
        const headers = { ...(await authHeaders()), 'content-type': 'application/json' }
        const put = await app.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ elevenLabsMaxDurationSeconds: 1800 }),
        })
        expect(put.status).toBe(409)
    })
})
