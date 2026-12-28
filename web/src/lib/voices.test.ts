import { describe, it, expect } from 'vitest'
import { VOICES, getFallbackVoices } from './voices'

describe('VOICES', () => {
    const ids = VOICES.map(v => v.id)

    it('does not offer the expiring Jessica or Sarah IDs', () => {
        expect(ids).not.toContain('cgSgspJ2msm6clMCkdW9')
        expect(ids).not.toContain('EXAVITQu4vr4xnSDxMaL')
    })

    it('does not offer their replacements, which need a paid plan', () => {
        expect(ids).not.toContain('g7LVvkPWALzPxOQbF6OE')
        expect(ids).not.toContain('OZ0L6eISlOejga3XjDFt')
    })
})

describe('getFallbackVoices', () => {
  it('returns localized Chinese aliases for zh-CN fallback list', () => {
    const voices = getFallbackVoices('zh-CN')
    expect(voices.some(v => /瑞秋|乔什|亚当/.test(v.name))).toBe(true)
  })

  it('keeps canonical English names for en fallback list', () => {
    const voices = getFallbackVoices('en')
    expect(voices.some(v => v.name === 'Rachel')).toBe(true)
  })
})
