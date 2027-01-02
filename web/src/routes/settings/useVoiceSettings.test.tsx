import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { TranscriptionProviderInfo } from '@hapi/protocol/voice'
import { I18nProvider } from '@/lib/i18n-context'
import { getVoiceStorageKey } from '@/lib/voicePickerPreferences'
import { useVoiceSettings } from './useVoiceSettings'

const { fetchTranscriptionProviders, fetchVoiceBackend, fetchVoices, pause, play } = vi.hoisted(() => ({
    fetchTranscriptionProviders: vi.fn((): Promise<{ providers: TranscriptionProviderInfo[] }> => Promise.resolve({ providers: [] })),
    fetchVoiceBackend: vi.fn(),
    fetchVoices: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
}))

vi.mock('@/lib/app-context', () => {
    const api = { fetchTranscriptionProviders }
    return { useAppContext: () => ({ api }) }
})

vi.mock('@/api/voice', () => ({
    fetchVoiceBackend,
    fetchVoices,
}))

function Wrapper(props: { children: React.ReactNode }) {
    return <I18nProvider>{props.children}</I18nProvider>
}

describe('useVoiceSettings', () => {
    afterEach(() => vi.unstubAllGlobals())

    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        vi.stubGlobal('navigator', {
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36',
            userAgentData: { platform: 'macOS', mobile: false },
            language: 'en-US'
        })
        fetchVoiceBackend.mockResolvedValue({ backend: 'elevenlabs', backends: ['elevenlabs'] })
        fetchVoices.mockResolvedValue([])
        class MockAudio {
            constructor(_source: string) {}
            play = play
            pause = pause
            addEventListener = vi.fn()
        }
        vi.stubGlobal('Audio', MockAudio)
    })

    it('loads dynamic voices and keeps the existing per-backend storage key', async () => {
        fetchVoices.mockResolvedValue([
            { id: 'dynamic-1', name: 'Dynamic Voice', previewUrl: 'https://example.test/voice.mp3', category: 'premade' },
        ])
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.voices[0]?.id).toBe('dynamic-1'))
        act(() => result.current.setVoice('dynamic-1'))

        expect(localStorage.getItem('hapi-voice-elevenlabs')).toBe('dynamic-1')
    })

    it('reports a saved voice missing only after the voice list has loaded', async () => {
        localStorage.setItem('hapi-voice-elevenlabs', 'cgSgspJ2msm6clMCkdW9')
        let finish: (voices: unknown[]) => void = () => {}
        fetchVoices.mockReturnValue(new Promise((resolve) => { finish = resolve }))
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.voiceId).toBe('cgSgspJ2msm6clMCkdW9'))
        expect(result.current.savedVoiceMissing).toBe(false)
        await act(async () => finish([]))
        await waitFor(() => expect(result.current.savedVoiceMissing).toBe(true))
        act(() => result.current.setVoice(null))
        expect(result.current.savedVoiceMissing).toBe(false)
    })

    it('does not report a saved voice missing when the account lists it', async () => {
        localStorage.setItem('hapi-voice-elevenlabs', 'dynamic-1')
        fetchVoices.mockResolvedValue([{ id: 'dynamic-1', name: 'Dynamic Voice', previewUrl: '', category: 'cloned' }])
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.voices[0]?.id).toBe('dynamic-1'))
        await act(async () => {})
        expect(result.current.voiceId).toBe('dynamic-1')
        expect(result.current.savedVoiceMissing).toBe(false)
    })

    it('checks the saved voice again when the ElevenLabs key changes', async () => {
        localStorage.setItem('hapi-voice-elevenlabs', 'dynamic-1')
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })
        await waitFor(() => expect(result.current.savedVoiceMissing).toBe(true))

        let finish: (voices: unknown[]) => void = () => {}
        fetchVoices.mockReturnValue(new Promise((resolve) => { finish = resolve }))
        act(() => result.current.refreshBackends())
        expect(result.current.savedVoiceMissing).toBe(false)
        await act(async () => finish([{ id: 'dynamic-1', name: 'Dynamic Voice', previewUrl: '', category: 'cloned' }]))

        await waitFor(() => expect(result.current.voices[0]?.id).toBe('dynamic-1'))
        expect(result.current.backend).toBe('elevenlabs')
        expect(result.current.savedVoiceMissing).toBe(false)
        expect(fetchVoices).toHaveBeenCalledTimes(2)
    })

    it('does not report an unknown voice missing on backends that replace it', async () => {
        localStorage.setItem(getVoiceStorageKey('gemini-live'), 'retired')
        localStorage.setItem('hapi-voice-elevenlabs', 'retired')
        fetchVoiceBackend.mockResolvedValue({ backend: 'gemini-live', backends: ['gemini-live', 'elevenlabs'] })
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.voiceId).toBe('retired'))
        expect(result.current.savedVoiceMissing).toBe(false)
        act(() => result.current.setBackend('elevenlabs'))
        await waitFor(() => expect(result.current.savedVoiceMissing).toBe(true))
        act(() => result.current.setBackend('gemini-live'))
        expect(result.current.savedVoiceMissing).toBe(false)
    })

    it('switches configured backends and restores the backend-specific selection', async () => {
        localStorage.setItem('hapi-voice-elevenlabs', 'eleven-1')
        fetchVoiceBackend.mockResolvedValue({
            backend: 'gemini-live',
            backends: ['gemini-live', 'elevenlabs'],
        })
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.backend).toBe('gemini-live'))
        const refreshSpy = vi.fn()
        window.addEventListener('hapi-voice-backends-refresh', refreshSpy)
        act(() => result.current.setBackend('elevenlabs'))

        expect(result.current.backend).toBe('elevenlabs')
        expect(result.current.voiceId).toBe('eleven-1')
        expect(localStorage.getItem('hapi-voice-backend')).toBe('elevenlabs')
        expect(refreshSpy).toHaveBeenCalled()
        window.removeEventListener('hapi-voice-backends-refresh', refreshSpy)
    })

    it('stops a playing preview when the picker unmounts', async () => {
        fetchVoices.mockResolvedValue([
            { id: 'dynamic-1', name: 'Dynamic Voice', previewUrl: 'https://example.test/voice.mp3', category: 'premade' },
        ])
        const { result, unmount } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })
        await waitFor(() => expect(result.current.voices[0]?.id).toBe('dynamic-1'))

        act(() => result.current.previewVoice(result.current.voices[0]))
        expect(play).toHaveBeenCalledOnce()
        unmount()
        expect(pause).toHaveBeenCalled()
    })

    it('selects the previewed ElevenLabs voice so runtime matches what you heard', async () => {
        fetchVoices.mockResolvedValue([
            { id: 'jessica-x', name: 'JessicaX', previewUrl: 'https://example.test/jess.mp3', category: 'cloned' },
        ])
        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })
        await waitFor(() => expect(result.current.voices[0]?.id).toBe('jessica-x'))

        act(() => result.current.previewVoice(result.current.voices[0]))
        expect(result.current.voiceId).toBe('jessica-x')
        expect(localStorage.getItem('hapi-voice-elevenlabs')).toBe('jessica-x')
    })

    it('uses realtime for the realtime-only browser provider', async () => {
        const available = vi.fn(() => Promise.resolve('available'))
        class MockSpeechRecognition {
            static available = available
            processLocally = false
        }
        Object.defineProperty(MockSpeechRecognition.prototype, 'processLocally', { value: false })
        vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
        localStorage.setItem('hapi-transcription-mode', 'standard')

        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.provider).toBe('browser-local'))
        expect(result.current.transcriptionMode).toBe('realtime')
        expect(available).not.toHaveBeenCalled()
    })

    it('does not probe browser-local speech availability when the language changes', async () => {
        fetchTranscriptionProviders.mockResolvedValueOnce({
            providers: [{ id: 'openai', label: 'OpenAI', modes: ['standard', 'realtime'] }]
        })
        const available = vi.fn(() => Promise.resolve('available'))
        class MockSpeechRecognition {
            static available = available
            processLocally = false
        }
        Object.defineProperty(MockSpeechRecognition.prototype, 'processLocally', { value: false })
        vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
        localStorage.setItem('hapi-transcription-provider', 'browser-local')

        const { result } = renderHook(() => useVoiceSettings(), { wrapper: Wrapper })

        await waitFor(() => expect(result.current.provider).toBe('browser-local'))

        act(() => result.current.setVoiceLanguage({ code: 'zh-CN', name: 'Chinese', nativeName: '中文' }))
        expect(result.current.provider).toBe('browser-local')
        expect(available).not.toHaveBeenCalled()
    })
})
