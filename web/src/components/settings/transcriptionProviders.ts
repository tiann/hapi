import type { TranscriptionProvider } from '@hapi/protocol/voice'

/** Curated cloud presets shown when onboarding dictation credentials. */
export const DICTATION_PROVIDER_PRESETS = [
    'elevenlabs',
    'openai',
    'groq',
] as const satisfies readonly TranscriptionProvider[]

export type DictationProviderPreset = typeof DICTATION_PROVIDER_PRESETS[number]

/**
 * Providers offered in the dictation credential onboard panel: the curated
 * presets, the generic OpenAI-compatible / local endpoint (so self-hosted
 * Whisper can be set up from the UI), plus deepgram when it already has hub
 * credentials so existing keys stay rotatable/clearable.
 */
export function dictationOnboardProviders(
    includeDeepgram: boolean
): Array<DictationProviderPreset | 'deepgram' | 'openai-compatible'> {
    return [
        ...DICTATION_PROVIDER_PRESETS,
        ...(includeDeepgram ? ['deepgram' as const] : []),
        'openai-compatible' as const,
    ]
}
