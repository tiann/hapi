import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProxyRedirectError } from './authProxy'
import { ApiClient, ApiError, apiErrorMessage, errorBodyForMessage } from './client'

describe('ApiClient error mapping', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    it.each([400, 401, 403])('propagates an aborted HTTP %s body instead of treating it as rejected credentials', async status => {
        const controller = new AbortController()
        const body = new ReadableStream({ start(stream) {
            controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason), { once: true })
        } })
        fetchMock.mockResolvedValueOnce(new Response(body, { status }))
        const pending = new ApiClient('').authenticate({ accessToken: 'fixture' }, { signal: controller.signal })
        controller.abort()
        await expect(pending).rejects.toHaveProperty('name', 'AbortError')
    })

    it.each([404, 408, 429, 503])('retains HTTP %s when a transient auth response body is interrupted', async status => {
        const body = new ReadableStream({ start(stream) { stream.error(new TypeError('connection lost')) } })
        fetchMock.mockResolvedValueOnce(new Response(body, { status }))
        await expect(new ApiClient('').authenticate({ accessToken: 'fixture' })).rejects.toMatchObject({ status })
    })

    it('apiErrorMessage unwraps the hub error string and falls back cleanly', () => {
        const body = '{"success":false,"error":"No online machine available for Pi history import"}'
        const error = new ApiError(`HTTP 503 Service Unavailable: ${body}`, 503, 'No online machine available for Pi history import', body)
        expect(apiErrorMessage(error, 'Failed to load local sessions')).toBe('No online machine available for Pi history import')
        // No parseable body: the raw envelope must not leak; use the fallback.
        expect(apiErrorMessage(new ApiError('HTTP 400 Bad Request: not json', 400), 'fallback')).toBe('fallback')
        // Plain Errors keep their message; non-Errors use the fallback.
        expect(apiErrorMessage(new Error('boom'), 'fallback')).toBe('boom')
        expect(apiErrorMessage(undefined, 'fallback')).toBe('fallback')
    })

    describe('proxy error pages in error messages (#2811)', () => {
        const cloudflare524 = '<!DOCTYPE html>\n<html><head><title>hub.example | 524: A timeout occurred</title>'
            + '<script>window._cf_chl_opt={}</script></head><body>Ray ID: 8f00</body></html>'
        const html524 = () => new Response(cloudflare524, {
            status: 524,
            headers: { 'content-type': 'text/html; charset=UTF-8' }
        })

        it('keeps an HTML page out of the request() message but keeps the raw body', async () => {
            fetchMock.mockResolvedValueOnce(html524())
            const error = await new ApiClient('t').restartMachineRunner('m1').catch((e: unknown) => e)
            expect(error).toBeInstanceOf(ApiError)
            expect((error as ApiError).message).toBe('HTTP 524 : (HTML error page omitted)')
            expect((error as ApiError).body).toBe(cloudflare524)
            expect(apiErrorMessage(error, 'Restart failed')).toBe('Restart failed')
        })

        it('keeps a short plain-text proxy error visible', async () => {
            fetchMock.mockResolvedValueOnce(new Response('error code: 502', {
                status: 502,
                headers: { 'content-type': 'text/plain' }
            }))
            await expect(new ApiClient('t').restartMachineRunner('m1'))
                .rejects.toThrow('HTTP 502 : error code: 502')
        })

        it('still puts the hub JSON error in the message', async () => {
            const body = '{"error":"Runner is not supervised"}'
            fetchMock.mockResolvedValueOnce(new Response(body, { status: 409 }))
            const error = await new ApiClient('t').restartMachineRunner('m1').catch((e: unknown) => e)
            expect((error as ApiError).message).toBe(`HTTP 409 : ${body}`)
            expect(apiErrorMessage(error, 'fallback')).toBe('Runner is not supervised')
        })

        it('covers the auth, bind, bridge and Cursor migration paths', async () => {
            const api = new ApiClient('t')
            fetchMock.mockResolvedValueOnce(html524())
            await expect(api.authenticate({ accessToken: 'x' })).rejects.toThrow('Auth failed: HTTP 524 : (HTML error page omitted)')
            fetchMock.mockResolvedValueOnce(html524())
            await expect(api.bind({ initData: 'i', accessToken: 'x' })).rejects.toThrow('Bind failed: HTTP 524 : (HTML error page omitted)')
            fetchMock.mockResolvedValueOnce(html524())
            await expect(api.bridgeModelError('s1', 'e1')).rejects.toThrow('HTTP 524 : (HTML error page omitted)')
            fetchMock.mockResolvedValueOnce(html524())
            await expect(api.migrateCursorSessionToAcp('s1')).rejects.toThrow('HTTP 524 : (HTML error page omitted)')
        })

        it('classifies by content type, by body prefix, and caps long text', () => {
            expect(errorBodyForMessage('<p>oops</p>', 'text/html')).toBe('(HTML error page omitted)')
            expect(errorBodyForMessage('  <!doctype HTML><html></html>', 'text/plain')).toBe('(HTML error page omitted)')
            expect(errorBodyForMessage('<HTML><body>x</body></HTML>', null)).toBe('(HTML error page omitted)')
            expect(errorBodyForMessage('', 'text/html')).toBe('')
            const long = 'x'.repeat(1_000)
            expect(errorBodyForMessage(long, 'text/plain')).toBe(`${'x'.repeat(300)}…`)
        })
    })

    it('passes an optional maxBytes bound to session file reads', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ success: true, content: '' }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await api.readSessionFile('session-1', 'images/page.png', 10 * 1024 * 1024)

        expect(String(fetchMock.mock.calls[0]?.[0])).toContain('path=images%2Fpage.png')
        expect(String(fetchMock.mock.calls[0]?.[0])).toContain('maxBytes=10485760')
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('passes cancellation through to session file search', async () => {
        const controller = new AbortController()
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }))
        const api = new ApiClient('test-token')
        const request = api.searchSessionFiles('session /', 'some path', 50, controller.signal)
        const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' })
        expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/session%20%2F/files?query=some+path&limit=50')
        expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal)
        controller.abort()
        await rejected
    })

    it('prefers the stable `code` field over the human-readable `error` message in ApiError.code', async () => {
        // Match the shape /sessions/:id/reopen actually returns on a 503.
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'No machine online', code: 'no_machine_online' }),
                { status: 503, statusText: 'Service Unavailable' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.reopenSession('session-X')
            expect.unreachable('expected reopenSession to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            const apiError = error as ApiError
            expect(apiError.status).toBe(503)
            // The stable taxonomy must survive into ApiError.code so callers can
            // branch on `no_machine_online` rather than parsing the message text.
            expect(apiError.code).toBe('no_machine_online')
            expect(apiError.body).toContain('no_machine_online')
        }
    })

    it('falls back to `parsed.error` when `code` is absent (legacy route shape)', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'something broke' }),
                { status: 500, statusText: 'Internal Server Error' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.reopenSession('session-Y')
            expect.unreachable('expected reopenSession to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            expect((error as ApiError).code).toBe('something broke')
        }
    })

    it('preserves the structured ambiguous-boundary code for Rewind fallbacks', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    error: 'Rewind is unavailable for this Codex history',
                    code: 'ambiguous_native_boundary_fork_safe',
                    hydrateFailed: false
                }),
                { status: 409, statusText: 'Conflict' }
            )
        )

        const api = new ApiClient('test-token')
        await expect(api.rewindConversation('session-1', 'local-1')).rejects.toMatchObject({
            status: 409,
            code: 'ambiguous_native_boundary_fork_safe'
        })
    })

    it('passes the 422 missing-metadata body through unchanged so the UI can show the missing fields', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    error: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                    missing: ['cursorSessionId']
                }),
                { status: 422, statusText: 'Unprocessable Entity' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.reopenSession('session-Z')
            expect.unreachable('expected reopenSession to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            const apiError = error as ApiError
            expect(apiError.status).toBe(422)
            expect(apiError.body).toContain('cursorSessionId')
        }
    })

    it('returns export warnings and sends explicit confirmation for large exports', async () => {
        const warning = {
            type: 'warning',
            count: 20_001,
            limit: 20_000,
            estimatedBytes: 12_345_678
        }
        const payload = {
            schemaVersion: 2,
            exportedAt: 1_762_000_000_000,
            session: { id: 'session-1' },
            messages: [],
            scratchlist: []
        }
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify(warning), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getSessionExport('session-1')).resolves.toEqual(warning)
        await expect(api.getSessionExport('session-1', { force: true })).resolves.toEqual(payload)

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session-1/export')
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session-1/export?force=true')
    })

    it('loads the Cursor chat store status for the selected session', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ onDisk: false, store: null }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.getCursorChatStoreStatus('session cursor')).resolves.toEqual({
            onDisk: false,
            store: null
        })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20cursor/cursor-chat-store')
    })

    it('forwards an abort signal to session file search', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ success: true, files: [] }), { status: 200 })
        )

        const controller = new AbortController()
        const api = new ApiClient('test-token')
        await expect(api.searchSessionFiles('session-1', 'src', 50, controller.signal)).resolves.toEqual({
            success: true,
            files: [],
        })

        const [, init] = fetchMock.mock.calls[0] ?? []
        expect(init?.signal).toBe(controller.signal)
    })

    it('generates a title and saves the summary through separate session endpoints', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ title: 'Generated title' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.suggestSessionTitle('session /?#')).resolves.toEqual({ title: 'Generated title' })
        await api.updateSessionSummary('session /?#', 'Generated title')

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/title-suggestion')
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/summary')
        expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
            method: 'PATCH',
            body: JSON.stringify({ text: 'Generated title' })
        })
    })

    it('reads the Hub title suggestion capability', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            status: 'ok',
            protocolVersion: 1,
            capabilities: { titleSuggestion: true }
        }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getHealth()).resolves.toEqual({
            status: 'ok',
            protocolVersion: 1,
            capabilities: { titleSuggestion: true }
        })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/health')
    })

    it('loads the batch scratchlist session status', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ sessionIds: ['session-a', 'session-c'] }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.getScratchlistSessionIds()).resolves.toEqual(['session-a', 'session-c'])
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/scratchlist-status')
    })

    it('asks the machine to re-probe agy only when the caller forces a refresh', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(
            new Response(JSON.stringify({ success: true, availableModels: [] }), { status: 200 })
        ))

        const api = new ApiClient('test-token')
        await api.getMachineAgyModels('machine-1')
        await api.getMachineAgyModels('machine-1', { refresh: true })

        expect(fetchMock.mock.calls[0][0]).toContain('/api/machines/machine-1/agy-models')
        expect(fetchMock.mock.calls[0][0]).not.toContain('refresh')
        expect(fetchMock.mock.calls[1][0]).toContain('/api/machines/machine-1/agy-models?refresh=true')
    })

    it('sends chunked upload init, raw binary chunk, finalize, and abort requests', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, uploadId: 'u-1', chunkSize: 4 }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, receivedBytes: 4 }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, path: '/tmp/clip.mp4' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.initChunkedUpload('session /?#', {
            filename: 'clip.mp4',
            size: 4,
            mimeType: 'video/mp4'
        })).resolves.toMatchObject({ success: true, uploadId: 'u-1' })

        const blob = new Blob([new Uint8Array([1, 2, 3, 4])])
        await expect(api.uploadFileChunk('session /?#', 'u / 1', 0, blob)).resolves.toEqual({
            success: true,
            receivedBytes: 4
        })
        await expect(api.finalizeChunkedUpload('session /?#', 'u / 1')).resolves.toEqual({
            success: true,
            path: '/tmp/clip.mp4'
        })
        await expect(api.abortChunkedUpload('session /?#', 'u / 1')).resolves.toEqual({ success: true })

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads')
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })

        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads/u%20%2F%201/chunk?index=0')
        const chunkInit = fetchMock.mock.calls[1]?.[1]
        expect(chunkInit?.method).toBe('POST')
        expect(chunkInit?.body).toBe(blob)
        expect((chunkInit?.headers as Headers).get('content-type')).toBe('application/octet-stream')

        expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads/u%20%2F%201/finalize')
        expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads/u%20%2F%201/abort')
    })

    it('lists and imports Pi sessions through the selected machine', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, sessions: [], machineId: 'machine-1' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, results: [], machineId: 'machine-1' }), { status: 200 }))
        const api = new ApiClient('test-token')

        await api.getPiSessions('/tmp/project', 'machine-1')
        await api.importPiSessions({ sessionIds: ['pi-1'], cwd: '/tmp/project', machineId: 'machine-1' })

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/pi/sessions?cwd=%2Ftmp%2Fproject&machineId=machine-1')
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/pi/import-sessions')
        expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['pi-1'], cwd: '/tmp/project', machineId: 'machine-1' })
        })
    })

    it('loads the authoritative queued state for encoded session IDs', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({
                queuedLocalIds: ['local-2'],
                invokedLocalMessages: [{ localId: 'local-3', invokedAt: 1_000 }]
            }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.getQueuedState('session /?#', ['local-1', 'local-2'])).resolves.toEqual({
            queuedLocalIds: ['local-2'],
            invokedLocalMessages: [{ localId: 'local-3', invokedAt: 1_000 }]
        })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session%20%2F%3F%23/messages/queued-state')
        expect(init).toMatchObject({
            method: 'POST',
            body: JSON.stringify({ localIds: ['local-1', 'local-2'] })
        })
        expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    })

    it('forwards the selected delivery mode when sending a message', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.sendMessage('session /?#', 'steer this', 'local-1', undefined, null, 'steer')

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session%20%2F%3F%23/messages')
        expect(init).toMatchObject({
            method: 'POST',
            body: JSON.stringify({
                text: 'steer this',
                localId: 'local-1',
                deliveryMode: 'steer',
            })
        })
    })

    it('asks for the hub follow-up default when no mode is selected', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ followUpDefault: 'steer' }), { status: 200 }))
            .mockImplementation(async () => new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.sendMessage('s1', 'hello', 'local-1')
        await api.sendMessage('s1', 'again', 'local-2')

        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            '/api/hub-settings',
            '/api/sessions/s1/messages',
            '/api/sessions/s1/messages',
        ])
        expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
            text: 'hello', localId: 'local-1', deliveryMode: 'default',
        })
    })

    it('queues on a hub without a follow-up default, which rejects default', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ sessionSummaryInChat: false }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        await new ApiClient('test-token').sendMessage('s1', 'hello', 'local-1')

        expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
            text: 'hello', localId: 'local-1', deliveryMode: 'queue',
        })
    })

    it('queues when the hub settings cannot be read, and asks again on the next send', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ followUpDefault: 'steer' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.sendMessage('s1', 'hello', 'local-1')
        await api.sendMessage('s1', 'again', 'local-2')

        expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
            text: 'hello', localId: 'local-1', deliveryMode: 'queue',
        })
        expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/hub-settings')
        expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
            text: 'again', localId: 'local-2', deliveryMode: 'default',
        })
    })

    it('keeps a successful settings read when a concurrent probe fails', async () => {
        let failProbe!: (response: Response) => void
        fetchMock
            .mockImplementationOnce(() => new Promise<Response>((resolve) => { failProbe = resolve }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ followUpDefault: 'steer' }), { status: 200 }))
            .mockImplementation(async () => new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        const send = api.sendMessage('s1', 'hello', 'local-1')
        await api.getHubSettings()
        failProbe(new Response('unavailable', { status: 503 }))
        await send
        await api.sendMessage('s1', 'again', 'local-2')

        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
            '/api/hub-settings',
            '/api/hub-settings',
            '/api/sessions/s1/messages',
            '/api/sessions/s1/messages',
        ])
        expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({ deliveryMode: 'default' })
        expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toMatchObject({ deliveryMode: 'default' })
    })

    it('posts a steer for a queued message', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ status: 'steered', localId: 'local-1' }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.steerMessage('session /?#', 'msg-1')).resolves.toEqual({
            status: 'steered',
            localId: 'local-1',
        })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session%20%2F%3F%23/messages/msg-1/steer')
        expect(init).toMatchObject({ method: 'POST' })
    })

    it('requests usage buckets in the viewer IANA time zone', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.getUsageSummary('7d', 'America/New_York')

        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            '/api/usage/summary?range=7d&timeZone=America%2FNew_York'
        )
    })

    it('lets fetch set the multipart boundary for transcription uploads', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ text: 'hello' }), { status: 200 }))

        const api = new ApiClient('test-token')
        const file = new File(['audio'], 'speech.webm', { type: 'audio/webm' })
        await api.transcribeVoice({ file, provider: 'openai', mode: 'standard' })

        const [, init] = fetchMock.mock.calls[0] ?? []
        expect(init?.body).toBeInstanceOf(FormData)
        expect(new Headers(init?.headers).has('content-type')).toBe(false)
    })

    it('preserves an unavailable voice backend response', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ backend: null, backends: [] }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.fetchVoiceBackend()).resolves.toEqual({ backend: null, backends: [] })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/voice/backend')
    })

    it('reads and updates masked transcription credentials', async () => {
        const status = {
            openai: { configured: true, source: 'settings', hint: '••••cret', editable: true },
            elevenlabs: { configured: false, source: 'none', hint: null, editable: true },
            deepgram: { configured: false, source: 'none', hint: null, editable: true },
            groq: { configured: false, source: 'none', hint: null, editable: true },
            openaiCompatible: {
                configured: false,
                source: 'none',
                baseUrl: null,
                model: null,
                baseUrlEditable: true,
                modelEditable: true,
                apiKey: { configured: false, source: 'none', hint: null, editable: true },
            },
            voiceBackends: {
                elevenlabs: { configured: false, source: 'none', hint: null, editable: true },
                geminiLive: { configured: false, source: 'none', hint: null, editable: true },
                qwenRealtime: { configured: false, source: 'none', hint: null, editable: true },
            },
        }
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify(status), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(status), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.fetchTranscriptionCredentials()).resolves.toEqual(status)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/voice/transcription/credentials')

        await expect(api.updateTranscriptionCredentials({ openai: 'sk-test' })).resolves.toEqual(status)
        const [, init] = fetchMock.mock.calls[1] ?? []
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/voice/transcription/credentials')
        expect(init?.method).toBe('PUT')
        expect(init?.body).toBe(JSON.stringify({ openai: 'sk-test' }))
    })
})

describe('ApiClient session content search', () => {
    it('uses the opt-in content-search endpoint with encoded query, limit, and session scope', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ results: [] }), { status: 200 })
        )
        try {
            const api = new ApiClient('test-token')
            await api.searchSessionContent(' cache search ', 12, undefined, ['session /?#', 'session /?#', 'other'])
            const request = fetchMock.mock.calls[0]?.[0]
            const init = fetchMock.mock.calls[0]?.[1]
            expect(String(request)).toBe('/api/sessions/content-search')
            expect(init?.method).toBe('POST')
            expect(init?.body).toBe(JSON.stringify({
                query: 'cache search',
                limit: 12,
                sessionIds: ['session /?#', 'other']
            }))
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('chunks oversized session scopes and merges results before applying the limit', async () => {
        const requests: string[][] = []
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
            const body = JSON.parse(String(init?.body)) as { sessionIds: string[] }
            requests.push(body.sessionIds)
            const resultSessionId = body.sessionIds.at(-1) ?? ''
            const index = Number(resultSessionId.match(/session-(\d+)/)?.[1] ?? 0)
            return new Response(JSON.stringify({
                results: [{
                    session: { id: resultSessionId, updatedAt: index },
                    match: { messageId: `message-${index}`, role: 'user', seq: index, createdAt: index, snippet: `hit-${index}`, truncated: false }
                }],
                hasPotentiallyIncompleteResults: body.sessionIds.some(id => id.startsWith('session-0-'))
            }), { status: 200 })
        })

        try {
            const sessionIds = Array.from({ length: 7_000 }, (_, index) =>
                `session-${index}-${'x'.repeat(32)}`
            )
            const api = new ApiClient('test-token')
            const response = await api.searchSessionContent('cache', 2, undefined, sessionIds)

            expect(requests.length).toBeGreaterThan(1)
            expect(requests.flat()).toHaveLength(sessionIds.length)
            expect(Math.max(...requests.map(chunk => new TextEncoder().encode(JSON.stringify(chunk)).byteLength)))
                .toBeLessThan(192 * 1024)
            const expectedTopIds = requests
                .map(chunk => Number(chunk.at(-1)?.match(/session-(\d+)/)?.[1] ?? 0))
                .sort((a, b) => b - a)
                .slice(0, 2)
            expect(response.results.map(result => result.match.messageId)).toEqual([
                ...expectedTopIds.map(index => `message-${index}`)
            ])
            expect(response.hasPotentiallyIncompleteResults).toBe(true)
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('chunks oversized AI-search scopes and merges results by score', async () => {
        const requests: string[][] = []
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
            const { sessionIds } = JSON.parse(String(init?.body)) as { sessionIds: string[] }
            requests.push(sessionIds)
            const rank = requests.length
            return new Response(JSON.stringify({
                query: 'cache', agent: 'provider', machineId: 'hub', keywords: [],
                candidateCount: 10, contentMatchCount: 1,
                results: [{ session: { id: `hit-${rank}` }, score: rank / 10, reason: 'match' }]
            }), { status: 200 })
        })
        try {
            const sessionIds = Array.from({ length: 7_000 }, (_, index) => `session-${index}-${'x'.repeat(32)}`)
            const response = await new ApiClient('test-token').aiSearchSessions('cache', { limit: 1, sessionIds })

            expect(requests.length).toBeGreaterThan(1)
            expect(requests.flat()).toEqual(sessionIds)
            expect(response.results.map(result => result.session.id)).toEqual([`hit-${requests.length}`])
            expect(response.candidateCount).toBe(10 * requests.length)
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('keeps an empty AI-search scope explicit', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ results: [] }), { status: 200 })
        )
        try {
            await new ApiClient('test-token').aiSearchSessions('cache', { sessionIds: [] })
            expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ query: 'cache', sessionIds: [] })
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('requests an encoded message context endpoint', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify(null), { status: 200 })
        )
        try {
            const api = new ApiClient('test-token')
            await expect(api.getMessageContext('session /?#', 'message /?#')).resolves.toBeNull()
            expect(fetchMock.mock.calls[0]?.[0]).toBe(
                '/api/sessions/session%20%2F%3F%23/messages/message%20%2F%3F%23/context'
            )
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('loads all matching messages for an opened session', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ matches: [], total: 0 }), { status: 200 })
        )
        try {
            const api = new ApiClient('test-token')
            await api.searchSessionContentMatches('session /?#', ' cache search ', 42)
            const request = fetchMock.mock.calls[0]?.[0]
            expect(String(request)).toContain(
                '/api/sessions/session%20%2F%3F%23/content-search?query=cache+search&limit=42'
            )
        } finally {
            fetchMock.mockRestore()
        }
    })
})

describe('ApiClient Kimi session model discovery', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('requests the running session instead of the machine kimi-models endpoint', async () => {
        const catalog = {
            success: true,
            availableModels: [
                { modelId: 'GLM-5.3-flash', name: 'thehive / GLM-5.3-flash', provider: 'thehive' }
            ],
            currentModelId: 'GLM-5.3-flash'
        }
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(catalog), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getSessionKimiModels('session/1')).resolves.toEqual(catalog)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%2F1/kimi-models')
    })
})

describe('ApiClient auth proxy redirect', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    const opaqueRedirect = () => ({ type: 'opaqueredirect', status: 0, ok: false }) as Response

    // Every hub call site must classify an auth-proxy redirect instead of
    // surfacing the browser's opaque `Failed to fetch`.
    const callSites: Array<{ name: string; run: (api: ApiClient) => Promise<unknown> }> = [
        { name: 'authenticate', run: (api) => api.authenticate({ accessToken: 'token' }) },
        { name: 'bind', run: (api) => api.bind({ initData: 'init', accessToken: 'token' }) },
        { name: 'getSessions', run: (api) => api.getSessions() },
        {
            name: 'getGeneratedImageBlob',
            run: (api) => api.getGeneratedImageBlob('session-1', 'image-1')
        },
        { name: 'migrateCursorSessionToAcp', run: (api) => api.migrateCursorSessionToAcp('session-1') },
        { name: 'bridgeModelError', run: (api) => api.bridgeModelError('session-1', 'evt-1') },
        {
            name: 'fetchScratchlistAttachmentBlob',
            run: (api) => api.fetchScratchlistAttachmentBlob('session-1', 'attachment-1')
        }
    ]

    it.each(callSites)('$name rejects with AuthProxyRedirectError', async ({ run }) => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(run(api)).rejects.toBeInstanceOf(AuthProxyRedirectError)
    })

    // The negative-only cases above (every call site rejecting when the retry
    // itself fails) never exercised a redirect the browser CAN follow -- the
    // case that actually matters for sign-in, which cannot function at all
    // behind a proxy that legitimately redirects it. authenticate() and
    // bind() go through the plain, unmodified fetchThroughAuthProxy (same
    // as ~88 other authenticated writes in this client), which always
    // retries regardless of body -- this proves a followable redirect still
    // completes sign-in, not just that an unfollowable one fails the same
    // way it always did.
    it('authenticate succeeds through a same-origin redirect the browser follows', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({ token: 'tok', machineId: 'm' }) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.authenticate({ accessToken: 'token' })).resolves.toMatchObject({ token: 'tok' })
    })

    it('bind succeeds through a same-origin redirect the browser follows', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({ token: 'tok', machineId: 'm' }) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bind({ initData: 'init', accessToken: 'token' })).resolves.toMatchObject({ token: 'tok' })
    })

    // Unlike authenticate()/bind() above, the GitHub credential PUT routes
    // through requestCredential -> fetchCredentialThroughAuthProxy, which
    // refuses ANY intercepted redirect outright, never retrying -- even one
    // the browser could follow. This is the one case in this client that
    // deliberately stays refused: a leaked GitHub PAT works against GitHub
    // indefinitely and HAPI cannot revoke it, unlike a hub session token.
    it('setGithubCredential refuses a same-origin redirect the browser could otherwise follow, unlike authenticate/bind', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({}) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.setGithubCredential('github_pat_secret', 0)).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // Unlike the redirect guard, this constrains a capability being
    // introduced, not an existing flow people already depend on -- nobody
    // saves a GitHub PAT over LAN HTTP today, because the feature doesn't
    // exist without this diff. Refuses outright, before any network call.
    it('setGithubCredential refuses outright over a non-loopback cleartext origin, without making any network call', async () => {
        const api = new ApiClient('test-token', { baseUrl: 'http://192.168.1.50:3006' })
        await expect(api.setGithubCredential('github_pat_secret', 0)).rejects.toThrow(/requires HTTPS/)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('setGithubCredential allows cleartext HTTP on localhost -- that traffic never leaves the machine', async () => {
        fetchMock.mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({}) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'http://localhost:3006' })
        await expect(api.setGithubCredential('github_pat_secret', 0)).resolves.toBeTruthy()
    })

    it('setGithubCredential allows cleartext HTTP on 127.0.0.1', async () => {
        fetchMock.mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({}) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'http://127.0.0.1:3006' })
        await expect(api.setGithubCredential('github_pat_secret', 0)).resolves.toBeTruthy()
    })

    // URL.hostname returns IPv6 loopback bracketed ('[::1]'), not '::1' --
    // a naive check against the unbracketed form alone would incorrectly
    // refuse this legitimate loopback deployment.
    it('setGithubCredential allows cleartext HTTP on the bracketed IPv6 loopback address', async () => {
        fetchMock.mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({}) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'http://[::1]:3006' })
        await expect(api.setGithubCredential('github_pat_secret', 0)).resolves.toBeTruthy()
    })

    // clearGithubCredential and recheckGithubCredential carry no body at all -- the PAT isn't
    // sent in either request, so unlike setGithubCredential they have nothing
    // fetchCredentialThroughAuthProxy protects, and must behave like any other write: succeed
    // through a followable redirect rather than refusing one that would have worked.
    it('clearGithubCredential succeeds through a same-origin redirect the browser follows', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({ configured: false }) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.clearGithubCredential(0)).resolves.toMatchObject({ configured: false })
    })

    it('recheckGithubCredential succeeds through a same-origin redirect the browser follows', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: async () => ({ configured: true }) } as unknown as Response)

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.recheckGithubCredential()).resolves.toMatchObject({ configured: true })
    })

    it('getGeneratedImageBlob rejects with AuthProxyRedirectError on the 304 cache re-read', async () => {
        fetchMock
            .mockResolvedValueOnce({ type: 'basic', status: 304, ok: false } as Response)
            .mockResolvedValueOnce(opaqueRedirect())
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.getGeneratedImageBlob('session-1', 'image-1')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock.mock.calls[1][1]).toMatchObject({ cache: 'force-cache', redirect: 'manual' })
    })

    // An auth gateway can answer a POST with an HTML sign-in page at status
    // 200. Treating that as a successful enqueue latches the banner into
    // "Bridging…" forever while no CLI request was ever made.
    it('bridgeModelError rejects a 200 HTML response instead of reporting ok', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response('<!doctype html><title>Sign in</title>', {
                status: 200,
                headers: { 'content-type': 'text/html' }
            })
        )

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bridgeModelError('session-1', 'evt-1')).rejects.toBeInstanceOf(ApiError)
    })

    it('bridgeModelError returns the hub refusal outcome on 409', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: false, reason: 'not_bridgeable' }), { status: 409 })
        )

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bridgeModelError('session-1', 'evt-1'))
            .resolves.toEqual({ ok: false, reason: 'not_bridgeable' })
    })

    it('bridgeModelError reports success only for the hub ok envelope', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: true }), { status: 200 })
        )

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bridgeModelError('session-1', 'evt-1'))
            .resolves.toEqual({ ok: true, reason: undefined })
    })
})

it('passes an authentication cancellation signal through the auth proxy transport', async () => {
    const controller = new AbortController()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ token: 'fixture', user: { id: 'u1' } })))
    try {
        await new ApiClient('', { baseUrl: 'https://hub.test' }).authenticate({ accessToken: 'fixture' }, { signal: controller.signal })
        expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal)
    } finally { fetch.mockRestore() }
})
