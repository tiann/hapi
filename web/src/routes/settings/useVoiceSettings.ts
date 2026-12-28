import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { fetchVoiceBackend, fetchVoices, type VoiceInfo } from '@/api/voice'
import { getFallbackVoices } from '@/lib/voices'
import { getElevenLabsSupportedLanguages, type Language } from '@/lib/languages'
import {
    getStaticVoiceOptions,
    readStoredVoiceSelection,
    resolveSelectedVoiceBackend,
    writeStoredVoiceBackendPreference,
    writeStoredVoiceSelection,
} from '@/lib/voicePickerPreferences'
import type { VoiceBackendType } from '@hapi/protocol/voice'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'

export function useVoiceSettings() {
    const { api } = useAppContext()
    const input = useVoiceInputPreferences(api)
    const { locale } = useTranslation()
    const [configuredBackends, setConfiguredBackends] = useState<VoiceBackendType[]>([])
    const [backend, setBackendState] = useState<VoiceBackendType | null>(null)
    const [voiceId, setVoiceIdState] = useState<string | null>(null)
    const [dynamicVoices, setDynamicVoices] = useState<VoiceInfo[] | null>(null)
    const [dynamicVoicesSettled, setDynamicVoicesSettled] = useState(false)
    const [voicesRefresh, setVoicesRefresh] = useState(0)
    const [voiceLanguage, setVoiceLanguageState] = useState<string | null>(() => localStorage.getItem('hapi-voice-lang'))
    const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null)
    const audioRef = useRef<HTMLAudioElement | null>(null)

    useEffect(() => {
        if (!api) return
        let cancelled = false
        const load = () => {
            fetchVoiceBackend(api).then((response) => {
                if (cancelled) return
                setConfiguredBackends(response.backends)
                const selected = resolveSelectedVoiceBackend(response.backends, response.backend)
                setBackendState(selected)
                setVoiceIdState(selected ? readStoredVoiceSelection(selected) : null)
            }).catch(() => {
                if (cancelled) return
                setConfiguredBackends(['elevenlabs'])
                setBackendState('elevenlabs')
                setVoiceIdState(readStoredVoiceSelection('elevenlabs'))
            })
        }
        load()
        const onRefresh = () => {
            load()
            // A new key can list other voices while the backend stays the same.
            setVoicesRefresh((count) => count + 1)
        }
        window.addEventListener('hapi-voice-backends-refresh', onRefresh)
        return () => {
            cancelled = true
            window.removeEventListener('hapi-voice-backends-refresh', onRefresh)
        }
    }, [api])

    const refreshBackends = useCallback(() => {
        window.dispatchEvent(new Event('hapi-voice-backends-refresh'))
    }, [])

    useEffect(() => {
        setDynamicVoicesSettled(false)
        if (backend !== 'elevenlabs') {
            setDynamicVoices(null)
            return
        }
        let cancelled = false
        fetchVoices(api).then((voices) => {
            if (!cancelled) setDynamicVoices(voices.length > 0 ? voices : null)
        }).catch(() => {
            if (!cancelled) setDynamicVoices(null)
        }).finally(() => {
            if (!cancelled) setDynamicVoicesSettled(true)
        })
        return () => { cancelled = true }
    }, [api, backend, voicesRefresh])

    const voices = useMemo<VoiceInfo[]>(() => {
        const fallback = getFallbackVoices(locale)
        if (backend === 'elevenlabs') {
            return dynamicVoices ?? fallback.map((voice) => ({ id: voice.id, name: voice.name, previewUrl: '', category: 'premade' }))
        }
        if (backend === 'gemini-live' || backend === 'qwen-realtime') {
            return getStaticVoiceOptions(backend).map((voice) => ({ id: voice.id, name: voice.label, description: voice.description, previewUrl: '', category: 'premade' }))
        }
        return fallback.map((voice) => ({ id: voice.id, name: voice.name, previewUrl: '', category: 'premade' }))
    }, [backend, dynamicVoices, locale])

    const setBackend = useCallback((value: VoiceBackendType) => {
        writeStoredVoiceBackendPreference(value)
        setBackendState(value)
        setVoiceIdState(readStoredVoiceSelection(value))
        // Wake VoiceBackendSession so the registered realtime impl matches this picker.
        window.dispatchEvent(new Event('hapi-voice-backends-refresh'))
    }, [])

    const setVoice = useCallback((value: string | null) => {
        setVoiceIdState(value)
        writeStoredVoiceSelection(backend ?? 'elevenlabs', value)
    }, [backend])

    const setVoiceLanguage = useCallback((language: Language) => {
        setVoiceLanguageState(language.code)
        if (language.code === null) localStorage.removeItem('hapi-voice-lang')
        else localStorage.setItem('hapi-voice-lang', language.code)
    }, [])

    const stopPreview = useCallback(() => {
        audioRef.current?.pause()
        audioRef.current = null
        setPlayingVoiceId(null)
    }, [])

    const previewVoice = useCallback((voice: VoiceInfo) => {
        if (!voice.previewUrl || backend !== 'elevenlabs') return
        if (playingVoiceId === voice.id) {
            stopPreview()
            return
        }
        // Preview without selecting used to leave runtime on a previous (often male) voice.
        setVoiceIdState(voice.id)
        writeStoredVoiceSelection(backend, voice.id)
        stopPreview()
        const audio = new Audio(voice.previewUrl)
        audioRef.current = audio
        setPlayingVoiceId(voice.id)
        audio.play().catch(stopPreview)
        audio.addEventListener('ended', stopPreview, { once: true })
    }, [backend, playingVoiceId, stopPreview])

    useEffect(() => stopPreview, [stopPreview])

    // A saved voice can be missing because it was retired or the list could not be
    // read. ElevenLabs sessions still request it, so the pages must not show it as
    // Default. The other backends replace an unknown voice with their default.
    const savedVoiceMissing = backend === 'elevenlabs'
        && voiceId !== null
        && dynamicVoicesSettled
        && !voices.some((voice) => voice.id === voiceId)

    return {
        ...input,
        configuredBackends,
        backend,
        setBackend,
        voiceId,
        setVoice,
        voices,
        savedVoiceMissing,
        voiceLanguage,
        setVoiceLanguage,
        voiceLanguages: getElevenLabsSupportedLanguages(),
        playingVoiceId,
        previewVoice,
        refreshBackends,
    }
}
