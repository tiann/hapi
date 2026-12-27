import { describe, it, expect } from 'vitest'
import { buildVoiceAgentConfig } from '@hapi/protocol/voice'
import { DEFAULT_VOICE_ID, VOICES, getFallbackVoices } from './voices'

describe('default voice', () => {
    it('is offered and matches the voice new agents get', () => {
        expect(VOICES.map(v => v.id)).toContain(DEFAULT_VOICE_ID)
        expect(buildVoiceAgentConfig().conversation_config.tts.voice_id).toBe(DEFAULT_VOICE_ID)
    })

    it('does not offer the expiring Jessica or Sarah IDs', () => {
        const ids = VOICES.map(v => v.id)
        expect(ids).not.toContain('cgSgspJ2msm6clMCkdW9')
        expect(ids).not.toContain('EXAVITQu4vr4xnSDxMaL')
    })
})

describe('getFallbackVoices', () => {
  it('returns localized Chinese aliases for zh-CN fallback list', () => {
    const voices = getFallbackVoices('zh-CN')
    expect(voices.some(v => /杰德|瑞秋|塔莉娅|乔什|亚当/.test(v.name))).toBe(true)
  })

  it('keeps canonical English names for en fallback list', () => {
    const voices = getFallbackVoices('en')
    expect(voices.some(v => v.name === 'Jade')).toBe(true)
  })
})
