import {
    DEFAULT_OPENAI_LIVE_MODEL,
    isOpenAILiveModelId,
    resolveEffectiveVoiceBackend,
    type VoiceBackendType
} from '@hapi/protocol/voice'
import {
    GEMINI_LIVE_VOICE_OPTIONS,
    LEGACY_ELEVENLABS_VOICE_STORAGE_KEY,
    QWEN_REALTIME_VOICE_OPTIONS,
    OPENAI_LIVE_VOICE_OPTIONS,
    VOICE_BACKEND_PREFERENCE_STORAGE_KEY,
    VOICE_PICKER_STORAGE_KEYS,
    type VoicePickerOption
} from '@hapi/protocol/voicePickerCatalog'

export const OPENAI_LIVE_MODEL_STORAGE_KEY = 'hapi-openai-live-model'

export function readStoredOpenAILiveModel(): string {
    const model = localStorage.getItem(OPENAI_LIVE_MODEL_STORAGE_KEY)
    return isOpenAILiveModelId(model) ? model : DEFAULT_OPENAI_LIVE_MODEL
}

export function writeStoredOpenAILiveModel(model: string): void {
    localStorage.setItem(OPENAI_LIVE_MODEL_STORAGE_KEY, model)
}

export function migrateLegacyElevenLabsVoiceId(): void {
    const legacy = localStorage.getItem(LEGACY_ELEVENLABS_VOICE_STORAGE_KEY)
    if (!legacy) {
        return
    }
    if (!localStorage.getItem(VOICE_PICKER_STORAGE_KEYS.elevenlabs)) {
        localStorage.setItem(VOICE_PICKER_STORAGE_KEYS.elevenlabs, legacy)
    }
    localStorage.removeItem(LEGACY_ELEVENLABS_VOICE_STORAGE_KEY)
}

export function getVoiceStorageKey(backend: VoiceBackendType): string {
    return VOICE_PICKER_STORAGE_KEYS[backend]
}

export function readStoredVoiceSelection(backend: VoiceBackendType): string | null {
    if (backend === 'elevenlabs') {
        migrateLegacyElevenLabsVoiceId()
    }
    return localStorage.getItem(getVoiceStorageKey(backend))
}

export function writeStoredVoiceSelection(backend: VoiceBackendType, id: string | null): void {
    const key = getVoiceStorageKey(backend)
    if (id === null) {
        localStorage.removeItem(key)
    } else {
        localStorage.setItem(key, id)
    }
}

export function readStoredVoiceBackendPreference(): string | null {
    return localStorage.getItem(VOICE_BACKEND_PREFERENCE_STORAGE_KEY)
}

export function writeStoredVoiceBackendPreference(backend: VoiceBackendType): void {
    localStorage.setItem(VOICE_BACKEND_PREFERENCE_STORAGE_KEY, backend)
}

export function resolveSelectedVoiceBackend(
    configured: readonly VoiceBackendType[],
    hubDefault: VoiceBackendType | null
): VoiceBackendType | null {
    return resolveEffectiveVoiceBackend(
        configured,
        hubDefault,
        readStoredVoiceBackendPreference()
    )
}

export function getStaticVoiceOptions(backend: VoiceBackendType): readonly VoicePickerOption[] {
    if (backend === 'gemini-live') {
        return GEMINI_LIVE_VOICE_OPTIONS
    }
    if (backend === 'qwen-realtime') {
        return QWEN_REALTIME_VOICE_OPTIONS
    }
    if (backend === 'openai-live') return OPENAI_LIVE_VOICE_OPTIONS
    return []
}
