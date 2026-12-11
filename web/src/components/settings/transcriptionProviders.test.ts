import { describe, expect, test } from 'vitest'
import { DICTATION_PROVIDER_PRESETS, dictationOnboardProviders } from './transcriptionProviders'

describe('dictation provider presets', () => {
    test('offers the supported hosted presets in the intended order', () => {
        expect(DICTATION_PROVIDER_PRESETS).toEqual(['elevenlabs', 'openai', 'groq'])
    })
})

describe('dictationOnboardProviders', () => {
    test('always offers OpenAI-compatible so it can be set up from scratch', () => {
        expect(dictationOnboardProviders(false)).toEqual(['elevenlabs', 'openai', 'groq', 'openai-compatible'])
    })

    test('keeps deepgram manageable once its credentials exist', () => {
        expect(dictationOnboardProviders(true)).toEqual([
            'elevenlabs',
            'openai',
            'groq',
            'deepgram',
            'openai-compatible',
        ])
    })
})
